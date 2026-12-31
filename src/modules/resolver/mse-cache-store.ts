import {
  cachePublicationClock,
  isCacheSnapshotLimit,
  isMseCacheHostResponse,
  isMseCacheHostRequest,
  isMseCacheHostProgress,
  MSE_CACHE_HOST_AUTH_PORT_PREFIX,
  MSE_CACHE_HOST_CONNECT,
  MSE_CACHE_HOST_PROTOCOL_VERSION,
  MSE_CACHE_PUBLICATION_ADMISSION_MS,
  type MseCacheHostRequest,
  type MseCacheHostResponse,
  type MseCacheHostProgress,
} from './mse-cache-host-protocol';
import type {
  CapturedBlobRemuxResult,
  MergeContainerPreference,
  FileSystemFileHandleLike,
  FileSystemWritableLike,
  MergeFailureDetail,
} from '../merge';
import type { CompletedStandardSeparateOutput, StandardSeparateOutputKind } from '../exports';

/**
 * Binary storage used by the MSE capture runtime.
 *
 * The runtime keeps only timing/index metadata in memory. Chromium builds write
 * media bytes to OPFS so a long video does not grow the tab heap linearly.
 * Tests and browsers without OPFS fall back to the in-memory implementation.
 */
export interface MseCacheChunkStore {
  readonly kind: 'opfs' | 'memory';
  append(
    sessionId: string,
    trackId: string,
    bytes: ArrayBuffer,
  ): MseCacheAppendResult | Promise<MseCacheAppendResult>;
  getBlob(sessionId: string, trackId: string, mime: string, maxBytes?: number): Promise<Blob>;
  /** Release only after every derived view/normalizer/encoder has finished reading. */
  releaseBlob?(blob: Blob): Promise<void>;
  clearSession(sessionId: string): Promise<void>;
  downloadTrack?(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes: number,
    filename: string,
  ): Promise<MseCacheDownloadResult>;
  createStandardTrackOutput?(
    sessionId: string,
    parts: readonly MseCacheStandardTrackPart[],
    outputId: string,
    kind: StandardSeparateOutputKind,
    signal?: AbortSignal,
    window?: MseCacheStandardAudioWindow,
  ): Promise<MseCacheStandardTrackOutput>;
  createMergeOutput?(
    sessionId: string,
    outputId: string,
    filename: string,
    mime: string,
  ): Promise<MseCacheMergeOutput>;
  createMergedTrackOutput?(
    sessionId: string,
    outputId: string,
    options: MseCacheMergedTrackOptions,
  ): Promise<MseCacheMergeOutput & { result: CapturedBlobRemuxResult }>;
  dispose?(): void | Promise<void>;
}

export interface MseCacheAppendResult {
  persistedBytes: number;
  availableBytes?: number;
}

export type MseCacheDownloadResult =
  { downloadId: number; completedBytes?: number } | { customSaved: true };

export interface MseCacheOutputDownloadOptions {
  pageUrl?: string;
  saveAs?: boolean;
  confirmCompletion?: true;
}

/** Immutable click-time boundaries for one logical SourceBuffer/changeType track. */
export interface MseCacheStandardTrackPart {
  trackId: string;
  mime: string;
  maxBytes: number;
  firstSequence: number;
}

export interface MseCacheStandardAudioWindow {
  appendWindowEndUs: number;
  videoParts: readonly MseCacheStandardTrackPart[];
}

function projectExportParts(parts: readonly MseCacheStandardTrackPart[]) {
  return parts.map(({ trackId, mime, maxBytes, firstSequence }) => ({
    trackId,
    mime,
    maxBytes,
    firstSequence,
  }));
}

export interface MseCacheMergedTrackOptions {
  videoParts: readonly MseCacheStandardTrackPart[];
  audioParts: readonly MseCacheStandardTrackPart[];
  mediaGroupId: string;
  preferredContainer: MergeContainerPreference;
  appendWindowEndUs?: number;
  signal?: AbortSignal;
  onProgress?: (progress: MseCacheHostProgress['progress']) => void;
}

/**
 * A temporary, extension-origin output used by the cache remuxer. Writes are
 * forwarded in bounded chunks to OPFS; only the final browser download is
 * exposed outside the cache host.
 */
export interface MseCacheMergeOutput {
  readonly handle: FileSystemFileHandleLike;
  download(
    filename: string,
    options?: MseCacheOutputDownloadOptions,
  ): Promise<MseCacheDownloadResult>;
  remove(): Promise<void>;
}

/** A verified MP4/MP3 derived from one normalized logical cache track. */
export interface MseCacheStandardTrackOutput {
  readonly result: CompletedStandardSeparateOutput;
  download(
    filename: string,
    options?: MseCacheOutputDownloadOptions,
  ): Promise<MseCacheDownloadResult>;
  remove(): Promise<void>;
}

export class MseCacheStorageError extends Error {
  constructor(
    message: string,
    options?: ErrorOptions & { code?: string; failure?: MergeFailureDetail },
  ) {
    super(message, options);
    this.name = 'MseCacheStorageError';
    this.code = options?.code;
    this.failure = options?.failure;
  }

  readonly code: string | undefined;
  readonly failure: MergeFailureDetail | undefined;
}

type CacheDownloadSettlement = 'submitted' | 'declined' | 'unconfirmed';

class UnconfirmedCacheDownloadError extends MseCacheStorageError {
  constructor(
    message: string,
    readonly hostSettlement?: Promise<CacheDownloadSettlement>,
  ) {
    super(message);
  }
}

/** One temporary output: retirement fences new work, but never deletes an admitted save. */
class CacheOutputOwner {
  private retired = false;
  private removed = false;
  private submitted = false;
  private unconfirmed = false;
  private publication: Promise<void> | undefined;
  private removal: Promise<void> | undefined;

  constructor(private readonly deleteOutput: () => Promise<void>) {}

  get unavailable(): boolean {
    return this.retired || this.submitted || this.unconfirmed;
  }

  publish(work: () => Promise<MseCacheDownloadResult>): Promise<MseCacheDownloadResult> {
    if (this.unavailable || this.publication) {
      return Promise.reject(
        new MseCacheStorageError('缓存输出已清理或正在提交下载。', { code: 'DOWNLOAD_FAILED' }),
      );
    }
    const request = Promise.resolve().then(work);
    const pending = request.then(
      () => {
        this.submitted = true;
      },
      async (error: unknown) => {
        if (!(error instanceof UnconfirmedCacheDownloadError)) return;
        const settlement = (await error.hostSettlement) ?? 'unconfirmed';
        this.submitted = settlement === 'submitted';
        this.unconfirmed = settlement === 'unconfirmed';
      },
    );
    this.publication = pending;
    const release = () => {
      if (this.publication === pending) this.publication = undefined;
    };
    void pending.then(release, release);
    return request;
  }

  remove(): Promise<void> {
    this.retired = true;
    if (this.removed || this.submitted) return Promise.resolve();
    if (this.removal) return this.removal;
    const pending = Promise.resolve().then(async () => {
      // The host may already have started a native save whose response is delayed.
      // Let that exact publication settle before deciding whether we own deletion.
      await this.publication?.catch(() => undefined);
      if (this.submitted) return;
      if (this.unconfirmed) {
        throw new UnconfirmedCacheDownloadError('缓存保存状态未确认，无法清理该成品。');
      }
      await this.deleteOutput();
      this.removed = true;
    });
    this.removal = pending;
    const release = () => {
      if (this.removal === pending) this.removal = undefined;
    };
    void pending.then(release, release);
    return pending;
  }
}

function storageKey(sessionId: string, trackId: string): string {
  return `${sessionId}\u0000${trackId}`;
}

/** Deterministic suffix that also prevents sanitized track-name collisions. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function safeEntryName(prefix: string, value: string): string {
  const readable = value
    .normalize('NFKC')
    .replace(/[^a-z0-9._-]+/giu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 56);
  return `${prefix}-${readable || 'item'}-${shortHash(value)}`;
}

function validateSnapshotLimit(limit: unknown): void {
  if (!isCacheSnapshotLimit(limit))
    throw new MseCacheStorageError('缓存快照长度无效。', { code: 'INVALID_REQUEST' });
}

export class MemoryMseCacheChunkStore implements MseCacheChunkStore {
  readonly kind = 'memory' as const;
  private readonly chunks = new Map<string, ArrayBuffer[]>();

  append(sessionId: string, trackId: string, bytes: ArrayBuffer): MseCacheAppendResult {
    const key = storageKey(sessionId, trackId);
    const chunks = this.chunks.get(key) ?? [];
    chunks.push(bytes);
    this.chunks.set(key, chunks);
    return { persistedBytes: bytes.byteLength };
  }

  async getBlob(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes?: number,
  ): Promise<Blob> {
    validateSnapshotLimit(maxBytes);
    const chunks = this.chunks.get(storageKey(sessionId, trackId)) ?? [];
    if (maxBytes === undefined) return new Blob(chunks, { type: mime });
    // Blob snapshots its input. Do not materialize later appends for an older read.
    const parts: BlobPart[] = [];
    let remaining = maxBytes;
    for (const chunk of chunks) {
      if (remaining === 0) break;
      if (chunk.byteLength > remaining) {
        parts.push(new Uint8Array(chunk, 0, remaining));
        break;
      }
      parts.push(chunk);
      remaining -= chunk.byteLength;
    }
    return new Blob(parts, { type: mime });
  }

  async clearSession(sessionId: string): Promise<void> {
    const prefix = `${sessionId}\u0000`;
    for (const key of this.chunks.keys()) {
      if (key.startsWith(prefix)) this.chunks.delete(key);
    }
  }
}

type OpfsStorageManager = StorageManager & {
  getDirectory(): Promise<FileSystemDirectoryHandle>;
};

interface WritableFileHandle extends FileSystemFileHandle {
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileStream>;
}

export class OpfsMseCacheChunkStore implements MseCacheChunkStore {
  readonly kind = 'opfs' as const;
  private rootPromise?: Promise<FileSystemDirectoryHandle>;
  private persistRequested = false;

  constructor(private readonly storage: OpfsStorageManager) {}

  async append(
    sessionId: string,
    trackId: string,
    bytes: ArrayBuffer,
  ): Promise<MseCacheAppendResult> {
    try {
      await this.requestPersistenceOnce();
      const directory = await this.sessionDirectory(sessionId, true);
      const handle = (await directory.getFileHandle(safeEntryName('track', trackId), {
        create: true,
      })) as WritableFileHandle;
      const existing = await handle.getFile();
      const writable = await handle.createWritable({ keepExistingData: true });
      await writable.seek(existing.size);
      await writable.write(bytes);
      await writable.close();
      return { persistedBytes: bytes.byteLength };
    } catch (error) {
      const quota = error instanceof DOMException && error.name === 'QuotaExceededError';
      throw new MseCacheStorageError(
        quota
          ? '浏览器缓存空间不足，已安全停止捕获；已写入的数据仍会保留。'
          : '无法写入浏览器磁盘缓存，已安全停止捕获。',
        { cause: error },
      );
    }
  }

  async getBlob(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes?: number,
  ): Promise<Blob> {
    validateSnapshotLimit(maxBytes);
    try {
      const directory = await this.sessionDirectory(sessionId, false);
      const handle = await directory.getFileHandle(safeEntryName('track', trackId));
      const file = await handle.getFile();
      return file.slice(0, maxBytes ?? file.size, mime);
    } catch (error) {
      throw new MseCacheStorageError('无法读取已捕获的磁盘缓存。', { cause: error });
    }
  }

  async clearSession(sessionId: string): Promise<void> {
    try {
      const root = await this.root();
      await root.removeEntry(safeEntryName('session', sessionId), { recursive: true });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return;
      throw new MseCacheStorageError('无法清理浏览器磁盘缓存。', { cause: error });
    }
  }

  private root(): Promise<FileSystemDirectoryHandle> {
    this.rootPromise ??= this.storage
      .getDirectory()
      .then((root) => root.getDirectoryHandle('foxfetch-mse-cache-v1', { create: true }));
    return this.rootPromise;
  }

  private async sessionDirectory(
    sessionId: string,
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> {
    const root = await this.root();
    return root.getDirectoryHandle(safeEntryName('session', sessionId), { create });
  }

  private async requestPersistenceOnce(): Promise<void> {
    if (this.persistRequested) return;
    this.persistRequested = true;
    await this.storage.persist?.().catch(() => false);
  }
}

interface HostRequestAdmission {
  requestId: string;
  bytes: number;
  cleanup: boolean;
  exporting: boolean;
  orphanedResourceRelease?: true;
}

interface PendingHostRequest {
  resolve?: ((response: MseCacheHostResponse) => void) | undefined;
  reject?: ((error: Error) => void) | undefined;
  timer?: number | undefined;
  admission: HostRequestAdmission;
  lateSnapshotSession?: string;
  publishing?: true;
  finishLateDownload?: (settlement: CacheDownloadSettlement) => void;
  removeAbort?: () => void;
  onProgress?: MseCacheMergedTrackOptions['onProgress'];
}

function rejectLostHostRequest(pending: PendingHostRequest, error: Error): void {
  pending.finishLateDownload?.('unconfirmed');
  pending.reject?.(
    pending.publishing
      ? new UnconfirmedCacheDownloadError('后台缓存连接已中断，保存状态未确认。')
      : error,
  );
}

const CACHE_HOST_READY_REQUEST_ID = '__foxfetch_cache_host_ready__';
const CACHE_HOST_REQUEST_TIMEOUT_MS = 120_000;
const CACHE_HOST_STANDARD_EXPORT_TIMEOUT_MS = 30 * 60_000;
const CACHE_HOST_CONNECT_TIMEOUT_MS = 15_000;
const CACHE_HOST_MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const CACHE_HOST_MAX_PENDING_BYTES = 64 * 1024 * 1024;
const CACHE_HOST_MAX_WORK = 48;
const CACHE_HOST_MAX_CLEANUP = 16;
const CACHE_HOST_MAX_EXPORTS = 2;

interface CacheBridgeActivity {
  readonly owner: object;
  epoch: object;
  admissions: number;
  hostTailUnconfirmed: boolean;
  hostHandoffUnconfirmed: boolean;
}
let cacheBridgeActivity: WeakMap<Document, CacheBridgeActivity> | undefined;

interface MseCacheBridgeHistory {
  readonly owner: object;
  readonly epoch: object;
  readonly settled: boolean;
}

const NO_CACHE_BRIDGE_HISTORY: MseCacheBridgeHistory = Object.freeze({
  owner: {},
  epoch: {},
  settled: true,
});

/** Local-only evidence from actual bridge admission and settlement. */
export function readMseCacheBridgeHistory(doc: Document): MseCacheBridgeHistory {
  const activity = cacheBridgeActivity?.get(doc);
  if (!activity) return NO_CACHE_BRIDGE_HISTORY;
  return {
    owner: activity.owner,
    epoch: activity.epoch,
    settled:
      activity.admissions === 0 &&
      !activity.hostTailUnconfirmed &&
      !activity.hostHandoffUnconfirmed,
  };
}

/** A negative scheduling fence for every bridge owned by this loaded document module. */
export function hasMseCacheBridgeActivity(doc: Document): boolean {
  const activity = cacheBridgeActivity?.get(doc);
  return !!activity && (activity.admissions > 0 || activity.hostTailUnconfirmed);
}

/**
 * A capability-authenticated bridge into a hidden extension-origin iframe.
 * Binary data crosses a MessageChannel with transfer semantics; it never uses
 * Chrome's JSON-only runtime messaging and never touches the host site's OPFS.
 */
export class ExtensionFrameMseCacheChunkStore implements MseCacheChunkStore {
  readonly kind = 'opfs' as const;
  private readonly bridgeActivity: CacheBridgeActivity;
  private readonly pending = new Map<string, PendingHostRequest>();
  // Includes pre-connect requests and timed-out work whose host reply is still
  // outstanding. Entries contain accounting only, never buffers or promises.
  private readonly admissions = new Map<string, HostRequestAdmission>();
  private pendingBytes = 0;
  private pendingWork = 0;
  private pendingCleanup = 0;
  private pendingExports = 0;
  private readonly blobReaders = new WeakMap<Blob, { sessionId: string; snapshotId: string }>();
  private connectionPromise: Promise<MessagePort> | undefined;
  private connectionController: AbortController | undefined;
  private port: MessagePort | undefined;
  private host: HTMLElement | undefined;
  private requestSequence = 0;
  private disposed = false;

  constructor(
    private readonly view: Window,
    private readonly doc: Document,
  ) {
    cacheBridgeActivity ??= new WeakMap();
    const existing = cacheBridgeActivity.get(doc);
    this.bridgeActivity = existing ?? {
      owner: {},
      epoch: {},
      admissions: 0,
      hostTailUnconfirmed: false,
      hostHandoffUnconfirmed: false,
    };
    if (!existing) cacheBridgeActivity.set(doc, this.bridgeActivity);
  }

  async append(
    sessionId: string,
    trackId: string,
    bytes: ArrayBuffer,
  ): Promise<MseCacheAppendResult> {
    const expectedBytes = bytes.byteLength;
    const response = await this.request(
      {
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'append',
        sessionId,
        trackId,
        bytes,
      },
      [bytes],
    );
    if (response.persistedBytes !== expectedBytes) {
      throw new MseCacheStorageError('部分缓存片段未能完整写入。', { code: 'STORAGE_FAILED' });
    }
    return {
      persistedBytes: response.persistedBytes,
      ...(response.availableBytes == null ? {} : { availableBytes: response.availableBytes }),
    };
  }

  async getBlob(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes?: number,
  ): Promise<Blob> {
    validateSnapshotLimit(maxBytes);
    const response = await this.request({
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'get-blob',
      sessionId,
      trackId,
      mime,
      ...(maxBytes === undefined ? {} : { maxBytes }),
    });
    if (
      !(response.blob instanceof Blob) ||
      typeof response.snapshotId !== 'string' ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(response.snapshotId)
    ) {
      throw new MseCacheStorageError('后台缓存程序未返回有效文件。', { code: 'STORAGE_FAILED' });
    }
    this.blobReaders.set(response.blob, { sessionId, snapshotId: response.snapshotId });
    return response.blob;
  }

  async releaseBlob(blob: Blob): Promise<void> {
    const reader = this.blobReaders.get(blob);
    if (!reader) return;
    await this.request({
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'release-blob',
      ...reader,
    });
    if (this.blobReaders.get(blob) === reader) this.blobReaders.delete(blob);
  }

  async clearSession(sessionId: string): Promise<void> {
    await this.request({
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'clear-session',
      sessionId,
    });
  }

  async downloadTrack(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes: number,
    filename: string,
  ): Promise<MseCacheDownloadResult> {
    validateSnapshotLimit(maxBytes);
    const response = await this.request({
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'download-track',
      sessionId,
      trackId,
      mime,
      maxBytes,
      filename,
    });
    if (!Number.isInteger(response.downloadId) || Number(response.downloadId) < 0) {
      throw new MseCacheStorageError('浏览器没有创建缓存下载任务。', {
        code: 'DOWNLOAD_FAILED',
      });
    }
    return { downloadId: Number(response.downloadId) };
  }

  async createStandardTrackOutput(
    sessionId: string,
    parts: readonly MseCacheStandardTrackPart[],
    outputId: string,
    kind: StandardSeparateOutputKind,
    signal?: AbortSignal,
    window?: MseCacheStandardAudioWindow,
  ): Promise<MseCacheStandardTrackOutput> {
    const metadata = {
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'export-standard-track' as const,
      sessionId,
      outputId,
      kind,
      parts,
      ...(window === undefined
        ? {}
        : { appendWindowEndUs: window?.appendWindowEndUs, videoParts: window?.videoParts }),
    };
    if (!isMseCacheHostRequest(metadata))
      throw new MseCacheStorageError('缓存导出片段信息无效。', { code: 'INVALID_REQUEST' });
    const response = await this.request(
      {
        ...metadata,
        parts: projectExportParts(parts),
        ...(metadata.videoParts ? { videoParts: projectExportParts(metadata.videoParts) } : {}),
      },
      [],
      undefined,
      signal,
    );
    if (signal?.aborted) {
      await this.request({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'delete-output',
        sessionId,
        outputId,
      }).catch(() => undefined);
      signal.throwIfAborted();
    }
    const result = response.standardOutput;
    const expectedExtension = kind === 'video' ? '.mp4' : '.mp3';
    const expectedMime = kind === 'video' ? 'video/mp4' : 'audio/mpeg';
    if (
      result?.status !== 'completed' ||
      result.kind !== kind ||
      result.extension !== expectedExtension ||
      result.mimeType !== expectedMime ||
      response.appendWindowEndUs !== metadata.appendWindowEndUs ||
      result.verification?.valid !== true ||
      !Number.isSafeInteger(result.verification.sizeBytes) ||
      result.verification.sizeBytes <= 0 ||
      response.sizeBytes !== result.verification.sizeBytes
    ) {
      await this.request({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'delete-output',
        sessionId,
        outputId,
      }).catch(() => undefined);
      throw new MseCacheStorageError('后台缓存程序未返回通过检查的媒体文件。', {
        code: 'STORAGE_FAILED',
      });
    }

    const owner = new CacheOutputOwner(async () => {
      await this.request({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'delete-output',
        sessionId,
        outputId,
      });
    });
    return {
      result,
      download: async (filename, options = {}) => {
        if (owner.unavailable) {
          throw new MseCacheStorageError('生成的缓存文件已被清除。', {
            code: 'DOWNLOAD_FAILED',
          });
        }
        if (!filename.toLowerCase().endsWith(result.extension)) {
          throw new MseCacheStorageError(
            `标准缓存${kind === 'video' ? '视频' : '音频'}必须使用 ${result.extension} 文件名。`,
            { code: 'DOWNLOAD_FAILED' },
          );
        }
        const request: MseCacheHostRequest = {
          protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
          requestId: this.nextRequestId(),
          operation: 'download-output',
          sessionId,
          outputId,
          mime: result.mimeType,
          filename,
          ...(options.pageUrl ? { pageUrl: options.pageUrl } : {}),
          ...(options.saveAs == null ? {} : { saveAs: options.saveAs }),
          standardOutput: result,
        };
        return owner.publish(async () => {
          const download = await this.request(request);
          if (download.customSaved === true) {
            return { customSaved: true };
          }
          if (!Number.isInteger(download.downloadId) || Number(download.downloadId) < 0) {
            throw new MseCacheStorageError('浏览器没有创建标准缓存下载任务。', {
              code: 'DOWNLOAD_FAILED',
            });
          }
          return { downloadId: Number(download.downloadId) };
        });
      },
      remove: () => owner.remove(),
    };
  }

  async createMergedTrackOutput(
    sessionId: string,
    outputId: string,
    options: MseCacheMergedTrackOptions,
  ): Promise<MseCacheMergeOutput & { result: CapturedBlobRemuxResult }> {
    const { signal, onProgress, appendWindowEndUs } = options;
    const metadata = {
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'export-merged-tracks' as const,
      sessionId,
      outputId,
      videoParts: options.videoParts,
      audioParts: options.audioParts,
      mediaGroupId: options.mediaGroupId,
      preferredContainer: options.preferredContainer,
      ...(appendWindowEndUs === undefined ? {} : { appendWindowEndUs }),
    };
    if (!isMseCacheHostRequest(metadata) || sessionId.length > 160 || outputId.length > 160)
      throw new MseCacheStorageError('缓存合并片段信息无效。', { code: 'INVALID_REQUEST' });
    const remove = async () => {
      await this.request({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'delete-output',
        sessionId,
        outputId,
      });
    };
    let completed = false;
    try {
      const response = await this.request(
        {
          ...metadata,
          videoParts: projectExportParts(metadata.videoParts),
          audioParts: projectExportParts(metadata.audioParts),
        },
        [],
        undefined,
        signal,
        onProgress,
      );
      completed = true;
      signal?.throwIfAborted();
      const result = response.mergedOutput;
      const formats = {
        mp4: ['.mp4', 'video/mp4'],
        webm: ['.webm', 'video/webm'],
        mkv: ['.mkv', 'video/x-matroska'],
      } as const;
      const format =
        result && Object.hasOwn(formats, result.container) ? formats[result.container] : undefined;
      if (
        result?.status !== 'completed' ||
        !format ||
        result.extension !== format[0] ||
        result.mimeType !== format[1] ||
        (metadata.preferredContainer !== 'auto' &&
          result.container !== metadata.preferredContainer) ||
        // A Worker without window support can accept the request but drop the
        // optional field. Publish only after an explicit verified-window reply.
        response.appendWindowEndUs !== metadata.appendWindowEndUs ||
        (metadata.appendWindowEndUs !== undefined &&
          result.durationSeconds !== metadata.appendWindowEndUs / 1_000_000) ||
        !Number.isSafeInteger(result.sizeBytes) ||
        result.sizeBytes <= 0 ||
        response.sizeBytes !== result.sizeBytes ||
        !(
          result.durationSeconds === null ||
          (Number.isFinite(result.durationSeconds) && result.durationSeconds > 0)
        )
      )
        throw new MseCacheStorageError('后台缓存程序未返回通过检查的合并文件。', {
          code: 'STORAGE_FAILED',
        });
      return {
        ...this.mergeOutputHandle(
          sessionId,
          outputId,
          `${outputId}${result.extension}`,
          result.mimeType,
          true,
        ),
        result,
      };
    } catch (error) {
      // Includes caller timeout: request accounting stays held until actual reply,
      // but the exact unclaimed temporary output must not continue indefinitely.
      if (
        completed ||
        (error instanceof MseCacheStorageError && error.message === '浏览器磁盘缓存响应超时。')
      )
        await remove().catch(() => undefined);
      throw error;
    }
  }

  async createMergeOutput(
    sessionId: string,
    outputId: string,
    filename: string,
    mime: string,
  ): Promise<MseCacheMergeOutput> {
    await this.request({
      protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
      requestId: this.nextRequestId(),
      operation: 'create-output',
      sessionId,
      outputId,
    });
    return this.mergeOutputHandle(sessionId, outputId, filename, mime, false);
  }

  private mergeOutputHandle(
    sessionId: string,
    outputId: string,
    filename: string,
    mime: string,
    completed: boolean,
  ): MseCacheMergeOutput {
    let writableCreated = completed;
    let closed = completed;
    let closeStarted = completed;
    let closePending: Promise<void> | undefined;
    const owner = new CacheOutputOwner(async () => {
      await this.request({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'delete-output',
        sessionId,
        outputId,
      });
    });
    const handle: FileSystemFileHandleLike = {
      name: filename,
      createWritable: async () => {
        if (writableCreated || owner.unavailable) {
          throw new MseCacheStorageError('缓存合并临时文件已被使用或清理。', {
            code: 'STORAGE_FAILED',
          });
        }
        writableCreated = true;
        const writable = {
          write: async (chunk: Parameters<FileSystemWritableLike['write']>[0]) => {
            if (closeStarted || owner.unavailable) {
              throw new MseCacheStorageError('缓存合并临时文件已经关闭。', {
                code: 'STORAGE_FAILED',
              });
            }
            if (
              !chunk ||
              chunk.type !== 'write' ||
              !(chunk.data instanceof Uint8Array) ||
              !Number.isSafeInteger(chunk.position) ||
              chunk.position < 0 ||
              !Number.isSafeInteger(chunk.position + chunk.data.byteLength)
            ) {
              throw new MseCacheStorageError('缓存合并写入请求无效。', {
                code: 'INVALID_REQUEST',
              });
            }
            // Reserve before copying muxer-owned bytes or waiting for the
            // hidden frame; otherwise those earlier stages bypass the limit.
            const expectedBytes = chunk.data.byteLength;
            const requestId = this.nextRequestId();
            const admission = this.admitRequest(requestId, 'write-output', expectedBytes);
            let bytes: ArrayBuffer;
            try {
              bytes = chunk.data.slice().buffer;
              if (bytes.byteLength !== expectedBytes)
                throw new MseCacheStorageError('缓存合并分片长度发生变化。', {
                  code: 'INVALID_REQUEST',
                });
            } catch (error) {
              this.releaseAdmission(admission);
              throw error;
            }
            const response = await this.request(
              {
                protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
                requestId,
                operation: 'write-output',
                sessionId,
                outputId,
                position: chunk.position,
                bytes,
              },
              [bytes],
              admission,
            );
            if (response.persistedBytes !== expectedBytes) {
              throw new MseCacheStorageError('部分合并缓存未能完整写入。', {
                code: 'STORAGE_FAILED',
              });
            }
          },
          close: async () => {
            if (closed || owner.unavailable) return;
            if (closePending) return closePending;
            closeStarted = true;
            closePending = this.request({
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: this.nextRequestId(),
              operation: 'close-output',
              sessionId,
              outputId,
            }).then(() => {
              closed = true;
            });
            return closePending;
          },
          abort: async () => {
            closeStarted = true;
            await owner.remove();
          },
        } as unknown as FileSystemWritableLike;
        return writable;
      },
      getFile: async () => {
        if (!closed || owner.unavailable) {
          throw new MseCacheStorageError('缓存合并临时文件尚未提交或已被清理。', {
            code: 'STORAGE_FAILED',
          });
        }
        const response = await this.request({
          protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
          requestId: this.nextRequestId(),
          operation: 'get-output',
          sessionId,
          outputId,
          mime,
        });
        if (owner.unavailable) {
          throw new MseCacheStorageError('缓存合并临时文件已被清理。', { code: 'STORAGE_FAILED' });
        }
        if (!(response.blob instanceof Blob)) {
          throw new MseCacheStorageError('后台缓存程序未返回有效的合并文件。', {
            code: 'STORAGE_FAILED',
          });
        }
        // OPFS returns an immutable File snapshot. Keep that backing store
        // instead of rebuilding the whole output in the content-script heap.
        return response.blob as File;
      },
    };

    return {
      handle,
      download: async (downloadFilename, options = {}) => {
        if (!closed || owner.unavailable) {
          throw new MseCacheStorageError('缓存合并临时文件尚未完成，无法下载。', {
            code: 'DOWNLOAD_FAILED',
          });
        }
        const request: MseCacheHostRequest = {
          protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
          requestId: this.nextRequestId(),
          operation: 'download-output',
          sessionId,
          outputId,
          mime,
          filename: downloadFilename,
          ...(options.pageUrl ? { pageUrl: options.pageUrl } : {}),
          ...(options.saveAs == null ? {} : { saveAs: options.saveAs }),
          ...(options.confirmCompletion && { confirmCompletion: true as const }),
        };
        return owner.publish(async () => {
          const response = await this.request(request);
          if (response.customSaved === true && response.downloadId === undefined) {
            return { customSaved: true };
          }
          if (!Number.isInteger(response.downloadId) || Number(response.downloadId) < 0) {
            throw new MseCacheStorageError('浏览器没有创建缓存合并下载任务。', {
              code: 'DOWNLOAD_FAILED',
            });
          }
          const bytes = response.completedBytes;
          return {
            downloadId: Number(response.downloadId),
            ...(options.confirmCompletion &&
              response.customSaved === undefined &&
              bytes !== undefined &&
              Number.isSafeInteger(bytes) &&
              bytes > 0 && { completedBytes: bytes }),
          };
        });
      },
      remove: () => owner.remove(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.bridgeActivity.epoch = {};
    this.connectionController?.abort();
    this.connectionController = undefined;
    this.connectionPromise = undefined;
    if (this.port) {
      const request: MseCacheHostRequest = {
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'dispose',
      };
      try {
        this.port.postMessage(request);
        // Dispose can queue worker cleanup, then immediately closes its reply port.
        this.bridgeActivity.hostHandoffUnconfirmed = true;
      } catch {
        // The document may already be unloading.
      }
      this.port.onmessage = null;
      this.port.onmessageerror = null;
      this.port.close();
    }
    this.port = undefined;
    this.host?.remove();
    this.host = undefined;
    for (const pending of this.pending.values()) {
      this.view.clearTimeout(pending.timer);
      pending.removeAbort?.();
      rejectLostHostRequest(pending, new MseCacheStorageError('后台缓存程序已关闭。'));
    }
    this.abandonAdmissions();
    this.pending.clear();
  }

  private admitRequest(
    requestId: string,
    operation: MseCacheHostRequest['operation'],
    bytes = 0,
  ): HostRequestAdmission {
    if (this.disposed) throw new MseCacheStorageError('后台缓存程序已关闭。');
    if (
      (operation === 'append' || operation === 'write-output') &&
      (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > CACHE_HOST_MAX_CHUNK_BYTES)
    )
      throw new MseCacheStorageError('缓存分片大小无效。', { code: 'INVALID_REQUEST' });
    const cleanup = ['clear-session', 'delete-output', 'release-blob', 'cleanup-cache'].includes(
      operation,
    );
    const exporting = operation === 'export-standard-track' || operation === 'export-merged-tracks';
    if (
      (cleanup
        ? this.pendingCleanup >= CACHE_HOST_MAX_CLEANUP
        : this.pendingWork >= CACHE_HOST_MAX_WORK) ||
      this.pendingBytes + bytes > CACHE_HOST_MAX_PENDING_BYTES ||
      (exporting && this.pendingExports >= CACHE_HOST_MAX_EXPORTS)
    )
      throw new MseCacheStorageError('缓存工作队列已达容量上限，请等待当前操作完成后重试。', {
        code: 'BUSY',
      });
    const admission = { requestId, bytes, cleanup, exporting };
    this.admissions.set(requestId, admission);
    this.bridgeActivity.admissions++;
    this.bridgeActivity.epoch = {};
    this.pendingBytes += bytes;
    if (cleanup) this.pendingCleanup++;
    else this.pendingWork++;
    if (exporting) this.pendingExports++;
    return admission;
  }

  private releaseAdmission(admission: HostRequestAdmission, hostConfirmed = false): void {
    if (this.admissions.get(admission.requestId) !== admission) return;
    this.admissions.delete(admission.requestId);
    this.bridgeActivity.admissions--;
    this.bridgeActivity.epoch = {};
    if (admission.orphanedResourceRelease && !hostConfirmed)
      this.bridgeActivity.hostHandoffUnconfirmed = true;
    this.pendingBytes -= admission.bytes;
    if (admission.cleanup) this.pendingCleanup--;
    else this.pendingWork--;
    if (admission.exporting) this.pendingExports--;
  }

  private abandonAdmissions(): void {
    // Port loss/close releases local budgets. It cannot attest settlement of
    // a posted request whose completion can no longer be observed here.
    if (this.pending.size) this.bridgeActivity.hostTailUnconfirmed = true;
    if (this.admissions.size) this.bridgeActivity.epoch = {};
    this.bridgeActivity.admissions -= this.admissions.size;
    this.admissions.clear();
    this.pendingBytes = this.pendingWork = this.pendingCleanup = this.pendingExports = 0;
  }

  private async request(
    request: MseCacheHostRequest,
    transfer: Transferable[] = [],
    reserved?: HostRequestAdmission,
    signal?: AbortSignal,
    onProgress?: MseCacheMergedTrackOptions['onProgress'],
  ): Promise<Extract<MseCacheHostResponse, { ok: true }>> {
    signal?.throwIfAborted();
    const admission =
      reserved ??
      this.admitRequest(
        request.requestId,
        request.operation,
        'bytes' in request ? request.bytes.byteLength : 0,
      );
    let port: MessagePort;
    try {
      port = await this.connect();
      this.assertConnectionActive();
      signal?.throwIfAborted();
      if (port !== this.port || this.admissions.get(request.requestId) !== admission)
        throw new MseCacheStorageError('后台缓存连接已失效。');
    } catch (error) {
      this.releaseAdmission(admission);
      throw error;
    }
    return new Promise((resolve, reject) => {
      const requestId = request.requestId;
      const publishing =
        request.operation === 'download-track' || request.operation === 'download-output';
      const timeoutMs =
        request.operation === 'export-standard-track' ||
        request.operation === 'export-merged-tracks'
          ? CACHE_HOST_STANDARD_EXPORT_TIMEOUT_MS
          : publishing
            ? MSE_CACHE_PUBLICATION_ADMISSION_MS
            : CACHE_HOST_REQUEST_TIMEOUT_MS;
      let payload = request;
      let timer: number;
      let retireStandard: (() => void) | undefined;
      try {
        if (publishing) {
          payload = {
            ...request,
            publishBeforeMs: cachePublicationClock(this.view.performance) + timeoutMs,
          };
        }
        timer = this.view.setTimeout(() => {
          const pending = this.pending.get(requestId);
          if (!pending || pending.admission !== admission) return;
          // The caller can time out before an admitted host save settles.
          pending.timer = undefined;
          pending.resolve = undefined;
          pending.reject = undefined;
          pending.onProgress = undefined;
          if (publishing) {
            const late = Promise.withResolvers<CacheDownloadSettlement>();
            pending.finishLateDownload = late.resolve;
            reject(
              new UnconfirmedCacheDownloadError(
                '浏览器保存响应超时，保存状态未确认。',
                late.promise,
              ),
            );
          } else {
            // No output owner is returned after a timeout. Cancel the
            // exact export without waiting for its separate cleanup reply.
            if (retireStandard) {
              retireStandard();
              pending.removeAbort?.();
              delete pending.removeAbort;
            }
            reject(new MseCacheStorageError('浏览器磁盘缓存响应超时。'));
          }
        }, timeoutMs);
      } catch (error) {
        this.releaseAdmission(admission);
        reject(error);
        return;
      }
      this.pending.set(request.requestId, {
        admission,
        ...(onProgress ? { onProgress } : {}),
        ...(publishing ? { publishing: true } : {}),
        ...(request.operation === 'get-blob' ? { lateSnapshotSession: request.sessionId } : {}),
        resolve: (response) => {
          if (!response.ok) {
            reject(
              new MseCacheStorageError(response.error, {
                ...(response.code == null ? {} : { code: response.code }),
                ...(response.failure == null ? {} : { failure: response.failure }),
              }),
            );
            return;
          }
          resolve(response);
        },
        reject,
        timer,
      });
      let posted = false;
      try {
        port.postMessage(payload, transfer);
        posted = true;
        if (
          request.operation === 'export-standard-track' ||
          (signal && request.operation === 'export-merged-tracks')
        ) {
          const { sessionId, outputId } = request;
          const standard = request.operation === 'export-standard-track';
          let requested = false;
          const cancel = () => {
            // This message is ordered after the original request, even if the
            // signal fires during connection. Keep original admission until the
            // Worker settles; deleting this exact output never cancels a save.
            if (requested) return;
            requested = true;
            try {
              const id = this.nextRequestId();
              const release = this.admitRequest(id, 'delete-output');
              if (standard) release.orphanedResourceRelease = true;
              void this.request(
                {
                  protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
                  requestId: id,
                  operation: 'delete-output',
                  sessionId,
                  outputId,
                },
                [],
                release,
              ).catch(() => undefined);
            } catch {
              if (standard) this.bridgeActivity.hostHandoffUnconfirmed = true;
            }
          };
          if (standard) retireStandard = cancel;
          const pending = this.pending.get(requestId);
          if (pending && signal) {
            pending.removeAbort = () => signal.removeEventListener('abort', cancel);
            signal.addEventListener('abort', cancel, { once: true });
            if (signal.aborted) cancel();
          }
        }
      } catch (error) {
        if (posted && this.pending.get(requestId)?.admission === admission)
          this.bridgeActivity.hostTailUnconfirmed = true;
        this.view.clearTimeout(timer);
        this.pending.get(requestId)?.removeAbort?.();
        this.pending.delete(request.requestId);
        this.releaseAdmission(admission);
        reject(
          error instanceof Error
            ? error
            : new MseCacheStorageError('无法发送浏览器磁盘缓存请求。', { cause: error }),
        );
      }
    });
  }

  private connect(): Promise<MessagePort> {
    this.assertConnectionActive();
    if (this.connectionPromise) return this.connectionPromise;
    const controller = new AbortController();
    this.connectionController = controller;
    const pending = this.openConnection(controller.signal).then(
      (port) => {
        if (this.connectionController === controller) this.connectionController = undefined;
        return port;
      },
      (error: unknown) => {
        controller.abort();
        if (this.connectionPromise === pending) this.connectionPromise = undefined;
        if (this.connectionController === controller) this.connectionController = undefined;
        throw error;
      },
    );
    this.connectionPromise = pending;
    return pending;
  }

  private async openConnection(signal: AbortSignal): Promise<MessagePort> {
    const root = await this.documentRoot(signal);
    this.assertConnectionActive(signal);
    const host = this.doc.createElement('span');
    host.setAttribute('aria-hidden', 'true');
    host.style.setProperty('display', 'none', 'important');
    const shadow = host.attachShadow({ mode: 'closed' });
    const frame = this.doc.createElement('iframe');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('aria-hidden', 'true');
    const source = chrome.runtime.getURL('cache-host.html');
    const nonce = this.createNonce();
    this.host = host;
    let channel: MessageChannel | undefined;
    try {
      await this.connectionStep<void>(
        signal,
        '后台缓存程序加载超时。',
        (resolve, reject, cleanup) => {
          const onLoad = () => resolve();
          const onError = () => reject(new MseCacheStorageError('无法加载后台缓存程序。'));
          cleanup(() => frame.removeEventListener('load', onLoad));
          cleanup(() => frame.removeEventListener('error', onError));
          frame.addEventListener('load', onLoad, { once: true });
          frame.addEventListener('error', onError, { once: true });
          // Each hidden frame must authenticate its exact nonce, not another tab's.
          frame.src = `${source}#${encodeURIComponent(nonce)}`;
          shadow.append(frame);
          root.append(host);
        },
      );
      this.assertConnectionActive(signal);
      await this.authorizeNonce(nonce, signal);
      this.assertConnectionActive(signal);
      channel = new MessageChannel();
      const connected = channel;
      await this.connectionStep<void>(
        signal,
        '连接后台缓存程序超时。',
        (resolve, reject, cleanup) => {
          cleanup(() => {
            connected.port1.onmessage = null;
            connected.port1.onmessageerror = null;
          });
          connected.port1.onmessage = (event: MessageEvent<unknown>) => {
            if (
              isMseCacheHostResponse(event.data) &&
              event.data.requestId === CACHE_HOST_READY_REQUEST_ID &&
              event.data.ok
            )
              resolve();
          };
          connected.port1.onmessageerror = () =>
            reject(new MseCacheStorageError('连接后台缓存程序失败。'));
          connected.port1.start();
          const target = frame.contentWindow;
          if (!target) throw new MseCacheStorageError('无法访问后台缓存窗口。');
          target.postMessage(
            {
              type: MSE_CACHE_HOST_CONNECT,
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              nonce,
            },
            new URL(source).origin,
            [connected.port2],
          );
        },
      );
      this.assertConnectionActive(signal);
      const port = connected.port1;
      this.port = port;
      port.onmessage = (event) => {
        if (this.port === port) this.handlePortMessage(event);
      };
      port.onmessageerror = () => {
        if (this.port === port) this.handlePortFailure();
      };
      port.start();
      return port;
    } catch (error) {
      if (channel) {
        channel.port1.onmessage = null;
        channel.port1.onmessageerror = null;
        channel.port1.close();
        channel.port2.close();
      }
      host.remove();
      if (this.host === host) this.host = undefined;
      throw error;
    }
  }

  private documentRoot(signal: AbortSignal): Promise<HTMLElement> {
    this.assertConnectionActive(signal);
    if (this.doc.documentElement) return Promise.resolve(this.doc.documentElement);
    return this.connectionStep(signal, '网页尚未创建文档根节点。', (resolve, _reject, cleanup) => {
      const observer = new MutationObserver(() => {
        if (!this.doc.documentElement) return;
        resolve(this.doc.documentElement);
      });
      cleanup(() => observer.disconnect());
      observer.observe(this.doc, { childList: true });
      if (this.doc.documentElement) resolve(this.doc.documentElement);
    });
  }

  private authorizeNonce(nonce: string, signal: AbortSignal): Promise<void> {
    return this.connectionStep<void>(
      signal,
      '后台缓存程序授权超时。',
      (resolve, reject, cleanup) => {
        const port = chrome.runtime.connect({
          name: `${MSE_CACHE_HOST_AUTH_PORT_PREFIX}:${nonce}`,
        });
        const onMessage = (value: unknown) => {
          if (!value || typeof value !== 'object') return;
          const response = value as { ok?: unknown; protocolVersion?: unknown; nonce?: unknown };
          if (
            response.ok !== true ||
            response.protocolVersion !== MSE_CACHE_HOST_PROTOCOL_VERSION ||
            response.nonce !== nonce
          ) {
            return;
          }
          resolve();
        };
        const onDisconnect = () => {
          // runtime.connect broadcasts to extension frames. An unrelated
          // receiver may disconnect while the nonce-owning frame still replies.
          // Only an explicit transport error is authoritative here; otherwise
          // keep waiting for the exact nonce or the bounded deadline/abort.
          const error = chrome.runtime.lastError;
          if (error) reject(new MseCacheStorageError(error.message ?? '后台缓存程序授权失败。'));
        };
        cleanup(() => {
          port.onMessage.removeListener(onMessage);
          port.onDisconnect.removeListener(onDisconnect);
          port.disconnect();
        });
        port.onMessage.addListener(onMessage);
        port.onDisconnect.addListener(onDisconnect);
      },
    );
  }

  private assertConnectionActive(signal?: AbortSignal): void {
    if (this.disposed || signal?.aborted) throw new MseCacheStorageError('后台缓存程序已关闭。');
  }

  /** Own every listener/timer before setup can fail or complete synchronously. */
  private connectionStep<T>(
    signal: AbortSignal,
    timeoutMessage: string,
    setup: (
      resolve: (value: T) => void,
      reject: (error: unknown) => void,
      cleanup: (dispose: () => void) => void,
    ) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const disposers: Array<() => void> = [];
      const cleanup = (dispose: () => void) => {
        if (settled) dispose();
        else disposers.push(dispose);
      };
      const finish = (settle: () => void) => {
        if (settled) return;
        settled = true;
        for (const dispose of disposers.splice(0)) {
          try {
            dispose();
          } catch {
            /* Other cleanup must still run. */
          }
        }
        settle();
      };
      const fail = (error: unknown) => finish(() => reject(error));
      const onAbort = () => fail(new MseCacheStorageError('后台缓存程序已关闭。'));
      cleanup(() => signal.removeEventListener('abort', onAbort));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted || this.disposed) {
        onAbort();
        return;
      }
      const timer = this.view.setTimeout(
        () => fail(new MseCacheStorageError(timeoutMessage)),
        CACHE_HOST_CONNECT_TIMEOUT_MS,
      );
      cleanup(() => this.view.clearTimeout(timer));
      try {
        setup((value) => finish(() => resolve(value)), fail, cleanup);
      } catch (error) {
        fail(error);
      }
    });
  }

  private createNonce(): string {
    return typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${crypto.getRandomValues(new Uint32Array(4)).join('-')}`;
  }

  private nextRequestId(): string {
    this.requestSequence += 1;
    return `cache-${this.requestSequence}-${Date.now().toString(36)}`;
  }

  private readonly handlePortMessage = (event: MessageEvent<unknown>): void => {
    if (isMseCacheHostProgress(event.data)) {
      try {
        this.pending.get(event.data.requestId)?.onProgress?.(event.data.progress);
      } catch {
        /* UI callbacks cannot settle or interrupt storage work. */
      }
      return;
    }
    if (!isMseCacheHostResponse(event.data)) return;
    const pending = this.pending.get(event.data.requestId);
    if (!pending) return;
    this.pending.delete(event.data.requestId);
    this.view.clearTimeout(pending.timer);
    pending.removeAbort?.();
    // A failed blob read can reply before its host-side pin cleanup completes.
    if (pending.lateSnapshotSession !== undefined && !event.data.ok)
      this.bridgeActivity.hostHandoffUnconfirmed = true;
    this.releaseAdmission(pending.admission, event.data.ok);
    if (pending.finishLateDownload) {
      const reply = event.data;
      const submitted =
        reply.ok &&
        (reply.customSaved === true ||
          (Number.isInteger(reply.downloadId) && Number(reply.downloadId) >= 0));
      pending.finishLateDownload(submitted ? 'submitted' : reply.ok ? 'unconfirmed' : 'declined');
    }
    if (pending.resolve) pending.resolve(event.data);
    else if (
      pending.lateSnapshotSession &&
      event.data.ok &&
      typeof event.data.snapshotId === 'string' &&
      /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(event.data.snapshotId)
    ) {
      // Nobody received this timed-out snapshot. Release only its exact receipt;
      // never delete a session/output or cancel a native browser download here.
      const request = {
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: this.nextRequestId(),
        operation: 'release-blob',
        sessionId: pending.lateSnapshotSession,
        snapshotId: event.data.snapshotId,
      } satisfies MseCacheHostRequest;
      try {
        const admission = this.admitRequest(request.requestId, request.operation);
        admission.orphanedResourceRelease = true;
        void this.request(request, [], admission).catch(() => undefined);
      } catch {
        this.bridgeActivity.hostHandoffUnconfirmed = true;
      }
    }
  };

  private readonly handlePortFailure = (): void => {
    const error = new MseCacheStorageError('无法与后台缓存程序通信。');
    for (const pending of this.pending.values()) {
      this.view.clearTimeout(pending.timer);
      pending.removeAbort?.();
      rejectLostHostRequest(pending, error);
    }
    this.abandonAdmissions();
    this.pending.clear();
    this.connectionController?.abort();
    this.connectionController = undefined;
    if (this.port) {
      this.port.onmessage = null;
      this.port.onmessageerror = null;
      this.port.close();
    }
    this.port = undefined;
    this.connectionPromise = undefined;
    this.host?.remove();
    this.host = undefined;
  };
}

export function createMseCacheChunkStore(
  view: Pick<Window, 'navigator'> & Partial<Pick<Window, 'document'>> = window,
  doc: Document | undefined = view.document,
): MseCacheChunkStore {
  if (
    doc &&
    typeof chrome !== 'undefined' &&
    typeof chrome.runtime?.getURL === 'function' &&
    typeof chrome.runtime?.connect === 'function'
  ) {
    return new ExtensionFrameMseCacheChunkStore(view as Window, doc);
  }
  return new MemoryMseCacheChunkStore();
}
