import {
  budgetedSessionStorage,
  estimateSessionBytes,
  SESSION_WRITE_BUSY_MESSAGE,
} from '../storage/session-budget';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import {
  advanceMergeJobRevision,
  compareMergeJobRevisions,
  isMergeJobRevision,
  mergeJobRevisionFields,
  readMergeJobRevision,
  type MergeJobRevision,
} from '../../shared/merge-job-revision';
import {
  isRequestRuleReference,
  sameRequestRuleReference,
  assertRequestRuleOwner,
  type RequestRuleReference,
} from '../../shared/request-rule-lease';
import type {
  MediaRequestHeaders,
  MergeJobSeed,
  MergeJobSourceContext,
  MergeJobSourceLocation,
} from '../../shared/types';
import type { MergeContainerPreference } from '../merge';
import type { RemuxProgress } from '../merge/types';
import type {
  MergeJob,
  MergeJobProgress,
  MergePublicationAttempt,
  MergePublicationDownload,
} from './types';
import { assertMergeJobWriteAllowed, mergeJobAcceptsWork } from './cancellation';
import { isMergeJobState } from './state-machine';
import {
  isBilibiliMergeJob,
  bilibiliIdentityMatchesJob,
  verifyBilibiliJobSources,
  BILIBILI_SOURCE_RESELECT_MESSAGE,
} from './bilibili-source-binding';
import {
  BILIBILI_PATH_STREAM_PREFIX,
  MAX_BILIBILI_PATH_STREAM_LENGTH,
} from '../media-products/bilibili-source-identity';
import {
  beginMergeJobHistoryWork,
  endMergeJobHistoryWork,
  captureMergeJobHistoryWork,
  createMergeJobHistoryObserver,
  type MergeJobHistoryRead,
  type MergeJobHistoryObservation,
  type MergeJobHistoryOwnership,
} from './job-history-observation';
import { strictMergeHistoryJobShape, strictMergeHistoryContextShape } from './job-history-schema';
import { isMergeProgressOperationId } from './offscreen-protocol';

export const MERGE_JOB_STORAGE_PREFIX = 'foxfetch:merge-job:';
export const MERGE_JOB_CONTEXT_STORAGE_PREFIX = 'foxfetch:merge-context:';
export const MERGE_JOB_SOURCE_TTL_MS = 6 * 60 * 60 * 1_000;
export const MERGE_JOB_FAILED_SOURCE_TTL_MS = 30 * 60 * 1_000;
export const MERGE_JOB_REDACTED_SOURCE_URL = 'https://redacted.invalid/';

export interface StorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  getKeys?(): Promise<string[]>;
  /** Native-only optional enumeration. Undefined never permits get(null). */
  getNativeKeys?(): Promise<string[] | undefined>;
  /** Optional adapter activity must be idle through actual FIFO retirement. */
  inspect?(): unknown;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  /** Production adapter checks the exact private owner after its queue waits. */
  removePreparedIf?(
    descriptor: { writeClass: 'critical'; maxBytes: number },
    produceKey: () => string,
    predicate: (current: unknown) => boolean,
  ): Promise<boolean>;
  updatePreparedWithSnapshot?(
    descriptor: { writeClass: 'critical'; maxBytes: number },
    produceKeys: () => readonly string[],
    update: (current: Record<string, unknown>) => Record<string, unknown> | undefined,
  ): Promise<Record<string, unknown>>;
}

interface StoreQueue extends MergeJobHistoryOwnership {
  historyObserver?: ReturnType<typeof createMergeJobHistoryObserver>;
  tail: Promise<void>;
  progressSnapshots: number;
  progressBytes: number;
  customOperations: number;
  customBytes: number;
}
// Advisory progress never consumes the durable lifecycle lane. These bound
// local retained payload estimates, not native quota or all physical memory.
export const MERGE_PROGRESS_MAX_PENDING = 128;
export const MERGE_PROGRESS_MAX_QUEUED_BYTES = 4 * 1024 * 1024;

export interface MergeProgressUpdate {
  id: string;
  viewKey: string | undefined;
  state: MergeJob['state'];
  expectedRevision: MergeJobRevision;
  updatedAt: number;
  /** Already projected public progress, not raw worker-local ratios. */
  progress: MergeJobProgress;
}

export type MergeProgressWriteResult =
  { status: 'committed'; job: MergeJob } | { status: 'busy' | 'conflict' };
type ObservedMergeProgress = { jobId: string; progress: RemuxProgress };
export const MERGE_CUSTOM_TERMINAL_MAX_PENDING = 128;
export const MERGE_CUSTOM_TERMINAL_MAX_BYTES = 4 * 1024 * 1024;
export const MERGE_CUSTOM_TERMINAL_MAX_RULE_METADATA_BYTES = 128 * 1024;
export class CustomTerminalBusyError extends Error {
  constructor(readonly stage: 'rules' | 'cleanup') {
    super(SESSION_WRITE_BUSY_MESSAGE);
    this.name = 'CustomTerminalBusyError';
  }
}
export interface CustomTerminalContext {
  sourceBinding: { version: 2 | 3; generation: string | null };
  privateGeneration: string | null;
  privateOwnerFingerprint: string | null;
  requestRuleIds: RequestRuleReference[];
}
export interface CustomTerminalContextRequest {
  id: string;
  ownerKey: string;
  /** null explicitly binds a legacy receipt to a job that has no operation ID. */
  progressOperationId?: string | null;
}
export type CustomTerminalContextResult =
  | { status: 'ready'; job: MergeJob; context: CustomTerminalContext }
  | { status: 'busy' | 'conflict' | 'missing' | 'operation-mismatch' };
export interface CustomTerminalUpdate extends CustomTerminalContextRequest {
  requestId: string;
  receiptId: string;
  expectedRevision: MergeJobRevision;
  updatedAt: number;
  state: 'completed' | 'failed';
  publicationCommitted: boolean;
  outputSizeBytes?: number;
  message: string;
  failure?: MergeJob['failure'];
  context: CustomTerminalContext;
  /** Trusted receipt owner confirms exact captured DNR references released. */
  requestRulesReleased: true;
}
export type CustomTerminalWriteResult =
  { status: 'committed'; job: MergeJob } | { status: 'busy' | 'conflict' | 'operation-mismatch' };
// All stores for the same areas in this realm share ordering, including seed
// creation. Weak ownership does not retain disposed test/temporary stores.
const storeQueues = new WeakMap<StorageAreaLike, WeakMap<StorageAreaLike, StoreQueue>>();
function sharedStoreQueue(storage: StorageAreaLike, contexts: StorageAreaLike): StoreQueue {
  let areas = storeQueues.get(storage);
  if (!areas) {
    areas = new WeakMap();
    storeQueues.set(storage, areas);
  }
  let queue = areas.get(contexts);
  if (!queue) {
    queue = {
      historyKnown: true,
      historyGeneration: 0,
      historyOperations: 0,
      tail: Promise.resolve(),
      progressSnapshots: 0,
      progressBytes: 0,
      customOperations: 0,
      customBytes: 0,
    };
    areas.set(contexts, queue);
  }
  return queue;
}

const READ_BATCH_SIZE = 8;
async function readBatches(storage: StorageAreaLike, keys: string[]) {
  const values: Record<string, unknown> = {};
  for (let offset = 0; offset < keys.length; offset += READ_BATCH_SIZE) {
    Object.assign(values, await storage.get(keys.slice(offset, offset + READ_BATCH_SIZE)));
  }
  return values;
}

export interface MergeJobStore {
  get(id: string): Promise<MergeJob | undefined>;
  save(job: MergeJob): Promise<void>;
  /** Persist only when the stored revision still equals expectedRevision. */
  saveIfRevision(job: MergeJob, expectedRevision: MergeJobRevision): Promise<boolean>;
  remove(id: string): Promise<void>;
  list(): Promise<MergeJob[]>;
}

function storageKey(id: string): string {
  return `${MERGE_JOB_STORAGE_PREFIX}${id}`;
}

function contextStorageKey(id: string): string {
  return `${MERGE_JOB_CONTEXT_STORAGE_PREFIX}${id}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isMediaRequestHeaders(value: unknown): value is MediaRequestHeaders {
  if (!isRecord(value)) return false;
  const allowed = new Set(['referer', 'origin', 'authorization', 'accept']);
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  for (const header of Object.values(value)) {
    if (
      typeof header !== 'string' ||
      !header.trim() ||
      header.length > 16_384 ||
      /[\r\n]/u.test(header)
    ) {
      return false;
    }
  }
  if (value.referer != null && (typeof value.referer !== 'string' || !isHttpUrl(value.referer))) {
    return false;
  }
  if (value.origin != null) {
    if (typeof value.origin !== 'string' || !isHttpUrl(value.origin)) return false;
    if (new URL(value.origin).origin !== value.origin) return false;
  }
  return true;
}

function isSourceContext(value: unknown): value is MergeJobSourceContext {
  return (
    isRecord(value) &&
    typeof value.pageUrl === 'string' &&
    isHttpUrl(value.pageUrl) &&
    (value.requestHeaders === undefined || isMediaRequestHeaders(value.requestHeaders))
  );
}

function isSourceLocation(value: unknown): value is MergeJobSourceLocation {
  return (
    isRecord(value) &&
    typeof value.url === 'string' &&
    isHttpUrl(value.url) &&
    (value.declaredMimeType === undefined ||
      (typeof value.declaredMimeType === 'string' &&
        value.declaredMimeType.length <= 512 &&
        !/[\r\n]/u.test(value.declaredMimeType)))
  );
}

function isSourceLocations(value: unknown): value is MergeJobSourceLocation[] {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.every((location) => isSourceLocation(location))
  );
}

function isOptionalBoundedString(value: unknown, maxLength = 512): boolean {
  return (
    value === undefined ||
    (typeof value === 'string' && value.length <= maxLength && !/[\r\n]/u.test(value))
  );
}

function isOptionalStreamIdentity(value: unknown): boolean {
  // Shape/size validation only, never source authorization. Exact path evidence
  // can be longer than the legacy basename; retain it intact within the same
  // bounded URL budget instead of accepting a write that cannot be read back.
  return (
    isOptionalBoundedString(value) ||
    (typeof value === 'string' &&
      value.startsWith(`${BILIBILI_PATH_STREAM_PREFIX}/`) &&
      isOptionalBoundedString(value, MAX_BILIBILI_PATH_STREAM_LENGTH))
  );
}

function isOptionalDynamicRange(value: unknown): boolean {
  return (
    value === undefined ||
    value === 'SDR' ||
    value === 'HDR' ||
    value === 'Dolby Vision' ||
    value === 'unknown'
  );
}

function isOptionalCapabilitySupport(value: unknown): boolean {
  return (
    value === undefined || value === 'supported' || value === 'unsupported' || value === 'unknown'
  );
}

function isPublicationDownload(value: unknown): value is MergePublicationDownload {
  if (!isRecord(value)) return false;
  return (
    Number.isSafeInteger(value.downloadId) &&
    Number(value.downloadId) >= 0 &&
    (value.kind === 'merge' || value.kind === 'video' || value.kind === 'audio') &&
    Number.isSafeInteger(value.outputSizeBytes) &&
    Number(value.outputSizeBytes) > 0 &&
    typeof value.recordId === 'string' &&
    value.recordId.length > 0 &&
    value.recordId.length <= 128 &&
    (value.progressOperationId === undefined || isMergeProgressOperationId(value.progressOperationId))
  );
}

function isPublicationAttempt(value: unknown): value is MergePublicationAttempt {
  if (!isRecord(value)) return false;
  const accepted = value.state === 'accepted';
  return (
    (value.state === 'prepared' || value.state === 'accepted') &&
    typeof value.attemptId === 'string' &&
    /^[\w-]{1,128}$/u.test(value.attemptId) &&
    (value.kind === 'merge' || value.kind === 'video' || value.kind === 'audio') &&
    Number.isSafeInteger(value.outputSizeBytes) &&
    Number(value.outputSizeBytes) > 0 &&
    typeof value.recordId === 'string' &&
    value.recordId.length > 0 &&
    value.recordId.length <= 128 &&
    (value.progressOperationId === undefined || isMergeProgressOperationId(value.progressOperationId)) &&
    (!accepted || (Number.isSafeInteger(value.downloadId) && Number(value.downloadId) > 0)) &&
    (accepted || value.downloadId === undefined)
  );
}

function parsePublicationDownloads(value: unknown): MergePublicationDownload[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) return undefined;
  const entries = value.filter(isPublicationDownload);
  if (entries.length !== value.length) return undefined;
  const ids = new Set(entries.map((entry) => entry.downloadId));
  return ids.size === entries.length ? entries.map((entry) => ({ ...entry })) : undefined;
}

function parsePublicationAttempts(value: unknown): MergePublicationAttempt[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 2) return undefined;
  const entries = value.filter(isPublicationAttempt);
  if (entries.length !== value.length) return undefined;
  const attempts = new Set(entries.map((entry) => entry.attemptId));
  return attempts.size === entries.length ? entries.map((entry) => ({ ...entry })) : undefined;
}

function cloneSourceContext(context: MergeJobSourceContext): MergeJobSourceContext {
  return {
    pageUrl: context.pageUrl,
    ...(context.requestHeaders ? { requestHeaders: { ...context.requestHeaders } } : {}),
  };
}

interface MergeJobSessionData {
  videoUrl?: string;
  audioUrl?: string;
  videoSources?: MergeJobSourceLocation[];
  audioSources?: MergeJobSourceLocation[];
  videoContext?: MergeJobSourceContext;
  audioContext?: MergeJobSourceContext;
  coverUrl?: string;
  requestRuleIds?: RequestRuleReference[];
  sourceExpiresAt?: number;
}

interface SourceBinding {
  version: 2 | 3;
  generation: string | null;
}

/** Deliberately not shaped like the legacy top-level URL record. Old readers
 * see redacted public URLs, not private sources whose binding they cannot check. */
interface BoundSources {
  version: 2 | 3;
  generation: string;
  owner: ReturnType<typeof sourceOwner>;
  sources: MergeJobSessionData;
  /** Diagnostic/re-entry witness; never a second source list. */
  migrationOriginal?: { public: unknown; context?: Record<string, unknown> };
}

interface TerminalCleanupContext {
  sourceBinding: SourceBinding;
  ownerKey: string;
  privateOwner: string | null;
  requestRuleIds: RequestRuleReference[];
}

function sourceOwner(job: MergeJob) {
  const owner = {
    id: job.id,
    createdAt: job.createdAt,
    viewKey: job.viewKey,
    ownerTabId: job.ownerTabId,
    ownerPageUrl: job.ownerPageUrl,
    ownerMediaEpoch: job.ownerMediaEpoch,
    title: job.title,
    videoStreamIdentity: job.videoStreamIdentity,
    audioStreamIdentity: job.audioStreamIdentity,
    repeatSelection: job.repeatSelection,
    videoMimeType: job.videoMimeType,
    audioMimeType: job.audioMimeType,
    videoDynamicRange: job.videoDynamicRange,
    videoDynamicRangeRemuxable: job.videoDynamicRangeRemuxable,
    bilibiliIdentity: job.bilibiliIdentity,
  };
  // Chrome drops undefined properties; compare the same JSON-shaped projection
  // before and after a native storage round trip.
  return Object.fromEntries(Object.entries(owner).filter(([, value]) => value !== undefined));
}

/** Same immutable eleven-field owner tuple used by the v2 custom producer.
 * Capture before the digest yields; neither URLs nor mutable title authorize it. */
export async function deriveCustomSaveOwnerKey(
  job: MergeJob,
  cryptoProvider: Pick<Crypto, 'subtle'> = crypto,
): Promise<string> {
  const tuple = JSON.stringify([
    job.id,
    job.createdAt,
    job.viewKey ?? null,
    job.ownerTabId ?? null,
    job.ownerMediaEpoch ?? 0,
    job.repeatSelection?.videoTrackId ?? null,
    job.repeatSelection?.audioTrackId ?? null,
    job.videoStreamIdentity ?? null,
    job.audioStreamIdentity ?? null,
    job.bilibiliIdentity?.documentId ?? null,
    job.bilibiliIdentity?.sourcesSha256 ?? null,
  ]);
  return `custom-save-owner-v2:sha256:${await customMetadataHash(tuple, cryptoProvider)}`;
}

async function customMetadataHash(
  value: string,
  cryptoProvider: Pick<Crypto, 'subtle'> = crypto,
): Promise<string> {
  const digest = await cryptoProvider.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function canonicalCustomMetadata(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    isRecord(item)
      ? Object.fromEntries(
          Object.keys(item)
            .sort()
            .map((key) => [key, item[key]]),
        )
      : item,
  );
}

function customRuleReferences(value: unknown, id: string): RequestRuleReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('CUSTOM_TERMINAL_RULES_INVALID');
  const references: RequestRuleReference[] = [];
  let bytes = 4; // UTF-16 JSON brackets; refuse excess, never truncate a vector.
  for (const ref of value as unknown[]) {
    if (!isRequestRuleReference(ref)) throw new Error('CUSTOM_TERMINAL_RULES_INVALID');
    assertRequestRuleOwner(ref, id);
    if (typeof ref !== 'number' && ref.scope !== 'merge')
      throw new Error('CUSTOM_TERMINAL_RULES_INVALID');
    const projected =
      typeof ref === 'number'
        ? ref
        : {
            version: ref.version,
            id: ref.id,
            scope: ref.scope,
            ownerId: ref.ownerId,
            generation: ref.generation,
          };
    const nextBytes = bytes + estimateSessionBytes(projected) + (references.length ? 2 : 0);
    if (nextBytes > MERGE_CUSTOM_TERMINAL_MAX_RULE_METADATA_BYTES)
      throw new CustomTerminalBusyError('rules');
    references.push(projected);
    bytes = nextBytes;
  }
  return references;
}

function customContextSnapshot(context: CustomTerminalContext, id: string): CustomTerminalContext {
  return {
    sourceBinding: {
      version: context.sourceBinding.version,
      generation: context.sourceBinding.generation,
    },
    privateGeneration: context.privateGeneration,
    privateOwnerFingerprint: context.privateOwnerFingerprint,
    requestRuleIds: customRuleReferences(context.requestRuleIds, id),
  };
}

function sameCustomReferences(
  left: readonly RequestRuleReference[],
  right: readonly RequestRuleReference[],
) {
  return (
    left.length === right.length &&
    left.every((ref, index) => sameRequestRuleReference(ref, right[index]))
  );
}

function assertCustomOwnerRequest(value: CustomTerminalContextRequest): void {
  if (
    typeof value.id !== 'string' ||
    typeof value.ownerKey !== 'string' ||
    !/^[\w-]{1,128}$/u.test(value.id) ||
    !/^custom-save-owner-v2:sha256:[a-f0-9]{64}$/u.test(value.ownerKey) ||
    (value.progressOperationId != null && !isMergeProgressOperationId(value.progressOperationId))
  )
    throw new Error('CUSTOM_TERMINAL_IDENTITY_INVALID');
}

function customTerminalOperationMatches(value: CustomTerminalContextRequest, job: MergeJob): boolean {
  return value.progressOperationId === undefined ||
    value.progressOperationId === (job.progressOperationId ?? null);
}

function bindingOf(value: unknown): SourceBinding | undefined {
  if (!isRecord(value) || !isRecord(value.sourceBinding)) return undefined;
  const { version, generation } = value.sourceBinding;
  return (version === 2 || version === 3) &&
    (generation === null ||
      (typeof generation === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(generation)))
    ? { version, generation }
    : undefined;
}

function boundSources(
  job: MergeJob,
  publicValue: unknown,
  privateValue: unknown,
): BoundSources | undefined {
  const binding = bindingOf(publicValue);
  if (
    !binding?.generation ||
    !isRecord(privateValue) ||
    privateValue.version !== binding.version ||
    privateValue.generation !== binding.generation ||
    !sameSessionSnapshot(privateValue.owner, sourceOwner(job), { ignoreObjectKeyOrder: true })
  )
    return undefined;
  const sources = parseSessionData(privateValue.sources);
  if (
    sources.requestRuleIds?.some(
      (ref) => typeof ref !== 'number' && (ref.ownerId !== job.id || ref.scope !== 'merge'),
    ) ||
    !sources.videoUrl ||
    !sources.audioUrl ||
    !hasRetainedMergeJobSources({ videoUrl: sources.videoUrl, audioUrl: sources.audioUrl }) ||
    sources.sourceExpiresAt == null ||
    !sameSessionSnapshot(sources, privateValue.sources, { ignoreObjectKeyOrder: true })
  )
    return undefined;
  return {
    version: binding.version,
    generation: binding.generation,
    owner: sourceOwner(job),
    sources,
    ...(isRecord(privateValue.migrationOriginal)
      ? {
          migrationOriginal: privateValue.migrationOriginal as unknown as NonNullable<
            BoundSources['migrationOriginal']
          >,
        }
      : {}),
  };
}

function parseSessionData(value: unknown): MergeJobSessionData {
  if (!isRecord(value)) return {};
  return {
    ...(typeof value.videoUrl === 'string' && isHttpUrl(value.videoUrl)
      ? { videoUrl: value.videoUrl }
      : {}),
    ...(typeof value.audioUrl === 'string' && isHttpUrl(value.audioUrl)
      ? { audioUrl: value.audioUrl }
      : {}),
    ...(isSourceLocations(value.videoSources)
      ? { videoSources: value.videoSources.map((location) => ({ ...location })) }
      : {}),
    ...(isSourceLocations(value.audioSources)
      ? { audioSources: value.audioSources.map((location) => ({ ...location })) }
      : {}),
    ...(isSourceContext(value.videoContext)
      ? { videoContext: cloneSourceContext(value.videoContext) }
      : {}),
    ...(isSourceContext(value.audioContext)
      ? { audioContext: cloneSourceContext(value.audioContext) }
      : {}),
    ...(typeof value.coverUrl === 'string' && isHttpUrl(value.coverUrl)
      ? { coverUrl: value.coverUrl }
      : {}),
    ...(Array.isArray(value.requestRuleIds) && value.requestRuleIds.every(isRequestRuleReference)
      ? { requestRuleIds: structuredClone(value.requestRuleIds) }
      : {}),
    ...(typeof value.sourceExpiresAt === 'number' && Number.isFinite(value.sourceExpiresAt)
      ? { sourceExpiresAt: value.sourceExpiresAt }
      : {}),
  };
}

function isTerminalWithoutRetrySources(state: MergeJob['state']): boolean {
  return state === 'completed' || state === 'cancelled' || state === 'blocked_drm';
}

export function hasRetainedMergeJobSources(job: Pick<MergeJob, 'videoUrl' | 'audioUrl'>): boolean {
  return (
    job.videoUrl !== MERGE_JOB_REDACTED_SOURCE_URL && job.audioUrl !== MERGE_JOB_REDACTED_SOURCE_URL
  );
}

function sessionDataFromJob(job: MergeJob, sourceExpiresAt: number): MergeJobSessionData {
  return {
    videoUrl: job.videoUrl,
    audioUrl: job.audioUrl,
    ...(job.videoSources
      ? { videoSources: job.videoSources.map((location) => ({ ...location })) }
      : {}),
    ...(job.audioSources
      ? { audioSources: job.audioSources.map((location) => ({ ...location })) }
      : {}),
    ...(job.videoContext ? { videoContext: cloneSourceContext(job.videoContext) } : {}),
    ...(job.audioContext ? { audioContext: cloneSourceContext(job.audioContext) } : {}),
    ...(job.coverUrl ? { coverUrl: job.coverUrl } : {}),
    ...(job.requestRuleIds ? { requestRuleIds: [...job.requestRuleIds] } : {}),
    sourceExpiresAt,
  };
}

function redactMessage(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/giu, '[media-source]');
}

function withoutSensitiveData(job: MergeJob): MergeJob {
  const publicJob = {
    ...job,
    videoUrl: MERGE_JOB_REDACTED_SOURCE_URL,
    audioUrl: MERGE_JOB_REDACTED_SOURCE_URL,
    progress: { ...job.progress, message: redactMessage(job.progress.message) },
    ...(job.plan
      ? {
          plan: {
            ...job.plan,
            video: { ...job.plan.video, url: MERGE_JOB_REDACTED_SOURCE_URL },
            audio: { ...job.plan.audio, url: MERGE_JOB_REDACTED_SOURCE_URL },
          },
        }
      : {}),
    ...(job.failure
      ? { failure: { ...job.failure, message: redactMessage(job.failure.message) } }
      : {}),
  };
  delete publicJob.videoSources;
  delete publicJob.audioSources;
  delete publicJob.videoContext;
  delete publicJob.audioContext;
  delete publicJob.coverUrl;
  delete publicJob.requestRuleIds;
  delete (publicJob as MergeJob & { sourceBinding?: unknown }).sourceBinding;
  delete publicJob.sourceRecoveryRequired;
  return publicJob;
}

function hydrateSensitiveData(job: MergeJob, sessionData: MergeJobSessionData): MergeJob {
  const legacyData = parseSessionData(job);
  const publicJob = withoutSensitiveData(job);
  const videoUrl = sessionData.videoUrl ?? legacyData.videoUrl ?? publicJob.videoUrl;
  const audioUrl = sessionData.audioUrl ?? legacyData.audioUrl ?? publicJob.audioUrl;
  const videoSources = sessionData.videoSources ?? legacyData.videoSources;
  const audioSources = sessionData.audioSources ?? legacyData.audioSources;
  const videoContext = sessionData.videoContext ?? legacyData.videoContext;
  const audioContext = sessionData.audioContext ?? legacyData.audioContext;
  const coverUrl = sessionData.coverUrl ?? legacyData.coverUrl;
  const requestRuleIds = sessionData.requestRuleIds ?? legacyData.requestRuleIds;
  return {
    ...publicJob,
    videoUrl,
    audioUrl,
    ...(videoSources ? { videoSources: videoSources.map((location) => ({ ...location })) } : {}),
    ...(audioSources ? { audioSources: audioSources.map((location) => ({ ...location })) } : {}),
    ...(videoContext ? { videoContext: cloneSourceContext(videoContext) } : {}),
    ...(audioContext ? { audioContext: cloneSourceContext(audioContext) } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    ...(requestRuleIds ? { requestRuleIds: [...requestRuleIds] } : {}),
  };
}

function hasPersistentSensitiveData(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const plan = isRecord(value.plan) ? value.plan : undefined;
  const planVideo = plan && isRecord(plan.video) ? plan.video : undefined;
  const planAudio = plan && isRecord(plan.audio) ? plan.audio : undefined;
  return (
    value.videoUrl !== MERGE_JOB_REDACTED_SOURCE_URL ||
    value.audioUrl !== MERGE_JOB_REDACTED_SOURCE_URL ||
    value.videoSources !== undefined ||
    value.audioSources !== undefined ||
    value.videoContext !== undefined ||
    value.audioContext !== undefined ||
    value.coverUrl !== undefined ||
    value.requestRuleIds !== undefined ||
    (typeof planVideo?.url === 'string' && planVideo.url !== MERGE_JOB_REDACTED_SOURCE_URL) ||
    (typeof planAudio?.url === 'string' && planAudio.url !== MERGE_JOB_REDACTED_SOURCE_URL)
  );
}

function isSeed(value: unknown): value is MergeJobSeed {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.videoUrl === 'string' &&
    isHttpUrl(value.videoUrl) &&
    typeof value.audioUrl === 'string' &&
    isHttpUrl(value.audioUrl) &&
    (value.videoSources === undefined || isSourceLocations(value.videoSources)) &&
    (value.audioSources === undefined || isSourceLocations(value.audioSources)) &&
    isOptionalStreamIdentity(value.videoStreamIdentity) &&
    isOptionalStreamIdentity(value.audioStreamIdentity) &&
    (value.repeatSelection === undefined ||
      (isRecord(value.repeatSelection) &&
        typeof value.repeatSelection.videoTrackId === 'string' &&
        /^track-[\w-]{1,128}$/u.test(value.repeatSelection.videoTrackId) &&
        typeof value.repeatSelection.audioTrackId === 'string' &&
        /^track-[\w-]{1,128}$/u.test(value.repeatSelection.audioTrackId))) &&
    isOptionalBoundedString(value.videoMimeType) &&
    isOptionalBoundedString(value.audioMimeType) &&
    isOptionalDynamicRange(value.videoDynamicRange) &&
    isOptionalCapabilitySupport(value.videoDynamicRangeRemuxable) &&
    (value.coverUrl === undefined ||
      (typeof value.coverUrl === 'string' && isHttpUrl(value.coverUrl))) &&
    typeof value.createdAt === 'number' &&
    (value.title === undefined || typeof value.title === 'string') &&
    (value.ownerTabId === undefined ||
      (Number.isInteger(value.ownerTabId) && Number(value.ownerTabId) > 0)) &&
    (value.ownerPageUrl === undefined ||
      (typeof value.ownerPageUrl === 'string' && isHttpUrl(value.ownerPageUrl))) &&
    (value.ownerMediaEpoch === undefined ||
      (typeof value.ownerMediaEpoch === 'number' &&
        Number.isInteger(value.ownerMediaEpoch) &&
        value.ownerMediaEpoch >= 0)) &&
    (value.videoContext === undefined || isSourceContext(value.videoContext)) &&
    (value.audioContext === undefined || isSourceContext(value.audioContext))
  );
}

function isContainerPreference(value: unknown): value is MergeContainerPreference {
  return value === 'auto' || value === 'mp4' || value === 'webm' || value === 'mkv';
}

export function mergeJobFromSeed(
  seed: MergeJobSeed,
  options: { preferredContainer?: MergeContainerPreference; fileName?: string } = {},
): MergeJob {
  const now = Date.now();
  return {
    schemaVersion: 1,
    viewKey: crypto.randomUUID(),
    revision: 0,
    id: seed.id,
    ...(seed.bilibiliIdentity ? { bilibiliIdentity: structuredClone(seed.bilibiliIdentity) } : {}),
    videoUrl: seed.videoUrl,
    audioUrl: seed.audioUrl,
    ...(seed.videoSources
      ? { videoSources: seed.videoSources.map((location) => ({ ...location })) }
      : {}),
    ...(seed.audioSources
      ? { audioSources: seed.audioSources.map((location) => ({ ...location })) }
      : {}),
    ...(seed.videoStreamIdentity ? { videoStreamIdentity: seed.videoStreamIdentity } : {}),
    ...(seed.audioStreamIdentity ? { audioStreamIdentity: seed.audioStreamIdentity } : {}),
    ...(seed.repeatSelection ? { repeatSelection: { ...seed.repeatSelection } } : {}),
    ...(seed.videoMimeType ? { videoMimeType: seed.videoMimeType } : {}),
    ...(seed.audioMimeType ? { audioMimeType: seed.audioMimeType } : {}),
    ...(seed.videoDynamicRange ? { videoDynamicRange: seed.videoDynamicRange } : {}),
    ...(seed.videoDynamicRangeRemuxable
      ? { videoDynamicRangeRemuxable: seed.videoDynamicRangeRemuxable }
      : {}),
    ...(seed.coverUrl ? { coverUrl: seed.coverUrl } : {}),
    ...(seed.videoContext ? { videoContext: cloneSourceContext(seed.videoContext) } : {}),
    ...(seed.audioContext ? { audioContext: cloneSourceContext(seed.audioContext) } : {}),
    ...(seed.title ? { title: seed.title } : {}),
    ...(seed.ownerTabId == null ? {} : { ownerTabId: seed.ownerTabId }),
    ...(seed.ownerPageUrl ? { ownerPageUrl: seed.ownerPageUrl } : {}),
    ...(seed.ownerMediaEpoch == null ? {} : { ownerMediaEpoch: seed.ownerMediaEpoch }),
    createdAt: seed.createdAt,
    updatedAt: now,
    state: 'queued',
    preferredContainer: options.preferredContainer ?? 'auto',
    fileName: options.fileName ?? seed.title ?? 'FoxFetch-media',
    progress: {
      phase: 'idle',
      ratio: null,
      readBytes: 0,
      totalBytes: null,
      message: '等待预检',
    },
  };
}

export const MERGE_JOB_STORAGE_UNVERIFIED_MESSAGE =
  '任务保存记录无法安全验证，已保留原始记录；请从当前页面重新选择媒体，勿重复恢复旧任务。';

function isLegacySeedOnly(value: Record<string, unknown>): boolean {
  return ![
    'schemaVersion',
    'revision',
    'state',
    'progress',
    'progressOperationId',
    'updatedAt',
    'publicationAttempts',
    'publicationDownloads',
    'publicationPending',
    'publicationCommitted',
    'cancellationRequestedAt',
    'storageRecoveryRequired',
  ].some((key) => Object.hasOwn(value, key));
}

function hasValidStoredLifecycle(value: Record<string, unknown>): boolean {
  if (isLegacySeedOnly(value)) return true;
  const integer = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
  const flag = (v: unknown) => v === undefined || typeof v === 'boolean';
  const p = value.progress;
  return (
    // Missing revisions predate optimistic writes. An invalid stored counter
    // must never be normalized to zero and satisfy a stale saveIfRevision.
    // Older v1 writers could advance once past the safe integer ceiling.
    ((value.schemaVersion === 1 &&
      (!Object.hasOwn(value, 'revision') || integer(value.revision) ||
        value.revision === Number.MAX_SAFE_INTEGER + 1)) ||
      (value.schemaVersion === 2 && typeof value.revision === 'string' && isMergeJobRevision(value.revision))) &&
    isMergeJobState(value.state) &&
    integer(value.createdAt) &&
    integer(value.updatedAt) &&
    value.storageRecoveryRequired === undefined &&
    (value.progressOperationId === undefined ||
      isMergeProgressOperationId(value.progressOperationId)) &&
    isContainerPreference(value.preferredContainer) &&
    typeof value.fileName === 'string' &&
    isRecord(p) &&
    typeof p.phase === 'string' &&
    ['idle', 'probing', 'fetching', 'muxing', 'saving', 'verifying'].includes(p.phase) &&
    (p.ratio === null ||
      (typeof p.ratio === 'number' && Number.isFinite(p.ratio) && p.ratio >= 0 && p.ratio <= 1)) &&
    integer(p.readBytes) &&
    (p.totalBytes === null || integer(p.totalBytes)) &&
    typeof p.message === 'string' &&
    flag(value.publicationPending) &&
    flag(value.publicationCommitted) &&
    (value.cancellationRequestedAt === undefined || integer(value.cancellationRequestedAt)) &&
    (value.publicationDownloads === undefined ||
      (Array.isArray(value.publicationDownloads) &&
        (value.publicationDownloads.length === 0 ||
          parsePublicationDownloads(value.publicationDownloads) !== undefined))) &&
    (value.publicationAttempts === undefined ||
      (Array.isArray(value.publicationAttempts) &&
        (value.publicationAttempts.length === 0 ||
          parsePublicationAttempts(value.publicationAttempts) !== undefined))) &&
    (value.requestRuleIds === undefined ||
      (Array.isArray(value.requestRuleIds) &&
        value.requestRuleIds.every(isRequestRuleReference))) &&
    (value.failure === undefined ||
      (isRecord(value.failure) && typeof value.failure.message === 'string')) &&
    (value.plan === undefined ||
      (isRecord(value.plan) && isRecord(value.plan.video) && isRecord(value.plan.audio)))
  );
}

/** A read-only fail-closed view, not a migration. Raw local/session originals
 * remain untouched, including any uncertain publication IDs or private source. */
function blockedStoredJob(value: MergeJobSeed & Record<string, unknown>): MergeJob {
  const job = mergeJobFromSeed(
    {
      id: value.id,
      createdAt:
        Number.isSafeInteger(value.createdAt) && value.createdAt >= 0 ? value.createdAt : 0,
      videoUrl: MERGE_JOB_REDACTED_SOURCE_URL,
      audioUrl: MERGE_JOB_REDACTED_SOURCE_URL,
      ...(value.title === undefined ? {} : { title: value.title }),
      ...(value.ownerTabId === undefined ? {} : { ownerTabId: value.ownerTabId }),
      ...(value.ownerPageUrl === undefined ? {} : { ownerPageUrl: value.ownerPageUrl }),
      ...(value.ownerMediaEpoch === undefined ? {} : { ownerMediaEpoch: value.ownerMediaEpoch }),
    },
    typeof value.fileName === 'string' ? { fileName: value.fileName } : {},
  );
  if (typeof value.viewKey === 'string' && /^[\w-]{1,128}$/u.test(value.viewKey))
    job.viewKey = value.viewKey;
  Object.assign(job, mergeJobRevisionFields(readMergeJobRevision(value.revision)));
  job.updatedAt =
    Number.isSafeInteger(value.updatedAt) && Number(value.updatedAt) >= 0
      ? Number(value.updatedAt)
      : job.createdAt;
  job.state = 'failed';
  job.storageRecoveryRequired = true;
  job.sourceRecoveryRequired = 'unverified';
  job.progress.message = MERGE_JOB_STORAGE_UNVERIFIED_MESSAGE;
  job.failure = {
    code: 'SOURCE_UNREADABLE',
    message: MERGE_JOB_STORAGE_UNVERIFIED_MESSAGE,
    retryable: false,
    canDownloadSeparately: false,
  };
  return job;
}

function assertStoredLifecycleWritable(value: unknown): void {
  if (
    value !== undefined &&
    (!isSeed(value) || !isRecord(value) || !hasValidStoredLifecycle(value))
  )
    throw new Error('MERGE_JOB_STORAGE_UNVERIFIED: ' + MERGE_JOB_STORAGE_UNVERIFIED_MESSAGE);
}

function parseStoredJob(value: unknown): MergeJob | undefined {
  if (!isSeed(value) || !isRecord(value)) return undefined;
  if (!hasValidStoredLifecycle(value)) return blockedStoredJob(value);
  if (isLegacySeedOnly(value)) return mergeJobFromSeed(value);
  const job = value as unknown as MergeJob;
  const publicationDownloads = parsePublicationDownloads(job.publicationDownloads);
  const publicationAttempts = parsePublicationAttempts(job.publicationAttempts);
  const sanitizedJob = { ...job };
  // Never expose an unvalidated ownership journal to recovery. Keeping the
  // raw field via object spread would let malformed strings/objects reach the
  // worker-restart loop even though parsing rejected them.
  delete sanitizedJob.publicationDownloads;
  if (publicationDownloads) sanitizedJob.publicationDownloads = publicationDownloads;
  delete sanitizedJob.publicationAttempts;
  if (publicationAttempts) sanitizedJob.publicationAttempts = publicationAttempts;
  return {
    ...sanitizedJob,
    viewKey:
      typeof job.viewKey === 'string' && /^[\w-]{1,128}$/u.test(job.viewKey)
        ? job.viewKey
        : crypto.randomUUID(),
    ...mergeJobRevisionFields(readMergeJobRevision(job.revision)),
  };
}

/** Validate originals, not parseStoredJob's migration/blocked projections.
 * Returned expiries are observed policy boundaries, never renewed here. */
function strictHistoryDomain(
  local: Record<string, unknown>,
  contexts: Record<string, unknown>,
): number[] | undefined {
  const expiries: number[] = [];
  const matched = new Set<string>();
  for (const [key, raw] of Object.entries(local)) {
    if (
      !strictMergeHistoryJobShape(raw) ||
      !isSeed(raw) ||
      !isRecord(raw) ||
      !hasValidStoredLifecycle(raw) ||
      isLegacySeedOnly(raw) ||
      raw.id !== key.slice(MERGE_JOB_STORAGE_PREFIX.length) ||
      !/^[\w-]{1,128}$/u.test(raw.id) ||
      typeof raw.viewKey !== 'string' ||
      !/^[\w-]{1,128}$/u.test(raw.viewKey) ||
      !isMergeJobRevision(raw.revision) ||
      hasPersistentSensitiveData(raw)
    )
      return undefined;
    const binding = bindingOf(raw);
    if (!binding) return undefined;
    const job = raw as unknown as MergeJob;
    if (
      (isBilibiliMergeJob(job) || binding.version === 3) &&
      (binding.version !== 3 || !bilibiliIdentityMatchesJob(job))
    )
      return undefined;
    const contextKey = contextStorageKey(job.id),
      context = contexts[contextKey];
    if (context === undefined) {
      // A null binding is known absence; a surviving generation is a terminal
      // cleanup witness only for a terminal task, never a resumable source.
      if (binding.generation !== null && !isTerminalWithoutRetrySources(job.state))
        return undefined;
      continue;
    }
    if (!strictMergeHistoryContextShape(context)) return undefined;
    const bound = boundSources(job, raw, context);
    if (!bound) return undefined;
    matched.add(contextKey);
    expiries.push(bound.sources.sourceExpiresAt!);
  }
  return Object.keys(contexts).every((key) => matched.has(key)) ? expiries : undefined;
}

export class ChromeMergeJobStore implements MergeJobStore {
  private readonly queue: StoreQueue;

  constructor(
    private readonly storage: StorageAreaLike = chrome.storage.local,
    private readonly contextStorage: StorageAreaLike = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
    /** Must not call this store. The store owns the queue while current-page
     * verification runs; a missing verifier always fails closed for old Bili sources. */
    private readonly verifyLegacyBilibili?: (job: MergeJob) => Promise<MergeJob | undefined>,
  ) {
    this.queue = sharedStoreQueue(storage, contextStorage);
  }

  /** Private raw persisted-domain proof, not list()/restore() or authorization.
   * Source hashes/native permissions/process owners require their own domains. */
  observeHistoryDomain(
    read: MergeJobHistoryRead,
    live?: () => boolean,
  ): Promise<MergeJobHistoryObservation | undefined> {
    try {
      this.queue.historyObserver ??= createMergeJobHistoryObserver({
        owner: this.queue,
        local: this.storage,
        session: this.contextStorage,
        now: this.now,
        localPrefix: MERGE_JOB_STORAGE_PREFIX,
        sessionPrefix: MERGE_JOB_CONTEXT_STORAGE_PREFIX,
        validate: strictHistoryDomain,
      });
      return this.queue.historyObserver.observe(read, live);
    } catch {
      return Promise.resolve(undefined);
    }
  }
  isHistoryDomainCurrent(handle: MergeJobHistoryObservation): boolean {
    return this.queue.historyObserver?.current(handle) ?? false;
  }
  sameHistoryDomain(a: MergeJobHistoryObservation, b: MergeJobHistoryObservation): boolean {
    return this.queue.historyObserver?.same(a, b) ?? false;
  }
  releaseHistoryDomain(handle: MergeJobHistoryObservation): void {
    this.queue.historyObserver?.release(handle);
  }

  get(id: string): Promise<MergeJob | undefined> {
    return this.serializeOperation(() => this.readJob(id));
  }

  private async readJob(id: string): Promise<MergeJob | undefined> {
    const key = storageKey(id);
    const sensitiveKey = contextStorageKey(id);
    const stored = await this.storage.get(key);
    const storedValue = stored[key];
    const parsed = parseStoredJob(storedValue);
    // A damaged key/value pairing must never rebind another task's sources or
    // cause a migration to write under that embedded task id.
    if (!parsed || parsed.id !== id) return undefined;
    if (parsed.storageRecoveryRequired) return parsed;
    const context = isTerminalWithoutRetrySources(parsed.state)
      ? undefined
      : (await this.contextStorage.get(sensitiveKey))[sensitiveKey];
    return this.restoreJob(parsed, storedValue, context);
  }

  private async restoreJob(
    parsed: MergeJob,
    storedValue: unknown,
    context: unknown,
  ): Promise<MergeJob> {
    if (parsed.storageRecoveryRequired) return parsed;
    if (isBilibiliMergeJob(parsed) || bindingOf(storedValue)?.version === 3)
      return this.restoreBilibiliJob(parsed, storedValue, context);
    const terminal = isTerminalWithoutRetrySources(parsed.state);
    const legacy = isRecord(storedValue) && !Object.hasOwn(storedValue, 'sourceBinding');
    if (legacy) {
      // Only a self-contained record proves its source ownership. Never overlay
      // a legacy session record: a prior half-commit may already have mixed jobs.
      if (!terminal && hasRetainedMergeJobSources(parsed)) {
        await this.writeJob(parsed, true);
        return hydrateSensitiveData(parsed, parseSessionData(parsed));
      }
      const redacted = withoutSensitiveData(parsed);
      if (!terminal) redacted.sourceRecoveryRequired = 'unverified';
      if (!terminal && isRecord(context) && context.version === undefined) {
        // Keep old bytes in session, but fence them from pre-v2 readers too.
        // This write precedes the public marker so interruption is re-entrant.
        await this.contextStorage.set({
          [contextStorageKey(parsed.id)]: { version: 2, generation: null, legacy: context },
        });
      }
      await this.storage.set({
        [storageKey(parsed.id)]: { ...redacted, sourceBinding: { version: 2, generation: null } },
      });
      // Preserve unverifiable old private records, not files/settings/media bodies.
      // Terminal cleanup follows the pre-existing policy, and never rehydrates.
      if (terminal && hasPersistentSensitiveData(storedValue))
        await this.contextStorage.remove(contextStorageKey(parsed.id));
      return redacted;
    }
    const bound = terminal ? undefined : boundSources(parsed, storedValue, context);
    const expired = bound != null && bound.sources.sourceExpiresAt! <= this.now();
    if (expired) await this.contextStorage.remove(contextStorageKey(parsed.id));
    const restored = hydrateSensitiveData(
      withoutSensitiveData(parsed),
      expired ? {} : (bound?.sources ?? {}),
    );
    if (!terminal && !bound) restored.sourceRecoveryRequired = 'unverified';
    return restored;
  }

  private unverifiedBilibiliJob(job: MergeJob): MergeJob {
    return { ...withoutSensitiveData(job), sourceRecoveryRequired: 'unverified' };
  }

  private async restoreBilibiliJob(
    parsed: MergeJob,
    storedValue: unknown,
    context: unknown,
  ): Promise<MergeJob> {
    const binding = bindingOf(storedValue);
    const terminal = isTerminalWithoutRetrySources(parsed.state);
    if (terminal) {
      return binding?.version === 3 && bilibiliIdentityMatchesJob(parsed)
        ? withoutSensitiveData(parsed)
        : this.unverifiedBilibiliJob(parsed);
    }
    if (binding?.version === 3) {
      const bound = boundSources(parsed, storedValue, context);
      if (!bound || bound.sources.sourceExpiresAt! <= this.now())
        return this.unverifiedBilibiliJob(parsed);
      const hydrated = hydrateSensitiveData(withoutSensitiveData(parsed), bound.sources);
      return (await verifyBilibiliJobSources(hydrated))
        ? hydrated
        : this.unverifiedBilibiliJob(parsed);
    }
    // Unknown future formats must not be reinterpreted as either old format.
    if (!isRecord(storedValue) || (Object.hasOwn(storedValue, 'sourceBinding') && !binding))
      return this.unverifiedBilibiliJob(parsed);
    let originalContext = context;
    let original: BoundSources['migrationOriginal'];
    if (
      isRecord(context) &&
      context.version === 3 &&
      isRecord(context.migrationOriginal) &&
      sameSessionSnapshot(context.migrationOriginal.public, storedValue, {
        ignoreObjectKeyOrder: true,
      })
    ) {
      // A source-first migration lost its public ACK. Reconstruct only the
      // original v2 envelope sharing the SAME source list, then verify afresh.
      original = context.migrationOriginal as unknown as NonNullable<
        BoundSources['migrationOriginal']
      >;
      originalContext = original.context
        ? { ...original.context, sources: context.sources }
        : undefined;
    }
    const legacy = !Object.hasOwn(storedValue, 'sourceBinding');
    const bound =
      binding?.version === 2 ? boundSources(parsed, storedValue, originalContext) : undefined;
    const candidate =
      legacy && hasRetainedMergeJobSources(parsed)
        ? parsed
        : bound && bound.sources.sourceExpiresAt! > this.now()
          ? hydrateSensitiveData(withoutSensitiveData(parsed), bound.sources)
          : undefined;
    if (!candidate || !this.verifyLegacyBilibili) return this.unverifiedBilibiliJob(parsed);
    const verified = await this.verifyLegacyBilibili(structuredClone(candidate));
    if (!verified) return this.unverifiedBilibiliJob(parsed);
    const allowed = {
      ...candidate,
      videoStreamIdentity: verified.videoStreamIdentity,
      audioStreamIdentity: verified.audioStreamIdentity,
      repeatSelection: verified.repeatSelection,
      bilibiliIdentity: verified.bilibiliIdentity,
    };
    if (
      !sameSessionSnapshot(allowed, verified, { ignoreObjectKeyOrder: true }) ||
      !(await verifyBilibiliJobSources(verified))
    )
      throw new Error('BILIBILI_MIGRATION_PROOF_INVALID');
    const sources =
      bound?.sources ?? sessionDataFromJob(verified, this.now() + MERGE_JOB_SOURCE_TTL_MS);
    if (!original) {
      const header = isRecord(originalContext) ? { ...originalContext } : undefined;
      if (header) delete header.sources;
      original = { public: structuredClone(storedValue), ...(header ? { context: header } : {}) };
    }
    const next: BoundSources = {
      version: 3,
      generation: crypto.randomUUID(),
      owner: sourceOwner(verified),
      sources,
      migrationOriginal: original,
    };
    // Keep the original bytes until BOTH halves commit. A pre-v3 reader rejects
    // this private envelope even while the old public half is still present.
    await this.contextStorage.set({ [contextStorageKey(parsed.id)]: next });
    const actual = (await this.storage.get(storageKey(parsed.id)))[storageKey(parsed.id)];
    if (!sameSessionSnapshot(actual, storedValue, { ignoreObjectKeyOrder: true }))
      throw new Error('BILIBILI_MIGRATION_REVISION_CHANGED');
    await this.storage.set({
      [storageKey(parsed.id)]: {
        ...withoutSensitiveData(verified),
        sourceBinding: { version: 3, generation: next.generation },
      },
    });
    return verified;
  }

  async save(job: MergeJob): Promise<void> {
    // Own all fields before the first asynchronous boundary. A caller may reuse
    // its progress object immediately after enqueueing this revision.
    const snapshot = captureMergeJobHistoryWork(this.queue, () => structuredClone(job));
    await this.serializeOperation(() => this.writeJob(snapshot));
  }

  async saveIfRevision(job: MergeJob, expectedRevision: MergeJobRevision): Promise<boolean> {
    const snapshot = captureMergeJobHistoryWork(this.queue, () => structuredClone(job));
    return this.serializeOperation(() => this.writeJobIfRevision(snapshot, expectedRevision));
  }

  private async writeJobIfRevision(job: MergeJob, expectedRevision: MergeJobRevision): Promise<boolean> {
    const key = storageKey(job.id);
    const previousValue = (await this.storage.get(key))[key];
    assertStoredLifecycleWritable(previousValue);
    const previous = parseStoredJob(previousValue);
    if (!previous || (previous.revision ?? 0) !== expectedRevision) return false;
    await this.writeJob(job);
    return true;
  }

  private async runCustomOperation<T>(
    produce: () => unknown,
    operation: (snapshot: unknown) => Promise<T>,
  ): Promise<T | { status: 'busy' }> {
    if (this.queue.customOperations >= MERGE_CUSTOM_TERMINAL_MAX_PENDING) return { status: 'busy' };
    this.queue.customOperations++;
    let bytes = 0;
    try {
      // Reserve quantity before metadata projection/reentrant trusted getters.
      // The producer never receives a private source object.
      const input = produce();
      const estimate = estimateSessionBytes(input);
      if (estimate > MERGE_CUSTOM_TERMINAL_MAX_BYTES - this.queue.customBytes)
        return { status: 'busy' };
      bytes = estimate;
      this.queue.customBytes += bytes;
      const snapshot: unknown = structuredClone(input);
      const actual = estimateSessionBytes(snapshot);
      if (actual > MERGE_CUSTOM_TERMINAL_MAX_BYTES - (this.queue.customBytes - bytes))
        return { status: 'busy' };
      this.queue.customBytes += actual - bytes;
      bytes = actual;
      return await this.serializeOperation(() => operation(snapshot));
    } finally {
      this.queue.customOperations--;
      this.queue.customBytes -= bytes;
    }
  }

  private async customPublicJob(value: CustomTerminalContextRequest, supplied?: { raw: unknown }) {
    const raw = supplied
      ? supplied.raw
      : (await this.storage.get(storageKey(value.id)))[storageKey(value.id)];
    assertStoredLifecycleWritable(raw);
    const job = parseStoredJob(raw);
    const binding = bindingOf(raw);
    if (
      !job ||
      job.id !== value.id ||
      !binding ||
      hasPersistentSensitiveData(raw) ||
      (isBilibiliMergeJob(job) && !bilibiliIdentityMatchesJob(job)) ||
      (await deriveCustomSaveOwnerKey(job)) !== value.ownerKey
    )
      return undefined;
    return { raw: raw as Record<string, unknown>, job, binding };
  }

  /** Exact metadata only. No source hydration, TTL, migration or renewal. The
   * native read of one private record is not a total physical allocation cap. */
  async getCustomTerminalContext(
    value: CustomTerminalContextRequest,
  ): Promise<CustomTerminalContextResult> {
    if (this.queue.customOperations >= MERGE_CUSTOM_TERMINAL_MAX_PENDING) return { status: 'busy' };
    return this.runCustomOperation(
      () => ({
        id: value.id, ownerKey: value.ownerKey,
        ...(value.progressOperationId === undefined ? {} : { progressOperationId: value.progressOperationId }),
      }),
      async (owned) => {
        const snapshot = owned as CustomTerminalContextRequest;
        assertCustomOwnerRequest(snapshot);
        const key = storageKey(snapshot.id);
        const stored = await this.storage.get(key);
        if (!Object.hasOwn(stored, key)) return { status: 'missing' } as const;
        const current = await this.customPublicJob(snapshot, { raw: stored[key] });
        if (!current) return { status: 'conflict' } as const;
        if (!customTerminalOperationMatches(snapshot, current.job))
          return { status: 'operation-mismatch' } as const;
        const privateValue = (await this.contextStorage.get(contextStorageKey(snapshot.id)))[
          contextStorageKey(snapshot.id)
        ];
        const context = await this.customPrivateContext(
          current.binding,
          privateValue,
          snapshot,
          current.job,
        );
        if (!context) return { status: 'conflict' } as const;
        return { status: 'ready', job: current.job, context } as const;
      },
    );
  }

  private async customPrivateContext(
    binding: SourceBinding,
    value: unknown,
    owner: CustomTerminalContextRequest,
    job: MergeJob,
  ): Promise<CustomTerminalContext | undefined> {
    // Only an already committed completed owner explains an absent private
    // original. Missing refs must not license a new terminal ACK or orphan cleanup.
    if (value === undefined && (job.state !== 'completed' || job.publicationCommitted !== true))
      return undefined;
    if (value === undefined)
      return {
        sourceBinding: binding,
        privateGeneration: null,
        privateOwnerFingerprint: null,
        requestRuleIds: [],
      };
    if (
      !binding.generation ||
      !isRecord(value) ||
      value.version !== binding.version ||
      value.generation !== binding.generation ||
      !isRecord(value.owner) ||
      !isRecord(value.sources)
    )
      return undefined;
    if ((await deriveCustomSaveOwnerKey(value.owner as unknown as MergeJob)) !== owner.ownerKey)
      return undefined;
    const metadata = canonicalCustomMetadata(value.owner);
    if (metadata.length > 512 * 1024) throw new Error('CUSTOM_TERMINAL_OWNER_METADATA_INVALID');
    return {
      sourceBinding: binding,
      privateGeneration: binding.generation,
      privateOwnerFingerprint: await customMetadataHash(metadata),
      requestRuleIds: customRuleReferences(value.sources.requestRuleIds, owner.id),
    };
  }

  /** Trusted v2 received-result only. The caller's exact journal validates the
   * request/receipt; these IDs do not introduce a new durable job schema. */
  async trySaveCustomTerminalIfRevision(
    value: CustomTerminalUpdate,
  ): Promise<CustomTerminalWriteResult> {
    if (this.queue.customOperations >= MERGE_CUSTOM_TERMINAL_MAX_PENDING) return { status: 'busy' };
    const produce = () => ({
      id: value.id,
      ownerKey: value.ownerKey,
      ...(value.progressOperationId === undefined ? {} : { progressOperationId: value.progressOperationId }),
      requestId: value.requestId,
      receiptId: value.receiptId,
      expectedRevision: value.expectedRevision,
      updatedAt: value.updatedAt,
      state: value.state,
      publicationCommitted: value.publicationCommitted,
      outputSizeBytes: value.outputSizeBytes,
      message: value.message,
      failure: value.state === 'failed' ? value.failure : undefined,
      context: customContextSnapshot(value.context, value.id),
      requestRulesReleased: value.requestRulesReleased,
    });
    return this.runCustomOperation(produce, async (owned) => {
      const snapshot = owned as CustomTerminalUpdate;
      this.assertCustomTerminalUpdate(snapshot);
      const current = await this.customPublicJob(snapshot);
      if (current && !customTerminalOperationMatches(snapshot, current.job))
        return { status: 'operation-mismatch' } as const;
      if (
        !current ||
        (current.job.revision ?? 0) !== snapshot.expectedRevision ||
        !sameSessionSnapshot(current.binding, snapshot.context.sourceBinding)
      )
        return { status: 'conflict' } as const;
      const privateValue = (await this.contextStorage.get(contextStorageKey(snapshot.id)))[
        contextStorageKey(snapshot.id)
      ];
      const actual = await this.customPrivateContext(
        current.binding,
        privateValue,
        snapshot,
        current.job,
      );
      if (!actual) return { status: 'conflict' } as const;
      if (privateValue !== undefined) {
        if (
          !actual ||
          actual.privateGeneration !== snapshot.context.privateGeneration ||
          actual.privateOwnerFingerprint !== snapshot.context.privateOwnerFingerprint ||
          !sameCustomReferences(actual.requestRuleIds, snapshot.context.requestRuleIds)
        )
          return { status: 'conflict' } as const;
      }
      const preserve =
        snapshot.state === 'failed' &&
        ['completed', 'failed', 'cancelled', 'blocked_drm'].includes(current.job.state);
      let raw = current.raw;
      if (!preserve) {
        const next = { ...raw };
        if (current.job.state !== 'completed') {
          next.state = snapshot.state;
          next.publicationCommitted =
            current.job.publicationCommitted === true || snapshot.publicationCommitted;
          next.progress = {
            ...current.job.progress,
            ratio: snapshot.state === 'completed' ? 1 : null,
            message: redactMessage(snapshot.message),
          };
          if (snapshot.state === 'completed') {
            next.outputSizeBytes = snapshot.outputSizeBytes;
            next.publicationPending = false;
            delete next.resumeState;
          } else
            next.failure = {
              ...snapshot.failure!,
              message: redactMessage(snapshot.failure!.message),
            };
        }
        if (snapshot.state === 'completed') {
          delete next.failure;
          delete next.cancellationFailure;
        }
        if (!sameSessionSnapshot(raw, next, { ignoreObjectKeyOrder: true, allowUndefined: true })) {
          Object.assign(next, advanceMergeJobRevision(snapshot.expectedRevision));
          next.updatedAt = snapshot.updatedAt;
          assertStoredLifecycleWritable(next);
          assertMergeJobWriteAllowed(current.job, next as unknown as MergeJob);
          await this.storage.set({ [storageKey(snapshot.id)]: next });
          raw = next;
        }
      }
      await this.retireCustomPrivateContext(snapshot, parseStoredJob(raw)!);
      return { status: 'committed', job: parseStoredJob(raw)! } as const;
    });
  }

  private assertCustomTerminalUpdate(value: CustomTerminalUpdate): void {
    assertCustomOwnerRequest(value);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
    const context = value.context;
    if (
      !uuid.test(value.requestId) ||
      !uuid.test(value.receiptId) ||
      !isMergeJobRevision(value.expectedRevision) ||
      !Number.isSafeInteger(value.updatedAt) ||
      value.updatedAt < 0 ||
      !['completed', 'failed'].includes(value.state) ||
      typeof value.publicationCommitted !== 'boolean' ||
      value.requestRulesReleased !== true ||
      typeof value.message !== 'string' ||
      !bindingOf({ sourceBinding: context.sourceBinding }) ||
      (context.privateGeneration !== null && !uuid.test(context.privateGeneration)) ||
      (context.privateOwnerFingerprint !== null &&
        !/^[a-f0-9]{64}$/u.test(context.privateOwnerFingerprint)) ||
      (context.privateGeneration === null) !== (context.privateOwnerFingerprint === null) ||
      (context.privateGeneration === null && context.requestRuleIds.length !== 0)
    )
      throw new Error('CUSTOM_TERMINAL_UPDATE_INVALID');
    if (
      value.state === 'completed' &&
      (!value.publicationCommitted ||
        !Number.isSafeInteger(value.outputSizeBytes) ||
        (value.outputSizeBytes ?? 0) <= 0)
    )
      throw new Error('CUSTOM_TERMINAL_SUCCESS_INVALID');
    if (
      value.state === 'failed' &&
      (!isRecord(value.failure) ||
        typeof value.failure.message !== 'string' ||
        typeof value.failure.code !== 'string' ||
        typeof value.failure.retryable !== 'boolean' ||
        typeof value.failure.canDownloadSeparately !== 'boolean')
    )
      throw new Error('CUSTOM_TERMINAL_FAILURE_INVALID');
  }

  private async retireCustomPrivateContext(
    value: CustomTerminalUpdate,
    job: MergeJob,
  ): Promise<void> {
    const fresh = await this.customPublicJob(value);
    if (!fresh || !customTerminalOperationMatches(value, fresh.job) ||
        !sameSessionSnapshot(fresh.binding, value.context.sourceBinding))
      throw new Error('CUSTOM_TERMINAL_CLEANUP_OWNER_CHANGED');
    const key = contextStorageKey(value.id);
    const privateValue = (await this.contextStorage.get(key))[key];
    const context = await this.customPrivateContext(fresh.binding, privateValue, value, fresh.job);
    if (privateValue === undefined && context) return;
    if (
      !context ||
      context.privateGeneration !== value.context.privateGeneration ||
      context.privateOwnerFingerprint !== value.context.privateOwnerFingerprint ||
      !sameCustomReferences(context.requestRuleIds, value.context.requestRuleIds)
    )
      throw new Error('CUSTOM_TERMINAL_CLEANUP_CONTEXT_CHANGED');
    const canonicalOwner = canonicalCustomMetadata((privateValue as Record<string, unknown>).owner);
    const matches = (raw: unknown) => {
      if (
        !isRecord(raw) ||
        raw.version !== value.context.sourceBinding.version ||
        raw.generation !== value.context.privateGeneration ||
        !isRecord(raw.owner) ||
        !isRecord(raw.sources) ||
        canonicalCustomMetadata(raw.owner) !== canonicalOwner
      )
        return false;
      try {
        return sameCustomReferences(
          customRuleReferences(raw.sources.requestRuleIds, value.id),
          value.context.requestRuleIds,
        );
      } catch {
        return false;
      }
    };
    if (isTerminalWithoutRetrySources(job.state)) {
      if (!this.contextStorage.removePreparedIf)
        throw new Error('CUSTOM_TERMINAL_CONDITIONAL_STORAGE_REQUIRED');
      const removed = await this.contextStorage.removePreparedIf(
        { writeClass: 'critical', maxBytes: estimateSessionBytes({ [key]: true }) },
        () => key,
        (raw) => {
          if (raw === undefined) return false;
          if (!matches(raw)) throw new Error('CUSTOM_TERMINAL_CLEANUP_CONTEXT_CHANGED');
          return true;
        },
      );
      if (!removed && (await this.contextStorage.get(key))[key] !== undefined)
        throw new Error('CUSTOM_TERMINAL_CLEANUP_CONTEXT_CHANGED');
      return;
    }
    if (!this.contextStorage.updatePreparedWithSnapshot)
      throw new Error('CUSTOM_TERMINAL_CONDITIONAL_STORAGE_REQUIRED');
    // One encoded estimate precedes preparation, not a claim about native read
    // heap peaks. Failed retry sources remain intact; no truncation or eviction.
    const bytes = estimateSessionBytes({ [key]: privateValue });
    if (bytes > MERGE_CUSTOM_TERMINAL_MAX_BYTES - this.queue.customBytes)
      throw new CustomTerminalBusyError('cleanup');
    this.queue.customBytes += bytes;
    try {
      const expiry = this.now() + MERGE_JOB_FAILED_SOURCE_TTL_MS;
      await this.contextStorage.updatePreparedWithSnapshot(
        { writeClass: 'critical', maxBytes: bytes },
        () => [key],
        (current) => {
          const raw = current[key];
          if (raw === undefined) throw new Error('CUSTOM_TERMINAL_CLEANUP_CONTEXT_CHANGED');
          if (!matches(raw)) throw new Error('CUSTOM_TERMINAL_CLEANUP_CONTEXT_CHANGED');
          const sources = {
            ...((raw as Record<string, unknown>).sources as Record<string, unknown>),
          };
          const existing = sources.sourceExpiresAt;
          if (typeof existing !== 'number' || !Number.isSafeInteger(existing) || existing < 0)
            throw new Error('CUSTOM_TERMINAL_CLEANUP_EXPIRY_INVALID');
          sources.sourceExpiresAt = Math.min(existing, expiry);
          delete sources.requestRuleIds;
          const next = { ...(raw as Record<string, unknown>), sources };
          return sameSessionSnapshot(raw, next, { ignoreObjectKeyOrder: true })
            ? undefined
            : { [key]: next };
        },
      );
    } finally {
      this.queue.customBytes -= bytes;
    }
  }

  /** Opt-in ordinary progress only. Lifecycle/ratio=1/publication writes must
   * retain save/saveIfRevision; BUSY is not a terminal acknowledgement. Capture
   * only this small patch, never another full private source/plan snapshot. */
  async trySaveProgressIfRevision(update: MergeProgressUpdate): Promise<MergeProgressWriteResult> {
    if (this.queue.progressSnapshots >= MERGE_PROGRESS_MAX_PENDING) return { status: 'busy' };
    const patch: MergeProgressUpdate = captureMergeJobHistoryWork(this.queue, () => ({
      id: update.id,
      viewKey: update.viewKey,
      state: update.state,
      expectedRevision: update.expectedRevision,
      updatedAt: update.updatedAt,
      progress: update.progress,
    }));
    return this.withProgressSnapshot(patch, (snapshot) =>
      this.serializeOperation(() => this.writeProgressIfRevision(snapshot)),
    );
  }

  /** A worker event reads and writes its revision in one FIFO operation. */
  commitObservedProgress(
    { jobId, progress }: ObservedMergeProgress,
    project: (
      current: MergeJob,
      progress: RemuxProgress,
    ) => { job: MergeJob; full: boolean } | undefined,
  ): Promise<MergeProgressWriteResult> {
    return this.serializeOperation(async () => {
      const current = await this.readJob(jobId);
      const next = current && project(current, progress);
      if (!current || !next) return { status: 'conflict' };
      const expectedRevision = current.revision ?? 0;
      if (next.full) {
        return (await this.writeJobIfRevision(next.job, expectedRevision))
          ? { status: 'committed', job: next.job }
          : { status: 'conflict' };
      }
      return this.withProgressSnapshot(
        {
          id: current.id,
          viewKey: current.viewKey,
          state: current.state,
          expectedRevision,
          updatedAt: next.job.updatedAt,
          progress: next.job.progress,
        },
        (snapshot) => this.writeProgressIfRevision(snapshot),
      );
    });
  }

  /** Apply an observed lifecycle change against the current job in the storage queue. */
  commitObservedLifecycle(
    id: string,
    project: (current: MergeJob) => MergeJob | undefined,
  ): Promise<MergeJob | undefined> {
    return this.serializeOperation(async () => {
      const current = await this.readJob(id);
      if (!current) return;
      const next = project(current);
      if (next && (await this.writeJobIfRevision(next, current.revision ?? 0))) return next;
    });
  }

  private async withProgressSnapshot(
    input: MergeProgressUpdate,
    write: (snapshot: MergeProgressUpdate) => Promise<MergeProgressWriteResult>,
  ): Promise<MergeProgressWriteResult> {
    if (this.queue.progressSnapshots >= MERGE_PROGRESS_MAX_PENDING) return { status: 'busy' };
    let bytes = captureMergeJobHistoryWork(this.queue, () => estimateSessionBytes(input));
    // Recheck after estimation too: trusted producer data can reenter through
    // toJSON/getters. This remains a JSON estimate, not a hostile object guard.
    if (
      this.queue.progressSnapshots >= MERGE_PROGRESS_MAX_PENDING ||
      bytes > MERGE_PROGRESS_MAX_QUEUED_BYTES - this.queue.progressBytes
    )
      return { status: 'busy' };
    this.queue.progressSnapshots++;
    this.queue.progressBytes += bytes;
    try {
      const snapshot = structuredClone(input);
      const ownedBytes = estimateSessionBytes(snapshot);
      if (ownedBytes > MERGE_PROGRESS_MAX_QUEUED_BYTES - (this.queue.progressBytes - bytes))
        return { status: 'busy' };
      this.queue.progressBytes += ownedBytes - bytes;
      bytes = ownedBytes;
      return await write(snapshot);
    } finally {
      this.queue.progressSnapshots--;
      this.queue.progressBytes -= bytes;
    }
  }

  private async writeProgressIfRevision(
    snapshot: MergeProgressUpdate,
  ): Promise<MergeProgressWriteResult> {
    if (
      !isMergeJobRevision(snapshot.expectedRevision) ||
      !Number.isSafeInteger(snapshot.updatedAt) ||
      snapshot.updatedAt < 0
    )
      throw new Error('Invalid advisory merge progress revision/time');
    const key = storageKey(snapshot.id);
    const previousValue = (await this.storage.get(key))[key];
    assertStoredLifecycleWritable(previousValue);
    const current = parseStoredJob(previousValue);
    if (
      !current ||
      current.id !== snapshot.id ||
      !bindingOf(previousValue) ||
      !mergeJobAcceptsWork(current) ||
      !['resolving', 'fetching', 'muxing', 'saving', 'verifying'].includes(current.state) ||
      current.state !== snapshot.state ||
      current.viewKey !== snapshot.viewKey ||
      (current.revision ?? 0) !== snapshot.expectedRevision
    )
      return { status: 'conflict' };
    // Public-only patch: do not migrate, expire, quarantine or renew source
    // contexts as a side effect of progress or a failed CAS. Preserve the
    // exact binding and all lifecycle/publication fields read in this FIFO.
    const progress = {
      ...snapshot.progress,
      message: redactMessage(snapshot.progress.message),
    };
    const revisionFields = advanceMergeJobRevision(snapshot.expectedRevision);
    const job: MergeJob = {
      ...current,
      progress,
      ...revisionFields,
      updatedAt: snapshot.updatedAt,
    };
    const value = {
      ...(previousValue as Record<string, unknown>),
      progress,
      ...revisionFields,
      updatedAt: job.updatedAt,
    };
    assertStoredLifecycleWritable(value);
    await this.storage.set({ [key]: value });
    return { status: 'committed', job };
  }

  private async captureTerminalCleanup(
    job: MergeJob,
    previous: MergeJob | undefined,
    previousValue: unknown,
    version: 2 | 3,
  ): Promise<TerminalCleanupContext> {
    const ownerKey = await deriveCustomSaveOwnerKey(job);
    if (previous && (await deriveCustomSaveOwnerKey(previous)) !== ownerKey)
      throw new Error('MERGE_TERMINAL_CLEANUP_UNVERIFIED');
    const sourceBinding = bindingOf(previousValue) ?? { version, generation: null };
    const key = contextStorageKey(job.id);
    const raw = (await this.contextStorage.get(key))[key];
    if (raw === undefined)
      return { sourceBinding, ownerKey, privateOwner: null, requestRuleIds: [] };
    // A historical null tombstone cannot identify a surviving private original.
    // Never infer ownership from a same key or hydrate its source/media body.
    if (
      !previous ||
      !sourceBinding.generation ||
      !isRecord(raw) ||
      raw.version !== sourceBinding.version ||
      raw.generation !== sourceBinding.generation ||
      !isRecord(raw.owner) ||
      !isRecord(raw.sources) ||
      (await deriveCustomSaveOwnerKey(raw.owner as unknown as MergeJob)) !== ownerKey
    )
      throw new Error('MERGE_TERMINAL_CLEANUP_UNVERIFIED');
    if (
      !isTerminalWithoutRetrySources(previous.state) &&
      !sameSessionSnapshot(raw.owner, sourceOwner(previous), { ignoreObjectKeyOrder: true })
    )
      throw new Error('MERGE_TERMINAL_CLEANUP_UNVERIFIED');
    const privateOwner = canonicalCustomMetadata(raw.owner);
    if (privateOwner.length > 512 * 1024) throw new Error('MERGE_TERMINAL_CLEANUP_UNVERIFIED');
    return {
      sourceBinding,
      ownerKey,
      privateOwner,
      requestRuleIds: customRuleReferences(raw.sources.requestRuleIds, job.id),
    };
  }

  private async retireTerminalCleanup(
    job: MergeJob,
    context: TerminalCleanupContext,
  ): Promise<void> {
    const key = contextStorageKey(job.id);
    const publicValue = (await this.storage.get(storageKey(job.id)))[storageKey(job.id)];
    const current = parseStoredJob(publicValue);
    if (
      !current ||
      !isTerminalWithoutRetrySources(current.state) ||
      !sameSessionSnapshot(bindingOf(publicValue), context.sourceBinding) ||
      (await deriveCustomSaveOwnerKey(current)) !== context.ownerKey
    )
      throw new Error('MERGE_TERMINAL_CLEANUP_CONTEXT_CHANGED');
    if (context.privateOwner === null) {
      if ((await this.contextStorage.get(key))[key] !== undefined)
        throw new Error('MERGE_TERMINAL_CLEANUP_CONTEXT_CHANGED');
      return;
    }
    if (!this.contextStorage.removePreparedIf)
      throw new Error('MERGE_TERMINAL_CONDITIONAL_STORAGE_REQUIRED');
    const removed = await this.contextStorage.removePreparedIf(
      { writeClass: 'critical', maxBytes: estimateSessionBytes({ [key]: true }) },
      () => key,
      (raw) => {
        if (raw === undefined) return false;
        if (
          !isRecord(raw) ||
          raw.version !== context.sourceBinding.version ||
          raw.generation !== context.sourceBinding.generation ||
          !isRecord(raw.owner) ||
          !isRecord(raw.sources) ||
          canonicalCustomMetadata(raw.owner) !== context.privateOwner ||
          !sameCustomReferences(
            customRuleReferences(raw.sources.requestRuleIds, job.id),
            context.requestRuleIds,
          )
        )
          throw new Error('MERGE_TERMINAL_CLEANUP_CONTEXT_CHANGED');
        return true;
      },
    );
    if (!removed && (await this.contextStorage.get(key))[key] !== undefined)
      throw new Error('MERGE_TERMINAL_CLEANUP_CONTEXT_CHANGED');
  }

  private async writeJob(job: MergeJob, migratingSelfContainedLegacy = false): Promise<void> {
    assertStoredLifecycleWritable(job);
    job.requestRuleIds?.forEach((ref) => {
      assertRequestRuleOwner(ref, job.id);
      if (typeof ref !== 'number' && ref.scope !== 'merge')
        throw new Error('MERGE_RULE_SCOPE_MISMATCH');
    });
    const previousValue = (await this.storage.get(storageKey(job.id)))[storageKey(job.id)];
    assertStoredLifecycleWritable(previousValue);
    const previous = parseStoredJob(previousValue);
    if (
      isRecord(previousValue) &&
      Object.hasOwn(previousValue, 'sourceBinding') &&
      !bindingOf(previousValue)
    )
      throw new Error('MERGE_SOURCE_BINDING_VERSION_UNSUPPORTED');
    assertMergeJobWriteAllowed(previous, job);
    if (typeof previous?.revision === 'string' &&
        compareMergeJobRevisions(readMergeJobRevision(job.revision), previous.revision) < 0)
      throw new Error('MERGE_JOB_STALE_REVISION');
    const bilibili = isBilibiliMergeJob(job) || bindingOf(previousValue)?.version === 3;
    const sensitiveKey = contextStorageKey(job.id);
    const retainSensitive =
      !isTerminalWithoutRetrySources(job.state) && hasRetainedMergeJobSources(job);
    if (bilibili && retainSensitive && !(await verifyBilibiliJobSources(job)))
      throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
    if (
      bilibili &&
      !retainSensitive &&
      !bilibiliIdentityMatchesJob(job) &&
      job.sourceRecoveryRequired !== 'unverified'
    )
      // Reject a copied terminal owner before committing or releasing the only
      // private original. Explicitly unverified legacy reads use quarantine.
      throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);

    const publicJob = withoutSensitiveData(job);
    if (!retainSensitive && job.sourceRecoveryRequired && !isTerminalWithoutRetrySources(job.state))
      publicJob.sourceRecoveryRequired = job.sourceRecoveryRequired;
    let nextContext: BoundSources | undefined;
    if (retainSensitive) {
      const storedContext = (await this.contextStorage.get(sensitiveKey))[sensitiveKey];
      const existingBound = previous && boundSources(previous, previousValue, storedContext);
      const sameOwner =
        existingBound &&
        sameSessionSnapshot(existingBound.owner, sourceOwner(job), { ignoreObjectKeyOrder: true });
      const existing = sameOwner ? existingBound.sources : {};
      const currentTime = this.now();
      const existingExpiry =
        existing.sourceExpiresAt != null && existing.sourceExpiresAt > currentTime
          ? existing.sourceExpiresAt
          : undefined;
      const baseExpiry = existingExpiry ?? currentTime + MERGE_JOB_SOURCE_TTL_MS;
      const sourceExpiresAt =
        job.state === 'failed'
          ? Math.min(baseExpiry, currentTime + MERGE_JOB_FAILED_SOURCE_TTL_MS)
          : baseExpiry;
      const sources = sessionDataFromJob(job, sourceExpiresAt);
      nextContext = {
        version: bilibili ? 3 : 2,
        generation:
          sameOwner && sameSessionSnapshot(existing, sources, { ignoreObjectKeyOrder: true })
            ? existingBound.generation
            : crypto.randomUUID(),
        owner: sourceOwner(job),
        sources,
        ...(existingBound?.migrationOriginal
          ? { migrationOriginal: existingBound.migrationOriginal }
          : {}),
      };
    }
    const boundPublic = {
      ...publicJob,
      sourceBinding: { version: bilibili ? 3 : 2, generation: nextContext?.generation ?? null },
    };
    if (bilibili && !retainSensitive && job.sourceRecoveryRequired === 'unverified') {
      // Preserve unverifiable originals behind a v3 quarantine fence. Never
      // leave a readable v2 private record for an older reader after upgrading.
      const storedContext = (await this.contextStorage.get(sensitiveKey))[sensitiveKey];
      if (
        previousValue !== undefined &&
        !(
          isRecord(storedContext) &&
          storedContext.version === 3 &&
          storedContext.generation === null &&
          isRecord(storedContext.quarantine)
        )
      ) {
        await this.contextStorage.set({
          [sensitiveKey]: {
            version: 3,
            generation: null,
            quarantine: {
              public: previousValue,
              ...(storedContext !== undefined ? { context: storedContext } : {}),
            },
          },
        });
      }
      await this.storage.set({ [storageKey(job.id)]: boundPublic });
      return;
    }
    if (migratingSelfContainedLegacy && nextContext) {
      // Preserve the only verifiable copy until private persistence succeeds.
      // If the following public scrub fails, a retry uses the self-contained
      // legacy record, never this as-yet uncommitted private generation.
      await this.contextStorage.set({ [sensitiveKey]: nextContext });
      await this.storage.set({ [storageKey(job.id)]: boundPublic });
      return;
    }
    if (isTerminalWithoutRetrySources(job.state)) {
      const cleanup = await this.captureTerminalCleanup(
        job,
        previous,
        previousValue,
        bilibili ? 3 : 2,
      );
      // Keep the old valid generation as a tombstone. It remains the cleanup
      // witness after the public commit and does not make terminal reads hydrate.
      boundPublic.sourceBinding = cleanup.sourceBinding;
      const alreadyTerminal = previous && isTerminalWithoutRetrySources(previous.state);
      // A retry must not erase publication refs before private cleanup settles.
      if (alreadyTerminal) await this.retireTerminalCleanup(job, cleanup);
      await this.storage.set({ [storageKey(job.id)]: boundPublic });
      if (!alreadyTerminal) await this.retireTerminalCleanup(job, cleanup);
      return;
    }
    // A failed second write leaves a new public generation plus an old private
    // generation. Reads reject that pair even after process/worker loss.
    await this.storage.set({ [storageKey(job.id)]: boundPublic });
    if (nextContext) {
      // Re-read after the public commit, including for progress-only dedup.
      const actual = (await this.contextStorage.get(sensitiveKey))[sensitiveKey];
      if (!sameSessionSnapshot(actual, nextContext, { ignoreObjectKeyOrder: true }))
        await this.contextStorage.set({ [sensitiveKey]: nextContext });
    } else if (!publicJob.sourceRecoveryRequired) {
      await this.contextStorage.remove(sensitiveKey);
    }
  }

  async remove(id: string): Promise<void> {
    await this.serializeOperation(async () => {
      assertStoredLifecycleWritable((await this.storage.get(storageKey(id)))[storageKey(id)]);
      // Keep the same-ID queue until both areas settle. A late deletion
      // must not erase a replacement saved after the other area failed.
      const removals = [
        Promise.resolve().then(() => this.storage.remove(storageKey(id))),
        Promise.resolve().then(() => this.contextStorage.remove(contextStorageKey(id))),
      ];
      try {
        await Promise.all(removals);
      } catch (error) {
        await Promise.allSettled(removals);
        throw error;
      }
    });
  }

  list(): Promise<MergeJob[]> {
    return this.serializeOperation(() => this.readJobs());
  }

  private async readJobs(): Promise<MergeJob[]> {
    // Do not copy unrelated download history or tab/session bodies to list jobs.
    // Older Chrome may need a local-only enumeration fallback; contexts always
    // use explicit matching keys and are never fetched with get(null).
    const stored = this.storage.getKeys
      ? await readBatches(
          this.storage,
          (await this.storage.getKeys()).filter((key) => key.startsWith(MERGE_JOB_STORAGE_PREFIX)),
        )
      : await this.storage.get(null);
    const entries = Object.entries(stored)
      .filter(([key]) => key.startsWith(MERGE_JOB_STORAGE_PREFIX))
      .map(([key, value]) => ({ key, value, job: parseStoredJob(value) }))
      .filter(
        (entry): entry is { key: string; value: unknown; job: MergeJob } =>
          entry.job !== undefined &&
          entry.job.id === entry.key.slice(MERGE_JOB_STORAGE_PREFIX.length),
      );
    const storedContexts = await readBatches(
      this.contextStorage,
      entries
        .filter(
          ({ job }) => !job.storageRecoveryRequired && !isTerminalWithoutRetrySources(job.state),
        )
        .map(({ job }) => contextStorageKey(job.id)),
    );
    const jobs: MergeJob[] = [];
    for (const { value, job } of entries)
      jobs.push(await this.restoreJob(job, value, storedContexts[contextStorageKey(job.id)]));
    return jobs.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private serializeOperation<T>(operation: () => Promise<T>): Promise<T> {
    const ticket = beginMergeJobHistoryWork(this.queue);
    let result: Promise<T>;
    try {
      result = this.queue.tail.then(operation, operation);
    } catch (error) {
      endMergeJobHistoryWork(this.queue, ticket);
      throw error;
    }
    this.queue.tail = result.then(
      () => {
        endMergeJobHistoryWork(this.queue, ticket);
      },
      () => {
        endMergeJobHistoryWork(this.queue, ticket);
      },
    );
    return result;
  }
}

/** Persist a seed without ever placing captured request headers in storage.local. */
export async function saveMergeJobSeed(
  seed: MergeJobSeed,
  storage: StorageAreaLike = chrome.storage.local,
  contextStorage: StorageAreaLike = budgetedSessionStorage,
): Promise<MergeJob> {
  const job = captureMergeJobHistoryWork(sharedStoreQueue(storage, contextStorage), () =>
    mergeJobFromSeed(seed),
  );
  const store = new ChromeMergeJobStore(storage, contextStorage);
  await store.save(job);
  return job;
}

export class MemoryMergeJobStore implements MergeJobStore {
  private readonly jobs = new Map<string, MergeJob>();

  constructor(initial: MergeJob[] = []) {
    for (const job of initial) this.jobs.set(job.id, structuredClone(job));
  }

  async get(id: string): Promise<MergeJob | undefined> {
    const job = this.jobs.get(id);
    return job ? structuredClone(job) : undefined;
  }

  async save(job: MergeJob): Promise<void> {
    this.jobs.set(job.id, structuredClone(job));
  }

  async saveIfRevision(job: MergeJob, expectedRevision: MergeJobRevision): Promise<boolean> {
    const current = this.jobs.get(job.id);
    if (!current || (current.revision ?? 0) !== expectedRevision) return false;
    this.jobs.set(job.id, structuredClone(job));
    return true;
  }

  async remove(id: string): Promise<void> {
    this.jobs.delete(id);
  }

  async list(): Promise<MergeJob[]> {
    return [...this.jobs.values()]
      .map((job) => structuredClone(job))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
