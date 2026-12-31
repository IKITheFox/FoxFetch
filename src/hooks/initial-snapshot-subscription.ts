/**
 * Subscribe before bootstrapping a complete snapshot. An update received during
 * a read makes that read ambiguous: keep the update visible and reconcile with
 * one fresh read after the old read settles. Bursts share that follow-up, and
 * only one read is in flight. Once initialized, updates cause no extra reads.
 *
 * This is not a global revision protocol: ordering between independent live
 * updates, writes and save responses remains the producer's responsibility.
 */
export function subscribeWithInitialSnapshot<T>(options: {
  subscribe: (receive: (value: T) => void) => () => void;
  read: () => Promise<T>;
  receive: (value: T) => void;
  ready?: () => void;
  error?: (reason: unknown) => void;
}): () => void {
  let disposed = false;
  let updateGeneration = 0;
  let ready = false;
  const markReady = () => {
    if (ready || disposed) return;
    ready = true;
    options.ready?.();
  };
  const unsubscribe = options.subscribe((value) => {
    if (disposed) return;
    updateGeneration += 1;
    options.receive(value);
    markReady();
  });
  async function initialize() {
    while (!disposed) {
      const generation = updateGeneration;
      let value: T;
      try {
        value = await options.read();
      } catch (reason) {
        if (disposed) return;
        if (generation !== updateGeneration) continue;
        options.error?.(reason);
        markReady();
        return;
      }
      if (disposed) return;
      if (generation !== updateGeneration) continue;
      options.receive(value);
      markReady();
      return;
    }
  }
  void initialize();
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
  };
}
