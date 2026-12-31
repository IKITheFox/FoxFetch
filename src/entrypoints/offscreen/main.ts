import {
  beginPageAssistedMergeStaging,
  cleanupExpiredStagedMergeInputs,
  cleanupStagedMergeInputs,
  PAGE_ASSISTED_STAGING_MAX_CHUNK_BYTES,
  STAGED_MERGE_INPUT_TTL_MS,
  type MergeStagingDirectory,
  type PageAssistedMergeStagingSession,
} from '../../modules/merge/staging';
import { mergeError, normalizeMergeError } from '../../modules/merge/errors';
import { prepareVerifiedMergeDownloadBlob } from '../../modules/merge/output-blob';
import { MERGE_RUNTIME_LIMITS, withMergeDeadline } from '../../modules/merge/runtime-control';
import type {
  CompletedRemux,
  FileSystemFileHandleLike,
  MergeDiagnosticStage,
  MergeFailureDetail,
} from '../../modules/merge/types';
import { isPublicMergeDiagnosticStage } from '../../modules/jobs/public-diagnostics';
import { superviseMergeWorker } from './worker-liveness';
import { installYouTubeOffscreenExecutor } from './youtube-executor';
import { createOffscreenLocalActivity } from './local-activity';
import { installOffscreenActivityAttestation } from './activity-attestation';
import { MERGE_WORKER_PATH } from '../../shared/constants';
import { prepareVerifiedStandardSeparateBlob } from '../../modules/exports/verified-output-blob';
import type {
  CompletedStandardSeparateExport,
  StandardSeparateOutputKind,
} from '../../modules/exports';
import { exportBlobToStoredDirectory } from '../../modules/downloads/custom-directory-export';
import {
  CustomSaveJournal,
  type CustomSaveEntry,
} from '../../modules/downloads/custom-save-journal';
import {
  isMergeOffscreenCommand,
  isTrustedMergeOffscreenSender,
  isExactCustomSaveAcknowledgement,
  isExactMergeOutputReadyAcknowledgement,
  type CustomDirectoryOutputKind,
  type CustomDirectorySaveOutcome,
  type MergeOffscreenCommand,
  type MergeOffscreenEvent,
  type MergeOffscreenStatusResponse,
  type MergeOffscreenCancelResponse,
} from '../../modules/jobs/offscreen-protocol';
import {
  isCurrentJobWorkerAttempt,
  type JobWorkerEvent,
  type JobWorkerRequest,
  type WorkerStagingCleanup,
} from '../job/worker-protocol';

const offscreenActivity = createOffscreenLocalActivity();
const youtubeOffscreenExecutor = installYouTubeOffscreenExecutor(offscreenActivity.trackYouTube);

interface MergeOutputResource {
  kind: 'merge';
  progressOperationId?: string | undefined;
  fileName: string;
  blob?: Blob;
  blobUrl?: string;
  result?: CompletedRemux;
}

interface SeparateOutputResource {
  kind: 'separate';
  progressOperationId?: string | undefined;
  fileNames: Record<StandardSeparateOutputKind, string>;
  blobs?: Partial<Record<StandardSeparateOutputKind, Blob>>;
  blobUrls?: Partial<Record<StandardSeparateOutputKind, string>>;
  result?: CompletedStandardSeparateExport;
}

type OutputResource = MergeOutputResource | SeparateOutputResource;

const resources = new Map<string, OutputResource>();
interface CustomSaveResult {
  jobId: string;
  requestId: string;
  receiptId: string;
  commandKey: string;
  outcomes: CustomDirectorySaveOutcome[];
  committed: boolean;
  acknowledged: boolean;
  resource?: OutputResource;
  generation?: JobGeneration;
  delivery?: Promise<boolean>;
}
interface CustomReceiptCleanupScope {
  owner: CustomSaveResult;
  resource: OutputResource;
  generation: JobGeneration;
  outputReleased: boolean;
}
interface CustomReceiptAdmission {
  generation: JobGeneration;
  resource: OutputResource | undefined;
}
const customSaveResults = new Map<string, CustomSaveResult>();
const customSaveJournal = new CustomSaveJournal({ origin: chrome.runtime.getURL('') });
class CustomSaveReceiptPendingError extends Error {
  constructor() {
    super('自定义目录保存回执尚未可靠交接；已写文件不会重复保存。');
  }
}
const queued = new Map<
  string,
  { kind: 'preflight' | 'merge' | 'separate' | 'custom-save'; generation: JobGeneration; progressOperationId?: string | undefined }
>();
const active = new Map<
  string,
  { kind: 'preflight' | 'merge' | 'separate' | 'custom-save'; generation: JobGeneration; progressOperationId?: string | undefined }
>();
const activeWorkers = new Map<
  string,
  { worker: Worker; attemptId: string; generation: JobGeneration; cancel: () => void }
>();
const activeSettlements = new Map<string, Promise<void>>();
// Keep the native storage tail owned after a caller's deadline expires.
const pendingStorageOperations = new Map<string, Set<Promise<unknown>>>();
const pendingWorkerEvents = new Map<string, Set<Promise<unknown>>>();
const pendingCleanups = new Map<string, Set<Promise<void>>>();
const cancellations = new Map<
  string,
  { generation: JobGeneration; operation: Promise<MergeOffscreenCancelResponse> }
>();
const forcedCancellations = new Set<string>();
// A retired job id may be reused. Object identity prevents a late callback
// from matching a new job even after its previous registration was deleted.
interface JobGeneration {
  preserveReceipt: boolean;
}
const missingGeneration: JobGeneration = Object.freeze({ preserveReceipt: false });
const jobGenerations = new Map<string, JobGeneration>();
const stagingExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pageStages = new Map<
  string,
  { stageId: string; generation: JobGeneration; session: PageAssistedMergeStagingSession; stopping?: true }
>();
let operationTail: Promise<void> = Promise.resolve();
let initialStagingSweep: Promise<void> | undefined;

export function readOffscreenLocalActivity() {
  return offscreenActivity.read(
    resources.size +
      customSaveResults.size +
      queued.size +
      active.size +
      activeWorkers.size +
      activeSettlements.size +
      pendingStorageOperations.size +
      pendingWorkerEvents.size +
      pendingCleanups.size +
      cancellations.size +
      forcedCancellations.size +
      stagingExpiryTimers.size +
      pageStages.size,
    youtubeOffscreenExecutor.readOwnedOutputCount(),
  );
}

installOffscreenActivityAttestation(readOffscreenLocalActivity, readMergeRecoveryStatus);

function safeJobName(jobId: string): string {
  const normalized = jobId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 96);
  return `merge-${normalized || 'job'}.partial`;
}

function safeSeparateJobNames(jobId: string): Record<StandardSeparateOutputKind, string> {
  const normalized = jobId.replace(/[^a-z0-9_-]+/giu, '-').slice(0, 88) || 'job';
  return {
    video: `separate-${normalized}-video.partial`,
    audio: `separate-${normalized}-audio.partial`,
  };
}

function trackJobOperation<T>(
  operations: Map<string, Set<Promise<unknown>>>,
  jobId: string,
  operation: Promise<T>,
): Promise<T> {
  const pending = operations.get(jobId) ?? new Set<Promise<unknown>>();
  if (pending.has(operation)) return operation;
  pending.add(operation);
  operations.set(jobId, pending);
  const forget = () => {
    pending.delete(operation);
    if (pending.size === 0 && operations.get(jobId) === pending) operations.delete(jobId);
  };
  void operation.then(forget, forget);
  return offscreenActivity.trackMerge(operation);
}

function waitForJobOperations(
  jobId: string,
  deadline: { stage?: MergeDiagnosticStage; timeoutMs?: number },
  activeSettlement?: Promise<void>,
): Promise<void> {
  let settlement = activeSettlement;
  let stopped = false;
  const drain = async () => {
    while (!stopped) {
      const pending = [
        ...(settlement ? [settlement] : []),
        ...(pendingStorageOperations.get(jobId) ?? []),
        ...(pendingWorkerEvents.get(jobId) ?? []),
        ...(pendingCleanups.get(jobId) ?? []),
      ];
      if (pending.length === 0) return;
      settlement = undefined;
      await Promise.allSettled(pending);
      // A handler can start native work after our first snapshot. Wait for
      // that work too, using the original caller's deadline.
    }
  };
  return withMergeDeadline(drain(), {
    ...deadline,
    onStop: () => {
      stopped = true;
    },
  });
}

async function outputRoot(jobId: string): Promise<FileSystemDirectoryHandle> {
  const root = await withMergeDeadline(
    trackJobOperation(pendingStorageOperations, jobId, navigator.storage.getDirectory()),
    { stage: 'storage' },
  );
  initialStagingSweep ??= cleanupExpiredStagedMergeInputs(
    root as unknown as MergeStagingDirectory,
  ).catch(() => undefined);
  await withMergeDeadline(trackJobOperation(pendingStorageOperations, jobId, initialStagingSweep), {
    stage: 'storage',
  });
  return root;
}

async function outputHandle(
  root: FileSystemDirectoryHandle,
  fileName: string,
  jobId: string,
): Promise<FileSystemFileHandleLike> {
  const operation = trackJobOperation(
    pendingStorageOperations,
    jobId,
    root.getFileHandle(fileName, { create: true }),
  );
  return (await withMergeDeadline(operation, {
    stage: 'storage',
  })) as unknown as FileSystemFileHandleLike;
}

async function post(event: MergeOffscreenEvent, generation?: JobGeneration): Promise<void> {
  if (generation !== undefined && !isCurrentGeneration(event.jobId, generation)) return;
  const delivery = trackJobOperation(
    pendingWorkerEvents,
    event.jobId,
    chrome.runtime.sendMessage(event),
  );
  await withMergeDeadline(delivery, { timeoutMs: 5_000 }).catch(() => undefined);
}

async function offerMergeOutputReady(
  event: Extract<MergeOffscreenEvent, { type: 'MERGE_OUTPUT_READY' }>,
  generation: JobGeneration,
  resource: MergeOutputResource,
): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!isCurrentGeneration(event.jobId, generation) || resources.get(event.jobId) !== resource)
      return;
    try {
      const delivery = trackJobOperation(
        pendingWorkerEvents,
        event.jobId,
        chrome.runtime.sendMessage(event),
      );
      const response: unknown = await withMergeDeadline(delivery, { timeoutMs: 5_000 });
      if (isExactMergeOutputReadyAcknowledgement(response, event)) return;
    } catch {
      // The original send can still own the result after the caller's deadline.
      // Keep the verified output available for STATUS even if neither reply arrives.
    }
  }
}

function customSaveCommandKey(
  handleId: string,
  fileNames: Partial<Record<CustomDirectoryOutputKind, string>>,
): string {
  return JSON.stringify({
    handleId,
    merge: fileNames.merge ?? '',
    video: fileNames.video ?? '',
    audio: fileNames.audio ?? '',
  });
}

function cacheJournalReceipt(entry: CustomSaveEntry): CustomSaveResult | undefined {
  if (!entry.receipt) return undefined;
  const current = customSaveResults.get(entry.jobId);
  if (current) {
    if (current.requestId !== entry.requestId || current.receiptId !== entry.receiptId)
      throw new CustomSaveReceiptPendingError();
    return current;
  }
  const saved: CustomSaveResult = {
    jobId: entry.jobId,
    requestId: entry.requestId,
    receiptId: entry.receiptId,
    commandKey: customSaveCommandKey(
      entry.handleId,
      Object.fromEntries(
        Object.values(entry.outputs).map((output) => [output.kind, output.fileName]),
      ),
    ),
    outcomes: entry.receipt.outcomes,
    committed: true,
    acknowledged: false,
  };
  customSaveResults.set(entry.jobId, saved);
  return saved;
}

async function deliverCustomReceipt(saved: CustomSaveResult): Promise<boolean> {
  if (saved.acknowledged) return true;
  if (!saved.delivery) {
    const actual = Promise.resolve()
      .then(async () => {
        if (!saved.committed) {
          await customSaveJournal.receive(
            saved.jobId,
            saved.requestId,
            saved.receiptId,
            saved.outcomes,
          );
          saved.committed = true;
        }
        if (customSaveResults.get(saved.jobId) !== saved) return false;
        const response: unknown = await chrome.runtime.sendMessage({
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          type: 'CUSTOM_SAVED',
          version: 2,
          jobId: saved.jobId,
          requestId: saved.requestId,
          receiptId: saved.receiptId,
          outcomes: saved.outcomes,
        } satisfies MergeOffscreenEvent);
        if (
          customSaveResults.get(saved.jobId) !== saved ||
          !isExactCustomSaveAcknowledgement(response, saved)
        )
          return false;
        await customSaveJournal.settle(saved.jobId, saved.requestId, saved.receiptId);
        if (customSaveResults.get(saved.jobId) !== saved) return false;
        saved.acknowledged = true;
        if (
          saved.resource &&
          saved.generation !== undefined &&
          isCurrentGeneration(saved.jobId, saved.generation) &&
          resources.get(saved.jobId) === saved.resource
        ) {
          // This receipt owns only the resource it actually exported. A recovered
          // old journal receipt must never delete a new same-job output.
          await clean(saved.jobId, {
            owner: saved,
            resource: saved.resource,
            generation: saved.generation,
            outputReleased: false,
          }).catch(() => undefined);
        }
        return true;
      })
      .catch(() => false);
    saved.delivery = offscreenActivity.trackMerge(actual);
    const retire = () => {
      if (saved.delivery === actual) delete saved.delivery;
    };
    void actual.then(retire, retire);
  }
  // A deadline bounds this wait, not the actual send/IDB operation's ownership.
  // Later activity joins the original promise until it really settles.
  return withMergeDeadline(saved.delivery, { timeoutMs: 5_000 }).catch(() => false);
}

async function requireCustomReceiptTransfer(
  jobId: string,
  cancelGeneration?: JobGeneration,
): Promise<void> {
  requireCleanupGeneration(jobId, cancelGeneration);
  let entry: CustomSaveEntry | undefined;
  try {
    entry = await customSaveJournal.read(jobId);
  } catch {
    // Unreadable ownership cannot authorize cleanup or classify a saved file
    // as FAILED through the generic operation-tail error path.
    throw new CustomSaveReceiptPendingError();
  }
  requireCleanupGeneration(jobId, cancelGeneration);
  const current = customSaveResults.get(jobId);
  // A later exact SAVE_CUSTOM may need this registration even after the
  // in-memory result is released. Reuse the existing journal read.
  const owner = jobGenerations.get(jobId);
  if (owner && (entry || current)) owner.preserveReceipt = true;
  // A settled durable tombstone already has a terminal owner. Do not create
  // another outbox/notification for each unrelated cleanup or new START.
  if (!current && entry?.phase === 'settled') return;
  const saved = current ?? (entry && cacheJournalReceipt(entry));
  if (saved) {
    if (!(await deliverCustomReceipt(saved))) throw new CustomSaveReceiptPendingError();
  } else if (entry?.phase === 'writing' || entry?.phase === 'received') {
    // Host loss during writing is uncertainty, not authority to write or delete.
    throw new CustomSaveReceiptPendingError();
  }
}

function workerFailure(message: string) {
  return {
    code: 'INTERNAL_ERROR',
    message,
    retryable: true,
    canDownloadSeparately: true,
  } as const;
}

interface WorkerEventReadback {
  assertWithinDeadline(): void;
  markVerifiedChunk(): void;
  admitTerminalOutcome(): void;
}

async function runWorker(
  request: JobWorkerRequest,
  generation: JobGeneration,
  onEvent: (event: JobWorkerEvent, readback: WorkerEventReadback) => void | Promise<void>,
  progressOperationId?: string,
): Promise<void> {
  const worker = new Worker(chrome.runtime.getURL(MERGE_WORKER_PATH), {
    type: 'module',
  });
  const deliver = async (event: JobWorkerEvent) => {
    let lastVerifiedChunk = performance.now();
    let terminalAdmitted = false;
    const assertWithinDeadline = () => {
      if (performance.now() - lastVerifiedChunk >= MERGE_RUNTIME_LIMITS.parserIdleMs) {
        throw mergeError('INTERNAL_ERROR', '当前阶段长时间没有有效进展，已停止本次操作。', {
          reason: 'PARSER_TIMEOUT', stage: 'verify-output', retryable: true,
        });
      }
    };
    const markVerifiedChunk = () => {
      const now = performance.now();
      // A delayed callback cannot renew a budget already exhausted.
      if (
        isCurrentGeneration(request.jobId, generation) &&
        now > lastVerifiedChunk && now - lastVerifiedChunk < MERGE_RUNTIME_LIMITS.parserIdleMs
      ) lastVerifiedChunk = now;
    };
    const admitTerminalOutcome = () => {
      assertWithinDeadline();
      terminalAdmitted = true;
    };
    const operation = trackJobOperation(
      pendingWorkerEvents,
      request.jobId,
      Promise.resolve().then(() => onEvent(event, {
        assertWithinDeadline, markVerifiedChunk, admitTerminalOutcome,
      })),
    );
    if (event.type === 'PROGRESS') {
      // Delivery still owns any native send, but optional progress cannot
      // invalidate the job or replace a terminal result.
      await operation.catch(() => undefined);
      return;
    }
    if (event.type === 'FAILED' || event.type === 'CAPABILITY') {
      // These Worker outcomes need no offscreen readback. Delivery and
      // staging cleanup stay owned independently.
      void operation.catch(() => undefined);
      await post(
        {
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          jobId: request.jobId,
          ...(progressOperationId ? { progressOperationId } : {}),
          ...(event.type === 'CAPABILITY'
            ? { type: 'CAPABILITY', capability: event.capability }
            : { type: 'FAILED', failure: event.failure }),
        },
        generation,
      );
      return;
    }
    try {
      await withMergeDeadline(operation, {
        stage: 'verify-output',
        ...(event.type === 'SEPARATE_COMPLETED' ? { getLastAdvance: () => lastVerifiedChunk } : {}),
      });
    } catch (error) {
      if (terminalAdmitted || !isCurrentGeneration(request.jobId, generation)) return;
      nextGeneration(request.jobId);
      await post({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'background',
        type: 'FAILED',
        jobId: request.jobId,
        ...(progressOperationId ? { progressOperationId } : {}),
        failure: normalizeMergeError(error).detail,
      });
    }
  };
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let terminalReceived = false;
    let stalledStage: MergeDiagnosticStage | undefined;
    const settle = (failure?: { error: unknown }) => {
      if (settled) return;
      settled = true;
      supervisor.close();
      if (
        activeWorkers.get(request.jobId)?.attemptId === request.attemptId &&
        activeWorkers.get(request.jobId)?.generation === generation
      ) {
        activeWorkers.delete(request.jobId);
      }
      worker.terminate();
      if (failure) reject(failure.error);
      else resolve();
    };
    const fail = (reason: 'WORKER_START_TIMEOUT' | 'WORKER_UNRESPONSIVE') => {
      if (settled || terminalReceived) return;
      terminalReceived = true;
      supervisor.close();
      worker.terminate();
      const stage = reason === 'WORKER_UNRESPONSIVE' ? stalledStage : undefined;
      const failure = stage
        ? { ...workerFailure('当前媒体处理阶段长时间没有有效进展，已停止本次任务。'),
            reason: 'PARSER_TIMEOUT' as const, stage }
        : { ...workerFailure('合并引擎未在时限内响应，已停止本次任务。'), reason };
      void Promise.resolve(
        deliver({
          type: 'FAILED',
          jobId: request.jobId,
          attemptId: request.attemptId,
          failure,
        }),
      )
        .catch(() => undefined)
        .finally(settle);
    };
    const supervisor = superviseMergeWorker({
      fail,
      terminate: () => {
        forcedCancellations.add(request.jobId);
        settle();
      },
    });
    activeWorkers.set(request.jobId, {
      worker,
      attemptId: request.attemptId,
      generation,
      cancel: () => {
        if (settled) return;
        try {
          worker.postMessage({
            type: 'CANCEL',
            jobId: request.jobId,
            attemptId: request.attemptId,
          } satisfies JobWorkerRequest);
        } catch {
          // A failed cooperative message must not bypass forced stop and
          // same-job settlement/strict private-output cleanup.
        } finally {
          supervisor.cancel();
        }
      },
    });
    let acknowledged = false;
    worker.onmessage = (message: MessageEvent<JobWorkerEvent>) => {
      if (settled || terminalReceived || !message.data || !isCurrentJobWorkerAttempt(message.data, request)) return;
      // A busy Worker may reject a request before admission. All other work
      // belongs to the attempt only after its first matching ACK.
      const type = message.data.type;
      const admitted =
        type === 'FAILED' ||
        (!acknowledged && type === 'ACK') ||
        (acknowledged &&
          (type === 'HEARTBEAT' ||
            type === 'PROGRESS' ||
            type === 'STALL' ||
            (type === 'CAPABILITY' && request.type === 'PREFLIGHT') ||
            (type === 'COMPLETED' && request.type === 'START') ||
            (type === 'SEPARATE_COMPLETED' && request.type === 'EXPORT_SEPARATE')));
      if (!admitted) {
        supervisor.receive(false);
        return;
      }
      if (!supervisor.receive(type !== 'STALL')) return;
      if (type === 'ACK') acknowledged = true;
      if (message.data.type === 'STALL') {
        if (isCurrentGeneration(request.jobId, generation) && isPublicMergeDiagnosticStage(message.data.stage))
          stalledStage = message.data.stage;
        return; // A stall report does not extend the liveness deadline.
      }
      if (message.data.type === 'ACK' || message.data.type === 'HEARTBEAT') {
        stalledStage = undefined;
        return;
      }
      const terminal =
        message.data.type === 'CAPABILITY' ||
        message.data.type === 'COMPLETED' ||
        message.data.type === 'SEPARATE_COMPLETED' ||
        message.data.type === 'FAILED';
      if (terminal) {
        terminalReceived = true;
        supervisor.close();
      }
      void Promise.resolve(deliver(message.data))
        .catch(() => undefined)
        .finally(() => {
          if (terminal) settle();
        });
    };
    worker.onerror = (event) => {
      event.preventDefault();
      if (settled || terminalReceived || !supervisor.receive(false)) return;
      terminalReceived = true;
      supervisor.close();
      worker.terminate();
      void Promise.resolve(
        deliver({
          type: 'FAILED',
          jobId: request.jobId,
          attemptId: request.attemptId,
          failure: workerFailure(`合并引擎异常：${event.message || '后台处理程序加载失败。'}`),
        }),
      )
        .catch(() => undefined)
        .finally(settle);
    };
    worker.onmessageerror = () => {
      if (settled || terminalReceived || !supervisor.receive(false)) return;
      terminalReceived = true;
      supervisor.close();
      worker.terminate();
      void Promise.resolve(
        deliver({
          type: 'FAILED',
          jobId: request.jobId,
          attemptId: request.attemptId,
          failure: workerFailure('合并引擎无法读取任务消息'),
        }),
      )
        .catch(() => undefined)
        .finally(settle);
    };
    try {
      worker.postMessage(request);
    } catch (error) {
      // Promise executor rejection alone would leave the registered worker
      // and its watchdog alive after the owning operation has already failed.
      settle({ error });
    }
  });
}

function nextGeneration(jobId: string): JobGeneration {
  const generation: JobGeneration = { preserveReceipt: false };
  jobGenerations.set(jobId, generation);
  // A verified track can own a URL while its sibling is still blocked in
  // native I/O. Only unpublished output can be discarded before settlement.
  const pending = resources.get(jobId);
  if (pending?.kind === 'separate' && !pending.result) {
    for (const kind of ['video', 'audio'] as const) {
      const url = pending.blobUrls?.[kind];
      if (url) URL.revokeObjectURL(url);
      delete pending.blobUrls?.[kind];
      delete pending.blobs?.[kind];
    }
  }
  return generation;
}

function isCurrentGeneration(jobId: string, generation: JobGeneration): boolean {
  return jobGenerations.get(jobId) === generation;
}

function retireCleanGeneration(jobId: string, generation: JobGeneration): void {
  if (
    !generation.preserveReceipt &&
    isCurrentGeneration(jobId, generation) &&
    readMergeRecoveryStatus(jobId)?.state === 'idle'
  ) {
    jobGenerations.delete(jobId);
  }
}

function requireCleanupGeneration(jobId: string, generation?: JobGeneration): void {
  if (generation !== undefined && !isCurrentGeneration(jobId, generation))
    throw new Error('输出清理的任务归属已变化。');
}

function clearStagingExpiry(jobId: string): void {
  const timer = stagingExpiryTimers.get(jobId);
  if (timer !== undefined) clearTimeout(timer);
  stagingExpiryTimers.delete(jobId);
}

function ownsReceiptCleanup(jobId: string, scope?: CustomReceiptCleanupScope): boolean {
  if (!scope) return true;
  const resource = resources.get(jobId);
  const owner = customSaveResults.get(jobId);
  return (
    isCurrentGeneration(jobId, scope.generation) &&
    (resource === scope.resource || (scope.outputReleased && resource === undefined)) &&
    (owner === scope.owner || (scope.outputReleased && owner === undefined))
  );
}

async function cleanOutput(
  jobId: string,
  scope?: CustomReceiptCleanupScope,
  cancelGeneration?: JobGeneration,
): Promise<void> {
  return trackedCleanup(jobId, () => performCleanOutput(jobId, scope, cancelGeneration));
}

function trackedCleanup(jobId: string, work: () => Promise<void>): Promise<void> {
  const operation = offscreenActivity.trackMerge(Promise.resolve().then(work));
  const pending = pendingCleanups.get(jobId) ?? new Set<Promise<void>>();
  pending.add(operation);
  pendingCleanups.set(jobId, pending);
  void operation
    .then(
      () => undefined,
      () => undefined,
    )
    .finally(() => {
      pending.delete(operation);
      if (pending.size === 0 && pendingCleanups.get(jobId) === pending)
        pendingCleanups.delete(jobId);
    });
  return withMergeDeadline(operation, { stage: 'storage' });
}

async function removeJobEntry(
  root: Pick<MergeStagingDirectory, 'removeEntry'>,
  jobId: string,
  name: string,
): Promise<void> {
  // A sibling can fail before this native removal releases its path.
  return trackJobOperation(pendingStorageOperations, jobId, root.removeEntry(name));
}

async function performCleanOutput(
  jobId: string,
  scope?: CustomReceiptCleanupScope,
  cancelGeneration?: JobGeneration,
): Promise<void> {
  if (!ownsReceiptCleanup(jobId, scope)) return;
  await requireCustomReceiptTransfer(jobId, cancelGeneration);
  if (!ownsReceiptCleanup(jobId, scope)) return;
  const resource = scope?.resource ?? resources.get(jobId);
  const receipt = customSaveResults.get(jobId);
  const strict = cancelGeneration !== undefined;
  const ownsOutput = () => {
    requireCleanupGeneration(jobId, cancelGeneration);
    if (strict && (resources.get(jobId) !== resource || customSaveResults.get(jobId) !== receipt)) {
      throw new Error('输出清理的任务归属已变化。');
    }
    return ownsReceiptCleanup(jobId, scope);
  };
  const retireOutput = () => {
    if (resource?.kind === 'merge' && resource.blobUrl) URL.revokeObjectURL(resource.blobUrl);
    if (resource?.kind === 'separate') {
      for (const blobUrl of Object.values(resource.blobUrls ?? {})) {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      }
    }
    resources.delete(jobId);
    customSaveResults.delete(jobId);
    if (scope) scope.outputReleased = true;
  };
  // A failed cancellation or receipt cleanup must keep the exact paths and URLs
  // available for retry. Generic best-effort cleanup keeps its existing ordering.
  const requireRemoval = strict || scope !== undefined;
  if (!ownsOutput()) return;
  if (!requireRemoval) retireOutput();
  const root = await outputRoot(jobId);
  if (!ownsOutput()) return;
  const fileNames =
    resource?.kind === 'merge'
      ? [resource.fileName]
      : resource?.kind === 'separate'
        ? Object.values(resource.fileNames)
        : [safeJobName(jobId), ...Object.values(safeSeparateJobNames(jobId))];
  await Promise.all(
    fileNames.map((fileName) =>
      (ownsOutput() ? removeJobEntry(root, jobId, fileName) : Promise.resolve()).catch(
        (error: unknown) => {
          if (requireRemoval && !(error instanceof DOMException && error.name === 'NotFoundError'))
            throw error;
        },
      ),
    ),
  );
  if (requireRemoval && ownsOutput()) retireOutput();
}

async function cleanStaging(
  jobId: string,
  scope?: CustomReceiptCleanupScope,
  cancelGeneration?: JobGeneration,
): Promise<void> {
  return trackedCleanup(jobId, () => performCleanStaging(jobId, scope, cancelGeneration));
}

async function performCleanStaging(
  jobId: string,
  scope?: CustomReceiptCleanupScope,
  cancelGeneration?: JobGeneration,
): Promise<void> {
  const ownsStaging = () => {
    requireCleanupGeneration(jobId, cancelGeneration);
    return ownsReceiptCleanup(jobId, scope);
  };
  if (!ownsStaging()) return;
  const strict = cancelGeneration !== undefined;
  clearStagingExpiry(jobId);
  const pageStage = pageStages.get(jobId);
  if (pageStage) {
    pageStages.delete(jobId);
    await pageStage.session.abort('页面辅助下载已取消。').catch((error: unknown) => {
      if (strict) throw error;
    });
    if (!ownsStaging()) return;
  }
  const root = await outputRoot(jobId);
  if (!ownsStaging()) return;
  const stagingRoot = root as unknown as MergeStagingDirectory;
  await cleanupStagedMergeInputs(
    {
      getFileHandle: (name, options) => stagingRoot.getFileHandle(name, options),
      removeEntry: (name) =>
        ownsStaging() ? removeJobEntry(stagingRoot, jobId, name) : Promise.resolve(),
    },
    jobId,
    { strict },
  );
}

async function clean(
  jobId: string,
  scope?: CustomReceiptCleanupScope,
  generation = scope?.generation,
): Promise<void> {
  const ownsCleanup = () =>
    (generation === undefined || isCurrentGeneration(jobId, generation)) &&
    ownsReceiptCleanup(jobId, scope);
  if (!ownsCleanup()) return;
  // Receipt I/O can outlive this command. Recheck before it can retire files
  // or URLs now owned by strict cancellation or a newer job generation.
  await requireCustomReceiptTransfer(jobId, generation);
  if (!ownsCleanup()) return;
  clearStagingExpiry(jobId);
  await Promise.all([cleanOutput(jobId, scope), cleanStaging(jobId, scope)]);
}

function stopCurrentPageStage(jobId: string): void {
  const pageStage = pageStages.get(jobId);
  if (pageStage && isCurrentGeneration(jobId, pageStage.generation)) {
    pageStage.stopping = true;
    pageStage.session.requestStop(new DOMException('页面辅助下载已取消。', 'AbortError'));
  }
}

/** Stops only this job. A queued job must not wait behind unrelated active work. */
function cancelAndSettle(jobId: string): Promise<MergeOffscreenCancelResponse> {
  const existing = cancellations.get(jobId);
  if (existing) return existing.operation;
  stopCurrentPageStage(jobId);
  const generation = nextGeneration(jobId);
  queued.delete(jobId);
  clearStagingExpiry(jobId);
  activeWorkers.get(jobId)?.cancel();
  const operation = (async (): Promise<MergeOffscreenCancelResponse> => {
    try {
      await waitForJobOperations(jobId, { timeoutMs: 5_000 }, activeSettlements.get(jobId));
    } catch {
      return { ok: false, settled: false, error: 'STOP_TIMEOUT' };
    }
    try {
      await requireCustomReceiptTransfer(jobId, generation);
      await withMergeDeadline(
        Promise.all([
          cleanOutput(jobId, undefined, generation),
          cleanStaging(jobId, undefined, generation),
        ]),
        { timeoutMs: 5_000 },
      );
      requireCleanupGeneration(jobId, generation);
      const forced = forcedCancellations.delete(jobId);
      return { ok: true, settled: true, forced };
    } catch {
      return { ok: false, settled: false, error: 'CLEANUP_FAILED' };
    }
  })();
  const cancellation = { generation, operation };
  cancellations.set(jobId, cancellation);
  const release = (settled: boolean) => {
    if (cancellations.get(jobId) !== cancellation) return;
    cancellations.delete(jobId);
    if (settled) retireCleanGeneration(jobId, generation);
  };
  void operation.then(result => release(result.settled), () => release(false));
  return offscreenActivity.trackMerge(operation);
}

function scheduleStagingExpiry(jobId: string, generation: JobGeneration): void {
  clearStagingExpiry(jobId);
  const timer = setTimeout(() => {
    if (stagingExpiryTimers.get(jobId) !== timer) return;
    stagingExpiryTimers.delete(jobId);
    operationTail = operationTail.then(
      async () => {
        if (!isCurrentGeneration(jobId, generation) || active.has(jobId) || queued.has(jobId)) {
          return;
        }
        await cleanStaging(jobId);
      },
      async () => {
        if (!isCurrentGeneration(jobId, generation) || active.has(jobId) || queued.has(jobId)) {
          return;
        }
        await cleanStaging(jobId);
      },
    );
    offscreenActivity.trackMerge(operationTail);
  }, STAGED_MERGE_INPUT_TTL_MS);
  stagingExpiryTimers.set(jobId, timer);
}

async function cleanFailedWorkerOutput(
  jobId: string,
  generation: JobGeneration,
  failure: MergeFailureDetail,
  stagingCleanup?: WorkerStagingCleanup,
): Promise<void> {
  const keepStaging = failure.reason === 'STAGING_DESCRIPTOR_CHANGED' ||
    stagingCleanup === 'ownership-changed';
  if (keepStaging) scheduleStagingExpiry(jobId, generation);
  if (keepStaging || stagingCleanup === 'done') await cleanOutput(jobId, undefined, generation);
  else await clean(jobId, undefined, generation);
}

async function preflight(
  command: Extract<MergeOffscreenCommand, { type: 'PREFLIGHT' }>,
  generation: JobGeneration,
) {
  const publish = (event: MergeOffscreenEvent) => post(event, generation);
  clearStagingExpiry(command.jobId);
  await runWorker(
    {
      type: 'PREFLIGHT',
      jobId: command.jobId,
      attemptId: crypto.randomUUID(),
      request: command.request,
    },
    generation,
    async (event) => {
      if (!isCurrentGeneration(command.jobId, generation)) return;
      if (event.type === 'PROGRESS') {
        await publish({
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          type: 'PROGRESS',
          jobId: command.jobId,
          progressOperationId: command.progressOperationId,
          progress: event.progress,
        });
        return;
      }
      if (event.type !== 'CAPABILITY' && event.type !== 'FAILED') return;
      const keepStaging = event.stagingCleanup === 'ownership-changed' || (event.type === 'CAPABILITY'
        ? event.capability.status === 'supported' ||
          event.capability.failure.reason === 'STAGING_DESCRIPTOR_CHANGED'
        : event.failure.reason === 'STAGING_DESCRIPTOR_CHANGED');
      if (keepStaging) {
        scheduleStagingExpiry(command.jobId, generation);
      } else if (event.stagingCleanup !== 'done') {
        await cleanStaging(command.jobId);
      }
    },
    command.progressOperationId,
  );
}

async function start(
  command: Extract<MergeOffscreenCommand, { type: 'START' }>,
  generation: JobGeneration,
) {
  const publish = (event: MergeOffscreenEvent) => post(event, generation);
  clearStagingExpiry(command.jobId);
  // Preserve a hash-bound HTTP 200 preflight pair; the worker validates and
  // atomically consumes it. Only a stale output from an earlier attempt is removed.
  await cleanOutput(command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const fileName = safeJobName(command.jobId);
  const root = await outputRoot(command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const handle = await outputHandle(root, fileName, command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  resources.set(command.jobId, { kind: 'merge', fileName, progressOperationId: command.progressOperationId });

  await runWorker(
    {
      type: 'START',
      jobId: command.jobId,
      attemptId: crypto.randomUUID(),
      request: command.request,
      handle,
    },
    generation,
    async (event, readback) => {
      if (!isCurrentGeneration(command.jobId, generation)) return;
      if (event.type === 'PROGRESS') {
        await publish({
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          type: 'PROGRESS',
          jobId: command.jobId,
          progressOperationId: command.progressOperationId,
          progress: event.progress,
        });
        return;
      }
      if (event.type === 'COMPLETED') {
        try {
          if (event.stagingCleanup !== 'done') await cleanStaging(command.jobId);
          if (!isCurrentGeneration(command.jobId, generation)) return;
          if (!(event.output instanceof Blob)) {
            throw mergeError('OUTPUT_VERIFY_FAILED', '未收到已验证的合并文件。', {
              reason: 'OUTPUT_READBACK_FAILED',
              stage: 'verify-output',
              canDownloadSeparately: true,
            });
          }
          const typedOutput = await prepareVerifiedMergeDownloadBlob(event.output, event.result);
          if (!isCurrentGeneration(command.jobId, generation)) return;
          readback.assertWithinDeadline();
          const blobUrl = URL.createObjectURL(typedOutput);
          try {
            readback.admitTerminalOutcome();
          } catch (error) {
            URL.revokeObjectURL(blobUrl);
            throw error;
          }
          const resource: MergeOutputResource = {
            kind: 'merge',
            progressOperationId: command.progressOperationId,
            fileName,
            blob: typedOutput,
            blobUrl,
            result: event.result,
          };
          resources.set(command.jobId, resource);
          const ready = {
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'background',
            type: 'MERGE_OUTPUT_READY',
            jobId: command.jobId,
            ...(command.progressOperationId ? { progressOperationId: command.progressOperationId } : {}),
            result: event.result,
            blobUrl,
          } satisfies MergeOffscreenEvent;
          // Verification is finished. Retain the delivery owner independently
          // so the parser deadline cannot report FAILED while waiting for a reply.
          const delivery = Promise.resolve().then(() =>
            offerMergeOutputReady(ready, generation, resource),
          );
          void trackJobOperation(pendingWorkerEvents, command.jobId, delivery);
        } catch (error) {
          if (!isCurrentGeneration(command.jobId, generation)) return;
          readback.admitTerminalOutcome();
          // Cleanup can still own native paths. Deliver the known failure
          // without waiting for deletion or allowing its delay to replace it.
          const failure = normalizeMergeError(error).detail;
          const cleanup = cleanFailedWorkerOutput(command.jobId, generation, failure, event.stagingCleanup);
          void trackJobOperation(pendingWorkerEvents, command.jobId, cleanup).catch(() => undefined);
          const delivery = publish({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'background',
            type: 'FAILED',
            jobId: command.jobId,
            ...(command.progressOperationId ? { progressOperationId: command.progressOperationId } : {}),
            failure,
          });
          void trackJobOperation(pendingWorkerEvents, command.jobId, delivery).catch(() => undefined);
        }
        return;
      }
      if (event.type === 'FAILED') {
        await cleanFailedWorkerOutput(command.jobId, generation, event.failure, event.stagingCleanup);
      }
    },
    command.progressOperationId,
  );
}

async function startSeparate(
  command: Extract<MergeOffscreenCommand, { type: 'START_SEPARATE' }>,
  generation: JobGeneration,
) {
  const publish = (event: MergeOffscreenEvent) => post(event, generation);
  clearStagingExpiry(command.jobId);
  await cleanOutput(command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const root = await outputRoot(command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const fileNames = safeSeparateJobNames(command.jobId);
  const video = await outputHandle(root, fileNames.video, command.jobId);
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const audio = await outputHandle(root, fileNames.audio, command.jobId);
  const handles = { video, audio };
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const blobs: Partial<Record<StandardSeparateOutputKind, Blob>> = {};
  const blobUrls: Partial<Record<StandardSeparateOutputKind, string>> = {};
  resources.set(command.jobId, {
    kind: 'separate', fileNames, blobs, blobUrls, progressOperationId: command.progressOperationId,
  });

  await runWorker(
    {
      type: 'EXPORT_SEPARATE',
      jobId: command.jobId,
      attemptId: crypto.randomUUID(),
      request: command.request,
      handles,
    },
    generation,
    async (event, readback) => {
      if (!isCurrentGeneration(command.jobId, generation)) return;
      if (event.type === 'PROGRESS') {
        await publish({
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          type: 'PROGRESS',
          jobId: command.jobId,
          progressOperationId: command.progressOperationId,
          progress: event.progress,
        });
        return;
      }
      if (event.type === 'SEPARATE_COMPLETED') {
        if (event.stagingCleanup !== 'done') await cleanStaging(command.jobId);
        if (!isCurrentGeneration(command.jobId, generation)) return;
        const assertCurrent = () => {
          if (!isCurrentGeneration(command.jobId, generation))
            throw new DOMException('Separate output publication was cancelled.', 'AbortError');
          readback.assertWithinDeadline();
        };
        const tracks = event.result.outcomes;
        if (tracks.length !== 2 || !tracks.some(track => track.kind === 'video') ||
            !tracks.some(track => track.kind === 'audio')) {
          throw mergeError('OUTPUT_VERIFY_FAILED', '分轨输出与预期轨道不符。', {
            reason: 'OUTPUT_READBACK_FAILED', stage: 'verify-output', canDownloadSeparately: true,
          });
        }
        const discardFailedTrack = (kind: StandardSeparateOutputKind) =>
          removeJobEntry(root, command.jobId, fileNames[kind]).catch(() => undefined);
        const outcomes = await Promise.all(
          tracks.map(async (outcome) => {
            if (outcome.status === 'failed') {
              await discardFailedTrack(outcome.kind);
              return outcome;
            }
            try {
              const file = event.outputs?.[outcome.kind];
              if (!(file instanceof Blob)) {
                throw mergeError('OUTPUT_VERIFY_FAILED', '未收到已验证的分轨文件。', {
                  reason: 'OUTPUT_READBACK_FAILED',
                  stage: 'verify-output',
                  canDownloadSeparately: true,
                });
              }
              const typedOutput = await prepareVerifiedStandardSeparateBlob(
                file, outcome, assertCurrent, readback.markVerifiedChunk,
              );
              assertCurrent();
              const blobUrl = URL.createObjectURL(typedOutput);
              blobs[outcome.kind] = typedOutput;
              blobUrls[outcome.kind] = blobUrl;
              return outcome;
            } catch (error) {
              if (!isCurrentGeneration(command.jobId, generation))
                return {
                  status: 'failed' as const,
                  kind: outcome.kind,
                  failure: normalizeMergeError(error).detail,
                };
              await discardFailedTrack(outcome.kind);
              return {
                status: 'failed' as const,
                kind: outcome.kind,
                failure: normalizeMergeError(error).detail,
              };
            }
          }),
        );
        const tuple: CompletedStandardSeparateExport['outcomes'] = [outcomes[0]!, outcomes[1]!];
        if (!isCurrentGeneration(command.jobId, generation)) return;
        const successCount = tuple.filter((outcome) => outcome.status === 'completed').length;
        const result: CompletedStandardSeparateExport = {
          status: successCount === 2 ? 'completed' : successCount === 1 ? 'partial' : 'failed',
          outcomes: tuple,
        };
        // Rejection advances the generation in runWorker, retiring both
        // provisional tracks. Only admission transfers them to the result.
        readback.admitTerminalOutcome();
        resources.set(command.jobId, {
          kind: 'separate',
          progressOperationId: command.progressOperationId,
          fileNames,
          blobs,
          blobUrls,
          result,
        });
        const notification = {
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'background',
          type: 'SEPARATE_COMPLETED',
          jobId: command.jobId,
          ...(command.progressOperationId ? { progressOperationId: command.progressOperationId } : {}),
          result,
          blobUrls,
        } satisfies MergeOffscreenEvent;
        // The result is available through STATUS. Keep any pending notification
        // owned independently from the completed verification's deadline.
        const delivery = Promise.resolve().then(() => publish(notification));
        void trackJobOperation(pendingWorkerEvents, command.jobId, delivery).catch(() => undefined);
        return;
      }
      if (event.type === 'FAILED') {
        await cleanFailedWorkerOutput(command.jobId, generation, event.failure, event.stagingCleanup);
      }
    },
    command.progressOperationId,
  );
}

class CustomSaveAdmissionCancelled extends Error {}

function customSaveFailure(
  kind: CustomDirectoryOutputKind,
  error: unknown,
): CustomDirectorySaveOutcome {
  const cancelled = error instanceof CustomSaveAdmissionCancelled;
  return {
    status: 'failed',
    kind,
    failure: {
      code: cancelled ? 'CANCELLED' : 'OUTPUT_WRITE_FAILED',
      // Native errors can contain paths or URLs. Persist only bounded safe text.
      message: cancelled
        ? '保存请求已取消，媒体写入尚未开始。'
        : '无法写入已选择的自定义目录，请检查授权、媒体文件和可用空间。',
      retryable: !cancelled,
      canDownloadSeparately: !cancelled,
    },
  };
}

async function saveCustom(
  command: Extract<MergeOffscreenCommand, { type: 'SAVE_CUSTOM' }>,
  source: CustomReceiptAdmission,
): Promise<void> {
  const { generation, resource } = source;
  const sourceIsCurrent = () =>
    isCurrentGeneration(command.jobId, generation) && resources.get(command.jobId) === resource;
  if (!sourceIsCurrent()) throw new CustomSaveReceiptPendingError();
  if (command.version !== 2 || !command.requestId || !command.receiptId)
    throw new CustomSaveReceiptPendingError();
  const commandKey = customSaveCommandKey(command.handleId, command.fileNames);
  const durable = await customSaveJournal.read(command.jobId);
  if (
    !sourceIsCurrent() ||
    !durable ||
    durable.requestId !== command.requestId ||
    durable.receiptId !== command.receiptId ||
    customSaveCommandKey(
      durable.handleId,
      Object.fromEntries(
        Object.values(durable.outputs).map((output) => [output.kind, output.fileName]),
      ),
    ) !== commandKey
  )
    throw new CustomSaveReceiptPendingError();
  if (durable.phase === 'prepared' &&
      (durable.progressOperationId !== command.progressOperationId ||
        durable.progressOperationId !== resource?.progressOperationId))
    throw new CustomSaveReceiptPendingError();
  const previous = customSaveResults.get(command.jobId);
  if (previous) {
    if (
      previous.requestId !== command.requestId ||
      previous.receiptId !== command.receiptId ||
      previous.commandKey !== commandKey
    )
      throw new CustomSaveReceiptPendingError();
    await deliverCustomReceipt(previous);
    return;
  }

  const begun = await customSaveJournal.begin(
    command.jobId,
    command.requestId,
    command.handleId,
    command.fileNames,
    command.progressOperationId,
  );
  if (!begun.canWrite) {
    const saved = cacheJournalReceipt(begun.entry);
    if (!saved) throw new CustomSaveReceiptPendingError();
    await deliverCustomReceipt(saved);
    return;
  }

  const work: Array<Promise<CustomDirectorySaveOutcome>> = [];
  const admission = {
    beforeNativeWrite() {
      if (!sourceIsCurrent()) throw new CustomSaveAdmissionCancelled();
    },
  };
  if (!sourceIsCurrent()) {
    // begin() has committed the writing phase. Close this exact receipt even
    // when cancellation wins before any external file operation starts.
    for (const kind of ['merge', 'video', 'audio'] as const) {
      if (command.fileNames[kind])
        work.push(
          Promise.resolve({
            status: 'failed',
            kind,
            failure: {
              code: 'CANCELLED',
              message: '保存请求已取消，未创建文件。',
              retryable: false,
              canDownloadSeparately: false,
            },
          }),
        );
    }
  } else if (resource?.kind === 'merge' && begun.entry.mode === 'merge') {
    const fileName = command.fileNames.merge;
    const blob = resource.blob;
    const expectedSize = resource.result?.verification.sizeBytes;
    if (
      fileName &&
      blob &&
      expectedSize &&
      expectedSize > 0 &&
      expectedSize === begun.entry.outputs.merge?.expectedSizeBytes &&
      blob.size === expectedSize
    ) {
      work.push(
        exportBlobToStoredDirectory(command.handleId, fileName, blob, expectedSize, undefined, admission)
          .then((written) => ({
            status: 'completed' as const,
            kind: 'merge' as const,
            fileName: written.fileName,
            sizeBytes: written.size,
          }))
          .catch((error: unknown) => customSaveFailure('merge', error)),
      );
    } else {
      work.push(Promise.resolve(customSaveFailure('merge', '已验证的合并文件不可用')));
    }
  } else if (resource?.kind === 'separate' && begun.entry.mode === 'separate') {
    for (const kind of ['video', 'audio'] as const) {
      const fileName = command.fileNames[kind];
      if (!fileName) continue;
      const outcome = resource.result?.outcomes.find((candidate) => candidate.kind === kind);
      const blob = resource.blobs?.[kind];
      const expectedSize = outcome?.status === 'completed' ? outcome.verification.sizeBytes : 0;
      if (
        !blob ||
        !expectedSize ||
        expectedSize !== begun.entry.outputs[kind]?.expectedSizeBytes ||
        blob.size !== expectedSize
      ) {
        work.push(Promise.resolve(customSaveFailure(kind, '无法读取已检查的媒体文件。')));
        continue;
      }
      work.push(
        exportBlobToStoredDirectory(command.handleId, fileName, blob, expectedSize, undefined, admission)
          .then((written) => ({
            status: 'completed' as const,
            kind,
            fileName: written.fileName,
            sizeBytes: written.size,
          }))
          .catch((error: unknown) => customSaveFailure(kind, error)),
      );
    }
  } else {
    for (const kind of ['merge', 'video', 'audio'] as const) {
      if (command.fileNames[kind]) {
        work.push(Promise.resolve(customSaveFailure(kind, '后台临时文件已失效，请重试')));
      }
    }
  }

  const outcomes = await Promise.all(work);
  const saved: CustomSaveResult = {
    jobId: command.jobId,
    requestId: command.requestId,
    receiptId: command.receiptId,
    commandKey,
    outcomes,
    committed: false,
    acknowledged: false,
    ...(resource ? { resource } : {}),
    generation,
  };
  customSaveResults.set(command.jobId, saved);
  await deliverCustomReceipt(saved);
}

type PageStageCommand = Extract<
  MergeOffscreenCommand,
  {
    type: 'PAGE_STAGE_BEGIN' | 'PAGE_STAGE_CHUNK' | 'PAGE_STAGE_COMMIT' | 'PAGE_STAGE_ABORT';
  }
>;

interface PageStageResponse {
  ok: boolean;
  persistedBytes?: number;
  trackBytes?: number;
  readBytes?: number;
  error?: string;
}

function decodePageStageChunk(value: string, expectedBytes: number): Uint8Array {
  const expectedBase64Length = Math.ceil(expectedBytes / 3) * 4;
  if (
    expectedBytes <= 0 ||
    expectedBytes > PAGE_ASSISTED_STAGING_MAX_CHUNK_BYTES ||
    value.length !== expectedBase64Length ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)
  ) {
    throw new Error('页面辅助缓存分片编码无效。');
  }
  const binary = atob(value);
  if (binary.length !== expectedBytes) throw new Error('页面辅助缓存分片长度不匹配。');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function handlePageStage(
  command: PageStageCommand,
  generation: JobGeneration,
): Promise<PageStageResponse> {
  if (!isCurrentGeneration(command.jobId, generation))
    throw new Error('页面辅助缓存请求已经过期。');
  await waitForJobOperations(command.jobId, { stage: 'storage' });
  if (!isCurrentGeneration(command.jobId, generation))
    throw new Error('页面辅助缓存请求已经过期。');
  let finish!: () => void;
  const settlement = new Promise<void>((resolve) => {
    finish = resolve;
  });
  activeSettlements.set(command.jobId, settlement);
  try {
    return await performPageStage(command, generation);
  } finally {
    finish();
    if (activeSettlements.get(command.jobId) === settlement)
      activeSettlements.delete(command.jobId);
  }
}

async function performPageStage(
  command: PageStageCommand,
  generation: JobGeneration,
): Promise<PageStageResponse> {
  if (command.type === 'PAGE_STAGE_BEGIN') {
    if (!isCurrentGeneration(command.jobId, generation)) {
      throw new Error('页面辅助缓存请求已经过期。');
    }
    await cleanStaging(command.jobId);
    if (!isCurrentGeneration(command.jobId, generation))
      throw new Error('页面辅助缓存请求已经过期。');
    const root = await outputRoot(command.jobId);
    if (!isCurrentGeneration(command.jobId, generation))
      throw new Error('页面辅助缓存请求已经过期。');
    const session = await beginPageAssistedMergeStaging(command.request, command.jobId, {
      root: root as unknown as MergeStagingDirectory,
    });
    if (!isCurrentGeneration(command.jobId, generation)) {
      await session.abort('页面辅助缓存请求已经过期。');
      throw new Error('页面辅助缓存请求已经过期。');
    }
    pageStages.set(command.jobId, { stageId: command.stageId, generation, session });
    return { ok: true };
  }

  const activeStage = pageStages.get(command.jobId);
  if (!activeStage || activeStage.stageId !== command.stageId) {
    throw new Error('页面辅助缓存会话不存在或已失效。');
  }
  if (command.type === 'PAGE_STAGE_ABORT') {
    pageStages.delete(command.jobId);
    await activeStage.session.abort('页面辅助下载已中止。');
    return { ok: true };
  }
  const ownsStage = () =>
    pageStages.get(command.jobId) === activeStage && !activeStage.stopping &&
    activeStage.generation === generation && isCurrentGeneration(command.jobId, generation);
  if (!ownsStage()) {
    pageStages.delete(command.jobId);
    await activeStage.session.abort('页面辅助缓存 generation 已失效。');
    throw new Error('页面辅助缓存 generation 已失效。');
  }
  if (command.type === 'PAGE_STAGE_CHUNK') {
    try {
      const bytes = decodePageStageChunk(command.bytesBase64, command.byteLength);
      const persisted = await activeStage.session.append(
        command.track,
        command.offset,
        command.totalBytes,
        bytes,
      );
      if (!ownsStage()) throw new Error('页面辅助缓存请求已经过期。');
      return { ok: true, ...persisted };
    } catch (error) {
      await activeStage.session.abort(error).catch(() => undefined);
      if (pageStages.get(command.jobId) === activeStage) pageStages.delete(command.jobId);
      throw error;
    }
  }
  try {
    const staged = await activeStage.session.commit();
    if (!ownsStage()) throw new Error('页面辅助缓存请求已经过期。');
    pageStages.delete(command.jobId);
    scheduleStagingExpiry(command.jobId, generation);
    return { ok: true, readBytes: staged.readBytes };
  } catch (error) {
    await activeStage.session.abort(error).catch(() => undefined);
    if (pageStages.get(command.jobId) === activeStage) pageStages.delete(command.jobId);
    throw error;
  }
}

async function handle(
  command: MergeOffscreenCommand,
  generation: JobGeneration,
  accepted?: CustomReceiptAdmission,
): Promise<void> {
  if (command.type === 'STATUS') return;
  if (
    command.type === 'PAGE_STAGE_BEGIN' ||
    command.type === 'PAGE_STAGE_CHUNK' ||
    command.type === 'PAGE_STAGE_COMMIT' ||
    command.type === 'PAGE_STAGE_ABORT'
  ) {
    return;
  }
  if (command.type === 'CLEANUP' || command.type === 'CANCEL') {
    if (!isCurrentGeneration(command.jobId, generation)) return;
    await waitForJobOperations(command.jobId, { stage: 'storage' });
    if (!isCurrentGeneration(command.jobId, generation)) return;
    await clean(command.jobId, undefined, generation);
    retireCleanGeneration(command.jobId, generation);
    return;
  }
  if (!isCurrentGeneration(command.jobId, generation)) return;
  // A deadline only bounds the caller's wait. Never reuse same-job paths while
  // a previous native metadata or event handler operation still owns them.
  try {
    await waitForJobOperations(command.jobId, { stage: 'verify-output' });
  } finally {
    // Even a rejected wait consumes this queue slot. Native operations stay
    // tracked separately until they settle. Never dequeue a newer generation.
    if (command.type !== 'SAVE_CUSTOM' && queued.get(command.jobId)?.generation === generation)
      queued.delete(command.jobId);
  }
  if (!isCurrentGeneration(command.jobId, generation)) return;
  const kind =
    command.type === 'PREFLIGHT'
      ? 'preflight'
      : command.type === 'START_SEPARATE'
        ? 'separate'
        : command.type === 'SAVE_CUSTOM'
          ? 'custom-save'
          : 'merge';
  active.set(command.jobId, { kind, generation, progressOperationId: command.progressOperationId });
  let finish!: () => void;
  const settlement = new Promise<void>((resolve) => {
    finish = resolve;
  });
  activeSettlements.set(command.jobId, settlement);
  try {
    if (command.type === 'PREFLIGHT') await preflight(command, generation);
    else if (command.type === 'START_SEPARATE') await startSeparate(command, generation);
    else if (command.type === 'SAVE_CUSTOM') {
      if (!accepted) throw new CustomSaveReceiptPendingError();
      await saveCustom(command, accepted);
    } else await start(command, generation);
  } finally {
    finish();
    if (activeSettlements.get(command.jobId) === settlement)
      activeSettlements.delete(command.jobId);
    if (active.get(command.jobId)?.generation === generation) active.delete(command.jobId);
  }
}

function validVersionedCustomSave(
  command: Extract<MergeOffscreenCommand, { type: 'SAVE_CUSTOM' }>,
): boolean {
  const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
  return (
    command.version === 2 &&
    typeof command.requestId === 'string' &&
    uuid.test(command.requestId) &&
    typeof command.receiptId === 'string' &&
    uuid.test(command.receiptId) &&
    typeof command.handleId === 'string' &&
    command.handleId.length <= 64 &&
    !!command.fileNames &&
    typeof command.fileNames === 'object' &&
    !Array.isArray(command.fileNames) &&
    Object.keys(command.fileNames).length > 0 &&
    Object.entries(command.fileNames).every(
      ([kind, name]) =>
        ['merge', 'video', 'audio'].includes(kind) &&
        typeof name === 'string' &&
        name.length > 0 &&
        name.length <= 240,
    )
  );
}

async function acceptsCustomIdentity(
  command: Extract<MergeOffscreenCommand, { type: 'SAVE_CUSTOM' | 'CLEANUP' }>,
): Promise<CustomReceiptAdmission | undefined> {
  const { jobId } = command;
  const generation = jobGenerations.get(jobId) ?? missingGeneration;
  const resource = resources.get(jobId);
  const entry = await trackJobOperation(
    pendingStorageOperations,
    jobId,
    customSaveJournal.read(jobId),
  );
  if (
    !isCurrentGeneration(jobId, generation) ||
    resource !== resources.get(jobId) ||
    !entry ||
    entry.requestId !== command.requestId ||
    entry.receiptId !== command.receiptId
  )
    return undefined;
  if (command.type === 'SAVE_CUSTOM') {
    if (
      customSaveCommandKey(command.handleId, command.fileNames) !==
      customSaveCommandKey(
        entry.handleId,
        Object.fromEntries(
          Object.values(entry.outputs).map((output) => [output.kind, output.fileName]),
        ),
      )
    )
      return undefined;
  } else {
    const owner = customSaveResults.get(command.jobId);
    if (owner && owner.generation !== undefined) {
      if (
        owner.requestId !== command.requestId ||
        owner.receiptId !== command.receiptId ||
        owner.generation !== (jobGenerations.get(command.jobId) ?? missingGeneration) ||
        owner.resource !== resources.get(command.jobId)
      )
        return undefined;
    } else if (
      resources.has(command.jobId) ||
      active.has(command.jobId) ||
      queued.has(command.jobId)
    ) {
      // A restored tombstone does not own a new in-memory same-job output.
      return undefined;
    }
  }
  // Admission may finish behind an in-flight cleanup's last journal read.
  // Keep the registration until the queued receipt can use it.
  generation.preserveReceipt = true;
  return { generation, resource };
}

function readMergeStatus(jobId: string): MergeOffscreenStatusResponse {
  const resource = resources.get(jobId);
  const activeJob = active.get(jobId);
  const queuedJob = queued.get(jobId);
  return pageStages.has(jobId)
    ? { ok: true, state: 'staging' }
    : resource?.kind === 'merge' && resource.blobUrl && resource.result
      ? { ok: true, state: 'completed', result: resource.result, blobUrl: resource.blobUrl,
          ...(resource.progressOperationId ? { progressOperationId: resource.progressOperationId } : {}) }
      : resource?.kind === 'separate' && resource.result
        ? {
            ok: true,
            state: 'separate-completed',
            result: resource.result,
            blobUrls: resource.blobUrls ?? {},
            ...(resource.progressOperationId ? { progressOperationId: resource.progressOperationId } : {}),
          }
        : activeJob?.kind === 'preflight'
          ? { ok: true, state: 'preflighting' }
          : activeJob?.kind === 'merge' || activeJob?.kind === 'separate'
            ? { ok: true, state: 'running' }
            : queuedJob
              ? { ok: true, state: 'queued' }
              : { ok: true, state: 'idle' };
}

function readMergeRecoveryStatus(jobId: string): MergeOffscreenStatusResponse | undefined {
  const status = readMergeStatus(jobId);
  // Recovery can release rules and clean outputs on idle. Keep any surviving
  // local Merge owner eligible for recovery until its actual work retires.
  if (
    status.state === 'idle' &&
    (active.has(jobId) ||
      activeWorkers.has(jobId) ||
      activeSettlements.has(jobId) ||
      pendingStorageOperations.has(jobId) ||
      pendingWorkerEvents.has(jobId) ||
      pendingCleanups.has(jobId) ||
      cancellations.has(jobId) ||
      forcedCancellations.has(jobId) ||
      resources.has(jobId) ||
      customSaveResults.has(jobId) ||
      stagingExpiryTimers.has(jobId))
  )
    return;
  return status;
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (!isMergeOffscreenCommand(message)) return undefined;
  if (!isTrustedMergeOffscreenSender(sender, chrome.runtime.id, chrome.runtime.getURL(''))) {
    sendResponse({ ok: false, error: '拒绝页面上下文直接控制后台合并宿主' });
    return false;
  }
  if (message.type === 'SAVE_CUSTOM' && !validVersionedCustomSave(message)) {
    sendResponse({ ok: false, error: '需要版本化的自定义目录保存请求；未启动写入。' });
    return false;
  }
  if (message.type === 'STATUS') {
    sendResponse(readMergeStatus(message.jobId));
    return false;
  }
  if (message.type === 'CANCEL') {
    void cancelAndSettle(message.jobId).then(sendResponse);
    return true;
  }
  if (message.type === 'PAGE_STAGE_ABORT') {
    const owner = pageStages.get(message.jobId);
    if (owner && owner.stageId === message.stageId && isCurrentGeneration(message.jobId, owner.generation)) {
      owner.stopping = true;
      const reason = new DOMException('页面辅助下载已中止。', 'AbortError');
      const cleanup = trackedCleanup(message.jobId, async () => {
        await owner.session.abort(reason);
        if (pageStages.get(message.jobId) === owner) pageStages.delete(message.jobId);
      });
      void cleanup.then(
        () => sendResponse({ ok: true }),
        (error: unknown) => sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return true;
    }
  }
  if (
    message.type === 'CLEANUP' &&
    message.requestId === undefined &&
    message.receiptId === undefined
  ) {
    const cancellation = cancellations.get(message.jobId);
    if (cancellation && isCurrentGeneration(message.jobId, cancellation.generation)) {
      // Native download settlement can request cleanup while strict cancellation
      // is removing the same files. Keep its generation and settlement intact.
      sendResponse({ ok: true, queued: true });
      return false;
    }
  }
  if (
    message.type === 'PAGE_STAGE_BEGIN' ||
    message.type === 'PAGE_STAGE_CHUNK' ||
    message.type === 'PAGE_STAGE_COMMIT' ||
    message.type === 'PAGE_STAGE_ABORT'
  ) {
    let generation: JobGeneration;
    if (message.type === 'PAGE_STAGE_BEGIN') {
      stopCurrentPageStage(message.jobId);
      generation = nextGeneration(message.jobId);
      queued.delete(message.jobId);
      const activeWorker = activeWorkers.get(message.jobId);
      activeWorker?.cancel();
    } else {
      generation =
        pageStages.get(message.jobId)?.generation ?? jobGenerations.get(message.jobId) ?? missingGeneration;
    }
    const responseTask = operationTail
      .then(
        () => handlePageStage(message, generation),
        () => handlePageStage(message, generation),
      )
      .catch(async (error: unknown) => {
        if (
          message.type === 'PAGE_STAGE_BEGIN' &&
          isCurrentGeneration(message.jobId, generation) &&
          !pendingStorageOperations.get(message.jobId)?.size &&
          !pendingWorkerEvents.get(message.jobId)?.size &&
          !pendingCleanups.get(message.jobId)?.size
        ) {
          await cleanStaging(message.jobId).catch(() => undefined);
        }
        throw error;
      });
    offscreenActivity.trackMerge(responseTask);
    operationTail = responseTask.then(
      () => undefined,
      () => undefined,
    );
    void responseTask.then(
      (response) => sendResponse(response),
      (error: unknown) => {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        } satisfies PageStageResponse);
      },
    );
    return true;
  }
  const enqueue = (accepted?: CustomReceiptAdmission) => {
    if (message.type === 'CLEANUP' && message.progressOperationId !== undefined) {
      const jobId = message.jobId;
      const resource = resources.get(jobId);
      const work = queued.get(jobId) ?? active.get(jobId);
      if (!resource || (resource.progressOperationId ?? null) !== message.progressOperationId ||
          (work && (work.progressOperationId ?? null) !== message.progressOperationId) ||
          pageStages.has(jobId)) {
        sendResponse({ok: true, queued: false});
        return;
      }
    }
    if (
      accepted &&
      (accepted.generation !== (jobGenerations.get(message.jobId) ?? missingGeneration) ||
        accepted.resource !== resources.get(message.jobId))
    ) {
      sendResponse({
        ok: false,
        error:
          message.type === 'CLEANUP' ? '旧保存回执不能清理新的任务输出。' : '保存回执归属不匹配。',
      });
      return;
    }
    let generation = jobGenerations.get(message.jobId) ?? missingGeneration;
    if (
      message.type === 'PREFLIGHT' ||
      message.type === 'START' ||
      message.type === 'START_SEPARATE'
    ) {
      generation = nextGeneration(message.jobId);
      const activeWorker = activeWorkers.get(message.jobId);
      activeWorker?.cancel();
      queued.set(message.jobId, {
        kind:
          message.type === 'PREFLIGHT'
            ? 'preflight'
            : message.type === 'START_SEPARATE'
              ? 'separate'
              : 'merge',
        generation,
        progressOperationId: message.progressOperationId,
      });
    } else if (message.type === 'CLEANUP') {
      generation = nextGeneration(message.jobId);
      // Cancellation must reach the running worker immediately. Cleanup remains
      // serialized below so it cannot delete the OPFS target while the worker is
      // still unwinding its muxer and writable stream.
      queued.delete(message.jobId);
      const activeWorker = activeWorkers.get(message.jobId);
      activeWorker?.cancel();
    }
    operationTail = operationTail.then(
      () => handle(message, generation, accepted),
      () => handle(message, generation, accepted),
    );
    operationTail = operationTail.catch(async (error: unknown) => {
      // Receipt/admission failure is not a failed external write. Never route a
      // committed custom-save outcome through generic FAILED -> clean semantics.
      if (message.type === 'SAVE_CUSTOM' || error instanceof CustomSaveReceiptPendingError) return;
      if (!isCurrentGeneration(message.jobId, generation)) return;
      if (
        !pendingStorageOperations.get(message.jobId)?.size &&
        !pendingWorkerEvents.get(message.jobId)?.size &&
        !pendingCleanups.get(message.jobId)?.size
      ) {
        await clean(message.jobId).catch(() => undefined);
      }
      const progressOperationId =
        message.type === 'PREFLIGHT' || message.type === 'START' || message.type === 'START_SEPARATE'
          ? message.progressOperationId
          : undefined;
      await post({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'background',
        type: 'FAILED',
        jobId: message.jobId,
        ...(progressOperationId ? { progressOperationId } : {}),
        failure: normalizeMergeError(error).detail,
      });
    });
    offscreenActivity.trackMerge(operationTail);
    sendResponse({ ok: true, queued: true });
  };
  if (
    message.type === 'SAVE_CUSTOM' ||
    (message.type === 'CLEANUP' &&
      (message.requestId !== undefined || message.receiptId !== undefined))
  ) {
    const admission = acceptsCustomIdentity(message);
    void admission.then(
      (accepted) =>
        accepted ? enqueue(accepted) : sendResponse({ ok: false, error: '保存回执归属不匹配。' }),
      () => sendResponse({ ok: false, error: '无法核对持久保存回执；未启动新的工作。' }),
    );
    offscreenActivity.trackMerge(admission);
    return true;
  }
  enqueue();
  return false;
});
