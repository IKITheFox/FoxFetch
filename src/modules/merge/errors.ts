import type { MergeFailureCode, MergeFailureDetail } from './types';

const createdErrors = new WeakSet<MergeError>();

export class MergeError extends Error {
  readonly detail: MergeFailureDetail;

  constructor(detail: MergeFailureDetail, options?: ErrorOptions) {
    super(detail.message, options);
    this.name = 'MergeError';
    this.detail = detail;
    createdErrors.add(this);
  }
}

export function mergeError(
  code: MergeFailureCode,
  message: string,
  options: {
    retryable?: boolean;
    canDownloadSeparately?: boolean;
    cause?: unknown;
    drmSignals?: MergeFailureDetail['drmSignals'];
    httpStatus?: number;
    dynamicRangeCapability?: MergeFailureDetail['dynamicRangeCapability'];
    reason?: MergeFailureDetail['reason'];
    stage?: MergeFailureDetail['stage'];
    timeline?: MergeFailureDetail['timeline'];
    sourceTimeline?: MergeFailureDetail['sourceTimeline'];
    network?: MergeFailureDetail['network'];
    configuration?: MergeFailureDetail['configuration'];
  } = {},
): MergeError {
  const detail: MergeFailureDetail = {
    code,
    message,
    retryable: options.retryable ?? false,
    canDownloadSeparately: options.canDownloadSeparately ?? true,
    ...(options.reason ? { reason: options.reason } : {}),
    ...(options.stage ? { stage: options.stage } : {}),
    ...(options.timeline ? { timeline: options.timeline } : {}),
    ...(options.sourceTimeline ? { sourceTimeline: options.sourceTimeline } : {}),
    ...(options.network ? { network: options.network } : {}),
    ...(options.configuration ? { configuration: options.configuration } : {}),
    ...(options.drmSignals ? { drmSignals: options.drmSignals } : {}),
    ...(options.httpStatus == null ? {} : { httpStatus: options.httpStatus }),
    ...(options.dynamicRangeCapability
      ? { dynamicRangeCapability: options.dynamicRangeCapability }
      : {}),
  };
  return new MergeError(detail, options.cause === undefined ? undefined : { cause: options.cause });
}

export function normalizeMergeError(error: unknown): MergeError {
  // A rejected operation may supply any value, including a revoked proxy.
  // A matching prototype alone does not establish a structured failure.
  if (error && typeof error === 'object' && createdErrors.has(error as MergeError))
    return error as MergeError;
  let exceptionName: unknown;
  let message: unknown = error;
  try {
    // Abort/OPFS errors may cross Window, Worker or test DOM realms.
    if (error && typeof error === 'object' && 'name' in error) exceptionName = error.name;
    if (error instanceof Error) message = error.message;
  } catch {
    // Keep normalization available even when the original metadata cannot be read.
  }
  if (exceptionName === 'AbortError') {
    return mergeError('CANCELLED', '任务已取消，未生成完成文件。', {
      cause: error,
      canDownloadSeparately: true,
    });
  }

  if (exceptionName === 'QuotaExceededError') {
    return mergeError('OUTPUT_WRITE_FAILED', '浏览器临时存储空间不足，请释放空间后重试。', {
      reason: 'STORAGE_QUOTA',
      stage: 'storage',
      retryable: true,
    });
  }

  // Keep the source for internal network diagnostics. The journal and public
  // projection redact it at their boundaries. Do not copy arbitrary native
  // text, file paths or exception data into the failure message.
  if (typeof message === 'string' && /failed to fetch|networkerror|cors|http/i.test(message)) {
    const source = /https?:\/\/[^\s"'<>]+/iu.exec(message)?.[0];
    return mergeError('NETWORK_FAILED', source ? `无法读取媒体直链：${source}` : '无法读取媒体直链，请检查网络后重试。', {
      cause: error,
      retryable: true,
      canDownloadSeparately: true,
    });
  }

  return mergeError('INTERNAL_ERROR', '媒体处理失败。', {
    cause: error,
    canDownloadSeparately: true,
  });
}
