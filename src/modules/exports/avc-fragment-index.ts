import type { StreamTargetChunk } from 'mediabunny';
import { mergeError } from '../merge/errors';
import { checkMergeAborted, withMergeDeadline } from '../merge/runtime-control';
import { digestOriginalTrackChunk } from './original-track-digest';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_FRAGMENTS = 256;
const MAX_SAMPLES = 32_768;
type Part = { start: number; bytes: number; ticks: number; samples: number };
type Layout = { timescale: number; origin: number; parts: Part[]; mfra: number };

// This path only accepts the pinned muxer's single AVC track with relative moof
// offsets, signed composition offsets and one independent run per fragment.
function layout(data: Uint8Array, first: number): Layout | undefined {
  const v = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u = (i: number) => v.getUint32(i);
  const tag = (i: number) => String.fromCharCode(...data.subarray(i + 4, i + 8));
  if (
    data.length < 256 ||
    data.length > MAX_BYTES ||
    tag(0) !== 'ftyp' ||
    u(0) !== 28 ||
    u(8) !== 0x69736f35 ||
    tag(28) !== 'moov'
  )
    return;
  const box = (parent: number, type: string) => {
    const end = parent + u(parent);
    if (end > data.length) return;
    let found: number | undefined;
    for (let p = parent + 8, count = 0; p < end; p += u(p)) {
      if (++count > 64 || end - p < 8 || u(p) < 8 || u(p) > end - p || tag(p) === 'edts') return;
      if (tag(p) === type) {
        if (found !== undefined) return;
        found = p;
      }
    }
    return found;
  };
  const track = box(28, 'trak');
  if (!track || !box(28, 'mvex')) return;
  const tkhd = box(track, 'tkhd');
  if (!tkhd || u(tkhd) !== 92 || data[tkhd + 8] !== 0 || u(tkhd + 20) !== 1) return;
  const media = box(track, 'mdia');
  const hdlr = media && box(media, 'hdlr');
  if (!hdlr || u(hdlr) < 20 || tag(hdlr + 12) !== 'vide') return;
  const mdhd = media && box(media, 'mdhd');
  if (!mdhd || u(mdhd) !== 32 || u(mdhd + 8) !== 0) return;
  const timescale = u(mdhd + 20);
  const origin = Math.round(timescale * first);
  if (
    timescale !== 57_600 ||
    !Number.isSafeInteger(origin) ||
    origin < 1 ||
    origin > 0x7fffffff ||
    Math.abs(first - origin / timescale) > 1e-6
  )
    return;
  let p = 28 + u(28),
    total = 0,
    count = 0;
  const parts: Part[] = [];
  while (tag(p) === 'moof') {
    if (
      parts.length >= MAX_FRAGMENTS ||
      p + 104 > data.length ||
      u(p + 8) !== 16 ||
      tag(p + 8) !== 'mfhd' ||
      u(p + 16) !== 0 ||
      u(p + 20) !== parts.length + 1 ||
      u(p + 24) !== u(p) - 24 ||
      tag(p + 24) !== 'traf' ||
      u(p + 32) !== 28 ||
      tag(p + 32) !== 'tfhd' ||
      u(p + 40) !== 0x20038 ||
      u(p + 44) !== 1 ||
      u(p + 56) !== 0x1010000 ||
      u(p + 60) !== 20 ||
      tag(p + 60) !== 'tfdt' ||
      u(p + 68) !== 0x1000000 ||
      v.getBigUint64(p + 72) !== BigInt(origin + total) ||
      u(p + 80) !== u(p) - 80 ||
      tag(p + 80) !== 'trun' ||
      u(p + 88) !== 0x1000b05 ||
      u(p + 96) !== u(p) + 8 ||
      u(p + 100) !== 0x2000000
    )
      return;
    const samples = u(p + 92);
    count += samples;
    const m = p + u(p);
    if (
      !samples ||
      count > MAX_SAMPLES ||
      u(p) !== 104 + samples * 12 ||
      m + 8 > data.length ||
      tag(m) !== 'mdat' ||
      u(m) < 8 ||
      m + u(m) > data.length
    )
      return;
    const timestamps = new Set<number>();
    let ticks = 0,
      payload = 8,
      last = -1,
      lastEnd = 0;
    for (let i = 0; i < samples; i++) {
      const row = p + 104 + i * 12,
        duration = u(row),
        size = u(row + 4),
        offset = v.getInt32(row + 8);
      const pts = ticks + offset;
      if (
        !duration ||
        !size ||
        pts < 0 ||
        timestamps.has(pts) ||
        (i === 0 && offset !== 0) ||
        offset + origin < 0 ||
        offset + origin > 0x7fffffff
      )
        return;
      timestamps.add(pts);
      if (pts > last) {
        last = pts;
        lastEnd = pts + duration;
      }
      ticks += duration;
      payload += size;
    }
    if (ticks > 0xffffffff || payload !== u(m) || lastEnd !== ticks) return;
    if (tag(m + payload) === 'moof' && ticks < 2 * timescale) return;
    parts.push({ start: p, bytes: m + payload - p, ticks, samples });
    total += ticks;
    p = m + payload;
  }
  if (
    parts.length < 2 ||
    p + 48 + parts.length * 28 !== data.length ||
    tag(p) !== 'mfra' ||
    u(p) !== data.length - p ||
    tag(p + 8) !== 'tfra' ||
    u(p + 8) !== u(p) - 24 ||
    u(p + 16) !== 0x1000000 ||
    u(p + 20) !== 1 ||
    u(p + 24) !== 63 ||
    u(p + 28) !== parts.length ||
    u(data.length - 16) !== 16 ||
    tag(data.length - 16) !== 'mfro' ||
    u(data.length - 8) !== 0 ||
    u(data.length - 4) !== u(p)
  )
    return;
  let time = origin;
  for (const [i, part] of parts.entries()) {
    const item = p + 32 + i * 28;
    if (
      v.getBigUint64(item) !== BigInt(time) ||
      v.getBigUint64(item + 8) !== BigInt(part.start) ||
      u(item + 16) !== 1 ||
      u(item + 20) !== 1 ||
      u(item + 24) !== 1
    )
      return;
    time += part.ticks;
  }
  return { timescale, origin, parts, mfra: p };
}

function mismatch(): never {
  throw mergeError('OUTPUT_TIMELINE_MISMATCH', '分轨视频索引与源时间轴不一致。');
}

function indexAvcFragments(data: Uint8Array, plan: Layout): Uint8Array<ArrayBuffer> {
  const { parts, timescale, origin, mfra } = plan;
  const insert = parts[0]!.start;
  const length = 40 + 12 * parts.length;
  const out = new Uint8Array(data.length + length);
  out.set(data.subarray(0, insert));
  out.set(data.subarray(insert), insert + length);
  const v = new DataView(out.buffer);
  const put = (p: number, value: number) => v.setUint32(p, value);
  put(insert, length);
  put(insert + 4, 0x73696478);
  put(insert + 8, 0x1000000);
  put(insert + 12, 1);
  put(insert + 16, timescale);
  v.setBigUint64(insert + 20, BigInt(origin));
  put(insert + 36, parts.length);
  for (const [i, part] of parts.entries()) {
    const ref = insert + 40 + 12 * i;
    put(ref, part.bytes);
    put(ref + 4, part.ticks);
    put(ref + 8, 0x90000000);
    const p = part.start + length;
    // Move the same origin from decode time into composition offsets. No
    // presentation timestamp, sample duration, or payload changes.
    v.setBigUint64(p + 72, v.getBigUint64(p + 72) - BigInt(origin));
    out[p + 88] = 0;
    for (let j = 0; j < part.samples; j++) {
      const cell = p + 112 + 12 * j;
      put(cell, v.getInt32(cell) + origin);
    }
    v.setBigUint64(mfra + length + 40 + 28 * i, BigInt(p));
  }
  return out;
}

/** Only small, already-fragmented AVC pairs qualify. The actual output still
 * comes from Conversion. Check the entire fragment region before committing. */
export async function prepareAvcIndex(blob: Blob, first: number, signal?: AbortSignal) {
  if (!(first > 0) || blob.size < 256 || blob.size > MAX_BYTES) return;
  const read = async (part: Blob) =>
    new Uint8Array(
      await withMergeDeadline(part.arrayBuffer(), {
        ...(signal ? { signal } : {}),
        stage: 'media-metadata',
      }),
    );
  const head = await read(blob.slice(0, 12));
  if (head.length !== 12 || new DataView(head.buffer).getUint32(8) !== 0x69736f35) return;
  checkMergeAborted(signal);
  const source = await read(blob);
  if (source.length !== blob.size) mismatch();
  const plan = layout(source, first);
  if (!plan) return;
  const start = plan.parts[0]!.start;
  const expected = source.subarray(start, plan.mfra);
  let digest: string | undefined;
  const wrap = (sink: WritableStream<StreamTargetChunk>) => {
    const writer = sink.getWriter();
    const chunks: Uint8Array[] = [];
    let size = 0;
    return new WritableStream<StreamTargetChunk>({
      write(chunk) {
        try {
          checkMergeAborted(signal);
          if (chunk.position !== size || !chunk.data.length || chunk.data.length > MAX_BYTES - size)
            mismatch();
          chunks.push(new Uint8Array(chunk.data));
          size += chunk.data.length;
        } catch (error) {
          writer.releaseLock();
          throw error;
        }
      },
      async close() {
        try {
          checkMergeAborted(signal);
          const data = chunks.length === 1 ? chunks[0]! : new Uint8Array(size);
          if (chunks.length > 1) {
            let pos = 0;
            for (const chunk of chunks) {
              data.set(chunk, pos);
              pos += chunk.length;
            }
          }
          const generated = layout(data, first);
          if (!generated || generated.timescale !== plan.timescale) mismatch();
          const from = generated.parts[0]!.start;
          if (generated.mfra - from !== expected.length) mismatch();
          for (let i = 0; i < expected.length; i++) if (data[from + i] !== expected[i]) mismatch();
          const indexed = indexAvcFragments(data, generated);
          digest = await digestOriginalTrackChunk(indexed.buffer);
          checkMergeAborted(signal);
          await writer.write({ type: 'write', position: 0, data: indexed });
          await writer.close();
        } finally {
          writer.releaseLock();
        }
      },
      abort: (reason) => writer.abort(reason).finally(() => writer.releaseLock()),
    });
  };
  return {
    wrap,
    async verify(file: Blob) {
      checkMergeAborted(signal);
      if (!digest || file.size > MAX_BYTES + 40 + 12 * MAX_FRAGMENTS) mismatch();
      const bytes = await read(file);
      if (bytes.length !== file.size || (await digestOriginalTrackChunk(bytes.buffer)) !== digest)
        mismatch();
    },
  };
}
