import type { MergeJob } from './types';
import { isMergeJobState, touchMergeJob, transitionMergeJob } from './state-machine';
import type { MergeJobStore } from './store';

/** A dispatch/queued ACK is not evidence that media work and cleanup stopped. */
export function requireSettledMergeCancellation(response: unknown): void {
  const result = response as { ok?: unknown; settled?: unknown; error?: unknown } | null;
  if (result?.ok === true && result.settled === true) return;
  throw new Error(result?.error === 'CLEANUP_FAILED' ? 'CLEANUP_FAILED' : 'STOP_TIMEOUT');
}

export class MergeJobCancelledError extends Error {
  constructor() {
    super('当前常规下载任务已停止或正在停止。');
    this.name = 'AbortError';
  }
}

export function isMergeJobStopping(job: MergeJob): boolean {
  return (
    job.cancellationRequestedAt != null && job.state !== 'completed' && job.state !== 'cancelled'
  );
}

export function mergeJobAcceptsWork(job: MergeJob): boolean {
  return (
    job.storageRecoveryRequired !== true &&
    isMergeJobState(job.state) &&
    job.cancellationRequestedAt == null &&
    !['completed', 'cancelled', 'blocked_drm'].includes(job.state)
  );
}

export function requestMergeJobCancellation(job: MergeJob, now = Date.now()): MergeJob {
  if (job.state === 'completed' || job.state === 'cancelled') return job;
  const requested = touchMergeJob(
    {
      ...job,
      cancellationRequestedAt: job.cancellationRequestedAt ?? now,
    },
    now,
  );
  delete requested.cancellationFailure;
  return requested;
}

export function settleMergeJobCancellation(job: MergeJob): MergeJob {
  if (job.state === 'completed' || job.state === 'cancelled') return job;
  const cancelled = transitionMergeJob(job, 'cancelled', {
    progress: { ...job.progress, message: '常规下载任务已停止。' },
  });
  delete cancelled.failure;
  delete cancelled.cancellationFailure;
  cancelled.publicationPending = false;
  return cancelled;
}

/** A late save cannot erase a cancellation fence or resurrect a committed task. */
export function assertMergeJobWriteAllowed(
  previous: MergeJob | undefined,
  incoming: MergeJob,
): void {
  if (!previous) return;
  if (previous.state === 'completed' && incoming.state !== 'completed')
    throw new MergeJobCancelledError();
  if (
    previous.state === 'blocked_drm' &&
    incoming.state !== 'blocked_drm' &&
    incoming.state !== 'cancelled'
  ) {
    throw new MergeJobCancelledError();
  }
  if (
    previous.state === 'cancelled' &&
    incoming.state !== 'cancelled' &&
    !(incoming.state === 'completed' && incoming.publicationCommitted === true)
  ) {
    throw new MergeJobCancelledError();
  }
  if (
    previous.cancellationRequestedAt != null &&
    incoming.cancellationRequestedAt !== previous.cancellationRequestedAt &&
    !(incoming.state === 'completed' && incoming.publicationCommitted === true)
  ) {
    throw new MergeJobCancelledError();
  }
}

export interface MergeCancellationLifecycle {
  store: Pick<MergeJobStore, 'get' | 'save'>;
  /** Must resolve after actual work cessation/cleanup, never on a queued ACK. */
  stop(job: MergeJob): Promise<void>;
  release(job: MergeJob): Promise<MergeJob>;
  publish(job: MergeJob): Promise<unknown>;
}

/** Persist the fence first; only a verified publication may beat cancellation. */
export async function cancelMergeJobWithLifecycle(
  initial: MergeJob,
  lifecycle: MergeCancellationLifecycle,
): Promise<MergeJob> {
  let current = (await lifecycle.store.get(initial.id)) ?? initial;
  if (current.state === 'completed' || current.state === 'cancelled') return current;
  current = requestMergeJobCancellation(current);
  await lifecycle.store.save(current);
  // Dispatch physical cessation immediately after the durable fence. UI delivery
  // is not a prerequisite for stopping network/worker activity. Observe rejection
  // immediately even if publication is slow; retain ordered UI publications below.
  const requested = current;
  const settlementOutcome = (async () => {
    let failure: { error: unknown; message: string } | undefined;
    let publishFinal = false;
    let releasing = false;
    try {
      await lifecycle.stop(requested);
      current = (await lifecycle.store.get(current.id)) ?? current;
      if (current.state !== 'completed') {
        releasing = true;
        current = await lifecycle.release(current);
        releasing = false;
        current = settleMergeJobCancellation(current);
        await lifecycle.store.save(current);
        publishFinal = true;
      }
    } catch (error) {
      current = (await lifecycle.store.get(current.id)) ?? current;
      if (current.state === 'completed') return { current, publishFinal: false };
      current = touchMergeJob({
        ...current,
        cancellationFailure:
          releasing || (error instanceof Error && error.message === 'CLEANUP_FAILED')
            ? 'CLEANUP_FAILED'
            : 'STOP_TIMEOUT',
      });
      await lifecycle.store.save(current);
      publishFinal = true;
      failure = {
        error,
        message: current.cancellationFailure === 'CLEANUP_FAILED'
          ? '任务已停止，临时资源清理失败，请重试返回。'
          : '尚未确认任务停止，请重试返回。',
      };
    }
    return { current, publishFinal, failure };
  })().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  // A UI/capability publication failure must not prevent the persisted stop
  // request from reaching the actual worker. Keep that failure observable after
  // cessation and cleanup rather than treating it as a stop failure.
  let publicationFailure: { error: unknown } | undefined;
  try {
    await lifecycle.publish(requested);
  } catch (error) {
    publicationFailure = { error };
  }
  const settled = await settlementOutcome;
  if (!settled.ok) throw settled.error;
  const { publishFinal, failure } = settled.value;
  current = settled.value.current;
  if (failure) {
    const { error, message } = failure;
    const failures: unknown[] = [error];
    if (publicationFailure) failures.push(publicationFailure.error);
    try {
      await lifecycle.publish(current);
    } catch (notificationError) {
      failures.push(notificationError);
    }
    // A secondary notification failure must not replace the actual reason
    // cancellation could not settle. Keep all failures for diagnostics while
    // the public message and cause describe the retryable stop/cleanup failure.
    if (failures.length > 1) throw new AggregateError(failures, message, { cause: error });
    throw new Error(message, { cause: error });
  }
  // Terminal notification is outside the stop/cleanup catch: the saved task
  // must stay cancelled if the renderer or publication cleanup rejects.
  if (publishFinal) {
    try {
      await lifecycle.publish(current);
    } catch (error) {
      if (publicationFailure) {
        throw new AggregateError(
          [publicationFailure.error, error],
          '任务已停止，但界面状态通知失败，请刷新查看。',
          { cause: error },
        );
      }
      throw error;
    }
  }
  if (publicationFailure) throw publicationFailure.error;
  return current;
}
