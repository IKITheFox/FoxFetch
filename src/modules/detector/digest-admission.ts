interface DigestJob {
  bytes: number;
  start: () => void;
}

const cancelled = () => new DOMException('图片引用已失效，请重新扫描原页面。', 'AbortError');

/** Per execution context. An oversized single source runs alone, never truncated. */
export function createDigestAdmission({
  concurrency = 2,
  activeBytes = 16 * 1024 * 1024,
  maxPending = 2000,
} = {}) {
  if ([concurrency, activeBytes, maxPending].some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new Error('Invalid digest admission budget');
  const waiting = new Set<DigestJob>();
  let running = 0,
    bytesInFlight = 0;
  let pumping = false;
  const fits = (bytes: number) =>
    running < concurrency && (running === 0 || bytesInFlight + bytes <= activeBytes);
  const pump = () => {
    if (pumping) return;
    pumping = true;
    // Strict FIFO, including large sources: later small jobs cannot starve one.
    try {
      while (waiting.size) {
        const job = waiting.values().next().value!;
        if (!fits(job.bytes)) break;
        waiting.delete(job);
        job.start();
      }
    } finally {
      pumping = false;
    }
  };
  return {
    run<T>(bytes: number, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      if (!Number.isSafeInteger(bytes) || bytes < 1)
        return Promise.reject(new Error('Invalid digest work size'));
      if (signal?.aborted) return Promise.reject(cancelled());
      if (waiting.size >= maxPending) {
        const error = new Error('图片校验繁忙，请稍后重试或刷新资源列表。');
        error.name = 'DigestBusyError';
        return Promise.reject(error);
      }
      return new Promise<T>((resolve, reject) => {
        const cancel = () => {
          if (!waiting.delete(job)) return;
          signal?.removeEventListener('abort', cancel);
          reject(cancelled());
          pump();
        };
        const job: DigestJob = {
          bytes,
          start: () => {
            signal?.removeEventListener('abort', cancel);
            running++;
            bytesInFlight += bytes;
            const release = () => {
              running--;
              bytesInFlight -= bytes;
              pump();
            };
            // Abort of started native crypto is not completion. Retain its slot
            // until the actual work promise settles; HTTP observes the signal.
            try {
              void work().then(
                (value) => {
                  release();
                  resolve(value);
                },
                (error: unknown) => {
                  release();
                  reject(error);
                },
              );
            } catch (error) {
              release();
              reject(error);
            }
          },
        };
        waiting.add(job);
        signal?.addEventListener('abort', cancel, { once: true });
        pump();
      });
    },
    inspect: () => ({ active: running, activeBytes: bytesInFlight, pending: waiting.size }),
  };
}
