import type { CompletedStandardSeparateOutput, StandardSeparateOutputKind } from '../exports';
import type {
  CapturedBlobRemuxResult,
  MergeContainerPreference,
  MergeFailureDetail,
  RemuxProgress,
} from '../merge';

export const MSE_CACHE_HOST_PROTOCOL_VERSION = 2 as const;
export const MSE_CACHE_HOST_REGISTER = 'FOXFETCH_REGISTER_MSE_CACHE_HOST' as const;
export const MSE_CACHE_HOST_CONNECT = 'foxfetch:mse-cache-host:connect' as const;
export const MSE_CACHE_HOST_AUTH_PORT_PREFIX = 'foxfetch:mse-cache-host:auth' as const;
export const MSE_CACHE_PUBLICATION_ADMISSION_MS = 120_000;

/** A timestamp comparable only between the live windows on this bridge. */
export function cachePublicationClock(clock: Pick<Performance, 'timeOrigin' | 'now'>): number {
  return clock.timeOrigin + clock.now();
}

export interface MseCacheHostRegistrationMessage {
  type: typeof MSE_CACHE_HOST_REGISTER;
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  nonce: string;
}

export interface MseCacheHostRegistrationResponse {
  ok: true;
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  nonce: string;
}

export interface MseCacheHostConnectMessage {
  type: typeof MSE_CACHE_HOST_CONNECT;
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  nonce: string;
}

interface MseCacheHostRequestBase {
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  requestId: string;
}

export interface MseCacheHostTrackPart {
  trackId: string;
  mime: string;
  maxBytes: number;
  firstSequence: number;
}

export type MseCacheHostRequest =
  | (MseCacheHostRequestBase & {
      operation: 'append';
      sessionId: string;
      trackId: string;
      bytes: ArrayBuffer;
    })
  | (MseCacheHostRequestBase & {
      operation: 'get-blob';
      sessionId: string;
      trackId: string;
      mime: string;
      maxBytes?: number;
    })
  | (MseCacheHostRequestBase & {
      operation: 'release-blob';
      sessionId: string;
      snapshotId: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'clear-session';
      sessionId: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'cleanup-cache';
      sessionId: string;
      outputId?: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'download-track';
      sessionId: string;
      trackId: string;
      mime: string;
      maxBytes?: number;
      filename: string;
      publishBeforeMs?: number;
    })
  | (MseCacheHostRequestBase & {
      operation: 'export-standard-track';
      sessionId: string;
      parts: MseCacheHostTrackPart[];
      outputId: string;
      kind: StandardSeparateOutputKind;
      /** Audio only. The Worker must prove the original video/audio pair before trimming. */
      appendWindowEndUs?: number;
      videoParts?: MseCacheHostTrackPart[];
    })
  | (MseCacheHostRequestBase & {
      operation: 'export-merged-tracks';
      sessionId: string;
      outputId: string;
      videoParts: MseCacheHostTrackPart[];
      audioParts: MseCacheHostTrackPart[];
      mediaGroupId: string;
      preferredContainer: MergeContainerPreference;
      appendWindowEndUs?: number;
    })
  | (MseCacheHostRequestBase & {
      operation: 'create-output';
      sessionId: string;
      outputId: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'write-output';
      sessionId: string;
      outputId: string;
      position: number;
      bytes: ArrayBuffer;
    })
  | (MseCacheHostRequestBase & {
      operation: 'close-output';
      sessionId: string;
      outputId: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'get-output';
      sessionId: string;
      outputId: string;
      mime: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'delete-output';
      sessionId: string;
      outputId: string;
    })
  | (MseCacheHostRequestBase & {
      operation: 'download-output';
      sessionId: string;
      outputId: string;
      mime: string;
      filename: string;
      pageUrl?: string;
      saveAs?: boolean;
      confirmCompletion?: true;
      standardOutput?: CompletedStandardSeparateOutput;
      publishBeforeMs?: number;
    })
  | (MseCacheHostRequestBase & {
      operation: 'dispose';
    });

export interface MseCacheHostSuccessResponse {
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  requestId: string;
  ok: true;
  persistedBytes?: number;
  availableBytes?: number;
  sizeBytes?: number;
  blob?: Blob;
  snapshotId?: string;
  downloadId?: number;
  completedBytes?: number;
  customSaved?: true;
  standardOutput?: CompletedStandardSeparateOutput;
  mergedOutput?: CapturedBlobRemuxResult;
  /** Emitted by the Worker only after the windowed output has been verified. */
  appendWindowEndUs?: number;
}

export interface MseCacheHostErrorResponse {
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  requestId: string;
  ok: false;
  error: string;
  code?: 'QUOTA_EXCEEDED' | 'INVALID_REQUEST' | 'STORAGE_FAILED' | 'DOWNLOAD_FAILED' | 'BUSY';
  failure?: MergeFailureDetail;
}

export type MseCacheHostResponse = MseCacheHostSuccessResponse | MseCacheHostErrorResponse;

/** Non-terminal UI updates must never release request/export admission. */
export interface MseCacheHostProgress {
  protocolVersion: typeof MSE_CACHE_HOST_PROTOCOL_VERSION;
  requestId: string;
  event: 'export-progress';
  progress: Pick<RemuxProgress, 'phase' | 'ratio' | 'message'>;
}

export function isMseCacheHostProgress(value: unknown): value is MseCacheHostProgress {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<MseCacheHostProgress>;
  const progress = item.progress;
  return (
    item.protocolVersion === MSE_CACHE_HOST_PROTOCOL_VERSION &&
    item.event === 'export-progress' &&
    typeof item.requestId === 'string' &&
    item.requestId.length > 0 &&
    item.requestId.length <= 160 &&
    !!progress &&
    ['probing', 'fetching', 'muxing', 'saving', 'verifying'].includes(progress.phase) &&
    typeof progress.message === 'string' &&
    progress.message.length <= 2_048 &&
    (progress.ratio === null ||
      (typeof progress.ratio === 'number' &&
        Number.isFinite(progress.ratio) &&
        progress.ratio >= 0 &&
        progress.ratio <= 1))
  );
}

export function isCacheSnapshotLimit(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

export function isMseCacheHostRequest(value: unknown): value is MseCacheHostRequest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<MseCacheHostRequest>;
  if (!(
    candidate.protocolVersion === MSE_CACHE_HOST_PROTOCOL_VERSION &&
    typeof candidate.requestId === 'string' &&
    candidate.requestId.length > 0 &&
    typeof candidate.operation === 'string'
  )) {
    return false;
  }
  const record = candidate as unknown as Record<string, unknown>;
  const identifier = (entry: unknown): entry is string =>
    typeof entry === 'string' && entry.length > 0;
  const outputIdentity = (): boolean => identifier(record.sessionId) && identifier(record.outputId);
  const validPublicationDeadline = () => {
    const deadline = record.publishBeforeMs;
    return (
      deadline === undefined ||
      (typeof deadline === 'number' && deadline > 0 && deadline <= Number.MAX_SAFE_INTEGER)
    );
  };
  const validParts = (parts: unknown): parts is MseCacheHostTrackPart[] => {
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 64) return false;
    // Array.every skips holes. The export and window checks require an actual
    // owned part at every position, including both singleton entries.
    for (let index = 0; index < parts.length; index++) {
      if (!Object.hasOwn(parts, index)) return false;
      const part: unknown = parts[index];
      if (!part || typeof part !== 'object') return false;
      const item = part as Record<string, unknown>;
      if (
        !identifier(item.trackId) ||
        item.trackId.length > 160 ||
        typeof item.mime !== 'string' ||
        item.mime.length > 256 ||
        !Number.isSafeInteger(item.maxBytes) ||
        Number(item.maxBytes) <= 0 ||
        !Number.isSafeInteger(item.firstSequence) ||
        Number(item.firstSequence) < 0
      )
        return false;
    }
    return true;
  };
  switch (candidate.operation) {
    case 'append':
      return (
        identifier(record.sessionId) &&
        identifier(record.trackId) &&
        record.bytes instanceof ArrayBuffer
      );
    case 'get-blob':
      return (
        identifier(record.sessionId) &&
        identifier(record.trackId) &&
        typeof record.mime === 'string' &&
        isCacheSnapshotLimit(record.maxBytes)
      );
    case 'release-blob':
      return (
        identifier(record.sessionId) &&
        typeof record.snapshotId === 'string' &&
        /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(record.snapshotId)
      );
    case 'clear-session':
      return identifier(record.sessionId);
    case 'cleanup-cache':
      return (
        identifier(record.sessionId) &&
        (record.outputId === undefined || identifier(record.outputId))
      );
    case 'download-track':
      return (
        identifier(record.sessionId) &&
        identifier(record.trackId) &&
        typeof record.mime === 'string' &&
        typeof record.filename === 'string' &&
        isCacheSnapshotLimit(record.maxBytes) &&
        validPublicationDeadline()
      );
    case 'export-standard-track':
      return (
        outputIdentity() &&
        validParts(record.parts) &&
        (record.kind === 'video' || record.kind === 'audio') &&
        ((!('appendWindowEndUs' in record) && !('videoParts' in record)) ||
          (record.kind === 'audio' &&
            Object.hasOwn(record, 'appendWindowEndUs') &&
            Object.hasOwn(record, 'videoParts') &&
            typeof record.appendWindowEndUs === 'number' &&
            Number.isSafeInteger(record.appendWindowEndUs) &&
            record.appendWindowEndUs > 0 &&
            validParts(record.videoParts) &&
            record.videoParts.length === 1 &&
            record.parts.length === 1 &&
            record.videoParts[0]!.trackId !== record.parts[0]!.trackId &&
            /^video\/mp4(?:\s*;|$)/iu.test(record.videoParts[0]!.mime) &&
            /^audio\/mp4(?:\s*;|$)/iu.test(record.parts[0]!.mime)))
      );
    case 'export-merged-tracks':
      return (
        outputIdentity() &&
        validParts(record.videoParts) &&
        validParts(record.audioParts) &&
        identifier(record.mediaGroupId) &&
        record.mediaGroupId.length <= 1_024 &&
        typeof record.preferredContainer === 'string' &&
        ['auto', 'mp4', 'webm', 'mkv'].includes(record.preferredContainer) &&
        (record.appendWindowEndUs === undefined ||
          (typeof record.appendWindowEndUs === 'number' &&
            Number.isSafeInteger(record.appendWindowEndUs) &&
            record.appendWindowEndUs > 0 &&
            record.preferredContainer === 'mp4' &&
            record.videoParts.length === 1 &&
            record.audioParts.length === 1 &&
            record.videoParts[0]!.trackId !== record.audioParts[0]!.trackId &&
            /^video\/mp4(?:\s*;|$)/iu.test(record.videoParts[0]!.mime) &&
            /^audio\/mp4(?:\s*;|$)/iu.test(record.audioParts[0]!.mime)))
      );
    case 'create-output':
    case 'close-output':
    case 'delete-output':
      return outputIdentity();
    case 'write-output':
      return (
        outputIdentity() &&
        Number.isSafeInteger(record.position) &&
        Number(record.position) >= 0 &&
        record.bytes instanceof ArrayBuffer &&
        Number.isSafeInteger(Number(record.position) + record.bytes.byteLength)
      );
    case 'get-output':
      return outputIdentity() && typeof record.mime === 'string';
    case 'download-output':
      return (
        outputIdentity() &&
        typeof record.mime === 'string' &&
        typeof record.filename === 'string' &&
        (record.pageUrl == null ||
          (typeof record.pageUrl === 'string' && record.pageUrl.length <= 4_096)) &&
        (record.saveAs == null || typeof record.saveAs === 'boolean') &&
        (record.confirmCompletion === undefined || record.confirmCompletion === true) &&
        (record.standardOutput == null || typeof record.standardOutput === 'object') &&
        validPublicationDeadline()
      );
    case 'dispose':
      return true;
    default:
      return false;
  }
}

export function isMseCacheHostResponse(value: unknown): value is MseCacheHostResponse {
  if (!value || typeof value !== 'object' || 'event' in value || 'progress' in value) return false;
  const candidate = value as Partial<MseCacheHostResponse>;
  return (
    candidate.protocolVersion === MSE_CACHE_HOST_PROTOCOL_VERSION &&
    typeof candidate.requestId === 'string' &&
    typeof candidate.ok === 'boolean'
  );
}
