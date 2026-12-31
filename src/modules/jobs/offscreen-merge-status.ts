import { isOffscreenActivityNonce } from '../../shared/offscreen-activity-observation';
import { isMergeProgressOperationId, type MergeOffscreenEvent, type MergeOffscreenStatusResponse } from './offscreen-protocol';

export const OFFSCREEN_MERGE_STATUS_READ = 'FOXFETCH_OFFSCREEN_MERGE_STATUS_READ';
export const OFFSCREEN_MERGE_STATUS_ATTEST = 'FOXFETCH_OFFSCREEN_MERGE_STATUS_ATTEST';

export interface OffscreenMergeStatusAttestation {
  type: typeof OFFSCREEN_MERGE_STATUS_ATTEST;
  nonce: string;
  jobId: string;
  status: MergeOffscreenStatusResponse;
}

function ownData(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)
    return;
  if (Reflect.ownKeys(value).length !== keys.length) return;
  const entries: [string, unknown][] = [];
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return;
    entries.push([key, property.value]);
  }
  return Object.fromEntries(entries);
}

export function readOffscreenMergeStatusRequest(value: unknown) {
  const request = ownData(value, ['type', 'nonce', 'jobId']);
  if (
    request?.type === OFFSCREEN_MERGE_STATUS_READ &&
    isOffscreenActivityNonce(request.nonce) &&
    typeof request.jobId === 'string' &&
    request.jobId.length > 0 &&
    request.jobId.length <= 256
  )
    return { nonce: request.nonce, jobId: request.jobId };
}

function hasVerifiedSize(value: { valid: boolean; sizeBytes: number } | undefined): boolean {
  return value?.valid === true && Number.isSafeInteger(value.sizeBytes) && value.sizeBytes > 0;
}

function isHostBlob(value: unknown, root: string): boolean {
  const prefix = 'blob:' + root;
  return typeof value === 'string' && value.startsWith(prefix) &&
    isOffscreenActivityNonce(value.slice(prefix.length));
}

type Merged = Extract<MergeOffscreenStatusResponse, { state: 'completed' }>;
type Separate = Extract<MergeOffscreenStatusResponse, { state: 'separate-completed' }>;

function validMergedOutput(
  { result, blobUrl }: Pick<Merged, 'result' | 'blobUrl'>,
  root: string,
): boolean {
  if (result?.status !== 'completed' || result.plan?.mode !== 'packet-copy' ||
      !hasVerifiedSize(result.verification) || !isHostBlob(blobUrl, root)) return false;
  const { container, extension, mimeType } = result.plan;
  return (container === 'mp4' && extension === '.mp4' && mimeType === 'video/mp4') ||
    (container === 'webm' && extension === '.webm' && mimeType === 'video/webm') ||
    (container === 'mkv' && extension === '.mkv' && mimeType === 'video/x-matroska');
}

function validSeparateReply(
  status: Pick<Separate, 'result' | 'blobUrls'>,
  root: string,
): boolean {
  const { result, blobUrls } = status;
  if (!Array.isArray(result?.outcomes) || result.outcomes.length !== 2 ||
      !blobUrls || Object.getPrototypeOf(blobUrls) !== Object.prototype) return false;
  let completed = 0;
  const seen = new Set<string>();
  for (const output of result.outcomes) {
    const kind: unknown = output?.kind;
    if ((kind !== 'video' && kind !== 'audio') || seen.has(kind)) return false;
    seen.add(kind);
    if (output.status === 'failed') {
      const failure = output.failure;
      if (Object.hasOwn(blobUrls, kind) || typeof failure?.message !== 'string' ||
          typeof failure.code !== 'string' || typeof failure.retryable !== 'boolean' ||
          typeof failure.canDownloadSeparately !== 'boolean') return false;
      continue;
    }
    if (output.status !== 'completed' || !hasVerifiedSize(output.verification) ||
        !Object.hasOwn(blobUrls, kind) || !isHostBlob(blobUrls[kind], root)) return false;
    const validFormat = kind === 'video'
      ? output.extension === '.mp4' && output.mimeType === 'video/mp4'
      : (output.extension === '.mp3' && output.mimeType === 'audio/mpeg') ||
        (output.extension === '.m4a' && output.mimeType === 'audio/mp4');
    if (!validFormat) return false;
    completed++;
  }
  return Reflect.ownKeys(blobUrls).length === completed &&
    (completed !== 2 || blobUrls.video !== blobUrls.audio) &&
    result.status === (completed === 2 ? 'completed' : completed === 1 ? 'partial' : 'failed');
}

/** The same publication requirements apply to live delivery and recovery. */
export function isVerifiedOutputEvent(
  event: Extract<MergeOffscreenEvent, { type: 'COMPLETED' | 'MERGE_OUTPUT_READY' | 'SEPARATE_COMPLETED' }>,
  root: string,
): boolean {
  return event.type === 'SEPARATE_COMPLETED'
    ? validSeparateReply(event, root)
    : validMergedOutput(event, root);
}

export function readOffscreenMergeStatusReply(
  value: unknown,
  nonce: string,
  jobId: string,
  extensionRoot: string,
): MergeOffscreenStatusResponse | undefined {
  const reply = ownData(value, ['type', 'nonce', 'jobId', 'status']);
  if (
    reply?.type !== OFFSCREEN_MERGE_STATUS_ATTEST ||
    reply.nonce !== nonce ||
    reply.jobId !== jobId ||
    !reply.status ||
    typeof reply.status !== 'object'
  )
    return;
  // Recovery can advance a job before publication. Reject unusable output
  // metadata here so the caller retains the job for a later status read.
  const status = reply.status as MergeOffscreenStatusResponse;
  if (status.ok !== true ||
      ('progressOperationId' in status && status.progressOperationId !== undefined &&
       !isMergeProgressOperationId(status.progressOperationId))) return;
  switch (status.state) {
    case 'idle':
    case 'queued':
    case 'preflighting':
    case 'running':
    case 'staging':
      return ownData(status, ['ok', 'state']) ? status : undefined;
    case 'completed':
      return validMergedOutput(status, extensionRoot) ? status : undefined;
    case 'separate-completed':
      return validSeparateReply(status, extensionRoot) ? status : undefined;
  }
}
