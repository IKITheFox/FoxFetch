import { installMseCaptureMainWorld, type MseCaptureHookInstallResult } from './mse-capture-main';

export interface MseHookBootstrapOptions {
  install?: () => MseCaptureHookInstallResult;
  retryWindowMs?: number;
  retryDelaysMs?: readonly number[];
}

const DEFAULT_RETRY_DELAYS_MS = [0, 10, 25, 50, 100, 200, 500] as const;

/**
 * Chromium can expose the MSE constructors a few tasks after document_start.
 * Retry quickly enough to beat player initialization, then stop after a small
 * bounded window so unsupported pages do not retain timers or listeners.
 */
export function bootstrapMseCaptureMainWorld(
  options: MseHookBootstrapOptions = {},
): MseCaptureHookInstallResult {
  const install = options.install ?? installMseCaptureMainWorld;
  const retryWindowMs = Math.max(0, options.retryWindowMs ?? 5_000);
  const retryDelaysMs =
    options.retryDelaysMs && options.retryDelaysMs.length > 0
      ? options.retryDelaysMs
      : DEFAULT_RETRY_DELAYS_MS;
  const initial = install();
  if (initial.health !== 'unsupported' || !Number.isFinite(retryWindowMs) || retryWindowMs === 0)
    return initial;

  const startedAt = Date.now();
  const startedMono = performance.now();
  // A backwards wall-clock adjustment must not extend the retry window.
  // Keep wall time as well so sleep can expire a suspended document's timer.
  const remainingMs = () =>
    retryWindowMs - Math.max(Date.now() - startedAt, performance.now() - startedMono);
  let settled = false;
  let installing = false;
  let retryIndex = 0;
  let timerId: number | undefined;

  const cleanup = (): void => {
    if (settled) return;
    settled = true;
    if (timerId != null) window.clearTimeout(timerId);
    timerId = undefined;
    document.removeEventListener('DOMContentLoaded', attempt);
    window.removeEventListener('load', attempt);
  };

  const schedule = (): void => {
    const remaining = remainingMs();
    if (!Number.isFinite(remaining) || remaining <= 0) {
      cleanup();
      return;
    }
    const configuredDelay = retryDelaysMs[Math.min(retryIndex, retryDelaysMs.length - 1)]!;
    retryIndex += 1;
    timerId = window.setTimeout(attempt, Math.min(Math.max(0, configuredDelay), remaining));
  };

  function attempt(): void {
    if (settled || installing) return;
    installing = true;
    if (timerId != null) window.clearTimeout(timerId);
    timerId = undefined;
    try {
      const remaining = remainingMs();
      if (!Number.isFinite(remaining) || remaining <= 0 || install().health !== 'unsupported') {
        cleanup();
        return;
      }
      schedule();
    } catch {
      // This callback runs after the synchronous caller has returned. A
      // page-world getter/setup failure must not leave retry listeners alive
      // or escape as an uncaught page error. Keep the initial unsupported
      // result; an explicit later capture may try installation independently.
      cleanup();
    } finally {
      installing = false;
    }
  }

  document.addEventListener('DOMContentLoaded', attempt);
  window.addEventListener('load', attempt);
  queueMicrotask(attempt);
  return initial;
}
