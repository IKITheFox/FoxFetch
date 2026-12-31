import {
  cachePublicationClock,
  isMseCacheHostRequest,
  isMseCacheHostProgress,
  isMseCacheHostResponse,
  MSE_CACHE_HOST_AUTH_PORT_PREFIX,
  MSE_CACHE_HOST_CONNECT,
  MSE_CACHE_HOST_PROTOCOL_VERSION,
  MSE_CACHE_PUBLICATION_ADMISSION_MS,
  type MseCacheHostErrorResponse,
  type MseCacheHostRequest,
  type MseCacheHostResponse,
} from '../../modules/resolver/mse-cache-host-protocol';
import { prepareVerifiedStandardSeparateBlob } from '../../modules/exports/verified-output-blob';
import { exportBlobToStoredDirectory } from '../../modules/downloads/custom-directory-export';
import { getMergeDownloadPathPolicy } from '../../modules/jobs/path-policy';
import { MergeError } from '../../modules/merge/errors';
import {
  startCachePublication,
  type CachePublicationLease,
} from '../../modules/resolver/mse-cache-ownership';
import { createTerminalCleanupQueue } from './terminal-cleanup';
import { CACHE_WORKER_PATH } from '../../shared/constants';

const REGISTRATION_TTL_MS = 10_000;
const DOWNLOAD_URL_TTL_MS = 30 * 60 * 1_000;
const WORKER_REQUEST_TIMEOUT_MS = 120_000;
const READY_REQUEST_ID = '__foxfetch_cache_host_ready__';
const MAX_HOST_CHUNK_BYTES = 16 * 1024 * 1024;
let parentAttached = false;
const registrations = new Map<string, number>();
interface DownloadUrlRecord {
  url: string;
  timer: number;
  onTerminal?: (complete: boolean) => void;
  cleanup?: () => void | Promise<void>;
}
const downloadUrls = new Map<number, DownloadUrlRecord>();
const terminalCleanup = createTerminalCleanupQueue();
const expectedFrameNonce = (() => {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return '';
  }
})();

chrome.runtime.onConnect.addListener((port) => {
  const prefix = `${MSE_CACHE_HOST_AUTH_PORT_PREFIX}:`;
  if (!port.name.startsWith(prefix)) return;
  const nonce = port.name.slice(prefix.length);
  // runtime.connect broadcasts to every extension frame. This receiver does
  // not own another frame's nonce and must not disconnect its shared sender.
  if (nonce !== expectedFrameNonce) return;
  if (!/^[0-9a-z-]{20,128}$/iu.test(nonce)) {
    port.disconnect();
    return;
  }
  const now = Date.now();
  for (const [candidate, expiresAt] of registrations) {
    if (expiresAt <= now) registrations.delete(candidate);
  }
  registrations.set(nonce, now + REGISTRATION_TTL_MS);
  port.postMessage({
    ok: true,
    protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
    nonce,
  });
});

function safeDownloadPath(value: string): string | undefined {
  if (
    value.length === 0 ||
    value.length > 240 ||
    value.includes('\\') ||
    value.startsWith('/') ||
    [...value].some((character) => character.charCodeAt(0) <= 0x1f)
  ) {
    return undefined;
  }
  const segments = value.split('/');
  const platform = segments[1] ?? '';
  const filename = segments[2] ?? '';
  // buildDownloadDirectory preserves the two branded platform spellings.
  // Accept those exact names without relaxing root, segment or file checks.
  const validPlatform =
    platform === 'Bilibili' ||
    platform === 'YouTube' ||
    /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u.test(platform);
  if (
    segments.length !== 3 ||
    segments[0] !== 'FoxFetch' ||
    !validPlatform ||
    !filename ||
    filename !== filename.trim() ||
    filename.endsWith('.') ||
    /[<>:"|?*]/u.test(filename) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(filename)
  ) {
    return undefined;
  }
  return value;
}

function releaseDownloadUrl(
  downloadId: number,
  record = downloadUrls.get(downloadId),
  complete = false,
): void {
  if (!record || downloadUrls.get(downloadId) !== record) return;
  downloadUrls.delete(downloadId);
  record.onTerminal?.(complete);
  window.clearTimeout(record.timer);
  URL.revokeObjectURL(record.url);
  // Failed cleanup retains its exact lease and capacity for activity retries;
  // it must not become an unhandled rejection or reclassify a completed save.
  void Promise.resolve()
    .then(() => record.cleanup?.())
    .catch(() => undefined);
}

// A terminal notification can mean interruption. Only a fresh native
// readback for this exact Blob and verified size permits cache clearance.
async function confirmOutputBytes(
  id: number,
  record: DownloadUrlRecord,
  bytes: number,
  deadline: number,
): Promise<number | undefined> {
  let timeout: number | undefined;
  try {
    const started = cachePublicationClock(performance);
    const budget = Math.min(15_000, deadline - started - 1_000);
    if (!(budget > 0) || !Number.isSafeInteger(bytes) || bytes <= 0) return;
    const terminal = new Promise<boolean>((resolve) => {
      record.onTerminal = resolve;
    });
    const expired = new Promise<undefined>((resolve) => {
      timeout = window.setTimeout(() => resolve(undefined), budget);
    });
    const observed = terminal.then(async (complete) => {
      if (!complete) return undefined;
      const items = await chrome.downloads.search({ id });
      const item = items[0];
      const elapsed = cachePublicationClock(performance) - started;
      if (
        elapsed >= 0 &&
        elapsed < budget &&
        !downloadUrls.has(id) &&
        items.length === 1 &&
        item?.id === id &&
        item.state === 'complete' &&
        item.exists === true &&
        item.url === record.url &&
        chrome.runtime.id &&
        item.byExtensionId === chrome.runtime.id &&
        item.fileSize === bytes &&
        item.bytesReceived === bytes
      )
        return bytes;
      return undefined;
    });
    return await Promise.race([observed, expired]);
  } catch {
    return undefined;
  } finally {
    delete record.onTerminal;
    if (timeout !== undefined) {
      try {
        window.clearTimeout(timeout);
      } catch {
        /* Chrome already owns the download. */
      }
    }
  }
}

async function releaseDownloadUrlIfTerminal(downloadId: number): Promise<void> {
  const record = downloadUrls.get(downloadId);
  if (!record) return;
  let complete: boolean;
  try {
    const items = await chrome.downloads.search({ id: downloadId });
    const [download] = items;
    if (!download || download.state === 'in_progress') return;
    complete = items.length === 1 && download.id === downloadId && download.state === 'complete';
  } catch {
    return;
  }
  releaseDownloadUrl(downloadId, record, complete);
}

function armDownloadUrlExpiry(downloadId: number, record: DownloadUrlRecord): number {
  return window.setTimeout(() => {
    void (async () => {
      if (downloadUrls.get(downloadId) !== record) return;
      try {
        const [download] = await chrome.downloads.search({ id: downloadId });
        if (downloadUrls.get(downloadId) !== record) return;
        if (!download || download.state === 'in_progress') {
          record.timer = armDownloadUrlExpiry(downloadId, record);
          return;
        }
      } catch {
        // A failed query is not proof that Chrome has finished reading the Blob.
        // Keep one low-frequency retry; terminal events can still release it.
        if (downloadUrls.get(downloadId) === record)
          record.timer = armDownloadUrlExpiry(downloadId, record);
        return;
      }
      releaseDownloadUrl(downloadId, record);
    })();
  }, DOWNLOAD_URL_TTL_MS);
}

chrome.downloads.onChanged.addListener((delta) => {
  terminalCleanup.retryOnActivity();
  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    releaseDownloadUrl(delta.id, downloadUrls.get(delta.id), delta.state.current === 'complete');
  }
});

function hostError(
  requestId: string,
  error: unknown,
  code: MseCacheHostErrorResponse['code'] = 'DOWNLOAD_FAILED',
): MseCacheHostErrorResponse {
  return {
    protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    code: error instanceof HostCapacityError ? error.code : code,
    ...(error instanceof MergeError ? { failure: error.detail } : {}),
  };
}

class HostCapacityError extends Error {
  constructor(
    readonly code: 'BUSY' | 'INVALID_REQUEST',
    message: string,
  ) {
    super(message);
  }
}

/** One host stage's actual outstanding work, not the caller's waiting promises. */
function requestBudget() {
  let work = 0,
    cleanup = 0,
    exports = 0,
    bytes = 0;
  return (request: MseCacheHostRequest): (() => void) => {
    const terminal = request.operation === 'dispose';
    const control = ['clear-session', 'delete-output', 'release-blob', 'cleanup-cache'].includes(
      request.operation,
    );
    const exporting =
      request.operation === 'export-standard-track' || request.operation === 'export-merged-tracks';
    const size = 'bytes' in request ? request.bytes.byteLength : 0;
    if (
      (!terminal && (control ? cleanup >= 16 : work >= 48)) ||
      bytes + size > 64 * 1024 * 1024 ||
      (exporting && exports >= 2)
    )
      throw new HostCapacityError('BUSY', '缓存宿主工作队列已满，请等待当前操作完成后重试。');
    if (!terminal) {
      if (control) cleanup++;
      else work++;
    }
    if (exporting) exports++;
    bytes += size;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (!terminal) {
        if (control) cleanup--;
        else work--;
      }
      if (exporting) exports--;
      bytes -= size;
    };
  };
}

// Drop unknown outer payloads before forwarding or retaining an async request.
// Standard-output verification evidence is preserved: it must not be truncated
// or silently weakened to satisfy a metadata quota.
const HOST_REQUEST_FIELDS: Record<MseCacheHostRequest['operation'], readonly string[]> = {
  append: ['sessionId', 'trackId', 'bytes'],
  'get-blob': ['sessionId', 'trackId', 'mime', 'maxBytes'],
  'release-blob': ['sessionId', 'snapshotId'],
  'clear-session': ['sessionId'],
  'cleanup-cache': ['sessionId', 'outputId'],
  'download-track': ['sessionId', 'trackId', 'mime', 'maxBytes', 'filename', 'publishBeforeMs'],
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
  'download-output': [
    'sessionId',
    'outputId',
    'mime',
    'filename',
    'pageUrl',
    'saveAs',
    'standardOutput',
    'confirmCompletion',
    'publishBeforeMs',
  ],
  dispose: [],
};

function projectHostRequest(value: MseCacheHostRequest): MseCacheHostRequest {
  const source = value as unknown as Record<string, unknown>;
  const selected: Record<string, unknown> = {
    protocolVersion: value.protocolVersion,
    requestId: value.requestId,
    operation: value.operation,
  };
  for (const key of HOST_REQUEST_FIELDS[value.operation])
    if (source[key] !== undefined) selected[key] = source[key];
  for (const key of ['requestId', 'sessionId', 'trackId', 'outputId', 'mime', 'filename']) {
    const field = selected[key];
    if (
      typeof field === 'string' &&
      field.length > (key === 'mime' ? 256 : key === 'filename' ? 240 : 160)
    )
      throw new HostCapacityError('INVALID_REQUEST', '缓存请求元数据过长。');
  }
  if ('bytes' in selected) {
    const buffer = selected.bytes as ArrayBuffer;
    if (buffer.byteLength === 0 || buffer.byteLength > MAX_HOST_CHUNK_BYTES)
      throw new HostCapacityError('INVALID_REQUEST', '缓存分片大小无效。');
  }
  if (value.operation === 'export-standard-track') {
    selected.parts = value.parts.map(({ trackId, mime, maxBytes, firstSequence }) => {
      if (trackId.length > 160 || mime.length > 256)
        throw new HostCapacityError('INVALID_REQUEST', '缓存请求元数据过长。');
      return { trackId, mime, maxBytes, firstSequence };
    });
    if (value.videoParts)
      selected.videoParts = value.videoParts.map(({ trackId, mime, maxBytes, firstSequence }) => ({
        trackId,
        mime,
        maxBytes,
        firstSequence,
      }));
  }
  if (value.operation === 'export-merged-tracks') {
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

function attachParentPort(parentPort: MessagePort): void {
  const postToParent = (
    response:
      | MseCacheHostResponse
      | import('../../modules/resolver/mse-cache-host-protocol').MseCacheHostProgress,
  ): boolean => {
    try {
      parentPort.postMessage(response);
      return true;
    } catch {
      /* The caller may already be gone. */
      return false;
    }
  };
  let worker: Worker;
  let workerChannel: MessageChannel;
  try {
    worker = new Worker(chrome.runtime.getURL(CACHE_WORKER_PATH), { type: 'module' });
    try {
      workerChannel = new MessageChannel();
    } catch (error) {
      worker.terminate();
      throw error;
    }
  } catch (error) {
    postToParent(hostError(READY_REQUEST_ID, error, 'STORAGE_FAILED'));
    parentPort.close();
    return;
  }
  const workerPort = workerChannel.port1;
  let internalSequence = 0;
  let workerFailure: Error | undefined;
  let disposing = false;
  let parentClosed = false;
  type ParentRequest = {
    requestId: string;
    downloadStarted: boolean;
    publishBeforeMs?: number;
    release: () => void;
    deferredRelease?: boolean;
    responded?: boolean;
    workerId?: string;
  };
  const parentRequests = new Map<string, ParentRequest>();
  const forwardedRequests = new Map<string, ParentRequest>();
  const admitParent = requestBudget();
  const admitInternal = requestBudget();
  let publications = 0;
  const blobReaders = new Map<string, { sessionId: string; pin: CachePublicationLease }>();
  let admittedBlobReaders = 0;
  const ownBlobReader = (
    original: CachePublicationLease,
    sessionId: string,
  ): CachePublicationLease => {
    const pin = terminalCleanup.own(original, async () => {
      let published = false;
      for (const [id, reader] of blobReaders) {
        if (reader.pin === pin) {
          blobReaders.delete(id);
          published = true;
        }
      }
      admittedBlobReaders--;
      // Preserve the old failed/unposted read path: no extra Worker cleanup
      // messages while timed-out internal reads still retain their capacity.
      if (!published) return;
      await workerRequest({
        protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
        requestId: `reader-cleanup-${++internalSequence}`,
        operation: 'cleanup-cache',
        sessionId,
      }).catch(() => undefined);
    });
    return pin;
  };
  const releaseBlobReader = async (snapshotId: string, sessionId: string): Promise<void> => {
    const reader = blobReaders.get(snapshotId);
    if (!reader) return;
    if (reader.sessionId !== sessionId) throw new Error('缓存读取凭据与会话不匹配。');
    await reader.pin.finish();
  };
  const finishParentRequest = (owner: ParentRequest): void => {
    if (parentRequests.get(owner.requestId) !== owner) return;
    parentRequests.delete(owner.requestId);
    if (owner.workerId) forwardedRequests.delete(owner.workerId);
    owner.release();
  };
  const respond = (response: MseCacheHostResponse, owner: ParentRequest): boolean => {
    if (parentRequests.get(response.requestId) !== owner || owner.responded) return false;
    owner.responded = true;
    // A read can report failure while it still owns pin cleanup. Keep its
    // request ID reserved alongside capacity until the operation settles.
    if (!owner.deferredRelease) finishParentRequest(owner);
    return !parentClosed && postToParent(response);
  };
  const assertCanStartDownload = (owner: ParentRequest): void => {
    if (workerFailure) throw workerFailure;
    if (disposing || parentClosed || parentRequests.get(owner.requestId) !== owner)
      throw new Error('缓存宿主已关闭，未启动新的下载。');
    if (
      !owner.downloadStarted &&
      owner.publishBeforeMs !== undefined &&
      cachePublicationClock(performance) >= owner.publishBeforeMs
    ) {
      throw new Error('缓存保存准备已超时，未启动原生保存。');
    }
  };
  const pendingInternal = new Map<
    string,
    {
      resolve?: ((response: MseCacheHostResponse) => void) | undefined;
      reject?: ((error: Error) => void) | undefined;
      timer?: number | undefined;
      release: () => void;
    }
  >();

  const closeWorker = (error = new Error('缓存工作线程已关闭。')): void => {
    if (workerFailure) return;
    workerFailure = error;
    for (const pending of pendingInternal.values()) {
      window.clearTimeout(pending.timer);
      pending.release();
      pending.reject?.(error);
    }
    pendingInternal.clear();
    for (const owner of parentRequests.values()) {
      // A native save that already started must retain its Blob until Chrome
      // reports completion; terminating this Worker does not cancel that save.
      if (!owner.downloadStarted)
        respond(hostError(owner.requestId, error, 'STORAGE_FAILED'), owner);
    }
    workerPort.onmessage = null;
    workerPort.onmessageerror = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    workerPort.close();
    workerChannel.port2.close();
    worker.terminate();
  };

  workerPort.onmessage = (event: MessageEvent<unknown>) => {
    if (workerFailure) return;
    if (isMseCacheHostProgress(event.data)) {
      const owner = forwardedRequests.get(event.data.requestId);
      if (owner && !parentClosed) postToParent({ ...event.data, requestId: owner.requestId });
      return;
    }
    if (!isMseCacheHostResponse(event.data)) return;
    const response = event.data;
    const pending = pendingInternal.get(response.requestId);
    if (pending) {
      pendingInternal.delete(response.requestId);
      window.clearTimeout(pending.timer);
      pending.release();
      pending.resolve?.(response);
      return;
    }
    const owner = forwardedRequests.get(response.requestId);
    if (owner) respond({ ...response, requestId: owner.requestId }, owner);
    // Unknown IDs include timed-out internal reads; never forward them as a
    // new parent response or accidentally start a late browser download.
  };
  workerPort.onmessageerror = () => {
    closeWorker(new Error('缓存工作线程通信失败。'));
  };
  worker.onerror = (event) => {
    event.preventDefault();
    closeWorker(new Error('缓存工作线程异常退出。'));
  };
  worker.onmessageerror = () => closeWorker(new Error('缓存工作线程通信失败。'));
  workerPort.start();

  const workerRequest = (request: MseCacheHostRequest): Promise<MseCacheHostResponse> =>
    new Promise((resolve, reject) => {
      if (workerFailure) {
        reject(workerFailure);
        return;
      }
      let release: () => void;
      try {
        release = admitInternal(request);
      } catch (error) {
        reject(error);
        return;
      }
      let timer: number;
      try {
        timer = window.setTimeout(() => {
          const pending = pendingInternal.get(request.requestId);
          if (!pending) return;
          // Timeout is not Worker cancellation. Keep bounded capacity, not the
          // caller callbacks, until the actual reply or Worker termination.
          pending.resolve = undefined;
          pending.reject = undefined;
          pending.timer = undefined;
          reject(new Error('缓存工作线程响应超时。'));
        }, WORKER_REQUEST_TIMEOUT_MS);
      } catch (error) {
        release();
        reject(error);
        return;
      }
      pendingInternal.set(request.requestId, { resolve, reject, timer, release });
      try {
        if (request.operation === 'append' || request.operation === 'write-output') {
          workerPort.postMessage(request, [request.bytes]);
        } else workerPort.postMessage(request);
      } catch (error) {
        pendingInternal.delete(request.requestId);
        release();
        window.clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });

  parentPort.onmessage = (event: MessageEvent<unknown>) => {
    const candidate = event.data;
    if (!isMseCacheHostRequest(candidate)) return;
    if (parentClosed) return;
    if (parentRequests.has(candidate.requestId)) return;
    let request: MseCacheHostRequest, release: () => void;
    try {
      request = projectHostRequest(candidate);
      // Even a saturated request can trigger recovery, without awaiting or
      // blocking disposal behind a slow cleanup. This request may still BUSY.
      terminalCleanup.retryOnActivity();
      release = admitParent(request);
    } catch (error) {
      if (candidate.requestId.length <= 160)
        postToParent(hostError(candidate.requestId, error, 'INVALID_REQUEST'));
      return;
    }
    const owner: ParentRequest = {
      requestId: request.requestId,
      downloadStarted: false,
      release,
    };
    if (request.operation === 'download-track' || request.operation === 'download-output') {
      owner.publishBeforeMs = Math.min(
        request.publishBeforeMs ?? Infinity,
        cachePublicationClock(performance) + MSE_CACHE_PUBLICATION_ADMISSION_MS,
      );
    }
    parentRequests.set(request.requestId, owner);
    // Reader release is still valid after a Worker failure: the host owns its
    // native deletion pin independently of that Worker.
    if (request.operation === 'release-blob') {
      void releaseBlobReader(request.snapshotId, request.sessionId).then(
        () =>
          respond(
            {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
            },
            owner,
          ),
        (error) => respond(hostError(request.requestId, error, 'STORAGE_FAILED'), owner),
      );
      return;
    }
    if (disposing || workerFailure) {
      respond(
        hostError(
          request.requestId,
          workerFailure ?? new Error('缓存宿主正在关闭。'),
          'STORAGE_FAILED',
        ),
        owner,
      );
      return;
    }
    if (request.operation === 'dispose') {
      disposing = true;
      void workerRequest({
        ...request,
        requestId: `dispose-${++internalSequence}`,
      })
        .then((response) => {
          respond({ ...response, requestId: request.requestId }, owner);
        })
        .catch((error: unknown) =>
          respond(hostError(request.requestId, error, 'STORAGE_FAILED'), owner),
        )
        .finally(() => {
          closeWorker();
          // Explicit dispose relinquishes parent-owned reads. Native browser
          // downloads are held separately and MUST NOT be released here.
          void Promise.allSettled(
            [...blobReaders].map(([id, reader]) => releaseBlobReader(id, reader.sessionId)),
          );
          parentClosed = true;
          for (const pending of parentRequests.values()) pending.release();
          parentRequests.clear();
          forwardedRequests.clear();
          parentPort.onmessage = null;
          parentPort.onmessageerror = null;
          parentPort.close();
        });
      return;
    }
    if (request.operation === 'get-blob') {
      if (admittedBlobReaders >= 128) {
        respond(
          hostError(request.requestId, '缓存读取任务繁忙，请等待已有任务完成。', 'STORAGE_FAILED'),
          owner,
        );
        return;
      }
      admittedBlobReaders++;
      owner.deferredRelease = true;
      void (async () => {
        let pin: CachePublicationLease | undefined;
        let transferred = false;
        try {
          pin = ownBlobReader(
            await startCachePublication({ kind: 'session', sessionId: request.sessionId }),
            request.sessionId,
          );
          assertCanStartDownload(owner);
          const response = await workerRequest({
            ...request,
            requestId: `snapshot-${++internalSequence}`,
          });
          assertCanStartDownload(owner);
          if (!response.ok) {
            respond({ ...response, requestId: request.requestId }, owner);
            return;
          }
          if (!(response.blob instanceof Blob)) throw new Error('后台缓存程序未返回有效快照。');
          const snapshotId = crypto.randomUUID();
          blobReaders.set(snapshotId, { sessionId: request.sessionId, pin });
          transferred = respond({ ...response, requestId: request.requestId, snapshotId }, owner);
          // A failed post cannot transfer a receipt to the parent. Its read
          // lease remains ours and must be finished by the existing finally.
          if (!transferred) blobReaders.delete(snapshotId);
        } catch (error) {
          respond(hostError(request.requestId, error, 'STORAGE_FAILED'), owner);
        } finally {
          if (!transferred) {
            if (pin) await pin.finish().catch(() => undefined);
            else admittedBlobReaders--;
          }
          finishParentRequest(owner);
        }
      })();
      return;
    }
    if (request.operation !== 'download-track' && request.operation !== 'download-output') {
      // Host-generated IDs separate all Worker replies from arbitrary parent
      // IDs, including the namespace used by internal reads and cleanup.
      const workerId = `forward-${++internalSequence}`;
      owner.workerId = workerId;
      forwardedRequests.set(workerId, owner);
      const forwarded = { ...request, requestId: workerId };
      try {
        if (request.operation === 'append' || request.operation === 'write-output') {
          workerPort.postMessage(forwarded, [request.bytes]);
        } else workerPort.postMessage(forwarded);
      } catch (error) {
        respond(hostError(request.requestId, error, 'STORAGE_FAILED'), owner);
      }
      return;
    }

    if (publications >= 8) {
      respond(
        hostError(
          request.requestId,
          new HostCapacityError('BUSY', '缓存保存任务已达并发上限，请等待已有保存完成。'),
        ),
        owner,
      );
      return;
    }
    publications++;
    let publicationReleased = false;
    const releasePublication = () => {
      if (publicationReleased) return;
      publicationReleased = true;
      publications--;
    };
    void (async () => {
      const filename = safeDownloadPath(request.filename);
      if (!filename) {
        releasePublication();
        respond(hostError(request.requestId, '下载路径无效。', 'INVALID_REQUEST'), owner);
        return;
      }
      const internalId = `download-${++internalSequence}`;
      let responseToParent: MseCacheHostResponse;
      let outputDownloadStarted = false;
      let publication: CachePublicationLease | undefined;
      const cleanupSessionId = request.sessionId;
      const cleanupOutputId =
        request.operation === 'download-output' ? request.outputId : undefined;
      const cleanupOutput = async (): Promise<void> => {
        if (request.operation !== 'download-output') return;
        const cleanupRequest: MseCacheHostRequest = {
          protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
          requestId: `cleanup-${++internalSequence}`,
          operation: 'delete-output',
          sessionId: request.sessionId,
          outputId: request.outputId,
        };
        await workerRequest(cleanupRequest).catch(() => undefined);
      };
      const finishPublication = async (): Promise<void> => {
        if (!publication) return;
        await publication.finish();
      };
      try {
        assertCanStartDownload(owner);
        // Raw reads seal their segments in the Worker. Later capture writes a
        // new segment and may share this deletion pin; it never rewrites the
        // native File Chrome is reading. The host, not the Worker, owns the pin
        // through native completion, including after a Worker failure.
        publication = terminalCleanup.own(
          await startCachePublication(
            request.operation === 'download-output'
              ? { kind: 'output', sessionId: request.sessionId, outputId: request.outputId }
              : { kind: 'session', sessionId: request.sessionId },
          ),
          async () => {
            releasePublication();
            await workerRequest({
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: `read-finished-${++internalSequence}`,
              operation: 'cleanup-cache',
              sessionId: cleanupSessionId,
              ...(cleanupOutputId === undefined ? {} : { outputId: cleanupOutputId }),
            }).catch(() => undefined);
          },
        );
        assertCanStartDownload(owner);
        const blobRequest: MseCacheHostRequest =
          request.operation === 'download-track'
            ? {
                protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
                requestId: internalId,
                operation: 'get-blob',
                sessionId: request.sessionId,
                trackId: request.trackId,
                mime: request.mime,
                ...(request.maxBytes == null ? {} : { maxBytes: request.maxBytes }),
              }
            : {
                protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
                requestId: internalId,
                operation: 'get-output',
                sessionId: request.sessionId,
                outputId: request.outputId,
                mime: request.mime,
              };
        const blobResponse = await workerRequest(blobRequest);
        assertCanStartDownload(owner);
        if (!blobResponse.ok) {
          responseToParent = { ...blobResponse, requestId: request.requestId };
        } else if (!(blobResponse.blob instanceof Blob) || blobResponse.blob.size === 0) {
          throw new Error('没有可下载的缓存。');
        } else {
          let downloadBlob = blobResponse.blob;
          if (request.operation === 'download-output' && request.standardOutput) {
            if (!filename.toLowerCase().endsWith(request.standardOutput.extension)) {
              throw new Error('标准缓存输出的下载扩展名不匹配。');
            }
            downloadBlob = await prepareVerifiedStandardSeparateBlob(
              downloadBlob,
              request.standardOutput,
              () => assertCanStartDownload(owner),
            );
            assertCanStartDownload(owner);
          }
          const policy =
            request.operation === 'download-output' && request.pageUrl
              ? await getMergeDownloadPathPolicy(request.pageUrl)
              : { mode: 'automatic' as const };
          assertCanStartDownload(owner);
          if (request.operation === 'download-output' && policy.mode === 'custom') {
            const fileName = filename.split('/').at(-1)!;
            await exportBlobToStoredDirectory(
              policy.directory.handleId,
              fileName,
              downloadBlob,
              downloadBlob.size,
              undefined,
              {
                beforeNativeWrite(stage) {
                  assertCanStartDownload(owner);
                  if (stage === 'write') owner.downloadStarted = true;
                },
              },
            );
            outputDownloadStarted = true;
            // The save receipt is ready. The terminal cleanup queue keeps the
            // exact publication pin and its capacity until release settles.
            void finishPublication().catch(() => undefined);
            responseToParent = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              customSaved: true,
            };
          } else {
            const url = URL.createObjectURL(downloadBlob);
            let downloadId: number;
            try {
              assertCanStartDownload(owner);
              owner.downloadStarted = true;
              downloadId = await chrome.downloads.download({
                url,
                filename,
                saveAs:
                  request.operation === 'download-output' &&
                  (policy.mode === 'ask' || request.saveAs === true),
                conflictAction: 'uniquify',
              });
              if (!Number.isInteger(downloadId) || downloadId < 0)
                throw new Error('浏览器没有创建有效的下载任务。');
            } catch (error) {
              URL.revokeObjectURL(url);
              throw error;
            }
            const record: DownloadUrlRecord = {
              url,
              timer: 0,
              cleanup: finishPublication,
            };
            downloadUrls.set(downloadId, record);
            outputDownloadStarted = true;
            // Chrome already owns this download. Even an instrumentation/API
            // timer failure must not release its Blob or deletion protection.
            try {
              record.timer = armDownloadUrlExpiry(downloadId, record);
            } catch {
              /* terminal event/search can still release */
            }
            // A tiny local download can finish before onChanged observes the map entry.
            const confirmation =
              request.operation === 'download-output' &&
              request.confirmCompletion &&
              !request.standardOutput &&
              owner.publishBeforeMs !== undefined
                ? confirmOutputBytes(downloadId, record, downloadBlob.size, owner.publishBeforeMs)
                : undefined;
            void releaseDownloadUrlIfTerminal(downloadId);
            const completedBytes = confirmation && (await confirmation);
            responseToParent = {
              protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
              requestId: request.requestId,
              ok: true,
              downloadId,
              ...(completedBytes !== undefined && { completedBytes }),
            };
          }
        }
      } catch (error) {
        responseToParent = hostError(request.requestId, error);
      } finally {
        if (!outputDownloadStarted && publication) {
          await finishPublication().catch(() => undefined);
          if (request.operation === 'download-output') await cleanupOutput();
        }
        if (!publication) releasePublication();
      }
      respond(responseToParent, owner);
    })();
  };
  parentPort.onmessageerror = () => {
    parentClosed = true;
    closeWorker();
    // The parent can no longer return snapshot receipts. Relinquish only its
    // reads; accepted browser downloads retain their independent terminal pins.
    void Promise.allSettled(
      [...blobReaders].map(([id, reader]) => releaseBlobReader(id, reader.sessionId)),
    );
    for (const pending of parentRequests.values()) pending.release();
    parentRequests.clear();
    forwardedRequests.clear();
    parentPort.onmessage = null;
    parentPort.onmessageerror = null;
    parentPort.close();
  };
  try {
    worker.postMessage({ type: 'attach-port' }, [workerChannel.port2]);
  } catch (error) {
    closeWorker(error instanceof Error ? error : new Error(String(error)));
    postToParent(hostError(READY_REQUEST_ID, error, 'STORAGE_FAILED'));
    parentClosed = true;
    parentPort.onmessage = null;
    parentPort.onmessageerror = null;
    parentPort.close();
    return;
  }
  parentPort.start();
  postToParent({
    protocolVersion: MSE_CACHE_HOST_PROTOCOL_VERSION,
    requestId: READY_REQUEST_ID,
    ok: true,
  } satisfies MseCacheHostResponse);
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (event.source !== window.parent || !event.data || typeof event.data !== 'object') return;
  const message = event.data as { type?: unknown; protocolVersion?: unknown; nonce?: unknown };
  if (
    message.type !== MSE_CACHE_HOST_CONNECT ||
    message.protocolVersion !== MSE_CACHE_HOST_PROTOCOL_VERSION ||
    typeof message.nonce !== 'string'
  ) {
    return;
  }
  const expiresAt = registrations.get(message.nonce);
  registrations.delete(message.nonce);
  const port = event.ports[0];
  if (!port || expiresAt == null || expiresAt <= Date.now()) return;
  if (parentAttached) {
    try {
      port.postMessage(hostError(READY_REQUEST_ID, '该缓存宿主已被使用。', 'BUSY'));
    } catch {
      // An unusable extra port must not disturb the already attached owner.
    } finally {
      port.close();
    }
    return;
  }
  parentAttached = true;
  attachParentPort(port);
});
