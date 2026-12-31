import type {
  CompletedRemux,
  FileSystemFileHandleLike,
  MergeCapability,
  MergeDiagnosticStage,
  MergeFailureDetail,
  RemuxProgress,
  SeparateTrackMergeRequest,
} from '../../modules/merge';
import type {
  CompletedStandardSeparateExport,
  StandardSeparateOutputKind,
  StandardSeparateOutputHandles,
} from '../../modules/exports';

export type JobWorkerRequest =
  | {
      type: 'PREFLIGHT';
      jobId: string;
      attemptId: string;
      request: SeparateTrackMergeRequest;
    }
  | {
      type: 'START';
      jobId: string;
      attemptId: string;
      request: SeparateTrackMergeRequest;
      handle: FileSystemFileHandleLike;
    }
  | {
      type: 'EXPORT_SEPARATE';
      jobId: string;
      attemptId: string;
      request: SeparateTrackMergeRequest;
      handles: StandardSeparateOutputHandles;
    }
  | { type: 'CANCEL'; jobId: string; attemptId: string };

export type WorkerStagingCleanup = 'done' | 'ownership-changed';

export type JobWorkerEvent =
  | { type: 'ACK' | 'HEARTBEAT'; jobId: string; attemptId: string }
  | { type: 'STALL'; jobId: string; attemptId: string; stage: MergeDiagnosticStage }
  | {
      type: 'CAPABILITY';
      jobId: string;
      attemptId: string;
      capability: MergeCapability;
      stagingCleanup?: WorkerStagingCleanup;
    }
  | { type: 'PROGRESS'; jobId: string; attemptId: string; progress: RemuxProgress }
  | {
      type: 'COMPLETED';
      jobId: string;
      attemptId: string;
      result: CompletedRemux;
      output: Blob;
      stagingCleanup?: WorkerStagingCleanup;
    }
  | {
      type: 'SEPARATE_COMPLETED';
      jobId: string;
      attemptId: string;
      result: CompletedStandardSeparateExport;
      outputs: Partial<Record<StandardSeparateOutputKind, Blob>>;
      stagingCleanup?: WorkerStagingCleanup;
    }
  | {
      type: 'FAILED';
      jobId: string;
      attemptId: string;
      failure: MergeFailureDetail;
      stagingCleanup?: WorkerStagingCleanup;
    };

export function isCurrentJobWorkerAttempt(
  event: Pick<JobWorkerEvent, 'jobId' | 'attemptId'>,
  expected: { jobId: string; attemptId: string },
): boolean {
  return event.jobId === expected.jobId && event.attemptId === expected.attemptId;
}
