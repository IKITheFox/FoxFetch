import {
  checkMergeAborted,
  mergeError,
  MERGE_RUNTIME_LIMITS,
  normalizeMergeError,
  preflightCapturedBlobs,
  preflightSeparateTracks,
  remuxStagedBlobsToFile,
  resolveMergeMediaMetadata,
  resolveMergeRequestSources,
  reuseStagedMergeInputsFromOpfs,
  stageMergeInputsToOpfs,
  withMergeDeadline,
  type CapturedBlobProbeOptions,
  type MergeStagingDirectory,
  type RemuxProgress,
} from '../../modules/merge';
import { exportOriginalSeparateOutputs, type StandardSeparateOutputKind } from '../../modules/exports';
import type { JobWorkerEvent, JobWorkerRequest, WorkerStagingCleanup } from './worker-protocol';
import { createProgressPublisher } from './progress-publisher';

interface WorkerScope {
  onmessage: ((event: MessageEvent<JobWorkerRequest>) => void) | null;
  postMessage(message: JobWorkerEvent): void;
}
const scope = globalThis as unknown as WorkerScope;
let active: { jobId: string; attemptId: string; controller: AbortController } | null = null;
const send = (event: JobWorkerEvent) => scope.postMessage(event);

type ProgressMetric = 'readBytes' | 'packetCount' | 'processedSeconds' | 'readRatio' | 'muxRatio';

function recordAdvance(
  marks: Partial<Record<ProgressMetric, number>>,
  field: ProgressMetric,
  value: number | null | undefined,
): boolean {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= (marks[field] ?? 0))
    return false;
  marks[field] = value;
  return true;
}

scope.onmessage = ({ data: message }) => {
  if (message.type === 'CANCEL') {
    if (active?.jobId === message.jobId && active.attemptId === message.attemptId)
      active.controller.abort();
    return;
  }
  if (active) {
    send({
      type: 'FAILED',
      jobId: message.jobId,
      attemptId: message.attemptId,
      failure: {
        code: 'INTERNAL_ERROR',
        message: '已有合并任务正在运行，请先等待或取消。',
        retryable: true,
        canDownloadSeparately: true,
      },
    });
    return;
  }
  const controller = new AbortController();
  const identity = { jobId: message.jobId, attemptId: message.attemptId };
  active = { ...identity, controller };
  try {
    send({ type: 'ACK', ...identity });
  } catch (error) {
    controller.abort(error);
    active = null;
    throw error;
  }
  const startedAt = performance.now();
  let lastAdvance = startedAt;
  let last: RemuxProgress | undefined;
  let lastWatchdogStage: RemuxProgress['stage'];
  let marks: Partial<Record<ProgressMetric, number>> = {};
  let finishing = false;
  const publisher = createProgressPublisher(
    (value) => send({ type: 'PROGRESS', ...identity, progress: value }),
    (error) => controller.abort(error),
  );
  const stopIfStalled = (now: number): boolean => {
    const stage = last?.stage ?? 'storage';
    if (
      controller.signal.aborted ||
      stage === 'source-selection' ||
      stage === 'staging' ||
      now - lastAdvance < MERGE_RUNTIME_LIMITS.parserIdleMs
    ) {
      return false;
    }
    const failure = mergeError('INTERNAL_ERROR', '当前媒体处理阶段长时间没有有效进展。', {
      reason: 'PARSER_TIMEOUT',
      stage,
      retryable: true,
    });
    try {
      send({ type: 'STALL', ...identity, stage });
    } catch {
      // A native read or write may still be held. Preserve the actual abort reason.
    }
    controller.abort(failure);
    return true;
  };
  const finish = (event: JobWorkerEvent) => {
    finishing = true;
    publisher.close();
    send(event);
  };
  const complete = (event: JobWorkerEvent) => {
    // Promise continuations can run before an overdue heartbeat.
    stopIfStalled(performance.now());
    checkMergeAborted(controller.signal);
    finish(event);
  };
  const progress = (value: RemuxProgress) => {
    if (finishing || active?.controller !== controller || controller.signal.aborted) return;
    const now = performance.now();
    if (stopIfStalled(now)) return;
    const stage =
      value.stage ??
      (value.phase === 'fetching'
        ? 'staging'
        : value.phase === 'probing'
          ? 'media-metadata'
          : value.phase === 'verifying'
            ? 'verify-output'
            : value.phase);
    // Local inspection was already supervised as part of muxing. Its public label
    // does not change which events renew the watchdog budget.
    const watchdogStage = stage === 'local-media-preparation' ? 'muxing' : stage;
    const stageChanged = lastWatchdogStage !== watchdogStage;
    lastWatchdogStage = watchdogStage;
    if (stageChanged) marks = {};
    // Read callbacks and conversion callbacks can alternate within muxing.
    // Missing fields do not clear a counter, and the two ratios use different scales.
    const readAdvanced = recordAdvance(marks, 'readBytes', value.readBytes);
    const packetsAdvanced = recordAdvance(marks, 'packetCount', value.packetCount);
    const timeAdvanced = recordAdvance(marks, 'processedSeconds', value.processedSeconds);
    const ratioMetric = Number.isFinite(value.processedSeconds) ? 'muxRatio' : 'readRatio';
    const ratioAdvanced = recordAdvance(marks, ratioMetric, value.ratio);
    if (stageChanged || readAdvanced || packetsAdvanced || timeAdvanced || ratioAdvanced)
      lastAdvance = now;
    last = { ...value, stage };
    publisher.push({ ...last, elapsedMs: now - startedAt, idleMs: now - lastAdvance });
  };
  const heartbeat = setInterval(() => {
    if (controller.signal.aborted) return;
    try {
      send({ type: 'HEARTBEAT', ...identity });
    } catch (error) {
      controller.abort(error);
      return;
    }
    stopIfStalled(performance.now());
  }, MERGE_RUNTIME_LIMITS.heartbeatMs);
  const options: CapturedBlobProbeOptions = {
    onProgress: progress,
    ...(message.request.preferredContainer
      ? { preferredContainer: message.request.preferredContainer }
      : {}),
    ...(message.request.drmSignals ? { drmSignals: message.request.drmSignals } : {}),
    ...(message.request.video.dynamicRange
      ? { videoDynamicRange: message.request.video.dynamicRange }
      : {}),
    ...(message.request.video.streamIdentity
      ? { videoStreamIdentity: message.request.video.streamIdentity }
      : {}),
    ...(message.request.audio.streamIdentity
      ? { audioStreamIdentity: message.request.audio.streamIdentity }
      : {}),
    signal: controller.signal,
  };
  let cleanup: (() => Promise<'done' | undefined>) | undefined;
  let stagingCleanup: WorkerStagingCleanup | undefined;
  const cleanInputs = async (): Promise<void> => {
    if (!cleanup) return;
    try {
      stagingCleanup = await cleanup();
      cleanup = undefined;
    } catch (error) {
      if (normalizeMergeError(error).detail.reason === 'STAGING_DESCRIPTOR_CHANGED') {
        stagingCleanup = 'ownership-changed';
        cleanup = undefined;
      }
      throw error;
    }
  };
  void (async () => {
    progress({
      phase: 'probing',
      stage: 'storage',
      ratio: null,
      message: '正在检查浏览器临时存储…',
    });
    const root = await withMergeDeadline(navigator.storage.getDirectory(), {
      signal: controller.signal,
      stage: 'storage',
    });
    const stagingRoot = root as unknown as MergeStagingDirectory;
    const reusable = await withMergeDeadline(
      reuseStagedMergeInputsFromOpfs(message.request, message.jobId, {
        root: stagingRoot,
        signal: controller.signal,
        onProgress: progress,
      }),
      {
        signal: controller.signal,
        stage: 'storage',
        onStop: (reason) => controller.abort(reason),
      },
    );
    let staged = reusable;
    if (!staged) {
      progress({
        phase: 'probing',
        stage: 'source-selection',
        ratio: null,
        message: '正在连接媒体来源并检查 Range…',
      });
      const resolved = await resolveMergeRequestSources(message.request, {
        signal: controller.signal,
      });
      if (message.type === 'PREFLIGHT' && !resolved.requiresLocalBlobSource) {
        progress({
          phase: 'probing',
          stage: 'media-metadata',
          ratio: null,
          message: '正在读取媒体索引和编码配置…',
        });
        const capability = await preflightSeparateTracks(resolved.request, {
          signal: controller.signal,
          onProgress: progress,
        });
        checkMergeAborted(controller.signal);
        if (
          capability.status === 'supported' ||
          capability.failure.reason !== 'RANGE_UNSUPPORTED'
        ) {
          complete({ type: 'CAPABILITY', ...identity, capability });
          return;
        }
        // The capability probe has disposed both remote inputs before returning.
        // At most one fallback: all further parsing reads the complete local files.
        progress({
          phase: 'fetching',
          stage: 'staging',
          ratio: null,
          message: '来源分段读取发生变化，正在顺序下载并暂存到磁盘…',
          network: {
            readMode: 'sequential',
            fallback: 'range-unavailable',
            responseStatus: capability.failure.network?.responseStatus ?? 200,
          },
        });
      }
      staged = await stageMergeInputsToOpfs(resolved.request, message.jobId, {
        root: stagingRoot,
        signal: controller.signal,
        skipSourceSelection: true,
        preserveForReuse: message.type === 'PREFLIGHT',
        onProgress: progress,
      });
    }
    cleanup = staged.cleanup;
    checkMergeAborted(controller.signal);
    if (message.type === 'PREFLIGHT') {
      progress({
        phase: 'probing',
        stage: 'decoder-config',
        ratio: null,
        readBytes: staged.readBytes,
        totalBytes: staged.readBytes,
        message: '媒体读取完成，正在检查 HEVC / 动态范围配置…',
      });
      const capability = await preflightCapturedBlobs(staged.videoBlob, staged.audioBlob, options);
      checkMergeAborted(controller.signal);
      if (capability.status === 'supported') cleanup = undefined;
      else await cleanInputs();
      complete({ type: 'CAPABILITY', ...identity, capability, ...(stagingCleanup && { stagingCleanup }) });
      return;
    }
    progress({
      phase: 'probing',
      stage: 'media-metadata',
      ratio: null,
      message: '正在准备文件信息。',
    });
    const metadata = await withMergeDeadline(
      resolveMergeMediaMetadata(message.request.metadata, { signal: controller.signal }),
      {
        signal: controller.signal,
        stage: 'media-metadata',
        onStop: (reason) => controller.abort(reason),
      },
    );
    progress({
      phase: 'probing',
      stage: 'decoder-config',
      ratio: null,
      message: '正在读取本地编码与动态范围配置…',
    });
    const remuxOptions = {
      ...options,
      ...(metadata ? { metadata } : {}),
      onProgress: progress,
      // This is extension-private OPFS, not the browser/custom-directory save.
      outputDisposition: 'temporary' as const,
    };
    if (message.type === 'EXPORT_SEPARATE') {
      const outputs: Partial<Record<StandardSeparateOutputKind, Blob>> = {};
      const result = await exportOriginalSeparateOutputs(
        staged.videoBlob,
        staged.audioBlob,
        message.handles,
        staged.readBytes,
        {
          ...remuxOptions,
          onVerifiedOutput: (kind, file) => {
            outputs[kind] = new Blob([file], { type: file.type });
          },
        },
      );
      for (const outcome of result.outcomes) {
        if (outcome.status === 'failed') delete outputs[outcome.kind];
      }
      checkMergeAborted(controller.signal);
      await cleanInputs();
      complete({ type: 'SEPARATE_COMPLETED', ...identity, result, outputs, ...(stagingCleanup && { stagingCleanup }) });
    } else {
      let output: Blob | undefined;
      const result = await remuxStagedBlobsToFile(
        staged.videoBlob,
        staged.audioBlob,
        message.handle,
        staged.readBytes,
        remuxOptions,
        (file) => {
          // Strip the read-scope wrapper while retaining its native snapshot.
          // Only the dedicated Worker message carries this Blob, not job JSON.
          output = new Blob([file], { type: file.type });
        },
      );
      checkMergeAborted(controller.signal);
      if (!output) {
        throw mergeError('OUTPUT_VERIFY_FAILED', '缺少已验证的合并文件。', {
          reason: 'OUTPUT_READBACK_FAILED',
          stage: 'verify-output',
          canDownloadSeparately: true,
        });
      }
      await cleanInputs();
      complete({ type: 'COMPLETED', ...identity, result, output, ...(stagingCleanup && { stagingCleanup }) });
    }
  })()
    .catch(async (error: unknown) => {
      await cleanInputs().catch(() => undefined);
      cleanup = undefined;
      const failure = normalizeMergeError(
        controller.signal.aborted ? controller.signal.reason : error,
      ).detail;
      if (message.type === 'PREFLIGHT')
        finish({
          type: 'CAPABILITY',
          ...identity,
          ...(stagingCleanup && { stagingCleanup }),
          capability: {
            status: failure.code === 'DRM_PROTECTED' ? 'blocked' : 'unsupported',
            canMerge: false,
            canDownloadSeparately: failure.canDownloadSeparately,
            failure,
          },
        });
      else finish({ type: 'FAILED', ...identity, failure, ...(stagingCleanup && { stagingCleanup }) });
    })
    .finally(() => {
      clearInterval(heartbeat);
      publisher.close(false);
      if (active?.jobId === message.jobId && active.attemptId === message.attemptId) active = null;
    })
    .catch((error: unknown) => {
      // An exhausted terminal transport must reach the native Worker error
      // channel monitored by its owner, rather than only an unhandled Promise.
      // Local attempt/timer cleanup above completes before reporting failure.
      reportError(error);
    });
};
