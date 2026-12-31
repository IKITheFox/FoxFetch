import { mergeError } from './errors';
import type { MergeDiagnosticStage, MergeFailureReason } from './types';

export const MERGE_RUNTIME_LIMITS = {
  headersMs: 20_000,
  bodyIdleMs: 30_000,
  parserIdleMs: 30_000,
  workerAckMs: 3_000,
  heartbeatMs: 2_000,
  heartbeatIdleMs: 10_000,
  cancelGraceMs: 2_000,
} as const;

export function mergeAbortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException('Aborted', 'AbortError');
}

export function checkMergeAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw mergeAbortReason(signal);
}

/** The operation must also release its own I/O through onStop; a race alone is not cancellation. */
export async function withMergeDeadline<T>(
  operation: Promise<T>,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    reason?: MergeFailureReason;
    stage?: MergeDiagnosticStage;
    onStop?: (reason: unknown) => void;
    /** Same-realm performance.now() timestamp of the last actual byte progress. */
    getLastAdvance?: () => number;
  } = {},
): Promise<T> {
  // Keep registration, progress and cleanup tied to the same invocation.
  const { signal, timeoutMs, reason: failureReason, stage, onStop, getLastAdvance } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let stopped = false;
      let lastAdvance = performance.now();
      const budget = timeoutMs ?? MERGE_RUNTIME_LIMITS.parserIdleMs;
      const stop = (reason: unknown) => {
        if (stopped) return;
        stopped = true;
        try {
          // A void callback may still be implemented with an async function.
          // Observe its rejection without delaying the primary failure.
          const cleanup = onStop?.(reason);
          if (cleanup !== undefined) void Promise.resolve(cleanup).catch(() => undefined);
        } catch {
          // Cleanup failure must not escape a timer/abort callback or replace
          // the primary cancellation/deadline reason.
        }
        reject(reason);
      };
      const checkIdle = () => {
        const now = performance.now();
        let remaining = budget - (now - lastAdvance);
        if (remaining > 0) return remaining;

        let progress: number | undefined;
        try {
          progress = getLastAdvance?.();
        } catch (error) {
          stop(error);
          return 0;
        }
        // Ignore non-finite, stale and future markers. They must not invent
        // progress or extend a deadline forever; wall-clock epochs are invalid.
        if (
          progress !== undefined &&
          Number.isFinite(progress) &&
          progress > lastAdvance &&
          progress <= now
        ) {
          lastAdvance = progress;
          remaining = budget - (now - lastAdvance);
          if (remaining > 0) return remaining;
        }
        stop(
          mergeError(
            failureReason === 'NETWORK_TIMEOUT' || failureReason === 'BODY_STALLED'
              ? 'NETWORK_FAILED'
              : 'INTERNAL_ERROR',
            '当前阶段长时间没有有效进展，已停止本次操作。',
            {
              reason: failureReason ?? 'PARSER_TIMEOUT',
              stage: stage ?? 'media-metadata',
              retryable: true,
            },
          ),
        );
        return 0;
      };
      // Always observe the operation, even when already cancelled. Settling
      // ownership synchronously prevents an already-resolved operation from
      // winning over an earlier abort, or a late result changing the outcome.
      operation.then(
        (value) => {
          // Promise reactions can run before an overdue timer callback.
          if (!stopped && checkIdle() > 0) {
            stopped = true;
            resolve(value);
          }
        },
        (error: unknown) => {
          if (!stopped) {
            stopped = true;
            reject(error);
          }
        },
      );
      abort = () => stop(mergeAbortReason(signal));
      if (signal?.aborted) {
        abort();
        return;
      }
      signal?.addEventListener('abort', abort, { once: true });
      if (!Number.isFinite(budget) || budget < 0 || budget > 0x7fffffff) {
        stop(new RangeError('Merge deadline must fit a finite non-negative timer budget.'));
        return;
      }
      const checkTimer = () => {
        if (stopped) return;
        const remaining = checkIdle();
        if (remaining > 0) timer = setTimeout(checkTimer, remaining);
      };
      timer = setTimeout(checkTimer, budget);
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (abort) signal?.removeEventListener('abort', abort);
  }
}

/** Every actual body read has an idle budget; long continuously progressing files have no total timeout. */
export function createTimedMergeFetch(
  baseFetch: typeof fetch = fetch,
  callerSignal?: AbortSignal,
  onBytes?: (bytes: number) => void,
): typeof fetch {
  return async (input, init) => {
    const controller = new AbortController();
    // An explicitly supplied null clears the Request signal, while undefined
    // inherits it. The wrapper must not silently replace Request cancellation.
    const requestSignal =
      init?.signal === undefined
        ? input instanceof Request
          ? input.signal
          : undefined
        : init.signal;
    const signals = [
      ...new Set([callerSignal, requestSignal].filter((signal): signal is AbortSignal => !!signal)),
    ];
    const abort = () => controller.abort(signals.find((signal) => signal.aborted)?.reason);
    const release = () => {
      for (const signal of signals) signal.removeEventListener('abort', abort);
    };
    for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
    if (signals.some((signal) => signal.aborted)) abort();
    const stop = (reason: unknown) => controller.abort(reason);
    let received: Response | undefined;
    let discarded = false;
    const discard = (reason: unknown) => {
      if (!received || discarded) return;
      discarded = true;
      // A custom transport may ignore abort and resolve after the deadline.
      // Until handoff, this wrapper owns that response, but not a foreign lock.
      if (received.body && !received.body.locked) {
        void received.body.cancel(reason).catch(() => undefined);
      }
    };
    let response: Response;
    try {
      checkMergeAborted(controller.signal);
      const pending = baseFetch(input, { ...init, signal: controller.signal }).then((value) => {
        received = value;
        if (controller.signal.aborted) {
          const reason = mergeAbortReason(controller.signal);
          discard(reason);
          throw reason;
        }
        return value;
      });
      response = await withMergeDeadline(pending, {
        signal: controller.signal,
        timeoutMs: MERGE_RUNTIME_LIMITS.headersMs,
        reason: 'NETWORK_TIMEOUT',
        stage: 'source-headers',
        onStop: stop,
      });
      checkMergeAborted(controller.signal);
    } catch (error) {
      discard(error);
      release();
      throw error;
    }
    if (!response.body) {
      release();
      return response;
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      checkMergeAborted(controller.signal);
      reader = response.body.getReader();
    } catch (error) {
      release();
      stop(error);
      // A locked body belongs to another reader; never release that ownership.
      if (!response.body.locked) void response.body.cancel(error).catch(() => undefined);
      throw error;
    }
    let terminal = false;
    // Keep this counter across pulls. Even nonempty reads can form an
    // uninterrupted microtask chain when the response is already buffered.
    // Charge sub-4 KiB fragments four units. A full burst is 256 tiny
    // reads or 1024 larger reads. Empty-only sources still yield at 64.
    let burstUnits = 0;
    const yieldToCancellation = () =>
      new Promise<void>((resolve) => {
        const resume = () => {
          clearTimeout(timer);
          controller.signal.removeEventListener('abort', resume);
          resolve();
        };
        const timer = setTimeout(resume, 0);
        controller.signal.addEventListener('abort', resume, { once: true });
        if (controller.signal.aborted) resume();
      });
    let bodyTarget: ReadableStreamDefaultController<Uint8Array>;
    const finish = (reason?: unknown, failed = false, consumerCancelled = false) => {
      if (terminal) return;
      terminal = true;
      release();
      controller.signal.removeEventListener('abort', onAbort);
      if (failed) {
        stop(reason);
        // Native cancellation settles pending reads immediately, but the
        // underlying source's cancel promise may never finish. Do not await it.
        void reader.cancel(reason).catch(() => undefined);
      }
      reader.releaseLock();
      if (consumerCancelled) return;
      if (failed) bodyTarget.error(reason);
      else bodyTarget.close();
    };
    const onAbort = () => finish(mergeAbortReason(controller.signal), true);
    const body = new ReadableStream<Uint8Array>({
      start(target) {
        bodyTarget = target;
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      },
      async pull(target) {
        if (terminal) return;
        try {
          const result = await withMergeDeadline(
            (async () => {
              let emptyChunks = 0;
              while (true) {
                checkMergeAborted(controller.signal);
                if (burstUnits >= 1024 || emptyChunks >= 64) {
                  await yieldToCancellation();
                  burstUnits = emptyChunks = 0;
                  checkMergeAborted(controller.signal);
                }
                const chunk = await reader.read();
                checkMergeAborted(controller.signal);
                if (chunk.done) return chunk;
                burstUnits += chunk.value.byteLength < 4096 ? 4 : 1;
                if (chunk.value.byteLength > 0) return chunk;
                emptyChunks++;
              }
            })(),
            {
              signal: controller.signal,
              timeoutMs: MERGE_RUNTIME_LIMITS.bodyIdleMs,
              reason: 'BODY_STALLED',
              stage: 'source-body',
              onStop: stop,
            },
          );
          if (terminal) return;
          if (result.done) {
            finish();
          } else {
            onBytes?.(result.value.byteLength);
            // Progress observers may synchronously cancel this very request.
            if (!terminal) target.enqueue(result.value);
          }
        } catch (error) {
          finish(error, true);
        }
      },
      cancel(reason) {
        finish(reason, true, true);
      },
    });
    try {
      const wrapped = new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      Object.defineProperties(wrapped, {
        url: { value: response.url },
        redirected: { value: response.redirected },
        type: { value: response.type },
      });
      return wrapped;
    } catch (error) {
      finish(error, true);
      throw error;
    }
  };
}
