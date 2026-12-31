/** Legacy polling adapter retained for isolated older callers/fixtures, not acquisition. */
export async function waitForSabrOutput(
  queued: () => number,
  signal: AbortSignal,
  now = () => Date.now(),
): Promise<void> {
  const started = now();
  while (queued() > 8 * 1024 * 1024) {
    signal.throwIfAborted();
    if (now() - started >= 10_000) throw new Error('SABR_WRITE_STALLED');
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 10);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
  }
  signal.throwIfAborted();
}

/** One acquisition owns this gate. Only completed output plus active writes counts;
 * the owner notifies it after a destination write releases bytes. */
export function createSabrOutputGate(queued: () => number, signal: AbortSignal) {
  type Waiter = {
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
    abort: () => void;
    timer?: ReturnType<typeof setTimeout>;
  };
  let pending: Waiter | undefined;
  let closed = false;
  const belowLimit = () => {
    const bytes = queued();
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error('SABR_BUFFER_LIMIT');
    return bytes <= 8 * 1024 * 1024;
  };
  const finish = (waiter: Waiter, success: boolean, reason?: unknown) => {
    if (pending !== waiter) return;
    pending = undefined;
    clearTimeout(waiter.timer);
    signal.removeEventListener('abort', waiter.abort);
    if (success) waiter.resolve();
    else waiter.reject(reason);
  };
  return {
    wait(): Promise<void> {
      if (signal.aborted) return Promise.reject(signal.reason);
      if (closed) return Promise.reject(new Error('SABR_ABORTED'));
      try {
        if (belowLimit()) return Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      }
      if (pending) return pending.promise;
      let resolve!: () => void, reject!: (reason: unknown) => void;
      const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      const waiter: Waiter = {
        promise,
        resolve,
        reject,
        abort: () => finish(waiter, false, signal.reason),
      };
      pending = waiter;
      // A single monotonic browser timeout, not a wall-clock polling/rearming loop.
      waiter.timer = setTimeout(
        () => finish(waiter, false, new Error('SABR_WRITE_STALLED')),
        10_000,
      );
      signal.addEventListener('abort', waiter.abort, { once: true });
      if (signal.aborted) waiter.abort();
      return promise;
    },
    notify() {
      if (!pending) return;
      const waiter = pending;
      if (signal.aborted) {
        finish(waiter, false, signal.reason);
        return;
      }
      try {
        if (belowLimit()) finish(waiter, true);
      } catch (error) {
        finish(waiter, false, error);
      }
    },
    dispose() {
      closed = true;
      if (pending) finish(pending, false, new Error('SABR_ABORTED'));
    },
  };
}
