// Same extension storage partition, shared by independent cache Workers. These
// names must stay stable across builds: changing them would split the budget.
const PREFIX = 'foxfetch-cache-export-budget-v1';
export const CACHE_EXPORT_ACTIVE_LIMIT = 2;
export const CACHE_EXPORT_ADMITTED_LIMIT = 8;

export class CacheExportBusyError extends Error {
  constructor() {
    super('缓存导出等待队列已满，请等待已有任务结束后重试。');
  }
}

interface Lease {
  release(): Promise<void>;
}

function manager(): LockManager {
  if (!navigator.locks?.request)
    throw new Error('浏览器缺少跨页面缓存并发保护能力，请更新浏览器后重试。');
  return navigator.locks;
}

function tryTicket(locks: LockManager, index: number): Promise<Lease | undefined> {
  return new Promise((resolve, reject) => {
    let finish!: () => void;
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const operation = locks.request(`${PREFIX}:ticket:${index}`, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(undefined);
        return;
      }
      resolve({
        release: async () => {
          finish();
          await operation;
        },
      });
      return held;
    });
    void operation.catch(reject);
  });
}

/** Wait on both native FIFO lanes without polling or holding a partial bundle.
 * Abort cancels waiting requests only; once granted, actual work owns the lease
 * until settlement. A caller timeout must never free a still-running encoder.
 */
function enter(locks: LockManager, signal: AbortSignal): Promise<Lease> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const waiting = new AbortController();
    let chosen = false;
    let finish!: () => void;
    const held = new Promise<void>((done) => {
      finish = done;
    });
    const operations: Promise<unknown>[] = [];
    const fail = (error: unknown) => {
      if (chosen) return;
      chosen = true;
      signal.removeEventListener('abort', abort);
      waiting.abort();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    for (let index = 0; index < CACHE_EXPORT_ACTIVE_LIMIT; index++) {
      try {
        const operation = locks.request(
          `${PREFIX}:active:${index}`,
          { signal: waiting.signal },
          (lock) => {
            if (!lock || chosen || signal.aborted) return;
            chosen = true;
            signal.removeEventListener('abort', abort);
            waiting.abort(); // withdraw the losing queued lane, not the granted lock
            resolve({
              release: async () => {
                finish();
                await Promise.allSettled(operations);
              },
            });
            return held;
          },
        );
        operations.push(operation);
        void operation.catch(fail);
      } catch (error) {
        fail(error);
      }
    }
  });
}

export interface CacheExportAdmission {
  run<T>(work: () => Promise<T>): Promise<T>;
  /** Preparation failed before run, or wait for already-started work to settle. */
  release(): Promise<void>;
}

/** Reserve before snapshots/output allocation: eight total prepared/active jobs,
 * two actually normalizing/encoding/verifying, across the extension partition.
 * No background process, disk record, timer, URL or media bytes are retained.
 */
export async function reserveCacheExport(signal: AbortSignal): Promise<CacheExportAdmission> {
  signal.throwIfAborted();
  const locks = manager();
  for (let index = 0; index < CACHE_EXPORT_ADMITTED_LIMIT; index++) {
    const ticket = await tryTicket(locks, index);
    if (!ticket) {
      signal.throwIfAborted();
      continue;
    }
    if (signal.aborted) {
      await ticket.release();
      signal.throwIfAborted();
    }
    let released = false;
    let running: Promise<unknown> | undefined;
    return {
      run<T>(work: () => Promise<T>): Promise<T> {
        if (released || running) return Promise.reject(new Error('缓存导出额度已使用或释放。'));
        const result = Promise.resolve().then(async () => {
          let active: Lease | undefined;
          try {
            active = await enter(locks, signal);
            signal.throwIfAborted();
            return await work();
          } finally {
            await active?.release();
          }
        });
        running = result;
        return result;
      },
      async release() {
        if (running) await running.catch(() => undefined);
        if (released) return;
        released = true;
        await ticket.release();
      },
    };
  }
  throw new CacheExportBusyError();
}
