import { mergeError } from './errors';

// Stable across extension contexts/builds. Never change these names or counts
// without a protocol migration: doing so splits the supposedly shared budget.
const PREFIX = 'foxfetch-media-read-budget-v1';
export const MEDIA_BUFFER_SLOT_BYTES = 8 * 1024 * 1024;
export const MEDIA_BUFFER_SLOTS = 16;
export const MEDIA_BUFFER_BYTES = MEDIA_BUFFER_SLOT_BYTES * MEDIA_BUFFER_SLOTS;
export const MEDIA_BUFFER_ADMITTED = 32;

interface Lease {
  release(): Promise<void>;
}

function acquire(
  manager: LockManager,
  name: string,
  options: LockOptions,
): Promise<Lease | undefined> {
  return new Promise((resolve, reject) => {
    let finish!: () => void;
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const operation = manager.request(name, options, (lock) => {
      if (!lock) {
        resolve(undefined);
        return;
      }
      resolve({
        async release() {
          finish();
          await operation;
        },
      });
      return held;
    });
    void operation.catch(reject);
  });
}

/** One bounded request per caller, before allocating any read buffers. */
async function ticket(manager: LockManager, signal: AbortSignal): Promise<Lease> {
  for (let i = 0; i < MEDIA_BUFFER_ADMITTED; i++) {
    signal.throwIfAborted();
    const lease = await acquire(manager, `${PREFIX}:ticket:${i}`, { ifAvailable: true });
    if (!lease) continue;
    if (signal.aborted) {
      await lease.release();
      signal.throwIfAborted();
    }
    return lease;
  }
  throw mergeError('INTERNAL_ERROR', '媒体读取等待队列已满，请等待已有任务结束后重试。', {
    retryable: true,
  });
}

/**
 * Round reservations UP, not down. Serialize multi-slot acquisition only;
 * active work releases independently, so partial bundles cannot deadlock each
 * other. Existing work never needs the admission mutex to finish.
 *
 * A caller must not recursively reserve while retaining another reservation.
 * Callback outputs must not retain the covered buffers. Work must await REAL
 * I/O settlement (not only a deadline race) before resolving/rejecting. Worker
 * termination releases native locks. This bounds owned read buffers, not GC,
 * Blob backing storage, parser objects or browser/codec internal memory.
 */
export async function withMediaBufferBudget<T>(
  bytes: number,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MEDIA_BUFFER_BYTES)
    throw new RangeError('Media read reservation is outside the byte budget.');
  const manager = navigator.locks;
  if (!manager?.request)
    throw mergeError(
      'INTERNAL_ERROR',
      '扩展工作线程缺少媒体读取额度保护能力，请更新浏览器后重试。',
    );
  const admitted = await ticket(manager, signal);
  const slots: Lease[] = [];
  let admission: Lease | undefined;
  try {
    admission = await acquire(manager, `${PREFIX}:admission`, { signal });
    signal.throwIfAborted();
    const needed = Math.ceil(bytes / MEDIA_BUFFER_SLOT_BYTES);
    const occupied: number[] = [];
    // Prefer currently free slots, including higher indexes. Holding a partial
    // bundle prevents new work overtaking this FIFO admission while it waits.
    for (let i = 0; i < MEDIA_BUFFER_SLOTS && slots.length < needed; i++) {
      signal.throwIfAborted();
      const slot = await acquire(manager, `${PREFIX}:bytes:${i}`, { ifAvailable: true });
      if (slot) slots.push(slot);
      else occupied.push(i);
    }
    for (const i of occupied) {
      if (slots.length === needed) break;
      signal.throwIfAborted();
      const slot = await acquire(manager, `${PREFIX}:bytes:${i}`, { signal });
      if (!slot) throw new Error('A queued media byte reservation returned no lock.');
      slots.push(slot);
    }
    signal.throwIfAborted();
    if (slots.length !== needed) throw new Error('Incomplete media byte reservation.');
    await admission?.release();
    admission = undefined;
    signal.throwIfAborted();
    return await work();
  } finally {
    // Abort withdraws pending lock requests, NEVER an already owned buffer.
    // Release all slots even when an individual native operation rejects.
    await Promise.allSettled([
      ...slots.map((slot) => slot.release()),
      admission?.release(),
      admitted.release(),
    ]);
  }
}
