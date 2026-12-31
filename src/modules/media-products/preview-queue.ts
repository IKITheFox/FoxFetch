interface PreviewJob {
  key: string;
  run: () => Promise<string | undefined>;
  consumers: Set<(value: string | undefined) => void>;
  running: boolean;
}

function deliverPreview(
  receive: (value: string | undefined) => void,
  value: string | undefined,
): void {
  try {
    // TypeScript permits async functions for void callbacks. Observe their
    // rejection without adopting their lifetime into the native work slot.
    const outcome: unknown = receive(value);
    if (outcome !== undefined) void Promise.resolve(outcome).catch(() => undefined);
  } catch {
    // A broken/disposed view cannot interrupt delivery to another subscriber.
  }
}

/** In-flight sharing only. A later request must revalidate the source before using a thumbnail. */
export function createPreviewQueue(concurrency = 2, maxPending = 1000) {
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(maxPending) ||
    maxPending < 1
  )
    throw new Error('Invalid preview budget');
  const jobs = new Map<string, PreviewJob>();
  const waiting = new Map<string, PreviewJob>();
  let active = 0;
  const pump = () => {
    while (active < concurrency && waiting.size) {
      const job = waiting.values().next().value!;
      waiting.delete(job.key);
      job.running = true;
      active++;
      const finish = (value: string | undefined) => {
        active--;
        jobs.delete(job.key);
        const consumers = [...job.consumers];
        pump();
        for (const receive of consumers) {
          // Earlier callbacks can synchronously dispose later subscriptions.
          if (job.consumers.delete(receive)) deliverPreview(receive, value);
        }
        job.consumers.clear();
      };
      // A subscriber may disappear before the actual browser call begins.
      // Once sent, a runtime message/decode cannot be aborted: keep its slot
      // until it settles, even when all UI consumers have gone away.
      void Promise.resolve()
        .then(() => (job.consumers.size ? job.run() : undefined))
        .then(finish, () => finish(undefined));
    }
  };
  return {
    subscribe(key: string, run: PreviewJob['run'], receive: (value: string | undefined) => void) {
      let job = jobs.get(key);
      if (!job) {
        if (waiting.size >= maxPending) {
          deliverPreview(receive, undefined);
          return () => {};
        }
        job = { key, run, consumers: new Set(), running: false };
        jobs.set(key, job);
        waiting.set(key, job);
      }
      // Each subscription is an independent lease, even if callers reuse callbacks.
      const consumer = (value: string | undefined) => receive(value);
      job.consumers.add(consumer);
      const owned = job;
      pump();
      return () => {
        owned.consumers.delete(consumer);
        if (!owned.running && owned.consumers.size === 0 && jobs.get(key) === owned) {
          waiting.delete(key);
          jobs.delete(key);
        }
      };
    },
    inspect: () => ({ active, pending: waiting.size, jobs: jobs.size }),
  };
}
