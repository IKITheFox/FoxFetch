import {
  isCacheSnapshotLimit,
  isMseCacheHostRequest,
  MSE_CACHE_HOST_PROTOCOL_VERSION,
  type MseCacheHostErrorResponse,
  type MseCacheHostRequest,
  type MseCacheHostSuccessResponse,
} from '../../modules/resolver/mse-cache-host-protocol';
import { exportStandardSeparateTrack, exportWindowAudio } from '../../modules/exports';
import { proveCapturedAudioWindow } from '../../modules/merge/captured-window-remux';
import {
  MergeError,
  remuxCapturedBlobsToFile,
  remuxCapturedWindowToFile,
  type CapturedBlobRemuxOptions,
  type FileSystemFileHandleLike,
  type FileSystemWritableLike,
} from '../../modules/merge';
import { CAPTURED_WINDOW_MAX_INPUT_BYTES } from '../../modules/merge/captured-window-limits';
import {
  capturedFragmentReadWindowBytes,
  normalizeCapturedTrackFragments,
  normalizeCapturedTrackPair,
  type CapturedFragmentPart,
} from '../../modules/resolver/mse-fragment-normalizer';
import {
  MseCacheOwnership,
  ownedCacheTrackName,
  type OwnedCacheDirectory,
} from '../../modules/resolver/mse-cache-ownership';
import { runtimePerformance } from '../../modules/diagnostics/runtime-performance';
import {
  CacheExportBusyError,
  reserveCacheExport,
  type CacheExportAdmission,
} from '../../modules/resolver/cache-export-admission';
import { withMetadataReadSession } from '../../modules/merge/metadata-read-session';

const SESSION_TTL_MS = 24 * 60 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1_000;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_BYTES = 64 * 1024 * 1024;
const MAX_PENDING_WORK = 48;
const MAX_PENDING_CLEANUP = 16;
const MAX_PENDING_EXPORTS = 2;
const MERGE_OUTPUT_FILENAME = 'merged-output.bin';
// The bounded window path holds both original inputs and builds its verified
// MP4 in memory. Reserve input reads, the growing mux buffer, the final Blob,
// and the readback spans together in the shared media budget.
const WINDOW_REMUX_BUFFER_BYTES = 64 * 1024 * 1024;

type CacheErrorCode = NonNullable<MseCacheHostErrorResponse['code']>;

class CacheHostError extends Error {
  constructor(
    readonly code: CacheErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'CacheHostError';
  }
}

interface SyncAccessHandleLike {
  getSize(): number;
  write(buffer: BufferSource, options?: { at?: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

type SyncFileHandle = FileSystemFileHandle & {
  createSyncAccessHandle?: () => Promise<SyncAccessHandleLike>;
};

interface WriterLifecycle {
  closed?: boolean;
  failure?: Error;
  /** True only after a successful sync flush with no later write or truncate. */
  flushed?: boolean;
}

interface TrackWriter extends WriterLifecycle {
  owned: OwnedCacheDirectory;
  fileName: string;
  sessionId: string;
  trackId: string;
  file: FileSystemFileHandle;
  access: SyncAccessHandleLike;
  size: number;
  completion?: Promise<File | undefined>;
}

interface TrackSegments {
  /** Every listed segment is committed and is never opened for writing again. */
  sealed: Array<{ fileName: string; sizeBytes: number }>;
}

interface OutputWriter extends WriterLifecycle {
  owned: OwnedCacheDirectory;
  sessionId: string;
  outputId: string;
  file: FileSystemFileHandle;
  size: number;
  access?: SyncAccessHandleLike;
  writable?: FileSystemWritableFileStream;
}

function rememberWriterFailure(writer: WriterLifecycle, error: unknown): Error {
  writer.failure ??= error instanceof Error ? error : new Error(String(error));
  return writer.failure;
}

/** A failed flush must not prevent releasing the exclusive OPFS lock. */
function finishSyncAccess(
  writer: WriterLifecycle,
  access: SyncAccessHandleLike,
  commit: boolean,
): void {
  let failure = commit ? writer.failure : undefined;
  if (!writer.closed) {
    if (commit && !failure && !writer.flushed) {
      try {
        access.flush();
        writer.flushed = true;
      } catch (error) {
        failure = rememberWriterFailure(writer, error);
      }
    }
    try {
      access.close();
      writer.closed = true;
    } catch (error) {
      failure ??= rememberWriterFailure(writer, error);
    }
  }
  if (failure) throw failure;
}

async function finishWritable(
  writer: WriterLifecycle,
  writable: FileSystemWritableFileStream,
  commit: boolean,
): Promise<void> {
  let failure = commit ? writer.failure : undefined;
  if (!writer.closed) {
    try {
      if (commit && !failure) await writable.close();
      else await writable.abort();
      writer.closed = true;
    } catch (error) {
      failure ??= rememberWriterFailure(writer, error);
      if (commit) {
        try {
          await writable.abort(error);
          writer.closed = true;
        } catch {
          /* Keep ownership so explicit cleanup can retry the abort. */
        }
      }
    }
  }
  if (failure) throw failure;
}

async function attemptAllCleanups(cleanups: Array<() => Promise<unknown>>): Promise<void> {
  let failure: Error | undefined;
  for (const cleanup of cleanups) {
    try {
      await cleanup();
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  if (failure) throw failure;
}

function trackKey(sessionId: string, trackId: string): string {
  return `${sessionId}\u0000${trackId}`;
}

function outputKey(sessionId: string, outputId: string): string {
  return `${sessionId}\u0000${outputId}`;
}

function assertIdentifier(value: string, label: string): void {
  if (
    value.length === 0 ||
    value.length > 160 ||
    [...value].some((character) => ['\0', '\r', '\n'].includes(character))
  ) {
    throw new CacheHostError('INVALID_REQUEST', `${label}无效。`);
  }
}

function normalizeMaxBytes(value: number | undefined): number | undefined {
  if (!isCacheSnapshotLimit(value)) {
    throw new CacheHostError('INVALID_REQUEST', '缓存快照长度无效。');
  }
  return value;
}

class ExtensionOriginCacheBackend {
  private readonly writers = new Map<string, TrackWriter>();
  private readonly tracks = new Map<string, TrackSegments>();
  private readonly outputWriters = new Map<string, OutputWriter>();
  private readonly ownership = new MseCacheOwnership();
  private sweepPromise: Promise<void> | undefined;
  private nextSweepAt = 0;

  async append(
    sessionId: string,
    trackId: string,
    bytes: ArrayBuffer,
  ): Promise<{ persistedBytes: number; availableBytes?: number }> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(trackId, '缓存轨道');
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_BYTES) {
      throw new CacheHostError('INVALID_REQUEST', '缓存分片大小无效。');
    }
    await this.ensureSwept();
    const availableBytes = await this.ensureQuota(bytes.byteLength);
    const owned = await this.ownership.acquire({ kind: 'session', sessionId }, true);
    const mutation = await owned.appendLease();
    try {
      await owned.touch();
      const directory = owned.directory;
      const key = trackKey(sessionId, trackId);
      let track = this.tracks.get(key);
      if (!track) {
        track = { sealed: [] };
        this.tracks.set(key, track);
      }
      let writer = this.writers.get(key);
      // A File is invalidated by later writes to its backing OPFS entry. A
      // snapshot seals that entry; future capture uses another owned segment,
      // not a whole-track copy and not a write to the published entry.
      const fileName =
        writer?.fileName ??
        (await ownedCacheTrackName(track.sealed.length ? crypto.randomUUID() : trackId));
      if (!writer) {
        await owned.prepareWrite(fileName, true);
        writer = await this.openSyncWriter(sessionId, trackId, owned, fileName);
      }

      if (writer) {
        if (writer.failure) throw writer.failure;
        const source = new Uint8Array(bytes);
        let written = 0;
        try {
          writer.flushed = false;
          while (written < source.byteLength) {
            const count = writer.access.write(source.subarray(written), {
              at: writer.size + written,
            });
            if (!Number.isSafeInteger(count) || count <= 0 || count > source.byteLength - written) {
              throw new CacheHostError('STORAGE_FAILED', '浏览器磁盘缓存只写入了部分数据。');
            }
            written += count;
          }
          writer.size += written;
          writer.access.flush();
          writer.flushed = true;
        } catch (error) {
          const failure = rememberWriterFailure(writer, error);
          try {
            finishSyncAccess(writer, writer.access, false);
          } catch {
            /* The retained failed writer still owns a handle whose close failed. */
          }
          throw failure;
        }
        return {
          persistedBytes: written,
          ...(availableBytes == null
            ? {}
            : { availableBytes: Math.max(0, availableBytes - written) }),
        };
      }

      const file = await directory.getFileHandle(fileName, { create: true });
      const existing = await file.getFile();
      const writable = await file.createWritable({ keepExistingData: true });
      try {
        await writable.seek(existing.size);
        await writable.write(bytes);
        await writable.close();
        const committed = await owned.markComplete(
          fileName,
          existing.size + bytes.byteLength,
          file,
        );
        track.sealed.push({ fileName, sizeBytes: committed.size });
      } catch (error) {
        await writable.abort(error).catch(() => undefined);
        throw error;
      }
      return {
        persistedBytes: bytes.byteLength,
        ...(availableBytes == null
          ? {}
          : { availableBytes: Math.max(0, availableBytes - bytes.byteLength) }),
      };
    } finally {
      await mutation.release();
    }
  }

  async getBlob(
    sessionId: string,
    trackId: string,
    mime: string,
    maxBytes?: number,
  ): Promise<Blob> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(trackId, '缓存轨道');
    const limit = normalizeMaxBytes(maxBytes);
    const committed = await this.closeWriter(sessionId, trackId);
    const owned = await this.ownership.acquire({ kind: 'session', sessionId }, false);
    const track = this.tracks.get(trackKey(sessionId, trackId));
    if (!track?.sealed.length)
      throw new CacheHostError('STORAGE_FAILED', '没有通过完整性校验的缓存轨道。');
    const parts: Blob[] = [];
    let remaining = limit ?? Infinity;
    for (const [index, segment] of track.sealed.entries()) {
      if (remaining <= 0) break;
      const file =
        committed && index === track.sealed.length - 1
          ? committed
          : await owned.assertComplete(segment.fileName);
      if (file.size !== segment.sizeBytes)
        throw new CacheHostError('STORAGE_FAILED', '缓存片段长度已改变，请重新捕获。');
      const size = Math.min(remaining, file.size);
      parts.push(file.slice(0, size));
      remaining -= size;
    }
    return new Blob(parts, { type: mime });
  }

  async createOutput(sessionId: string, outputId: string): Promise<void> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(outputId, '合并输出');
    await this.ensureSwept();
    // Keep committed merge outputs outside the raw-track session directory.
    // clearAfterDownload may remove that session immediately after Chrome
    // accepts the download, while this snapshot must live until downloads.onChanged.
    const owned = await this.ownership.acquire({ kind: 'output', sessionId, outputId }, true);
    const mutation = await owned.mutationLease();
    try {
      await owned.prepareWrite(MERGE_OUTPUT_FILENAME, true);
      await owned.touch();
      const directory = owned.directory;
      const file = (await directory.getFileHandle(MERGE_OUTPUT_FILENAME, {
        create: true,
      })) as SyncFileHandle;
      const key = outputKey(sessionId, outputId);
      if (typeof file.createSyncAccessHandle === 'function') {
        const access = await file.createSyncAccessHandle();
        const writer: OutputWriter = { owned, sessionId, outputId, file, access, size: 0 };
        this.outputWriters.set(key, writer);
        try {
          writer.flushed = false;
          access.truncate(0);
        } catch (error) {
          const failure = rememberWriterFailure(writer, error);
          try {
            finishSyncAccess(writer, access, false);
          } catch {
            /* Preserve ownership for delete/dispose retry. */
          }
          throw failure;
        }
        return;
      }
      const writable = await file.createWritable();
      this.outputWriters.set(key, { owned, sessionId, outputId, file, writable, size: 0 });
    } finally {
      await mutation.release();
    }
  }

  async writeOutput(
    sessionId: string,
    outputId: string,
    position: number,
    bytes: ArrayBuffer,
  ): Promise<{ persistedBytes: number; availableBytes?: number; sizeBytes: number }> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(outputId, '合并输出');
    if (
      !Number.isSafeInteger(position) ||
      position < 0 ||
      bytes.byteLength === 0 ||
      bytes.byteLength > MAX_CHUNK_BYTES
    ) {
      throw new CacheHostError('INVALID_REQUEST', '缓存合并分片位置或大小无效。');
    }
    const endPosition = position + bytes.byteLength;
    if (!Number.isSafeInteger(endPosition)) {
      throw new CacheHostError('INVALID_REQUEST', '缓存合并分片结束位置无效。');
    }
    const writer = this.outputWriters.get(outputKey(sessionId, outputId));
    if (!writer) throw new CacheHostError('INVALID_REQUEST', '缓存合并临时文件尚未创建。');
    if (writer.failure) throw writer.failure;
    const mutation = await writer.owned.mutationLease();
    try {
      const growthBytes = Math.max(0, endPosition - writer.size);
      const availableBytes = await this.ensureQuota(growthBytes);
      const source = new Uint8Array(bytes);
      try {
        if (writer.access) {
          let written = 0;
          writer.flushed = false;
          while (written < source.byteLength) {
            const count = writer.access.write(source.subarray(written), { at: position + written });
            if (!Number.isSafeInteger(count) || count <= 0 || count > source.byteLength - written) {
              throw new CacheHostError('STORAGE_FAILED', '缓存合并分片只写入了部分数据。');
            }
            written += count;
          }
          writer.size = Math.max(writer.size, endPosition);
          writer.access.flush();
          writer.flushed = true;
        } else if (writer.writable) {
          await writer.writable.write({ type: 'write', position, data: source });
          writer.size = Math.max(writer.size, endPosition);
        } else {
          throw new CacheHostError('STORAGE_FAILED', '缓存合并写入器不可用。');
        }
      } catch (error) {
        const failure = rememberWriterFailure(writer, error);
        try {
          if (writer.access) finishSyncAccess(writer, writer.access, false);
          else if (writer.writable) await finishWritable(writer, writer.writable, false);
        } catch {
          /* Keep the failed record until explicit cleanup succeeds. */
        }
        throw failure;
      }
      return {
        persistedBytes: source.byteLength,
        sizeBytes: writer.size,
        ...(availableBytes == null
          ? {}
          : { availableBytes: Math.max(0, availableBytes - growthBytes) }),
      };
    } finally {
      await mutation.release();
    }
  }

  async closeOutput(sessionId: string, outputId: string): Promise<number> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(outputId, '合并输出');
    const committed = await this.closeOutputWriter(sessionId, outputId, false);
    if (committed) return committed.size;
    const owned = await this.ownership.acquire({ kind: 'output', sessionId, outputId }, false);
    return (await owned.assertComplete(MERGE_OUTPUT_FILENAME)).size;
  }

  async getOutput(sessionId: string, outputId: string, mime: string): Promise<Blob> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(outputId, '合并输出');
    let snapshot = await this.closeOutputWriter(sessionId, outputId, false);
    if (!snapshot) {
      const owned = await this.ownership.acquire({ kind: 'output', sessionId, outputId }, false);
      snapshot = await owned.assertComplete(MERGE_OUTPUT_FILENAME);
    }
    return snapshot.slice(0, snapshot.size, mime);
  }

  async deleteOutput(sessionId: string, outputId: string): Promise<void> {
    assertIdentifier(sessionId, '缓存会话');
    assertIdentifier(outputId, '合并输出');
    await this.closeOutputWriter(sessionId, outputId, true);
    await this.ownership.remove({ kind: 'output', sessionId, outputId });
  }

  async clearSession(sessionId: string): Promise<void> {
    assertIdentifier(sessionId, '缓存会话');
    await attemptAllCleanups([
      () => this.closeSessionWriters(sessionId),
      () => this.closeSessionOutputWriters(sessionId),
    ]);
    await this.ownership.remove({ kind: 'session', sessionId });
    const prefix = `${sessionId}\u0000`;
    for (const key of this.tracks.keys()) {
      if (key.startsWith(prefix)) this.tracks.delete(key);
    }
  }

  async dispose(): Promise<void> {
    try {
      await attemptAllCleanups([
        ...[...this.writers.values()].map(
          (writer) => () => this.closeWriter(writer.sessionId, writer.trackId),
        ),
        ...[...this.outputWriters.values()].map(
          (writer) => () => this.deleteOutput(writer.sessionId, writer.outputId),
        ),
        () => this.ownership.releaseAll(),
      ]);
    } finally {
      this.tracks.clear();
    }
  }

  async cleanupRequested(sessionId: string, outputId?: string): Promise<void> {
    assertIdentifier(sessionId, '缓存会话');
    if (outputId !== undefined) assertIdentifier(outputId, '缓存输出');
    await this.ownership.cleanupRequested(
      outputId === undefined
        ? { kind: 'session', sessionId }
        : { kind: 'output', sessionId, outputId },
    );
  }

  private async openSyncWriter(
    sessionId: string,
    trackId: string,
    owned: OwnedCacheDirectory,
    fileName: string,
  ): Promise<TrackWriter | undefined> {
    const file = (await owned.directory.getFileHandle(fileName, {
      create: true,
    })) as SyncFileHandle;
    if (typeof file.createSyncAccessHandle !== 'function') return undefined;
    const access = await file.createSyncAccessHandle();
    const writer: TrackWriter = {
      owned,
      fileName,
      sessionId,
      trackId,
      file,
      access,
      size: 0,
    };
    this.writers.set(trackKey(sessionId, trackId), writer);
    try {
      writer.size = access.getSize();
    } catch (error) {
      const failure = rememberWriterFailure(writer, error);
      try {
        finishSyncAccess(writer, access, false);
      } catch {
        /* Preserve ownership for clear/dispose retry. */
      }
      throw failure;
    }
    return writer;
  }

  private async closeWriter(
    sessionId: string,
    trackId: string,
    discard = false,
  ): Promise<File | undefined> {
    const key = trackKey(sessionId, trackId);
    const writer = this.writers.get(key);
    if (!writer) return;
    if (writer.completion) return writer.completion;
    const completion = (async () => {
      try {
        finishSyncAccess(writer, writer.access, !discard);
        if (!discard) {
          const file = await writer.owned.markComplete(writer.fileName, writer.size, writer.file);
          const track = this.tracks.get(key);
          if (!track) throw new CacheHostError('STORAGE_FAILED', '缓存轨道的归属状态已丢失。');
          track.sealed.push({ fileName: writer.fileName, sizeBytes: file.size });
          return file;
        }
      } catch (error) {
        throw rememberWriterFailure(writer, error);
      } finally {
        // Retain failed-commit records, even after close, to prevent publishing
        // uncertain bytes on a later retry. Clear explicitly discards them.
        if (writer.closed && (discard || !writer.failure)) this.writers.delete(key);
      }
    })();
    writer.completion = completion;
    try {
      return await completion;
    } finally {
      if (writer.completion === completion) delete writer.completion;
    }
  }

  private async closeSessionWriters(sessionId: string): Promise<void> {
    await attemptAllCleanups(
      [...this.writers.values()]
        .filter((writer) => writer.sessionId === sessionId)
        .map((writer) => () => this.closeWriter(sessionId, writer.trackId, true)),
    );
  }

  private async closeOutputWriter(
    sessionId: string,
    outputId: string,
    abort: boolean,
  ): Promise<File | undefined> {
    const key = outputKey(sessionId, outputId);
    const writer = this.outputWriters.get(key);
    if (!writer) return;
    try {
      if (writer.access) finishSyncAccess(writer, writer.access, !abort);
      else if (writer.writable) await finishWritable(writer, writer.writable, !abort);
      if (!abort)
        return await writer.owned.markComplete(MERGE_OUTPUT_FILENAME, writer.size, writer.file);
    } catch (error) {
      throw rememberWriterFailure(writer, error);
    } finally {
      if (writer.closed && (abort || !writer.failure)) this.outputWriters.delete(key);
    }
  }

  private async closeSessionOutputWriters(sessionId: string): Promise<void> {
    await attemptAllCleanups(
      [...this.outputWriters.values()]
        .filter((writer) => writer.sessionId === sessionId)
        .map((writer) => () => this.deleteOutput(sessionId, writer.outputId)),
    );
  }

  private async ensureQuota(incomingBytes: number): Promise<number | undefined> {
    const estimate = await navigator.storage.estimate();
    const quota = estimate.quota;
    const usage = estimate.usage;
    if (!Number.isFinite(quota) || !Number.isFinite(usage) || quota == null || usage == null) {
      return undefined;
    }
    const reserve = Math.min(
      512 * 1024 * 1024,
      Math.max(32 * 1024 * 1024, quota * 0.02),
      quota * 0.1,
    );
    const available = Math.max(0, quota - usage - reserve);
    if (incomingBytes > available) {
      throw new CacheHostError('QUOTA_EXCEEDED', '浏览器可用磁盘空间不足，已停止接收新缓存。');
    }
    return available;
  }

  private ensureSwept(): Promise<void> {
    if (this.sweepPromise) return this.sweepPromise;
    if (performance.now() < this.nextSweepAt) return Promise.resolve();
    // Activity-driven maintenance, not a timer/keepalive. Failed storage also
    // backs off, rather than retrying cleanup on every arriving media chunk.
    const pending = this.sweepExpiredSessions()
      .catch(() => runtimePerformance.count('cache.sweepFailure'))
      .finally(() => {
        this.nextSweepAt = performance.now() + SWEEP_INTERVAL_MS;
        if (this.sweepPromise === pending) this.sweepPromise = undefined;
      });
    this.sweepPromise = pending;
    return pending;
  }

  private async sweepExpiredSessions(): Promise<void> {
    runtimePerformance.count('cache.sweep');
    await this.ownership.sweepExpired(Date.now() - SESSION_TTL_MS);
  }
}

interface StandardOutputLease {
  active: boolean;
  controller: AbortController;
}

function assertStandardOutputActive(lease: StandardOutputLease): void {
  lease.controller.signal.throwIfAborted();
  if (!lease.active) {
    throw new CacheHostError('STORAGE_FAILED', '缓存导出已经结束，不能继续访问临时输出。');
  }
}

async function createStandardOutputHandle(
  backend: ExtensionOriginCacheBackend,
  sessionId: string,
  outputId: string,
  lease: StandardOutputLease,
): Promise<FileSystemFileHandleLike> {
  await backend.createOutput(sessionId, outputId);
  let writableCreated = false;
  let closed = false;
  let removed = false;
  return {
    name: `${outputId}.partial`,
    createWritable: async () => {
      assertStandardOutputActive(lease);
      if (writableCreated || removed) {
        throw new CacheHostError('STORAGE_FAILED', '标准缓存临时文件已被使用或清理。');
      }
      writableCreated = true;
      return {
        write: async (chunk) => {
          assertStandardOutputActive(lease);
          if (
            closed ||
            removed ||
            !chunk ||
            chunk.type !== 'write' ||
            !(chunk.data instanceof Uint8Array) ||
            !Number.isSafeInteger(chunk.position) ||
            chunk.position < 0
          ) {
            throw new CacheHostError('INVALID_REQUEST', '标准缓存输出分片无效。');
          }
          await backend.writeOutput(sessionId, outputId, chunk.position, chunk.data.slice().buffer);
          assertStandardOutputActive(lease);
        },
        close: async () => {
          assertStandardOutputActive(lease);
          if (closed || removed) return;
          await backend.closeOutput(sessionId, outputId);
          assertStandardOutputActive(lease);
          closed = true;
        },
        abort: async () => {
          // A late encoder callback must never delete a replacement output.
          // Cancellation may still abort while this export owns the slot.
          if (removed || !lease.active) return;
          closed = true;
          await backend.deleteOutput(sessionId, outputId);
          removed = true;
        },
      } as FileSystemWritableLike;
    },
    getFile: async () => {
      assertStandardOutputActive(lease);
      if (!closed || removed) {
        throw new CacheHostError('STORAGE_FAILED', '标准缓存输出尚未提交或已被清理。');
      }
      const file = await backend.getOutput(sessionId, outputId, 'application/octet-stream');
      assertStandardOutputActive(lease);
      return file as File;
    },
  };
}

function errorResponse(requestId: string, error: unknown): MseCacheHostErrorResponse {
  const quota = error instanceof DOMException && error.name === 'QuotaExceededError';
  const value =
    error instanceof CacheHostError
      ? error
      : new CacheHostError(
          quota
            ? 'QUOTA_EXCEEDED'
            : error instanceof CacheExportBusyError
              ? 'BUSY'
              : 'STORAGE_FAILED',
          quota
            ? '浏览器可用磁盘空间不足，已停止接收新缓存。'
            : error instanceof Error
              ? error.message
              : '浏览器磁盘缓存操作失败。',
          { cause: error },
        );
  return {
    protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: value.message,
    code: value.code,
    ...(error instanceof MergeError ? { failure: error.detail } : {}),
  };
}

/** Project only bounded Worker fields; never retain unknown cloned payloads in the queue. */
function projectWorkerRequest(value: unknown): MseCacheHostRequest {
  if (!isMseCacheHostRequest(value))
    throw new CacheHostError('INVALID_REQUEST', '缓存宿主请求无效。');
  const source = value as unknown as Record<string, unknown>;
  const selected: Record<string, unknown> = {
    protocolVersion: value.protocolVersion,
    requestId: value.requestId,
    operation: value.operation,
  };
  const fields: Partial<Record<MseCacheHostRequest['operation'], readonly string[]>> = {
    append: ['sessionId', 'trackId', 'bytes'],
    'get-blob': ['sessionId', 'trackId', 'mime', 'maxBytes'],
    'export-standard-track': ['sessionId', 'outputId', 'kind', 'appendWindowEndUs'],
    'export-merged-tracks': [
      'sessionId',
      'outputId',
      'mediaGroupId',
      'preferredContainer',
      'appendWindowEndUs',
    ],
    'create-output': ['sessionId', 'outputId'],
    'write-output': ['sessionId', 'outputId', 'position', 'bytes'],
    'close-output': ['sessionId', 'outputId'],
    'get-output': ['sessionId', 'outputId', 'mime'],
    'delete-output': ['sessionId', 'outputId'],
    'clear-session': ['sessionId'],
    'cleanup-cache': ['sessionId', 'outputId'],
    dispose: [],
  };
  const keys = fields[value.operation];
  if (!keys) throw new CacheHostError('INVALID_REQUEST', '该请求必须由扩展页面处理。');
  for (const key of keys) if (source[key] !== undefined) selected[key] = source[key];
  for (const key of ['requestId', 'sessionId', 'trackId', 'outputId', 'mime']) {
    const field = selected[key];
    if (typeof field === 'string' && field.length > (key === 'mime' ? 256 : 160))
      throw new CacheHostError('INVALID_REQUEST', '缓存请求元数据过长。');
  }
  if ('bytes' in selected) {
    const bytes = selected.bytes as ArrayBuffer;
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CHUNK_BYTES)
      throw new CacheHostError('INVALID_REQUEST', '缓存分片大小无效。');
  }
  if (value.operation === 'export-standard-track') {
    if (value.appendWindowEndUs !== undefined) {
      const video = value.videoParts?.[0];
      if (
        !video ||
        video.trackId.length > 160 ||
        video.mime.length > 256 ||
        video.maxBytes + value.parts[0]!.maxBytes > CAPTURED_WINDOW_MAX_INPUT_BYTES
      )
        throw new CacheHostError('INVALID_REQUEST', '裁剪窗口对应的缓存轨道无效或超出允许的大小。');
      const { trackId, mime, maxBytes, firstSequence } = video;
      selected.videoParts = [{ trackId, mime, maxBytes, firstSequence }];
    }
    selected.parts = value.parts.map(({ trackId, mime, maxBytes, firstSequence }) => {
      if (trackId.length > 160 || mime.length > 256)
        throw new CacheHostError('INVALID_REQUEST', '缓存请求元数据过长。');
      return { trackId, mime, maxBytes, firstSequence };
    });
  }
  if (value.operation === 'export-merged-tracks') {
    if (
      value.appendWindowEndUs !== undefined &&
      value.videoParts[0]!.maxBytes + value.audioParts[0]!.maxBytes >
        CAPTURED_WINDOW_MAX_INPUT_BYTES
    )
      throw new CacheHostError('INVALID_REQUEST', '裁剪窗口对应的缓存轨道超出允许的大小。');
    for (const key of ['videoParts', 'audioParts'] as const)
      selected[key] = value[key].map(({ trackId, mime, maxBytes, firstSequence }) => ({
        trackId,
        mime,
        maxBytes,
        firstSequence,
      }));
  }
  return selected as unknown as MseCacheHostRequest;
}

function attachPort(port: MessagePort): void {
  const backend = new ExtensionOriginCacheBackend();
  let closing = false;
  let closed = false;
  let transportFailed = false;
  let requestTail = Promise.resolve();
  type ExportRequest = Extract<
    MseCacheHostRequest,
    { operation: 'export-standard-track' | 'export-merged-tracks' }
  >;
  const activeExports = new Map<
    string,
    { sessionId: string; outputId: string; lease: StandardOutputLease; settled: Promise<void> }
  >();
  // Register before entering the OPFS queue so cancellation also reaches jobs
  // waiting for snapshots, allocation or another page's encoder slot.
  const exportIntents = new Map<
    string,
    { sessionId: string; outputId: string; lease: StandardOutputLease }
  >();
  const abortExportIntents = (sessionId?: string, outputId?: string): void => {
    for (const entry of exportIntents.values()) {
      if (
        (sessionId == null || entry.sessionId === sessionId) &&
        (outputId == null || entry.outputId === outputId)
      )
        entry.lease.controller.abort();
    }
  };
  type Admission = { bytes: number; lane: 'work' | 'cleanup' | 'dispose'; exporting: boolean };
  const inFlightRequests = new Map<string, Admission>();
  let pendingBytes = 0;
  let pendingWork = 0;
  let pendingCleanup = 0;
  let pendingExports = 0;
  const releaseAdmission = (requestId: string): void => {
    const admission = inFlightRequests.get(requestId);
    if (!admission) return;
    inFlightRequests.delete(requestId);
    pendingBytes -= admission.bytes;
    if (admission.lane === 'work') pendingWork--;
    if (admission.lane === 'cleanup') pendingCleanup--;
    if (admission.exporting) pendingExports--;
  };
  const finishPort = (): void => {
    if (closed) return;
    closed = true;
    port.onmessage = null;
    port.onmessageerror = null;
    inFlightRequests.clear();
    pendingBytes = pendingWork = pendingCleanup = pendingExports = 0;
    port.close();
  };
  const assertTransport = (): void => {
    if (transportFailed)
      throw new CacheHostError('STORAGE_FAILED', '缓存工作线程通信失败，已停止接收新请求。');
  };
  const postResponse = (response: MseCacheHostSuccessResponse | MseCacheHostErrorResponse) => {
    // Release only on actual settlement, never on a caller-side timeout.
    releaseAdmission(response.requestId);
    const intent = exportIntents.get(response.requestId);
    if (intent) intent.lease.active = false;
    exportIntents.delete(response.requestId);
    if (closed) return;
    try {
      port.postMessage(
        transportFailed && response.ok
          ? errorResponse(
              response.requestId,
              new CacheHostError('STORAGE_FAILED', '缓存工作线程通信失败。'),
            )
          : response,
      );
    } catch {
      failTransport();
    }
  };
  const cancelExports = async (sessionId?: string, outputId?: string): Promise<void> => {
    const matching = [...activeExports.values()].filter(
      (entry) =>
        (sessionId == null || entry.sessionId === sessionId) &&
        (outputId == null || entry.outputId === outputId),
    );
    for (const entry of matching) entry.lease.controller.abort();
    await Promise.allSettled(matching.map((entry) => entry.settled));
  };
  function failTransport(): void {
    if (closed || transportFailed) return;
    transportFailed = true;
    // Abort now, not behind a possibly long snapshot or cleanup operation.
    abortExportIntents();
    // An admitted dispose already owns the terminal cleanup. Its earlier
    // requests will now fail their transport check instead of starting work.
    if (closing) return;
    closing = true;
    requestTail = requestTail
      .catch(() => undefined)
      .then(async () => {
        try {
          await cancelExports();
          await backend.dispose();
        } finally {
          finishPort();
        }
      })
      .catch(() => undefined); // The failed transport cannot report cleanup errors.
  }
  const startExport = (
    request: ExportRequest,
    lease: StandardOutputLease,
    capacity: CacheExportAdmission,
    work: () => Promise<
      Pick<
        MseCacheHostSuccessResponse,
        'standardOutput' | 'mergedOutput' | 'sizeBytes' | 'appendWindowEndUs'
      >
    >,
  ): void => {
    const entry = {
      sessionId: request.sessionId,
      outputId: request.outputId,
      lease,
      settled: Promise.resolve(),
    };
    entry.settled = Promise.resolve().then(async () => {
      let response: MseCacheHostSuccessResponse | MseCacheHostErrorResponse;
      try {
        const result = await capacity.run(async () => {
          assertStandardOutputActive(lease);
          const output = await work();
          assertStandardOutputActive(lease);
          return output;
        });
        response = {
          protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
          requestId: request.requestId,
          ok: true,
          ...result,
        };
      } catch (error) {
        await backend.deleteOutput(request.sessionId, request.outputId).catch(() => undefined);
        response = errorResponse(request.requestId, error);
      }
      try {
        await capacity.release();
      } catch (error) {
        // No success was delivered. Retire this output only, retaining any
        // earlier conversion failure as the request's primary error.
        if (response.ok) {
          await backend.deleteOutput(request.sessionId, request.outputId).catch(() => undefined);
          response = errorResponse(request.requestId, error);
        }
      } finally {
        lease.active = false;
        if (activeExports.get(request.requestId) === entry) activeExports.delete(request.requestId);
      }
      postResponse(response);
    });
    activeExports.set(request.requestId, entry);
  };
  port.onmessage = (event: MessageEvent<unknown>) => {
    if (closed) return;
    const candidate = event.data;
    const candidateId =
      candidate && typeof candidate === 'object' && 'requestId' in candidate
        ? (candidate as { requestId?: unknown }).requestId
        : '';
    const fallbackRequestId =
      typeof candidateId === 'string' && candidateId.length <= 160 ? candidateId : '';
    // Reserve at admission, including queued snapshot/allocation work. A
    // duplicate shares the original response; an early error with the same ID
    // would incorrectly settle the caller's original request.
    if (inFlightRequests.has(fallbackRequestId)) return;
    if (closing) {
      if (fallbackRequestId)
        postResponse(
          errorResponse(
            fallbackRequestId,
            new CacheHostError('STORAGE_FAILED', '缓存工作线程正在关闭。'),
          ),
        );
      return;
    }
    let request: MseCacheHostRequest;
    try {
      request = projectWorkerRequest(candidate);
    } catch (error) {
      if (fallbackRequestId) postResponse(errorResponse(fallbackRequestId, error));
      return;
    }
    const lane =
      request.operation === 'dispose'
        ? 'dispose'
        : ['delete-output', 'clear-session', 'cleanup-cache'].includes(request.operation)
          ? 'cleanup'
          : 'work';
    const bytes = 'bytes' in request ? request.bytes.byteLength : 0;
    const exporting =
      request.operation === 'export-standard-track' || request.operation === 'export-merged-tracks';
    if (
      (lane === 'work' && pendingWork >= MAX_PENDING_WORK) ||
      (lane === 'cleanup' && pendingCleanup >= MAX_PENDING_CLEANUP) ||
      pendingBytes + bytes > MAX_PENDING_BYTES ||
      (exporting && pendingExports >= MAX_PENDING_EXPORTS)
    ) {
      postResponse(
        errorResponse(
          request.requestId,
          new CacheHostError('BUSY', '缓存工作队列已达容量上限，请等待当前操作完成后重试。'),
        ),
      );
      return;
    }
    inFlightRequests.set(request.requestId, { bytes, lane, exporting });
    pendingBytes += bytes;
    if (lane === 'work') pendingWork++;
    if (lane === 'cleanup') pendingCleanup++;
    if (exporting) pendingExports++;
    if (
      request.operation === 'export-standard-track' ||
      request.operation === 'export-merged-tracks'
    ) {
      exportIntents.set(request.requestId, {
        sessionId: request.sessionId,
        outputId: request.outputId,
        lease: { active: true, controller: new AbortController() },
      });
    }
    if (request.operation === 'delete-output')
      abortExportIntents(request.sessionId, request.outputId);
    if (request.operation === 'clear-session') abortExportIntents(request.sessionId);
    if (request.operation === 'dispose') abortExportIntents();
    // Seal admission synchronously. Closing the native port later does not
    // cancel JS promise callbacks already appended to this queue.
    if (request.operation === 'dispose') closing = true;
    requestTail = requestTail
      .catch(() => undefined)
      .then(async () => {
        try {
          if (request.operation !== 'dispose') assertTransport();
          if (
            'outputId' in request &&
            request.operation !== 'delete-output' &&
            [...activeExports.values()].some(
              (entry) =>
                entry.sessionId === request.sessionId && entry.outputId === request.outputId,
            )
          ) {
            throw new CacheHostError('INVALID_REQUEST', '该缓存输出正在导出，请等待完成或先取消。');
          }
          let response: MseCacheHostSuccessResponse;
          if (request.operation === 'append') {
            const result = await backend.append(request.sessionId, request.trackId, request.bytes);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              ...result,
            };
          } else if (request.operation === 'get-blob') {
            const blob = await backend.getBlob(
              request.sessionId,
              request.trackId,
              request.mime,
              request.maxBytes,
            );
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              blob,
            };
          } else if (
            request.operation === 'export-standard-track' ||
            request.operation === 'export-merged-tracks'
          ) {
            const lease = exportIntents.get(request.requestId)!.lease;
            assertStandardOutputActive(lease);
            const capacity = await reserveCacheExport(lease.controller.signal);
            let started = false;
            let allocated = false;
            try {
              assertStandardOutputActive(lease);
              const snapshotParts = async (
                items: Extract<
                  MseCacheHostRequest,
                  { operation: 'export-standard-track' }
                >['parts'],
              ) => {
                const reads = items.map(async (part): Promise<CapturedFragmentPart> => ({
                  id: part.trackId,
                  mime: part.mime,
                  firstSequence: part.firstSequence,
                  blob: await backend.getBlob(
                    request.sessionId,
                    part.trackId,
                    part.mime,
                    part.maxBytes,
                  ),
                }));
                try {
                  return await Promise.all(reads);
                } catch (error) {
                  // The first rejection cannot retire the request and allow
                  // queued cleanup while a sibling still owns an OPFS read.
                  await Promise.allSettled(reads);
                  throw error;
                }
              };
              const parts = await snapshotParts(
                request.operation === 'export-standard-track' ? request.parts : request.videoParts,
              );
              const audioParts =
                request.operation === 'export-merged-tracks'
                  ? await snapshotParts(request.audioParts)
                  : [];
              const windowVideo =
                request.operation === 'export-standard-track' && request.videoParts
                  ? (await snapshotParts(request.videoParts))[0]?.blob
                  : undefined;
              if (
                request.operation === 'export-standard-track' &&
                request.appendWindowEndUs !== undefined &&
                (!windowVideo ||
                  windowVideo.size !== request.videoParts?.[0]?.maxBytes ||
                  parts[0]!.blob.size !== request.parts[0]!.maxBytes)
              )
                throw new CacheHostError(
                  'STORAGE_FAILED',
                  '分轨裁剪窗口对应的缓存轨道长度不完整。',
                );
              if (
                request.operation === 'export-merged-tracks' &&
                request.appendWindowEndUs !== undefined &&
                (parts[0]!.blob.size !== request.videoParts[0]!.maxBytes ||
                  audioParts[0]!.blob.size !== request.audioParts[0]!.maxBytes)
              )
                throw new CacheHostError('STORAGE_FAILED', '裁剪窗口对应的缓存轨道长度不完整。');
              assertStandardOutputActive(lease);
              assertTransport();
              const handle = await createStandardOutputHandle(
                backend,
                request.sessionId,
                request.outputId,
                lease,
              );
              allocated = true;
              assertStandardOutputActive(lease);
              assertTransport();
              // Snapshot and allocate under the short OPFS queue, then release it.
              // MP3 encoding may take minutes and must not block subsequent MSE
              // append acknowledgements for the still-playing page.
              startExport(request, lease, capacity, async () => {
                const signal = lease.controller.signal;
                if (request.operation === 'export-standard-track') {
                  const endUs = request.appendWindowEndUs;
                  if (endUs !== undefined) {
                    if (!windowVideo || request.kind !== 'audio')
                      throw new CacheHostError('INVALID_REQUEST', '音频裁剪缺少对应的视频轨。');
                    const proof = await withMetadataReadSession(
                      WINDOW_REMUX_BUFFER_BYTES,
                      (reader) =>
                        proveCapturedAudioWindow(windowVideo, parts[0]!.blob, endUs, reader.signal),
                      signal,
                    );
                    assertStandardOutputActive(lease);
                    const standardOutput = await exportWindowAudio(proof, handle, signal);
                    return {
                      standardOutput,
                      sizeBytes: standardOutput.verification.sizeBytes,
                      appendWindowEndUs: endUs,
                    };
                  }
                  const normalized = await withMetadataReadSession(
                    capturedFragmentReadWindowBytes(parts),
                    (reader) =>
                      normalizeCapturedTrackFragments(parts, request.kind, {
                        signal: reader.signal,
                        reader,
                      }),
                    signal,
                  );
                  assertStandardOutputActive(lease);
                  const standardOutput = await exportStandardSeparateTrack(
                    normalized.blob,
                    request.kind,
                    handle,
                    parts.reduce((total, part) => total + part.blob.size, 0),
                    { signal },
                  );
                  return { standardOutput, sizeBytes: standardOutput.verification.sizeBytes };
                }
                // Both tracks belong to this immutable session/group snapshot.
                // Derive one unambiguous identity here, never two caller claims.
                const identity = JSON.stringify([
                  'mse-cache',
                  request.sessionId,
                  request.mediaGroupId,
                ]);
                let lastProgress = -Infinity;
                let lastPhase = '';
                const options: CapturedBlobRemuxOptions = {
                  signal,
                  preferredContainer: request.preferredContainer,
                  outputDisposition: 'temporary',
                  videoStreamIdentity: identity,
                  audioStreamIdentity: identity,
                  onProgress: ({ phase, ratio, message }) => {
                    if (!lease.active || signal.aborted || closed || transportFailed) return;
                    const now = performance.now();
                    if (phase === lastPhase && now - lastProgress < 100) return;
                    lastProgress = now;
                    lastPhase = phase;
                    try {
                      port.postMessage({
                        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
                        requestId: request.requestId,
                        event: 'export-progress',
                        progress: { phase, ratio, message: message.slice(0, 2_048) },
                      });
                    } catch {
                      failTransport();
                    }
                  },
                };
                if (request.appendWindowEndUs !== undefined) {
                  // The window proof must see the original packet boundaries.
                  // Ordinary fragment normalization can change the timeline.
                  const endUs = request.appendWindowEndUs;
                  const mergedOutput = await withMetadataReadSession(
                    WINDOW_REMUX_BUFFER_BYTES,
                    (reader) =>
                      remuxCapturedWindowToFile(
                        parts[0]!.blob,
                        audioParts[0]!.blob,
                        handle,
                        endUs,
                        {
                          ...options,
                          signal: reader.signal,
                        },
                      ),
                    signal,
                  );
                  if (
                    mergedOutput.container !== 'mp4' ||
                    mergedOutput.durationSeconds !== endUs / 1_000_000
                  )
                    throw new CacheHostError('STORAGE_FAILED', '合并文件未通过裁剪窗口校验。');
                  return {
                    mergedOutput,
                    sizeBytes: mergedOutput.sizeBytes,
                    appendWindowEndUs: endUs,
                  };
                }
                const normalized = await withMetadataReadSession(
                  capturedFragmentReadWindowBytes(parts) +
                    capturedFragmentReadWindowBytes(audioParts),
                  (reader) =>
                    normalizeCapturedTrackPair(parts, audioParts, {
                      signal: reader.signal,
                      reader,
                    }),
                  signal,
                );
                assertStandardOutputActive(lease);
                const mergedOutput = await remuxCapturedBlobsToFile(
                  normalized.video.blob,
                  normalized.audio.blob,
                  handle,
                  options,
                );
                return { mergedOutput, sizeBytes: mergedOutput.sizeBytes };
              });
              started = true;
            } finally {
              if (!started) {
                if (allocated)
                  await backend
                    .deleteOutput(request.sessionId, request.outputId)
                    .catch(() => undefined);
                await capacity.release();
              }
            }
            return;
          } else if (request.operation === 'create-output') {
            await backend.createOutput(request.sessionId, request.outputId);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              sizeBytes: 0,
            };
          } else if (request.operation === 'write-output') {
            const result = await backend.writeOutput(
              request.sessionId,
              request.outputId,
              request.position,
              request.bytes,
            );
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              ...result,
            };
          } else if (request.operation === 'close-output') {
            const sizeBytes = await backend.closeOutput(request.sessionId, request.outputId);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              sizeBytes,
            };
          } else if (request.operation === 'get-output') {
            const blob = await backend.getOutput(request.sessionId, request.outputId, request.mime);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              blob,
              sizeBytes: blob.size,
            };
          } else if (request.operation === 'delete-output') {
            await cancelExports(request.sessionId, request.outputId);
            await backend.deleteOutput(request.sessionId, request.outputId);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
            };
          } else if (request.operation === 'cleanup-cache') {
            await backend.cleanupRequested(request.sessionId, request.outputId);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
            };
          } else if (request.operation === 'clear-session') {
            await cancelExports(request.sessionId);
            await backend.clearSession(request.sessionId);
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
            };
          } else if (request.operation === 'dispose') {
            await cancelExports();
            await backend.dispose();
            response = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
            };
          } else {
            throw new CacheHostError('INVALID_REQUEST', '下载请求必须由扩展页面处理。');
          }
          postResponse(response);
        } catch (error) {
          postResponse(errorResponse(request.requestId, error));
        } finally {
          if (request.operation === 'dispose') finishPort();
        }
      });
  };
  port.onmessageerror = failTransport;
  port.start();
}

const workerScope = globalThis as typeof globalThis & {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
};

let portAttached = false;
workerScope.onmessage = (event: MessageEvent<unknown>) => {
  const message = event.data as { type?: unknown } | null;
  const port = event.ports[0];
  if (message?.type !== 'attach-port' || !port) return;
  // The host creates one private Worker per authenticated parent port. Do not
  // allow extra backends to multiply this Worker's admission budget.
  if (portAttached) {
    port.close();
    return;
  }
  portAttached = true;
  attachPort(port);
};
