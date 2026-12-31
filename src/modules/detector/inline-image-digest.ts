import { createDigestAdmission } from './digest-admission';
import { createDigestBufferPool } from './digest-buffer-pool';

const admission = createDigestAdmission();
const scratchBuffers = createDigestBufferPool();
// SHA-256 round constants and initial state are immutable across independent digest operations.
const constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const initial = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const CHUNK_CHARACTERS = 16_384;
const ENCODER_BYTES = CHUNK_CHARACTERS * 3;
const YIELD_BYTES = 128 * 1024;
const FAIR_YIELD_BYTES = 512 * 1024;
// One window per execution context: a burst of individually short digests must
// not accumulate hundreds of milliseconds before the first browser task yield.
let digestTurnStarted = performance.now();
let ordinaryTurnStarted = digestTurnStarted;
const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));

/** Incremental state owns <1KiB of buffers, regardless of original image size. */
class Sha256 {
  private readonly hash = new Uint32Array(initial);
  private readonly words = new Uint32Array(64);
  private readonly tail = new Uint8Array(64);
  private tailLength = 0;
  private byteLength = 0;

  update(bytes: Uint8Array): void {
    this.byteLength += bytes.byteLength;
    let offset = 0;
    if (this.tailLength) {
      const copied = Math.min(64 - this.tailLength, bytes.length);
      this.tail.set(bytes.subarray(0, copied), this.tailLength);
      this.tailLength += copied;
      offset = copied;
      if (this.tailLength === 64) {
        this.block(new DataView(this.tail.buffer), 0);
        this.tailLength = 0;
      }
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (; offset + 64 <= bytes.length; offset += 64) this.block(view, offset);
    if (offset < bytes.length) {
      this.tail.set(bytes.subarray(offset));
      this.tailLength = bytes.length - offset;
    }
  }

  finish(): string {
    const ending = new Uint8Array(this.tailLength < 56 ? 64 : 128);
    ending.set(this.tail.subarray(0, this.tailLength));
    ending[this.tailLength] = 0x80;
    const view = new DataView(ending.buffer);
    view.setUint32(ending.length - 8, Math.floor(this.byteLength / 0x20000000));
    view.setUint32(ending.length - 4, (this.byteLength * 8) >>> 0);
    for (let offset = 0; offset < ending.length; offset += 64) this.block(view, offset);
    return [...this.hash].map((word) => word.toString(16).padStart(8, '0')).join('');
  }

  private block(view: DataView, offset: number): void {
    const words = this.words;
    const hash = this.hash;
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = words[i - 15]!,
        y = words[i - 2]!;
      words[i] =
        words[i - 16]! +
        (rotate(x, 7) ^ rotate(x, 18) ^ (x >>> 3)) +
        words[i - 7]! +
        (rotate(y, 17) ^ rotate(y, 19) ^ (y >>> 10));
    }
    let a = hash[0]!,
      b = hash[1]!,
      c = hash[2]!,
      d = hash[3]!,
      e = hash[4]!,
      f = hash[5]!,
      g = hash[6]!,
      h = hash[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 =
        h +
        (rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25)) +
        ((e & f) ^ (~e & g)) +
        constants[i]! +
        words[i]!;
      const t2 = (rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22)) + ((a & b) ^ (a & c) ^ (b & c));
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    hash[0] = hash[0]! + a;
    hash[1] = hash[1]! + b;
    hash[2] = hash[2]! + c;
    hash[3] = hash[3]! + d;
    hash[4] = hash[4]! + e;
    hash[5] = hash[5]! + f;
    hash[6] = hash[6]! + g;
    hash[7] = hash[7]! + h;
  }
}

function abortError(): DOMException {
  return new DOMException('图片引用已失效，请重新扫描原页面。', 'AbortError');
}
function checkCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

async function yieldMainThread(signal?: AbortSignal, ordinary = false): Promise<void> {
  const scheduler = (
    globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } }
  ).scheduler;
  if (!ordinary && scheduler?.yield) await scheduler.yield();
  // Prioritized continuations can otherwise starve ordinary tasks (including
  // route/cancellation timers). Recheck after await because a burst may have
  // queued many continuations before any one of them resumed.
  if (ordinary || !scheduler?.yield || performance.now() - ordinaryTurnStarted >= 8) {
    checkCancelled(signal);
    await new Promise<void>((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', cancel);
        resolve();
      }, 0);
      signal?.addEventListener('abort', cancel, { once: true });
    });
    ordinaryTurnStarted = performance.now();
  }
  checkCancelled(signal);
  digestTurnStarted = performance.now();
}

/** SHA-256 without retaining image bodies. Native crypto stays native; HTTP uses bounded chunks. */
export function inlineImageDigest(
  text: string,
  options: { signal?: AbortSignal } = {},
): Promise<string> {
  // Worst-case UTF-8 length without scanning/encoding the input just to budget it.
  // Queued work retains only the existing source string reference, no encoded copy.
  const bytes = globalThis.crypto?.subtle ? Math.max(1, text.length * 3) : 64 * 1024;
  const signal = options.signal;
  return admission.run(bytes, () => digestText(text, signal), signal);
}

async function digestText(text: string, signal?: AbortSignal): Promise<string> {
  checkCancelled(signal);
  if (performance.now() - digestTurnStarted >= 4) await yieldMainThread(signal);
  const encoder = new TextEncoder();
  if (globalThis.crypto?.subtle) {
    const maximum = Math.max(1, text.length * 3);
    let bytes = scratchBuffers.take(Math.max(1, text.length), maximum);
    try {
      let encoded = encoder.encodeInto(text, bytes);
      if (encoded.read !== text.length) {
        // Common base64 sources need one byte per character; Unicode can need more.
        // Re-encode into the verified UTF-8 upper bound, never hash a truncated prefix.
        scratchBuffers.release(bytes);
        bytes = scratchBuffers.take(maximum, maximum);
        encoded = encoder.encodeInto(text, bytes);
      }
      if (encoded.read !== text.length) throw new Error('Unable to encode inline image identity');
      const result = await crypto.subtle.digest('SHA-256', bytes.subarray(0, encoded.written));
      // SubtleCrypto cannot be aborted. Its scratch buffer cannot be reused early.
      checkCancelled(signal);
      return [...new Uint8Array(result)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    } finally {
      scratchBuffers.release(bytes);
    }
  }
  const hash = new Sha256();
  const encoded = scratchBuffers.take(ENCODER_BYTES, ENCODER_BYTES);
  try {
    let processed = 0;
    let processedSinceOrdinary = 0;
    for (let offset = 0; offset < text.length;) {
      checkCancelled(signal);
      let end = Math.min(text.length, offset + CHUNK_CHARACTERS);
      // Never turn a valid surrogate pair into two replacement characters at a chunk boundary.
      const last = text.charCodeAt(end - 1),
        next = text.charCodeAt(end);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
        end--;
      const { read, written } = encoder.encodeInto(text.slice(offset, end), encoded);
      if (!read) throw new Error('Unable to encode inline image identity');
      hash.update(encoded.subarray(0, written));
      offset += read;
      processed += written;
      processedSinceOrdinary += written;
      if (
        offset < text.length &&
        (processed >= YIELD_BYTES || performance.now() - digestTurnStarted >= 4)
      ) {
        const ordinary = processedSinceOrdinary >= FAIR_YIELD_BYTES;
        await yieldMainThread(signal, ordinary);
        processed = 0;
        if (ordinary) processedSinceOrdinary = 0;
      }
    }
    checkCancelled(signal);
    return hash.finish();
  } finally {
    scratchBuffers.release(encoded);
  }
}
