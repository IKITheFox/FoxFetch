import type { MergeFailureDetail } from '../merge';
import { bilibiliIdentityMatchesJob, isBilibiliMergeJob } from './bilibili-source-binding';
import { mergeJobAcceptsWork } from './cancellation';
import { transitionMergeJob } from './state-machine';
import type { MergeJob } from './types';

/** Admit only the pre-publication 403 of an explicitly repeated separate save.
 * This is routing, not authorization: the background still revalidates the
 * current document, exact sources and digest before reading page bytes. */
export function prepareRepeatedSeparatePageRecovery(
  job: MergeJob,
  failure: MergeFailureDetail,
): MergeJob | undefined {
  if (
    job.repeatAction !== 'separate' ||
    job.state !== 'fetching' ||
    !mergeJobAcceptsWork(job) ||
    job.pageAssistedAttempted ||
    job.sourceRecoveryRequired === 'unverified' ||
    job.publicationPending ||
    job.publicationCommitted ||
    job.publicationAttempts?.length ||
    job.publicationDownloads?.length ||
    failure.httpStatus !== 403 ||
    !['NETWORK_FAILED', 'SOURCE_UNREADABLE'].includes(failure.code) ||
    !isBilibiliMergeJob(job) ||
    !bilibiliIdentityMatchesJob(job)
  )
    return undefined;

  // Reuse legal transitions without publishing an intermediate failed state.
  // No new stored intent/version is introduced; repeatAction already records
  // the user's explicit choice, and pageAssistedAttempted remains one-shot.
  return transitionMergeJob(transitionMergeJob(job, 'failed', { failure }), 'resolving');
}
