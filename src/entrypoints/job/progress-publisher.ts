import type { RemuxProgress } from '../../modules/merge/types';

/** One attempt owns one pending snapshot and timer; control messages never enter this queue. */
export function createProgressPublisher(
  emit: (progress: RemuxProgress) => void,
  onError: (error: unknown) => void,
) {
  let pending: RemuxProgress | undefined;
  let last: RemuxProgress | undefined;
  let lastAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
  const flush = () => {
    clear();
    if (!pending) return;
    const value = pending;
    pending = undefined;
    try { emit(value); }
    catch (error) {
      closed = true;
      last = undefined;
      throw error;
    }
    last = value;
    lastAt = performance.now();
  };
  const close = (deliverLatest = true) => {
    if (closed) return;
    closed = true;
    clear();
    if (deliverLatest) flush();
    pending = undefined;
    last = undefined;
  };
  return {
    close,
    push(value: RemuxProgress) {
      if (closed) return;
      const boundary = !last || value.phase !== last.phase || value.stage !== last.stage ||
        value.message !== last.message || value.network?.readMode !== last.network?.readMode ||
        value.network?.fallback !== last.network?.fallback ||
        value.network?.responseStatus !== last.network?.responseStatus ||
        (value.ratio === 1 && last.ratio !== 1);
      if (boundary) flush();
      pending = { ...value, ...(value.network ? { network: { ...value.network } } : {}) };
      if (boundary || performance.now() - lastAt >= 100) { flush(); return; }
      if (timer === undefined) timer = setTimeout(() => {
        timer = undefined;
        if (closed) return;
        try { flush(); }
        catch (error) { close(false); onError(error); }
      }, Math.max(0, 100 - (performance.now() - lastAt)));
    },
  };
}
