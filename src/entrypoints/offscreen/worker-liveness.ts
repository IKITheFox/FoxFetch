import { MERGE_RUNTIME_LIMITS } from '../../modules/merge/runtime-control';

/** Heartbeats prove the worker event loop is alive, never that media bytes advanced. */
export function superviseMergeWorker(callbacks: {
  fail: (reason: 'WORKER_START_TIMEOUT' | 'WORKER_UNRESPONSIVE') => void;
  terminate: () => void;
}) {
  let closed = false;
  let wait: 'WORKER_START_TIMEOUT' | 'WORKER_UNRESPONSIVE' | 'cancel' = 'WORKER_START_TIMEOUT';
  let deadline = performance.now() + MERGE_RUNTIME_LIMITS.workerAckMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
  };
  const expireIfDue = () => {
    if (closed) return true;
    if (performance.now() < deadline) return false;
    close();
    if (wait === 'cancel') callbacks.terminate();
    else callbacks.fail(wait);
    return true;
  };
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      if (!expireIfDue()) arm();
    }, Math.max(0, Math.ceil(deadline - performance.now())));
  };
  arm();
  return {
    receive(renew = true) {
      // Worker events and timer callbacks use different task queues.
      if (expireIfDue()) return false;
      if (renew && wait !== 'cancel') {
        wait = 'WORKER_UNRESPONSIVE';
        deadline = performance.now() + MERGE_RUNTIME_LIMITS.heartbeatIdleMs;
        arm();
      }
      return true;
    },
    cancel() {
      if (closed || wait === 'cancel') return;
      wait = 'cancel';
      deadline = performance.now() + MERGE_RUNTIME_LIMITS.cancelGraceMs;
      arm();
    },
    close,
  };
}
