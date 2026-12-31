import type {
  CompletedRemux,
  MergeCapability,
  MergeFailureDetail,
  RemuxProgress,
  SeparateTrackMergeRequest,
} from '../merge';
import type { CompletedStandardSeparateExport, StandardSeparateOutputKind } from '../exports';

export type CustomDirectoryOutputKind = 'merge' | StandardSeparateOutputKind;

export type CustomDirectorySaveOutcome =
  | {
      status: 'completed';
      kind: CustomDirectoryOutputKind;
      fileName: string;
      sizeBytes: number;
    }
  | {
      status: 'failed';
      kind: CustomDirectoryOutputKind;
      failure: MergeFailureDetail;
    };

export interface MergeCustomSaveAcknowledgement {
  version: 2;
  jobId: string;
  requestId: string;
  receiptId: string;
  settled: true;
}

export interface MergeOutputReadyAcknowledgement {
  type: 'MERGE_OUTPUT_READY';
  jobId: string;
  blobUrl: string;
}

/** Receipt of an output notification, independent of actual filesystem completion. */
export function isExactMergeOutputReadyAcknowledgement(
  value: unknown,
  expected: Pick<MergeOutputReadyAcknowledgement, 'jobId' | 'blobUrl'>,
): boolean {
  if (!value || typeof value !== 'object') return false;
  const response = value as { ok?: unknown; data?: unknown };
  if (response.ok !== true || !response.data || typeof response.data !== 'object') return false;
  const data = response.data as Partial<MergeOutputReadyAcknowledgement>;
  return (
    Object.keys(data).length === 3 &&
    data.type === 'MERGE_OUTPUT_READY' &&
    data.jobId === expected.jobId &&
    data.blobUrl === expected.blobUrl
  );
}

/** Only this receipt's durable acknowledgement transfers its outcome ownership. */
export function isExactCustomSaveAcknowledgement(
  value: unknown,
  expected: Pick<MergeCustomSaveAcknowledgement, 'jobId' | 'requestId' | 'receiptId'>,
): boolean {
  if (!value || typeof value !== 'object') return false;
  const response = value as { ok?: unknown; data?: unknown };
  if (response.ok !== true || !response.data || typeof response.data !== 'object') return false;
  const data = response.data as Partial<MergeCustomSaveAcknowledgement>;
  return (
    Object.keys(data).length === 5 &&
    data.version === 2 &&
    data.jobId === expected.jobId &&
    data.requestId === expected.requestId &&
    data.receiptId === expected.receiptId &&
    data.settled === true
  );
}

export const MERGE_OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';

export function isMergeProgressOperationId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(value)
  );
}

interface OffscreenEnvelope {
  channel: 'foxfetch-merge-offscreen-v1';
  jobId: string;
}

export type MergeOffscreenCommand =
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'PREFLIGHT';
      request: SeparateTrackMergeRequest;
      progressOperationId?: string | undefined;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'START';
      request: SeparateTrackMergeRequest;
      progressOperationId?: string | undefined;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'START_SEPARATE';
      request: SeparateTrackMergeRequest;
      progressOperationId?: string | undefined;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'SAVE_CUSTOM';
      progressOperationId?: string | undefined;
      version?: 2;
      requestId?: string;
      receiptId?: string;
      handleId: string;
      fileNames: Partial<Record<CustomDirectoryOutputKind, string>>;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'PAGE_STAGE_BEGIN';
      stageId: string;
      request: SeparateTrackMergeRequest;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'PAGE_STAGE_CHUNK';
      stageId: string;
      track: 'video' | 'audio';
      offset: number;
      totalBytes: number;
      byteLength: number;
      bytesBase64: string;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'PAGE_STAGE_COMMIT';
      stageId: string;
    })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'PAGE_STAGE_ABORT';
      stageId: string;
    })
  | (OffscreenEnvelope & { target: 'offscreen'; type: 'STATUS' })
  | (OffscreenEnvelope & { target: 'offscreen'; type: 'CANCEL' })
  | (OffscreenEnvelope & {
      target: 'offscreen';
      type: 'CLEANUP';
      progressOperationId?: string | null;
      requestId?: string;
      receiptId?: string;
    });

export type MergeOffscreenCancelResponse =
  | { ok: true; settled: true; forced: boolean }
  | { ok: false; settled: false; error: 'STOP_TIMEOUT' | 'CLEANUP_FAILED' };

export type MergeOffscreenStatusResponse =
  | { ok: true; state: 'idle' | 'queued' | 'preflighting' | 'running' | 'staging' }
  | { ok: true; state: 'completed'; result: CompletedRemux; blobUrl: string; progressOperationId?: string | undefined }
  | {
      ok: true;
      state: 'separate-completed';
      result: CompletedStandardSeparateExport;
      blobUrls: Partial<Record<StandardSeparateOutputKind, string>>;
      progressOperationId?: string | undefined;
    };

type CompletedMergeOutput = OffscreenEnvelope & {
  target: 'background';
  result: CompletedRemux;
  blobUrl: string;
  progressOperationId?: string | undefined;
};

export type MergeOffscreenEvent =
  | (OffscreenEnvelope & {
      target: 'background';
      type: 'CAPABILITY';
      capability: MergeCapability;
      progressOperationId?: string | undefined;
    })
  | (OffscreenEnvelope & {
      target: 'background';
      type: 'PROGRESS';
      progress: RemuxProgress;
      progressOperationId?: string | undefined;
    })
  | (CompletedMergeOutput & { type: 'COMPLETED' })
  // A distinct operation ensures legacy receivers cannot dispatch a replay.
  | (CompletedMergeOutput & { type: 'MERGE_OUTPUT_READY' })
  | (OffscreenEnvelope & {
      target: 'background';
      type: 'SEPARATE_COMPLETED';
      result: CompletedStandardSeparateExport;
      blobUrls: Partial<Record<StandardSeparateOutputKind, string>>;
      progressOperationId?: string | undefined;
    })
  | (OffscreenEnvelope & {
      target: 'background';
      type: 'CUSTOM_SAVED';
      version?: 2;
      requestId?: string;
      receiptId?: string;
      outcomes: CustomDirectorySaveOutcome[];
    })
  | (OffscreenEnvelope & {
      target: 'background';
      type: 'FAILED';
      failure: MergeFailureDetail;
      progressOperationId?: string | undefined;
    });

export function isMergeOffscreenCommand(value: unknown): value is MergeOffscreenCommand {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<MergeOffscreenCommand>;
  return (
    message.channel === 'foxfetch-merge-offscreen-v1' &&
    message.target === 'offscreen' &&
    typeof message.jobId === 'string' &&
    (message.type === 'PREFLIGHT' ||
      message.type === 'START' ||
      message.type === 'START_SEPARATE' ||
      message.type === 'SAVE_CUSTOM' ||
      message.type === 'PAGE_STAGE_BEGIN' ||
      message.type === 'PAGE_STAGE_CHUNK' ||
      message.type === 'PAGE_STAGE_COMMIT' ||
      message.type === 'PAGE_STAGE_ABORT' ||
      message.type === 'STATUS' ||
      message.type === 'CANCEL' ||
      message.type === 'CLEANUP') &&
    (!(message.type === 'PREFLIGHT' || message.type === 'START' || message.type === 'START_SEPARATE' || message.type === 'SAVE_CUSTOM') ||
      message.progressOperationId === undefined ||
      isMergeProgressOperationId(message.progressOperationId)) &&
    (message.type !== 'CLEANUP' || message.progressOperationId == null ||
      isMergeProgressOperationId(message.progressOperationId)) &&
    (message.type !== 'PAGE_STAGE_BEGIN' ||
      (typeof message.stageId === 'string' &&
        /^[0-9a-z-]{20,128}$/iu.test(message.stageId) &&
        message.request != null &&
        typeof message.request === 'object')) &&
    (message.type !== 'PAGE_STAGE_CHUNK' ||
      (typeof message.stageId === 'string' &&
        /^[0-9a-z-]{20,128}$/iu.test(message.stageId) &&
        (message.track === 'video' || message.track === 'audio') &&
        Number.isSafeInteger(message.offset) &&
        Number(message.offset) >= 0 &&
        Number.isSafeInteger(message.totalBytes) &&
        Number(message.totalBytes) > 0 &&
        Number.isSafeInteger(message.byteLength) &&
        Number(message.byteLength) > 0 &&
        Number(message.byteLength) <= 1 * 1024 * 1024 &&
        typeof message.bytesBase64 === 'string' &&
        message.bytesBase64.length > 0 &&
        message.bytesBase64.length <= 1_398_104)) &&
    ((message.type !== 'PAGE_STAGE_COMMIT' && message.type !== 'PAGE_STAGE_ABORT') ||
      (typeof message.stageId === 'string' && /^[0-9a-z-]{20,128}$/iu.test(message.stageId)))
  );
}

export function isMergeOffscreenEvent(value: unknown): value is MergeOffscreenEvent {
  if (!value || typeof value !== 'object') return false;
  const message = value as Partial<MergeOffscreenEvent>;
  return (
    message.channel === 'foxfetch-merge-offscreen-v1' &&
    message.target === 'background' &&
    typeof message.jobId === 'string' &&
    (!(message.type === 'COMPLETED' || message.type === 'MERGE_OUTPUT_READY' || message.type === 'SEPARATE_COMPLETED') ||
      message.progressOperationId === undefined || isMergeProgressOperationId(message.progressOperationId)) &&
    ((message.type === 'CAPABILITY' &&
        (message.progressOperationId === undefined ||
          isMergeProgressOperationId(message.progressOperationId))) ||
      (message.type === 'PROGRESS' &&
        (message.progressOperationId === undefined ||
          isMergeProgressOperationId(message.progressOperationId))) ||
      message.type === 'COMPLETED' ||
      (message.type === 'MERGE_OUTPUT_READY' &&
        typeof message.blobUrl === 'string' &&
        message.blobUrl.startsWith('blob:') &&
        message.result?.status === 'completed' &&
        message.result.verification?.valid === true &&
        Number.isSafeInteger(message.result.verification.sizeBytes) &&
        message.result.verification.sizeBytes > 0) ||
      message.type === 'SEPARATE_COMPLETED' ||
      message.type === 'CUSTOM_SAVED' ||
      (message.type === 'FAILED' &&
        (message.progressOperationId === undefined ||
          isMergeProgressOperationId(message.progressOperationId))))
  );
}

interface MergeOffscreenMessageSender {
  id?: string;
  tab?: unknown;
  url?: string;
  origin?: string;
}

/** Reject commands relayed directly by a page/content script. */
export function isTrustedMergeOffscreenSender(
  sender: MergeOffscreenMessageSender,
  extensionId: string,
  extensionRoot: string,
): boolean {
  if (sender.id !== extensionId || sender.tab != null) return false;
  const rootUrl = new URL(extensionRoot);
  const extensionOrigin = `${rootUrl.protocol}//${rootUrl.host}`;
  return sender.url?.startsWith(extensionRoot) === true || sender.origin === extensionOrigin;
}
