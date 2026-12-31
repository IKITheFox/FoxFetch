import type { StreamTargetChunk } from 'mediabunny';
import { mergeError } from '../merge/errors';

// Pinned @mediabunny/mp3-encoder 1.55.4 uses LAME 3.100. Its MPEG-1
// encoder delay excludes decoder priming. Do not encode a measured playback
// offset here: the decoder handles its own delay.
const ENCODER_DELAY = 576;
const INDEX_BYTES = 168;
const FRAME_BYTES = 576; // 144 * 192000 / 48000
const FRAME_SAMPLES = 1152;
const VERSION = new TextEncoder().encode('LAME3.100');
const CRC = Uint16Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xa001 : 0);
  return n;
});

function crc16(bytes: Uint8Array, value = 0): number {
  for (const byte of bytes) value = (value >>> 8) ^ CRC[(value ^ byte) & 255]!;
  return value;
}

function invalid(): never {
  throw mergeError('OUTPUT_TIMELINE_MISMATCH', '无法核对 MP3 窗口索引和实际音频帧数。');
}

export function windowIndex(data: Uint8Array, position: number) {
  if (position !== 0 || data.length !== INDEX_BYTES) invalid();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const offset = data[3]! >> 6 === 3 ? 21 : 36;
  if (
    (view.getUint16(0) & 0xfffe) !== 0xfffa ||
    (data[2]! & 0xfe) !== 0x44 ||
    view.getUint32(offset) !== 0x58696e67 ||
    view.getUint32(offset + 4) !== 7
  )
    invalid();
  const size = view.getUint32(offset + 12);
  const frames = (size - data.length) / FRAME_BYTES;
  const count = view.getUint32(offset + 8);
  if (!Number.isSafeInteger(frames) || frames <= 0 || (count !== frames + 1 && count !== frames))
    invalid();
  // Snapshot only the supplied view. A caller's slice() may share its backing buffer.
  const header = new Uint8Array(data);
  new DataView(header.buffer).setUint32(offset + 8, frames);
  return {
    frames,
    size,
    header,
    position: offset + 8,
    data: header.slice(offset + 8, offset + 12),
  };
}

/** Reserve a full CBR frame instead of overwriting the first audio packet.
 * Only the muxer's index can be rewritten. Payload must arrive in order. */
export class LameWindowIndex {
  private length = 0;
  private checksum = 0;
  private readonly first = new Uint8Array(4);
  private readonly tail = new Uint8Array(FRAME_BYTES);

  constructor(private readonly channels: number) {}

  private observe(data: Uint8Array) {
    this.checksum = crc16(data, this.checksum);
    for (let i = 0; i < data.length;) {
      const offset = this.length % FRAME_BYTES;
      const n = Math.min(FRAME_BYTES - offset, data.length - i);
      this.tail.set(data.subarray(i, i + n), offset);
      i += n;
      this.length += n;
      if (offset + n === FRAME_BYTES) {
        if (
          this.tail[0] !== 255 ||
          this.tail[1] !== 251 ||
          this.tail[2] !== 0xb4 ||
          (this.tail[3]! >> 6 === 3 ? 1 : 2) !== this.channels
        )
          invalid();
        if (this.length === FRAME_BYTES) this.first.set(this.tail.subarray(0, 4));
      }
    }
  }

  wrap(sink: WritableStream<StreamTargetChunk>) {
    const writer = sink.getWriter();
    return new WritableStream<StreamTargetChunk>({
      write: ({ position, data }) => {
        const skip = Math.max(0, INDEX_BYTES - position);
        if (skip >= data.length) return;
        const payload = data.subarray(skip);
        if (position + skip !== INDEX_BYTES + this.length) invalid();
        this.observe(payload);
        return writer.write({
          type: 'write',
          position: position + skip + FRAME_BYTES - INDEX_BYTES,
          data: payload,
        });
      },
      close: () => writer.close().finally(() => writer.releaseLock()),
      abort: (reason) => writer.abort(reason).finally(() => writer.releaseLock()),
    });
  }

  finish(index: ReturnType<typeof windowIndex>, samples: number) {
    const frames = index.frames;
    if (this.length !== frames * FRAME_BYTES || !Number.isSafeInteger(samples) || samples <= 0)
      invalid();
    const padding = frames * FRAME_SAMPLES - samples - ENCODER_DELAY;
    if (padding < 576 || padding >= 576 + FRAME_SAMPLES) invalid();
    const header = new Uint8Array(FRAME_BYTES);
    header.set(this.first);
    const offset = this.channels === 1 ? 21 : 36;
    const view = new DataView(header.buffer);
    const size = FRAME_BYTES + this.length;
    // Require evidence from the flushed bitstream as well as registration.
    // A frame without an encoder signature gets an ordinary seek index.
    const identified = this.tail.some(
      (byte, i) => byte === VERSION[0] && VERSION.every((v, j) => this.tail[i + j] === v),
    );
    view.setUint32(offset, 0x496e666f); // Info
    view.setUint32(offset + 4, identified ? 15 : 7);
    view.setUint32(offset + 8, frames);
    view.setUint32(offset + 12, size);
    for (let i = 0; i < 100; i++)
      header[offset + 16 + i] = Math.floor(
        (256 * (1 + Math.floor((frames * i) / 100))) / (frames + 1),
      );
    if (identified) {
      const tag = offset + 120;
      header.set(VERSION, tag);
      header[tag + 9] = 1; // CBR
      header[tag + 20] = 192;
      view.setUint16(tag + 21, ENCODER_DELAY * 16 + (padding >>> 8));
      header[tag + 23] = padding & 255;
      view.setUint32(tag + 28, size);
      view.setUint16(tag + 32, this.checksum);
      view.setUint16(tag + 34, crc16(header.subarray(0, tag + 34)));
    }
    // The writer must not receive the bytes retained for independent readback.
    return { frames, size, header, position: 0, data: header.slice() };
  }
}
