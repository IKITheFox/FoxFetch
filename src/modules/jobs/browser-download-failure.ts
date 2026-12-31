import { messages, type MessageKey } from '../../shared/i18n/catalog';
import type { MergeFailureDetail, MergeFailureReason } from '../merge/types';

const labels = {
  DOWNLOAD_REGISTRATION_FAILED: 'merge.downloadRegistrationFailed',
  BROWSER_DOWNLOAD_REJECTED: 'merge.browserDownloadRejected',
  BROWSER_DOWNLOAD_INTERRUPTED: 'merge.browserDownloadInterrupted',
  FILE_FAILED: 'merge.browserFileFailed',
  FILE_TOO_SHORT: 'merge.browserFileTooShort',
  FILE_HASH_MISMATCH: 'merge.browserFileHashMismatch',
  FILE_SAME_AS_SOURCE: 'merge.browserFileSameAsSource',
  BROWSER_NETWORK_FAILED: 'merge.browserNetworkFailed',
  BROWSER_NETWORK_TIMEOUT: 'merge.browserNetworkTimeout',
  BROWSER_NETWORK_DISCONNECTED: 'merge.browserNetworkDisconnected',
  BROWSER_NETWORK_SERVER_DOWN: 'merge.browserNetworkServerDown',
  BROWSER_NETWORK_INVALID_REQUEST: 'merge.browserNetworkInvalidRequest',
  BROWSER_SERVER_FAILED: 'merge.browserServerFailed',
  BROWSER_SERVER_NO_RANGE: 'merge.browserServerNoRange',
  BROWSER_SERVER_BAD_CONTENT: 'merge.browserServerBadContent',
  BROWSER_SERVER_UNAUTHORIZED: 'merge.browserServerUnauthorized',
  BROWSER_SERVER_CERT_PROBLEM: 'merge.browserServerCertProblem',
  BROWSER_SERVER_FORBIDDEN: 'merge.browserServerForbidden',
  BROWSER_SERVER_UNREACHABLE: 'merge.browserServerUnreachable',
  BROWSER_SERVER_CONTENT_LENGTH_MISMATCH: 'merge.browserServerContentLengthMismatch',
  BROWSER_SERVER_CROSS_ORIGIN_REDIRECT: 'merge.browserServerCrossOriginRedirect',
  BROWSER_USER_CANCELED: 'merge.browserUserCanceled',
  BROWSER_USER_SHUTDOWN: 'merge.browserUserShutdown',
  BROWSER_CRASH: 'merge.browserCrash',
  FILE_ACCESS_DENIED: 'merge.browserFileAccessDenied',
  FILE_NO_SPACE: 'merge.browserFileNoSpace',
  FILE_NAME_TOO_LONG: 'merge.browserFileNameTooLong',
  FILE_TOO_LARGE: 'merge.browserFileTooLarge',
  FILE_TRANSIENT_ERROR: 'merge.browserFileTransientError',
  FILE_BLOCKED: 'merge.browserFileBlocked',
  FILE_VIRUS_INFECTED: 'merge.browserFileVirusInfected',
  FILE_SECURITY_CHECK_FAILED: 'merge.browserFileSecurityCheckFailed',
} as const satisfies Partial<Record<MergeFailureReason, MessageKey>>;

type Reason = keyof typeof labels;
export const BROWSER_DOWNLOAD_FAILURE_REASONS = Object.keys(labels) as Reason[];

function isBrowserDownloadFailureReason(value: unknown): value is Reason {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

export function browserDownloadFailureMessage(reason: unknown): string | undefined {
  return isBrowserDownloadFailureReason(reason) ? messages[labels[reason]][0] : undefined;
}

function failure(reason: Reason): MergeFailureDetail {
  return {
    code: 'OUTPUT_WRITE_FAILED',
    reason,
    stage: 'saving',
    message: messages[labels[reason]][0],
    retryable: true,
    canDownloadSeparately: true,
  };
}

export function browserDownloadRejected(step: 'registration' | 'request' = 'request'): MergeFailureDetail {
  return failure(step === 'registration' ? 'DOWNLOAD_REGISTRATION_FAILED' : 'BROWSER_DOWNLOAD_REJECTED');
}

/** Only exact native enums; never parse Chrome's unversioned exception text. */
export function browserDownloadInterrupted(nativeReason?: string): MergeFailureDetail {
  // Keep existing file codes. Namespace browser network errors separately
  // from failures while the merger reads its inputs.
  if (typeof nativeReason === 'string' && nativeReason.length <= 64) {
    if (nativeReason.startsWith('FILE_') && isBrowserDownloadFailureReason(nativeReason))
      return failure(nativeReason);
    if (nativeReason.startsWith('NETWORK_') || nativeReason.startsWith('SERVER_') ||
        nativeReason === 'USER_CANCELED' || nativeReason === 'USER_SHUTDOWN' || nativeReason === 'CRASH') {
      const reason = `BROWSER_${nativeReason}`;
      if (isBrowserDownloadFailureReason(reason)) return failure(reason);
    }
  }
  return failure('BROWSER_DOWNLOAD_INTERRUPTED');
}
