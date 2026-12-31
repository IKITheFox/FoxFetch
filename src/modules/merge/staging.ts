import { mergeError, MergeError, normalizeMergeError } from './errors';
import { rangeValidator } from './range-source';
import { createTimedMergeFetch, checkMergeAborted, withMergeDeadline } from './runtime-control';
import type {
  MergeSourceLocation,
  MergeSourceRequest,
  RemuxProgress,
  SeparateTrackMergeRequest,
  MergeNetworkDiagnostic,
} from './types';

interface StagingWritable {
  write(data: BufferSource | Blob | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

interface StagingFileHandle {
  createWritable(options?: { keepExistingData?: boolean }): Promise<StagingWritable>;
  getFile(): Promise<File>;
}

export interface MergeStagingDirectory {
  getFileHandle(name: string, options?: { create?: boolean }): Promise<StagingFileHandle>;
  removeEntry(name: string): Promise<void>;
  entries?(): AsyncIterableIterator<[string, { kind?: string }]>;
}

export interface StageMergeInputsOptions {
  root: MergeStagingDirectory;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (progress: RemuxProgress) => void;
  now?: () => number;
  /** Sources were already selected by resolveMergeRequestSources. */
  skipSourceSelection?: boolean;
  /** Keep a verified descriptor so a later EXECUTE worker can reuse these bytes. */
  preserveForReuse?: boolean;
  reuseTtlMs?: number;
}

export interface StagedMergeInputs {
  videoBlob: Blob;
  audioBlob: Blob;
  readBytes: number;
  cleanup(): Promise<'done' | undefined>;
}

interface TrackDownloadState {
  readBytes: number;
  totalBytes: number | null;
  complete: boolean;
  network?: MergeNetworkDiagnostic;
}

const REPORT_INTERVAL_MS = 120;
const MAX_RANGE_RESPONSES = 16_384;
const MAX_STAGING_DESCRIPTOR_BYTES = 16 * 1_024;
const STAGING_DESCRIPTOR_VERSION = 1;

export const PAGE_ASSISTED_STAGING_MAX_CHUNK_BYTES = 1 * 1024 * 1024;
export const PAGE_ASSISTED_STAGING_MAX_TRACK_BYTES = 512 * 1024 * 1024 * 1024;

/**
 * Long enough for the user to review the preflight result and choose a target,
 * while still bounding abandoned OPFS input files.
 */
export const STAGED_MERGE_INPUT_TTL_MS = 15 * 60 * 1_000;

interface StagedMergeInputDescriptor {
  version: typeof STAGING_DESCRIPTOR_VERSION;
  requestFingerprint: string;
  videoBytes: number;
  audioBytes: number;
  readBytes: number;
  createdAt: number;
  expiresAt: number;
}

export interface ResolvedMergeRequestSources {
  request: SeparateTrackMergeRequest;
  /** True when at least one selected origin only supports sequential HTTP 200. */
  requiresLocalBlobSource: boolean;
}

function safeJobId(jobId: string): string {
  return jobId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 96) || 'job';
}

function inputNames(jobId: string): readonly [string, string] {
  const id = safeJobId(jobId);
  return [`merge-${id}-video.input`, `merge-${id}-audio.input`];
}

function descriptorName(jobId: string): string {
  return `merge-${safeJobId(jobId)}-staging.json`;
}

function parsePositiveInteger(value: string | null): number | null {
  if (!value || !/^\d+$/u.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

interface ParsedContentRange {
  start: number;
  end: number;
  total: number;
}

function parseContentRange(value: string | null): ParsedContentRange | null {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+)$/iu.exec(value?.trim() ?? '');
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    end < start ||
    total <= end
  ) {
    return null;
  }
  return { start, end, total };
}

function sourceLocations(source: MergeSourceRequest): MergeSourceLocation[] {
  const locations = [source, ...(source.sources ?? [])];
  const seen = new Set<string>();
  return locations.filter((location) => {
    if (seen.has(location.url)) return false;
    seen.add(location.url);
    return true;
  });
}

function portableSourceLocation(
  source: MergeSourceRequest,
  location: MergeSourceLocation,
): MergeSourceLocation {
  return {
    url: location.url,
    credentials: location.credentials ?? source.credentials ?? 'include',
    ...((location.declaredMimeType ?? source.declaredMimeType)
      ? { declaredMimeType: location.declaredMimeType ?? source.declaredMimeType }
      : {}),
  };
}

function canonicalTrackIdentity(source: MergeSourceRequest) {
  return {
    streamIdentity: source.streamIdentity?.trim() || null,
    locations: sourceLocations(source)
      .map((location) => portableSourceLocation(source, location))
      .sort((left, right) =>
        `${left.url}\n${left.credentials ?? ''}\n${left.declaredMimeType ?? ''}`.localeCompare(
          `${right.url}\n${right.credentials ?? ''}\n${right.declaredMimeType ?? ''}`,
        ),
      ),
  };
}

/**
 * Produces a non-reversible identity for the exact representations staged in
 * OPFS. Signed media URLs are never written to the staging descriptor.
 */
export async function mergeStagingRequestFingerprint(
  request: SeparateTrackMergeRequest,
): Promise<string> {
  const canonical = JSON.stringify({
    video: canonicalTrackIdentity(request.video),
    audio: canonicalTrackIdentity(request.audio),
    preferredContainer: request.preferredContainer ?? null,
    drmSignals: [...new Set(request.drmSignals ?? [])].sort(),
  });
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(canonical),
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

interface SelectedSource {
  source: MergeSourceRequest;
  supportsStrictRange: boolean;
}

function selectedSourceRequest(
  source: MergeSourceRequest,
  location: MergeSourceLocation,
): MergeSourceRequest {
  return {
    ...source,
    url: location.url,
    credentials: location.credentials ?? source.credentials ?? 'include',
    ...((location.declaredMimeType ?? source.declaredMimeType)
      ? { declaredMimeType: location.declaredMimeType ?? source.declaredMimeType }
      : {}),
    // Keep every equivalent location. A strict-range probe can succeed and a
    // later full transfer can still fail; execution must be able to restart
    // the same representation from byte zero on a mirror.
    sources: sourceLocations(source).map((candidate) => portableSourceLocation(source, candidate)),
  };
}

async function discardProbeBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

async function selectSource(
  source: MergeSourceRequest,
  options: Pick<StageMergeInputsOptions, 'fetchFn' | 'signal'>,
): Promise<SelectedSource> {
  const fetchFn = createTimedMergeFetch(options.fetchFn ?? fetch, options.signal);
  let sequential: MergeSourceLocation | undefined;
  let sawInvalidRange = false;
  let lastStatus: number | undefined;
  const responseStatuses: number[] = [];
  let sawTransportFailure = false;
  let lastTransportError: unknown;

  for (const location of sourceLocations(source).slice(0, 3)) {
    throwIfAborted(options.signal);
    let response: Response;
    try {
      response = await fetchFn(location.url, {
        method: 'GET',
        credentials: location.credentials ?? source.credentials ?? 'include',
        cache: 'no-store',
        headers: { Range: 'bytes=0-0' },
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      throwIfAborted(options.signal);
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      sawTransportFailure = true;
      lastTransportError = error;
      continue;
    }

    lastStatus = response.status;
    responseStatuses.push(response.status);
    const range = parseContentRange(response.headers.get('content-range'));
    if (response.status === 206) {
      const valid = range?.start === 0 && range.end === 0;
      await discardProbeBody(response);
      if (valid) {
        return {
          source: selectedSourceRequest(source, location),
          supportsStrictRange: true,
        };
      }
      sawInvalidRange = true;
      continue;
    }
    if (response.status === 200 && !sequential) sequential = location;
    await discardProbeBody(response);
  }

  if (sequential) {
    return {
      source: selectedSourceRequest(source, sequential),
      supportsStrictRange: false,
    };
  }
  if (sawInvalidRange) {
    throw mergeError(
      'RANGE_RESPONSE_INVALID',
      '媒体镜像返回了无效的 Content-Range，无法确认字节连续性。',
      {
        retryable: true,
        canDownloadSeparately: true,
        reason: 'RANGE_INVALID',
        stage: 'source-headers',
      },
    );
  }
  if (lastTransportError instanceof MergeError && responseStatuses.length === 0)
    throw lastTransportError;
  throw mergeError(
    'NETWORK_FAILED',
    `媒体镜像均不可读取${lastStatus == null ? '' : `（最后 HTTP ${lastStatus}）`}。`,
    {
      retryable: true,
      canDownloadSeparately: true,
      ...(!sawTransportFailure &&
      responseStatuses.length > 0 &&
      responseStatuses.every((status) => status === 403)
        ? { httpStatus: 403 }
        : {}),
    },
  );
}

/**
 * Prefers a strict 206 mirror for each representation. If every usable mirror
 * returns 200, the caller must stage it sequentially and inspect a local File;
 * it must not hand that origin to a bounded random-access UrlSource.
 */
export async function resolveMergeRequestSources(
  request: SeparateTrackMergeRequest,
  options: Pick<StageMergeInputsOptions, 'fetchFn' | 'signal'> = {},
): Promise<ResolvedMergeRequestSources> {
  return resolveAdmittedSources(structuredClone(request), { ...options });
}

async function resolveAdmittedSources(
  request: SeparateTrackMergeRequest,
  options: Pick<StageMergeInputsOptions, 'fetchFn' | 'signal'>,
): Promise<ResolvedMergeRequestSources> {
  if (request.drmSignals && request.drmSignals.length > 0) {
    throw mergeError(
      'DRM_PROTECTED',
      '检测到加密或 DRM 信号；FoxFetch 不会请求密钥或尝试绕过保护。',
      {
        canDownloadSeparately: false,
        drmSignals: [...new Set(request.drmSignals)],
      },
    );
  }
  const videoIdentity = request.video.streamIdentity?.trim();
  const audioIdentity = request.audio.streamIdentity?.trim();
  if (videoIdentity && audioIdentity && videoIdentity !== audioIdentity) {
    throw mergeError(
      'TIMELINE_MISMATCH',
      '音视频轨属于不同的媒体身份；为避免把不同视频配在一起，已停止无损合并。',
      {
        canDownloadSeparately: true,
        reason: 'SOURCE_IDENTITY_MISMATCH',
        stage: 'source-selection',
      },
    );
  }
  // Both tracks must qualify. A failed mirror can still recover inside
  // selectSource, but a terminal failure must retire the other probe too.
  const caller = options.signal;
  throwIfAborted(caller);
  const pair = new AbortController();
  const relay = () => pair.abort(caller?.reason);
  caller?.addEventListener('abort', relay, { once: true });
  const scoped = { ...options, signal: pair.signal };
  const probes = [selectSource(request.video, scoped), selectSource(request.audio, scoped)] as const;
  let video: SelectedSource;
  let audio: SelectedSource;
  try {
    [video, audio] = await Promise.all(probes);
    throwIfAborted(caller);
  } catch (error) {
    pair.abort(error);
    await Promise.allSettled(probes);
    throw error;
  } finally {
    caller?.removeEventListener('abort', relay);
  }
  // Dolby Vision needs the complete, source-ordered ISO-BMFF file before we can
  // prove that the original sample entry and every DV metadata box survived
  // packet-copy. A range-capable origin is useful for ordinary probing, but it
  // is not sufficient evidence for this preservation path. Force the worker to
  // stage both tracks even when both selected mirrors returned a strict 206.
  const requiresDolbyVisionStaging = request.video.dynamicRange?.range === 'Dolby Vision';
  return {
    request: { ...request, video: video.source, audio: audio.source },
    requiresLocalBlobSource:
      requiresDolbyVisionStaging || !video.supportsStrictRange || !audio.supportsStrictRange,
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  checkMergeAborted(signal);
}

async function openStagingWritable(
  handle: StagingFileHandle,
  signal?: AbortSignal,
): Promise<StagingWritable> {
  throwIfAborted(signal);
  const opening = handle.createWritable({ keepExistingData: false });
  try {
    const writable = await withMergeDeadline(opening, {
      ...(signal ? { signal } : {}),
      stage: 'storage',
    });
    throwIfAborted(signal);
    return writable;
  } catch (error) {
    // Opening can still acquire a writer after the deadline.
    await opening.then((late) => late.abort?.(error)).catch(() => undefined);
    throw error;
  }
}

function createStagingAbort(writable: StagingWritable): (reason: unknown) => Promise<void> {
  let aborting: Promise<void> | undefined;
  return (reason) =>
    (aborting ??= Promise.resolve().then(() => writable.abort?.(reason)).catch(() => undefined));
}

function trackStorageFailure(error: unknown): MergeError {
  const failure = normalizeMergeError(error);
  if (failure.detail.stage === 'storage' || failure.detail.code === 'CANCELLED') return failure;
  return mergeError('OUTPUT_WRITE_FAILED', '无法写入浏览器磁盘缓存。', {
    stage: 'storage', retryable: true, cause: error,
  });
}

/** A deadline requests abort; only the original operation settling releases its OPFS owner. */
async function ownedStagingOperation<T>(
  start: () => Promise<T>,
  stop: (reason: unknown) => Promise<void>,
  signal?: AbortSignal,
  trackStorage = false,
): Promise<T> {
  let operation: Promise<T> | undefined;
  try {
    throwIfAborted(signal);
    operation = start();
    const result = await withMergeDeadline(operation, {
      ...(signal ? { signal } : {}),
      stage: 'storage',
      onStop: stop,
    });
    throwIfAborted(signal);
    return result;
  } catch (error) {
    // Native writes/close can ignore abort. Do not clean/reuse the input file
    // while such an operation still owns it; the host may force-stop a worker.
    await Promise.allSettled([operation, stop(error)]);
    if (trackStorage) {
      throwIfAborted(signal);
      throw trackStorageFailure(error);
    }
    throw error;
  }
}

async function writeResponseBody(
  response: Response,
  writable: StagingWritable,
  stop: (reason: unknown) => Promise<void>,
  signal: AbortSignal | undefined,
  onChunk: (bytes: number) => void,
  bounds: { responseBytes: number | null; totalBytes: number | null; offset: number },
): Promise<number> {
  let written = 0;
  const bodyFailure = (error: unknown): never => {
    if (signal?.aborted) throw normalizeMergeError(signal.reason);
    const failure = normalizeMergeError(error);
    if (failure.detail.code === 'CANCELLED' || failure.detail.stage) throw failure;
    throw mergeError('NETWORK_FAILED', '下载连接中断，请重新下载。', {
      stage: 'source-body', retryable: true, cause: error,
    });
  };
  const admitChunk = (bytes: number): void => {
    if (
      !Number.isSafeInteger(written + bytes) ||
      !Number.isSafeInteger(bounds.offset + written + bytes) ||
      (bounds.responseBytes != null && bytes > bounds.responseBytes - written) ||
      (bounds.totalBytes != null && bytes > bounds.totalBytes - bounds.offset - written)
    ) {
      throw mergeError('RANGE_RESPONSE_INVALID', '媒体响应超过声明的字节范围，已停止暂存。', {
        retryable: true,
        canDownloadSeparately: true,
        reason: 'RANGE_INVALID',
        stage: 'source-body',
      });
    }
  };
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer().catch(bodyFailure));
    throwIfAborted(signal);
    admitChunk(bytes.byteLength);
    await ownedStagingOperation(() => writable.write(bytes), stop, signal, true);
    onChunk(bytes.byteLength);
    return bytes.byteLength;
  }

  const reader = response.body.getReader();
  try {
    while (true) {
      throwIfAborted(signal);
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (error) {
        return bodyFailure(error);
      }
      if (next.done) break;
      if (next.value.byteLength === 0) continue;
      // Reject overflow before OPFS persistence; a progressing response may
      // otherwise keep consuming storage indefinitely without reaching EOF.
      admitChunk(next.value.byteLength);
      await ownedStagingOperation(() => writable.write(next.value), stop, signal, true);
      written += next.value.byteLength;
      onChunk(next.value.byteLength);
    }
    return written;
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function downloadTrackAttempt(
  source: SeparateTrackMergeRequest['video'],
  handle: StagingFileHandle,
  state: TrackDownloadState,
  options: StageMergeInputsOptions,
  reportProgress: (force?: boolean) => void,
  sequentialOnly = false,
): Promise<File> {
  const fetchFn = createTimedMergeFetch(options.fetchFn ?? fetch, options.signal);
  const writable = await openStagingWritable(handle, options.signal).catch((error: unknown) => {
    throwIfAborted(options.signal);
    throw trackStorageFailure(error);
  });
  const stop = createStagingAbort(writable);
  let offset = 0;
  let responses = 0;
  let declaredTotal: number | undefined;
  let validator: string | undefined;
  try {
    while (true) {
      throwIfAborted(options.signal);
      if (++responses > MAX_RANGE_RESPONSES) {
        throw mergeError('NETWORK_FAILED', '媒体来源返回了过多分段，已停止下载。', {
          retryable: true,
          canDownloadSeparately: true,
        });
      }
      let response: Response;
      try {
        response = await fetchFn(source.url, {
          method: 'GET',
          credentials: source.credentials ?? 'include',
          cache: 'no-store',
          headers: sequentialOnly
            ? {}
            : {
                Range: `bytes=${offset}-`,
                ...(offset > 0 && validator ? { 'If-Range': validator } : {}),
              },
          ...(options.signal ? { signal: options.signal } : {}),
        });
      } catch (error) {
        throwIfAborted(options.signal);
        if (error instanceof DOMException && error.name === 'AbortError') throw error;
        const failure = normalizeMergeError(error);
        if (failure.detail.code === 'CANCELLED' || failure.detail.stage) throw failure;
        throw mergeError('NETWORK_FAILED', '下载连接中断，请重新下载。', {
          stage: 'source-headers',
          retryable: true,
          canDownloadSeparately: true,
          cause: error,
        });
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw mergeError('NETWORK_FAILED', `媒体来源下载失败（HTTP ${response.status}）。`, {
          stage: 'source-headers',
          // httpStatus=403 is reserved for all-source selection evidence.
          network: { readMode: sequentialOnly ? 'sequential' : 'range',
            requestStart: offset, responseStatus: response.status },
          retryable: true,
          canDownloadSeparately: true,
        });
      }

      const range = parseContentRange(response.headers.get('content-range'));
      const lengthHeader = response.headers.get('content-length');
      const declaredLength = parsePositiveInteger(lengthHeader);
      const etag = response.headers.get('etag');
      const currentValidator = rangeValidator(etag, response.headers.get('last-modified'));
      if (response.status === 206) {
        if (
          !range ||
          range.start !== offset ||
          (declaredTotal != null && declaredTotal !== range.total) ||
          (offset > 0 && validator !== currentValidator) ||
          (lengthHeader != null && declaredLength !== range.end - range.start + 1) ||
          (sequentialOnly && (range.start !== 0 || range.end + 1 !== range.total))
        ) {
          void response.body?.cancel().catch(() => undefined);
          throw mergeError('RANGE_RESPONSE_INVALID', '媒体来源返回了不连续的 Range 数据。', {
            retryable: true,
            canDownloadSeparately: true,
            reason: 'RANGE_INVALID',
            stage: 'source-headers',
          });
        }
        if (range.end + 1 < range.total && !currentValidator) {
          void response.body?.cancel().catch(() => undefined);
          throw mergeError('RANGE_RESPONSE_INVALID', '无法验证跨分段资源一致性，需从零完整读取。', {
            reason: 'RANGE_UNSUPPORTED',
            stage: 'source-headers',
            retryable: true,
          });
        }
        declaredTotal = range.total;
        validator = currentValidator;
        state.totalBytes = range.total;
      } else if (response.status === 200 && offset > 0) {
        void response.body?.cancel().catch(() => undefined);
        throw mergeError('RANGE_RESPONSE_INVALID', '媒体来源在续传时忽略 Range，需从零完整读取。', {
          retryable: true,
          canDownloadSeparately: true,
          reason: 'RANGE_UNSUPPORTED',
          stage: 'source-headers',
        });
      } else {
        if (
          response.status !== 200 ||
          response.headers.has('content-range') ||
          (lengthHeader != null && declaredLength == null)
        ) {
          void response.body?.cancel().catch(() => undefined);
          throw mergeError('RANGE_RESPONSE_INVALID', '完整媒体响应头不一致，已停止暂存。', {
            reason: 'RANGE_INVALID',
            stage: 'source-headers',
            retryable: true,
          });
        }
        state.totalBytes = declaredLength;
      }
      state.network = {
        readMode: response.status === 206 ? 'range' : 'sequential',
        responseStatus: response.status,
        requestStart: offset,
        ...(sequentialOnly ? { fallback: 'range-unavailable' as const } : {}),
        ...(range
          ? { responseStart: range.start, responseEnd: range.end, totalBytes: range.total }
          : {}),
      };
      reportProgress(true);

      const written = await writeResponseBody(
        response,
        writable,
        stop,
        options.signal,
        (bytes) => {
          offset += bytes;
          state.readBytes += bytes;
          reportProgress();
        },
        {
          responseBytes: range ? range.end - range.start + 1 : declaredLength,
          totalBytes: state.totalBytes,
          offset,
        },
      );
      if (written === 0 && (state.totalBytes == null || offset < state.totalBytes)) {
        throw mergeError('NETWORK_FAILED', '媒体来源提前结束，未获得完整文件。', {
          stage: 'source-body',
          retryable: true,
          canDownloadSeparately: true,
        });
      }
      if (range && offset !== range.end + 1) {
        throw mergeError('RANGE_RESPONSE_INVALID', '媒体来源 Range 长度与响应声明不一致。', {
          retryable: true,
          canDownloadSeparately: true,
          reason: 'RANGE_INVALID',
          stage: 'source-body',
        });
      }
      if (!range || offset >= range.total) break;
    }

    if (state.totalBytes == null) state.totalBytes = state.readBytes;
    if (state.totalBytes !== state.readBytes) {
      throw mergeError('NETWORK_FAILED', '媒体来源大小校验失败，未进入合并阶段。', {
        stage: 'source-body',
        retryable: true,
        canDownloadSeparately: true,
      });
    }
    reportProgress(true);
    await ownedStagingOperation(() => writable.close(), stop, options.signal, true);
    const file = await ownedStagingOperation(() => handle.getFile(), stop, options.signal, true);
    throwIfAborted(options.signal);
    if (file.size !== state.readBytes || file.size <= 0) {
      throw mergeError('OUTPUT_WRITE_FAILED', '磁盘暂存大小与已读取字节不一致，未进入合并阶段。', {
        stage: 'storage',
        retryable: true,
      });
    }
    state.complete = true;
    reportProgress(true);
    return file;
  } catch (error) {
    await stop(error);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw normalizeMergeError(error);
  }
}

async function downloadTrack(
  source: SeparateTrackMergeRequest['video'],
  handle: StagingFileHandle,
  state: TrackDownloadState,
  options: StageMergeInputsOptions,
  reportProgress: (force?: boolean) => void,
): Promise<File> {
  const attempts = sourceLocations(source)
    .slice(0, 3)
    .map((location) => selectedSourceRequest(source, location));
  let lastError: unknown;

  let sequentialRestarted = false;
  const checkRetry = (error: unknown) => {
    if (options.signal?.aborted) throw normalizeMergeError(options.signal.reason);
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    const failure = normalizeMergeError(error);
    if (failure.detail.stage === 'storage' || failure.detail.code === 'CANCELLED') throw failure;
    return failure;
  };

  for (const candidate of attempts) {
    throwIfAborted(options.signal);
    state.readBytes = 0;
    state.totalBytes = null;
    state.complete = false;
    delete state.network;
    reportProgress(true);
    try {
      return await downloadTrackAttempt(candidate, handle, state, options, reportProgress);
    } catch (error) {
      lastError = checkRetry(error);
      if (
        !sequentialRestarted &&
        error instanceof MergeError &&
        error.detail.reason === 'RANGE_UNSUPPORTED'
      ) {
        sequentialRestarted = true;
        throwIfAborted(options.signal);
        state.readBytes = 0;
        state.totalBytes = null;
        state.complete = false;
        state.network = { readMode: 'sequential', fallback: 'range-unavailable' };
        reportProgress(true);
        try {
          return await downloadTrackAttempt(
            candidate,
            handle,
            state,
            options,
            reportProgress,
            true,
          );
        } catch (restartError) {
          lastError = checkRetry(restartError);
        }
      }
    }
  }

  throw normalizeMergeError(lastError ?? new Error('没有可用的同轨媒体镜像'));
}

function isSafeByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseStagedDescriptor(value: unknown): StagedMergeInputDescriptor | null {
  if (!value || typeof value !== 'object') return null;
  const descriptor = value as Partial<StagedMergeInputDescriptor>;
  if (
    descriptor.version !== STAGING_DESCRIPTOR_VERSION ||
    typeof descriptor.requestFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(descriptor.requestFingerprint) ||
    !isSafeByteCount(descriptor.videoBytes) ||
    !isSafeByteCount(descriptor.audioBytes) ||
    !isSafeByteCount(descriptor.readBytes) ||
    descriptor.readBytes !== descriptor.videoBytes + descriptor.audioBytes ||
    typeof descriptor.createdAt !== 'number' ||
    !Number.isFinite(descriptor.createdAt) ||
    typeof descriptor.expiresAt !== 'number' ||
    !Number.isFinite(descriptor.expiresAt) ||
    descriptor.expiresAt <= descriptor.createdAt
  ) {
    return null;
  }
  return descriptor as StagedMergeInputDescriptor;
}

async function readStagedDescriptor(
  root: MergeStagingDirectory,
  jobId: string,
  signal?: AbortSignal,
): Promise<(StagedMergeInputDescriptor & { raw: string }) | null> {
  try {
    throwIfAborted(signal);
    const handle = await root.getFileHandle(descriptorName(jobId));
    throwIfAborted(signal);
    const file = await handle.getFile();
    throwIfAborted(signal);
    if (file.size <= 0 || file.size > MAX_STAGING_DESCRIPTOR_BYTES) return null;
    const raw = await file.text();
    throwIfAborted(signal);
    const descriptor = parseStagedDescriptor(JSON.parse(raw));
    return descriptor ? { ...descriptor, raw } : null;
  } catch {
    throwIfAborted(signal);
    return null;
  }
}

async function writeStagedDescriptor(
  root: MergeStagingDirectory,
  jobId: string,
  descriptor: StagedMergeInputDescriptor,
  signal?: AbortSignal,
): Promise<string> {
  throwIfAborted(signal);
  // Rewriting the same request with the same clock and sizes is a new owner.
  const raw = JSON.stringify({ ...descriptor, writeId: crypto.randomUUID() });
  const opening = root.getFileHandle(descriptorName(jobId), { create: true });
  const handle = await withMergeDeadline(opening, {
    ...(signal ? { signal } : {}),
    stage: 'storage',
  }).catch(async (error: unknown) => {
    // A late file handle can still create the descriptor name.
    await opening.catch(() => undefined);
    throw error;
  });
  const writable = await openStagingWritable(handle, signal);
  const stop = createStagingAbort(writable);
  await ownedStagingOperation(() => writable.write(raw), stop, signal);
  await ownedStagingOperation(() => writable.close(), stop, signal);
  return raw;
}

function stagingDescriptorChanged(): MergeError {
  return mergeError('SOURCE_UNREADABLE', '暂存记录在处理期间发生变化，请重试。', {
    stage: 'storage',
    reason: 'STAGING_DESCRIPTOR_CHANGED',
    retryable: true,
    canDownloadSeparately: true,
  });
}

function cleanupOwnedStagedInputs(
  root: MergeStagingDirectory,
  jobId: string,
  raw: string,
): StagedMergeInputs['cleanup'] {
  let cleanup: ReturnType<StagedMergeInputs['cleanup']> | undefined;
  return () => (cleanup ??= (async () => {
    const current = await readStagedDescriptor(root, jobId);
    if (current?.raw !== raw) throw stagingDescriptorChanged();
    return releaseStagedInputs(root, jobId);
  })());
}

async function releaseStagedInputs(root: MergeStagingDirectory, jobId: string): Promise<'done' | undefined> {
  const removals = await Promise.allSettled(removeStagedMergeEntries(root, jobId, true));
  // Let the host retry an unconfirmed removal as before.
  return removals.every((result) => result.status === 'fulfilled') ? 'done' : undefined;
}

function removeStagedMergeEntries(
  root: MergeStagingDirectory,
  jobId: string,
  strict: boolean,
): Promise<void>[] {
  return [...inputNames(jobId), descriptorName(jobId)].map(async (name) => {
    try {
      await root.removeEntry(name);
    } catch (error) {
      if (strict && !(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
  });
}

export async function cleanupStagedMergeInputs(
  root: MergeStagingDirectory,
  jobId: string,
  options: { strict?: boolean } = {},
): Promise<void> {
  await Promise.all(removeStagedMergeEntries(root, jobId, options.strict === true));
}

export interface ReuseStagedMergeInputsOptions {
  root: MergeStagingDirectory;
  signal?: AbortSignal;
  onProgress?: (progress: RemuxProgress) => void;
  now?: () => number;
}

export interface PageAssistedMergeStagingSession {
  append(
    track: 'video' | 'audio',
    offset: number,
    totalBytes: number,
    bytes: Uint8Array,
  ): Promise<{ persistedBytes: number; trackBytes: number }>;
  commit(): Promise<StagedMergeInputs>;
  requestStop(reason?: unknown): void;
  abort(reason?: unknown): Promise<void>;
}

export interface BeginPageAssistedMergeStagingOptions {
  root: MergeStagingDirectory;
  now?: () => number;
  reuseTtlMs?: number;
}

/** Keep both native track operations owned through their actual settlement.
 * Rollback may remove their files, so an early failure cannot release the pair. */
async function settleStagingTrackPair<T>(
  video: () => Promise<T>,
  audio: () => Promise<T>,
): Promise<[T, T]> {
  let synchronousFailure: { reason: unknown } | undefined;
  const start = (operation: () => Promise<T>): Promise<T> => {
    try {
      return operation();
    } catch (reason) {
      synchronousFailure ??= { reason };
      return Promise.reject(reason);
    }
  };
  const operations = [start(video), start(audio)] as const;
  try {
    return await Promise.all(operations);
  } catch (reason) {
    await Promise.allSettled(operations);
    // Evaluation sees a synchronous throw before any promise rejection handler.
    throw synchronousFailure ? synchronousFailure.reason : reason;
  }
}

/**
 * Open a descriptor-last OPFS transaction for bytes admitted by the strict
 * page-assisted Bilibili range bridge. Callers cannot seek, overlap, leave a
 * hole, or change a track's declared total after its first chunk.
 */
export async function beginPageAssistedMergeStaging(
  request: SeparateTrackMergeRequest,
  jobId: string,
  options: BeginPageAssistedMergeStagingOptions,
): Promise<PageAssistedMergeStagingSession> {
  // The session and its eventual cleanup always belong to the admitted root.
  options = { ...options };
  if (request.drmSignals && request.drmSignals.length > 0) {
    throw mergeError(
      'DRM_PROTECTED',
      '检测到加密或 DRM 信号；FoxFetch 不会为页面辅助下载创建缓存。',
      {
        canDownloadSeparately: false,
        drmSignals: [...new Set(request.drmSignals)],
      },
    );
  }
  const videoIdentity = request.video.streamIdentity?.trim();
  const audioIdentity = request.audio.streamIdentity?.trim();
  if (!videoIdentity || !audioIdentity || videoIdentity !== audioIdentity) {
    throw mergeError('TIMELINE_MISMATCH', '页面辅助下载的音视频身份不完整或不一致。', {
      canDownloadSeparately: true,
    });
  }
  const reuseTtlMs = options.reuseTtlMs ?? STAGED_MERGE_INPUT_TTL_MS;
  if (!Number.isFinite(reuseTtlMs) || reuseTtlMs <= 0) {
    throw new TypeError('缓存复用有效期必须是正数');
  }

  // Canonicalize synchronously before the first await so caller mutation cannot
  // change the descriptor identity after the request was admitted.
  const requestFingerprint = await mergeStagingRequestFingerprint(request);
  await cleanupStagedMergeInputs(options.root, jobId);
  const [videoName, audioName] = inputNames(jobId);
  let videoHandle: StagingFileHandle, audioHandle: StagingFileHandle;
  let videoWritable: StagingWritable, audioWritable: StagingWritable;
  let firstFailure: { reason: unknown } | undefined;
  const acquire = <T>(operation: () => Promise<T>): Promise<T> =>
    Promise.resolve()
      .then(operation)
      .catch((reason: unknown) => {
        firstFailure ??= { reason };
        throw reason;
      });
  try {
    // Never release this owner while a sibling can still create a same-job file.
    const handles = await Promise.allSettled([
      acquire(() => options.root.getFileHandle(videoName, { create: true })),
      acquire(() => options.root.getFileHandle(audioName, { create: true })),
    ]);
    if (handles[0].status === 'rejected' || handles[1].status === 'rejected')
      throw firstFailure!.reason;
    videoHandle = handles[0].value;
    audioHandle = handles[1].value;
    const writers = await Promise.allSettled([
      acquire(() => videoHandle.createWritable({ keepExistingData: false })),
      acquire(() => audioHandle.createWritable({ keepExistingData: false })),
    ]);
    if (writers[0].status === 'rejected' || writers[1].status === 'rejected') {
      // All acquisitions are settled. Abort each successfully acquired writer,
      // including late results and siblings of synchronous failures, before
      // touching the private filenames. Cleanup failures cannot mask the cause.
      await Promise.allSettled(
        writers.map((writer) =>
          Promise.resolve().then(() =>
            writer.status === 'fulfilled' ? writer.value.abort?.(firstFailure!.reason) : undefined,
          ),
        ),
      );
      throw firstFailure!.reason;
    }
    videoWritable = writers[0].value;
    audioWritable = writers[1].value;
  } catch (error) {
    await cleanupStagedMergeInputs(options.root, jobId);
    throw error;
  }
  const tracks = {
    video: {
      handle: videoHandle,
      writable: videoWritable,
      stop: createStagingAbort(videoWritable),
      written: 0,
      total: null as number | null,
    },
    audio: {
      handle: audioHandle,
      writable: audioWritable,
      stop: createStagingAbort(audioWritable),
      written: 0,
      total: null as number | null,
    },
  };
  const controller = new AbortController();
  const { signal } = controller;
  let active: Promise<unknown> | undefined;
  let cleanup: Promise<void> | undefined;
  let committed = false;

  const requestStop = (reason?: unknown): void => {
    controller.abort(reason);
    void tracks.video.stop(signal.reason);
    void tracks.audio.stop(signal.reason);
  };
  const abort = (reason?: unknown): Promise<void> => {
    requestStop(reason);
    // Join the actual work, excluding its error handler, which can call abort.
    return (cleanup ??= Promise.allSettled([
      active,
      tracks.video.stop(signal.reason),
      tracks.audio.stop(signal.reason),
    ]).then(() => cleanupStagedMergeInputs(options.root, jobId)));
  };
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    if (signal.aborted) throw normalizeMergeError(signal.reason);
    if (committed || active) throw new Error('页面辅助缓存会话无法接收新的操作。');
    const { promise: pending, resolve, reject } = Promise.withResolvers<T>();
    active = pending;
    // Capture append input synchronously, after publishing native ownership.
    try {
      resolve(work());
    } catch (error) {
      reject(error);
    }
    try {
      const value = await pending;
      throwIfAborted(signal);
      return value;
    } catch (error) {
      await abort(error);
      throw normalizeMergeError(error);
    } finally {
      if (active === pending) active = undefined;
    }
  };
  const settlePair = async <T>(video: () => Promise<T>, audio: () => Promise<T>): Promise<[T, T]> => {
    const admit = (work: () => Promise<T>) => () => {
      throwIfAborted(signal);
      return work();
    };
    const operation = settleStagingTrackPair(admit(video), admit(audio));
    try {
      const value = await withMergeDeadline(operation, { signal, stage: 'storage', onStop: requestStop });
      throwIfAborted(signal);
      return value;
    } catch (error) {
      await operation.catch(() => undefined);
      throw error;
    }
  };

  const append: PageAssistedMergeStagingSession['append'] = (
    track,
    offset,
    totalBytes,
    bytes,
  ) =>
    run(async () => {
      const state = tracks[track];
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(totalBytes) ||
        totalBytes <= 0 ||
        totalBytes > PAGE_ASSISTED_STAGING_MAX_TRACK_BYTES ||
        !(bytes instanceof Uint8Array) ||
        bytes.byteLength <= 0 ||
        bytes.byteLength > PAGE_ASSISTED_STAGING_MAX_CHUNK_BYTES ||
        offset !== state.written ||
        (state.total != null && state.total !== totalBytes) ||
        !Number.isSafeInteger(offset + bytes.byteLength) ||
        offset + bytes.byteLength > totalBytes
      ) {
        throw mergeError(
          'RANGE_RESPONSE_INVALID',
          '页面辅助缓存分片不连续、大小无效或总长度发生变化。',
          { retryable: true, canDownloadSeparately: true },
        );
      }
      state.total ??= totalBytes;
      // The caller may transfer or resize the original view while OPFS writes.
      // Account for exactly the private copy dispatched to this writer.
      const stableBytes = new Uint8Array(bytes).buffer;
      const persistedBytes = stableBytes.byteLength;
      await ownedStagingOperation(
        () => state.writable.write(stableBytes),
        (reason) => {
          requestStop(reason);
          return state.stop(signal.reason);
        },
        signal,
      );
      state.written += persistedBytes;
      return { persistedBytes, trackBytes: state.written };
    });

  const commit = (): Promise<StagedMergeInputs> =>
    run(async () => {
      if (
        tracks.video.total == null ||
        tracks.audio.total == null ||
        tracks.video.written !== tracks.video.total ||
        tracks.audio.written !== tracks.audio.total
      ) {
        throw mergeError('NETWORK_FAILED', '页面辅助下载尚未完整接收音视频双轨。', {
          retryable: true,
          canDownloadSeparately: true,
        });
      }
      await settlePair(
        () => tracks.video.writable.close(),
        () => tracks.audio.writable.close(),
      );
      throwIfAborted(signal);
      const [videoFile, audioFile] = await settlePair(
        () => tracks.video.handle.getFile(),
        () => tracks.audio.handle.getFile(),
      );
      if (videoFile.size !== tracks.video.written || audioFile.size !== tracks.audio.written) {
        throw mergeError('OUTPUT_SIZE_MISMATCH', '写入后的页面缓存大小与预期不一致。', {
          retryable: true,
          canDownloadSeparately: true,
        });
      }
      const createdAt = (options.now ?? Date.now)();
      const raw = await writeStagedDescriptor(options.root, jobId, {
        version: STAGING_DESCRIPTOR_VERSION,
        requestFingerprint,
        videoBytes: videoFile.size,
        audioBytes: audioFile.size,
        readBytes: videoFile.size + audioFile.size,
        createdAt,
        expiresAt: createdAt + reuseTtlMs,
      }, signal);
      throwIfAborted(signal);
      committed = true;
      return {
        videoBlob: videoFile,
        audioBlob: audioFile,
        readBytes: videoFile.size + audioFile.size,
        cleanup: cleanupOwnedStagedInputs(options.root, jobId, raw),
      };
    });

  return { append, commit, requestStop, abort };
}

/**
 * Reopens a completed preflight download only when its opaque request identity,
 * expiry and both byte counts still match. Any partial or mismatched state is
 * removed before returning so it can never be mistaken for a safe input pair.
 */
export async function reuseStagedMergeInputsFromOpfs(
  request: SeparateTrackMergeRequest,
  jobId: string,
  options: ReuseStagedMergeInputsOptions,
): Promise<StagedMergeInputs | null> {
  const { root, signal, onProgress, now = Date.now } = options;
  throwIfAborted(signal);
  request = structuredClone(request);
  const discard = async (): Promise<null> => {
    throwIfAborted(signal);
    await cleanupStagedMergeInputs(root, jobId);
    throwIfAborted(signal);
    return null;
  };
  const descriptor = await readStagedDescriptor(root, jobId, signal);
  throwIfAborted(signal);
  if (!descriptor) return discard();
  const withinLifetime = () => {
    const time = now();
    return descriptor.createdAt <= time && time < descriptor.expiresAt;
  };
  const assertDescriptorCurrent = async (): Promise<void> => {
    const current = await readStagedDescriptor(root, jobId, signal);
    throwIfAborted(signal);
    if (current?.raw === descriptor.raw) return;
    // A late read cannot authorize cleanup or a destructive restage over the
    // replacement descriptor. A new attempt will establish its own snapshot.
    throw stagingDescriptorChanged();
  };
  const fingerprint = await mergeStagingRequestFingerprint(request);
  throwIfAborted(signal);
  if (!withinLifetime() || descriptor.requestFingerprint !== fingerprint) {
    await assertDescriptorCurrent();
    return discard();
  }

  const readTrack = async (name: string): Promise<File> => {
    throwIfAborted(signal);
    const handle = await root.getFileHandle(name);
    throwIfAborted(signal);
    return handle.getFile();
  };
  const [videoName, audioName] = inputNames(jobId);
  const pair = await settleStagingTrackPair(
    () => readTrack(videoName),
    () => readTrack(audioName),
  ).catch(() => undefined);
  throwIfAborted(signal);
  await assertDescriptorCurrent();
  throwIfAborted(signal);
  if (!withinLifetime() || !pair) return discard();

  const [videoFile, audioFile] = pair;
  if (
    videoFile.size !== descriptor.videoBytes ||
    audioFile.size !== descriptor.audioBytes ||
    videoFile.size + audioFile.size !== descriptor.readBytes
  ) return discard();
  try {
    onProgress?.({
      phase: 'fetching',
      ratio: 1,
      readBytes: descriptor.readBytes,
      totalBytes: descriptor.readBytes,
      message: '已复用安全预检下载，无需重复读取媒体。',
    });
  } catch {
    return discard();
  }
  throwIfAborted(signal);
  return {
    videoBlob: videoFile,
    audioBlob: audioFile,
    readBytes: descriptor.readBytes,
    cleanup: cleanupOwnedStagedInputs(root, jobId, descriptor.raw),
  };
}

/** Removes expired, malformed and interrupted staging pairs after host restart. */
export async function cleanupExpiredStagedMergeInputs(
  root: MergeStagingDirectory,
  options: { now?: () => number } = {},
): Promise<void> {
  if (!root.entries) return;
  const ids = new Set<string>();
  for await (const [name] of root.entries()) {
    const match = /^merge-(.+?)-(?:video\.input|audio\.input|staging\.json)$/u.exec(name);
    if (match?.[1]) ids.add(match[1]);
  }
  const now = (options.now ?? Date.now)();
  for (const id of ids) {
    const descriptor = await readStagedDescriptor(root, id);
    if (!descriptor || descriptor.expiresAt <= now) {
      await cleanupStagedMergeInputs(root, id);
    }
  }
}

/**
 * Streams both remote tracks to OPFS before any muxer is created. This gives
 * the 0-70% download phase a real completion boundary and bounds heap usage.
 */
export async function stageMergeInputsToOpfs(
  request: SeparateTrackMergeRequest,
  jobId: string,
  options: StageMergeInputsOptions,
): Promise<StagedMergeInputs> {
  // Retain only the admitted options and source metadata across cleanup, mirror
  // probes, progress callbacks and the eventual descriptor/cleanup handoff.
  options = { ...options };
  request = structuredClone(request);
  await cleanupStagedMergeInputs(options.root, jobId);
  const selectedRequest = options.skipSourceSelection
    ? request
    : (await resolveAdmittedSources(request, options)).request;
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abortFromCaller();
  else options.signal?.addEventListener('abort', abortFromCaller, { once: true });
  const taskOptions: StageMergeInputsOptions = {
    ...options,
    signal: controller.signal,
  };
  const [videoName, audioName] = inputNames(jobId);
  const videoState: TrackDownloadState = { readBytes: 0, totalBytes: null, complete: false };
  const audioState: TrackDownloadState = { readBytes: 0, totalBytes: null, complete: false };
  const now = options.now ?? Date.now;
  let lastReportAt = Number.NEGATIVE_INFINITY;
  const reportProgress = (force = false): void => {
    const timestamp = now();
    if (!force && timestamp - lastReportAt < REPORT_INTERVAL_MS) return;
    lastReportAt = timestamp;
    const readBytes = videoState.readBytes + audioState.readBytes;
    const totalBytes =
      videoState.totalBytes == null || audioState.totalBytes == null
        ? null
        : videoState.totalBytes + audioState.totalBytes;
    const complete = videoState.complete && audioState.complete;
    options.onProgress?.({
      phase: 'fetching',
      ratio: complete
        ? 1
        : totalBytes && totalBytes > 0
          ? Math.min(1, readBytes / totalBytes)
          : null,
      readBytes,
      ...(totalBytes == null ? {} : { totalBytes }),
      message: '正在下载媒体数据…',
      ...((videoState.network ?? audioState.network)
        ? {
            network: videoState.network?.fallback
              ? videoState.network
              : audioState.network?.fallback
                ? audioState.network
                : (videoState.network ?? audioState.network!),
          }
        : {}),
    });
  };

  let tasks: Promise<File>[] = [];
  try {
    throwIfAborted(controller.signal);
    const opening = settleStagingTrackPair(
      () => options.root.getFileHandle(videoName, { create: true }),
      () => options.root.getFileHandle(audioName, { create: true }),
    );
    let opened: Awaited<typeof opening>;
    try {
      opened = await withMergeDeadline(opening, { signal: controller.signal, stage: 'storage' });
    } catch (error) {
      // A late getFileHandle can create a file; wait for it before cleanup.
      await opening.catch(() => undefined);
      throw error;
    }
    const [video, audio] = opened;
    throwIfAborted(controller.signal);
    reportProgress(true);
    tasks = [
      downloadTrack(selectedRequest.video, video, videoState, taskOptions, reportProgress),
      downloadTrack(selectedRequest.audio, audio, audioState, taskOptions, reportProgress),
    ];
    const [videoFile, audioFile] = await Promise.all(tasks);
    if (!videoFile || !audioFile) throw new Error('暂存轨道不完整');
    reportProgress(true);
    const readBytes = videoState.readBytes + audioState.readBytes;
    let raw: string | undefined;
    if (options.preserveForReuse) {
      const createdAt = now();
      const reuseTtlMs = options.reuseTtlMs ?? STAGED_MERGE_INPUT_TTL_MS;
      if (!Number.isFinite(reuseTtlMs) || reuseTtlMs <= 0) {
        throw new TypeError('缓存复用有效期必须是正数');
      }
      raw = await writeStagedDescriptor(
        options.root,
        jobId,
        {
          version: STAGING_DESCRIPTOR_VERSION,
          requestFingerprint: await mergeStagingRequestFingerprint(selectedRequest),
          videoBytes: videoFile.size,
          audioBytes: audioFile.size,
          readBytes,
          createdAt,
          expiresAt: createdAt + reuseTtlMs,
        },
        controller.signal,
      );
    }
    throwIfAborted(controller.signal);
    return {
      videoBlob: videoFile,
      audioBlob: audioFile,
      readBytes,
      cleanup: raw === undefined
        ? () => releaseStagedInputs(options.root, jobId)
        : cleanupOwnedStagedInputs(options.root, jobId, raw),
    };
  } catch (error) {
    controller.abort(error);
    await Promise.allSettled(tasks);
    await cleanupStagedMergeInputs(options.root, jobId);
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abortFromCaller);
  }
}
