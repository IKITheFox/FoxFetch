import type { MergeJobSeed } from '../../shared/types';
import type { MergeJobRevision } from '../../shared/merge-job-revision';
import type { MergeContainerPreference, MergeFailureDetail, MergePlan, RemuxPhase } from '../merge';

export type MergeJobState =
  | 'queued'
  | 'resolving'
  | 'permission_required'
  | 'ready'
  | 'fetching'
  | 'muxing'
  | 'saving'
  | 'verifying'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'blocked_drm';

/** A browser download accepted after local verification but not yet reconciled
 * with the durable job/history record. Kept on the job (local storage) so a
 * transient session/history write failure cannot turn a committed file into a
 * startup failure. At most one merge or two separate outputs are retained. */
export interface MergePublicationDownload {
  downloadId: number;
  kind: 'merge' | 'video' | 'audio';
  outputSizeBytes: number;
  recordId: string;
  progressOperationId?: string;
}

/** Prepared publication ownership written before calling chrome.downloads.
 * A prepared record without a browser ID is never guessed/replayed after a
 * worker stop; it is surfaced for user verification instead. */
export interface MergePublicationAttempt {
  attemptId: string;
  kind: 'merge' | 'video' | 'audio';
  outputSizeBytes: number;
  recordId: string;
  progressOperationId?: string;
  state: 'prepared' | 'accepted';
  downloadId?: number;
}

export interface MergeJobProgress {
  phase: RemuxPhase | 'idle';
  ratio: number | null;
  readBytes: number;
  totalBytes: number | null;
  message: string;
  /** Explicit worker stage, separately presented from the task lifecycle. */
  stage?: string;
  lastProgressAt?: number;
  network?: import('../merge/types').MergeNetworkDiagnostic;
}

export interface MergeJob extends MergeJobSeed {
  /** Frozen at execution start; later preference changes only affect new jobs. */
  savePathPolicy?: import('./path-policy').MergeDownloadPathPolicy;
  /** An explicit repeat click, never set by opening the download panel. */
  repeatAction?: 'merge' | 'separate';
  repeatedByJobId?: string;
  schemaVersion: 1 | 2;
  /** Stable public presentation key; unrelated to the private job identifier. */
  viewKey?: string;
  /** Monotonic mutation revision, including mutations within one clock tick. */
  revision?: MergeJobRevision;
  /** The offscreen operation allowed to update progress, including after worker restart. */
  progressOperationId?: string;
  /** Source halves could not be proven to belong together; require a fresh user selection. */
  sourceRecoveryRequired?: 'unverified';
  /** Read-only projection of an unverifiable stored lifecycle. Never persist
   * this view over the original record or use it as authority to resume work. */
  storageRecoveryRequired?: true;
  /** Local verification finished; browser/custom-directory publication is pending. */
  publicationPending?: boolean;
  /** Persistent cancellation fence. It must survive late callbacks and worker restarts. */
  cancellationRequestedAt?: number;
  cancellationFailure?: 'STOP_TIMEOUT' | 'CLEANUP_FAILED';
  /** Set only after an actual browser/custom-directory commit, not mux completion. */
  publicationCommitted?: boolean;
  /** Fallback ownership journal for browser downloads accepted before metadata
   * persistence settled. It is intentionally small and contains no media body. */
  publicationDownloads?: MergePublicationDownload[];
  /** Prepared before native publication so a storage failure cannot admit an
   * untracked browser side effect. */
  publicationAttempts?: MergePublicationAttempt[];
  state: MergeJobState;
  preferredContainer: MergeContainerPreference;
  fileName: string;
  progress: MergeJobProgress;
  plan?: MergePlan;
  /** Set only by the background after matching a partial pair to a save receipt. */
  failure?: MergeFailureDetail & { savedSeparateTrack?: 'video' | 'audio' };
  outputSizeBytes?: number;
  resumeState?: 'fetching' | 'muxing';
  /** Session DNR rule ids; retained only so a reloaded job page can clean stale rules. */
  requestRuleIds?: import('../../shared/request-rule-lease').RequestRuleReference[];
  /** Persisted fail-closed guard: one job may enter page-assisted staging at most once. */
  pageAssistedAttempted?: boolean;
  updatedAt: number;
}

export type MergeJobPatch = Partial<
  Pick<
    MergeJob,
    | 'preferredContainer'
    | 'fileName'
    | 'progress'
    | 'progressOperationId'
    | 'plan'
    | 'failure'
    | 'outputSizeBytes'
    | 'resumeState'
    | 'requestRuleIds'
    | 'pageAssistedAttempted'
    | 'title'
    | 'publicationDownloads'
    | 'publicationAttempts'
  >
>;
