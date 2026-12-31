import type { MergeDockDirectorySelection, MergeDockPathMode } from '../../shared/types';
import { createCustomDownloadDirectoryMetadata } from '../downloads/download-target';
import { displayDownloadDirectory, downloadPlatformDirectory } from '../downloads/download-path';
import type { StorageAreaLike } from './store';
import { settingsOrder } from '../storage/settings-order';

const STORAGE_PREFIX = 'foxfetch:merge-path-policy:';
const SHARED_POLICY_KEY = 'foxfetch:video-save-policy';
const LAST_DIRECTORY_KEY = 'foxfetch:last-video-directory';

export function assertNewVideoSavePolicy(
  pageUrl: string,
  policy: Pick<MergeDownloadPathPolicy, 'mode'>,
): void {
  if (!['automatic', 'ask', 'custom'].includes(policy.mode))
    throw new TypeError('无效的保存位置策略');
  if (
    ['youtube', 'bilibili'].includes(downloadPlatformDirectory(pageUrl)) &&
    policy.mode === 'custom'
  )
    throw new Error('旧自定义目录已停用，请选择默认位置或保存时选择位置。');
}

export type MergeDownloadPathPolicy =
  | { mode: 'automatic' }
  | { mode: 'ask' }
  | { mode: 'custom'; directory: MergeDockDirectorySelection };

/** Publication must not borrow a newly changed preference for an old running task. */
export async function publicationSavePolicy(
  pageUrl: string,
  fixed: MergeDownloadPathPolicy | undefined,
  storage: StorageAreaLike = chrome.storage.local,
): Promise<MergeDownloadPathPolicy> {
  if (fixed !== undefined) {
    const snapshot: unknown = structuredClone(fixed);
    if (!isPolicy(snapshot)) throw new Error('旧任务的保存位置记录无效，已停止保存，请重新选择位置。');
    return snapshot;
  }
  if (['youtube', 'bilibili'].includes(downloadPlatformDirectory(pageUrl)))
    throw new Error('旧任务未记录固定保存位置，已停止保存；请取消后重新下载并确认位置。');
  return getMergeDownloadPathPolicy(pageUrl, storage);
}

function storageKey(pageUrl: string): string {
  return `${STORAGE_PREFIX}${downloadPlatformDirectory(pageUrl).toLowerCase()}`;
}

function isPolicy(value: unknown): value is MergeDownloadPathPolicy {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, 'mode'))
    return false;
  const candidate = value as {
    mode?: unknown;
    directory?: Partial<MergeDockDirectorySelection>;
  };
  if (candidate.mode === 'automatic' || candidate.mode === 'ask') return !Object.hasOwn(value, 'directory');
  const directory = candidate.directory;
  if (candidate.mode !== 'custom' || !Object.hasOwn(value, 'directory') || !directory ||
      typeof directory !== 'object' || Array.isArray(directory) ||
      typeof directory.handleId !== 'string' || typeof directory.name !== 'string' ||
      /[\\/]/u.test(directory.name) || typeof directory.selectedAt !== 'number') return false;
  try {
    createCustomDownloadDirectoryMetadata(
      directory.handleId,
      directory.name,
      directory.selectedAt,
    );
    return true;
  } catch {
    return false;
  }
}

export async function getMergeDownloadPathPolicy(
  pageUrl: string,
  storage: StorageAreaLike = chrome.storage.local,
): Promise<MergeDownloadPathPolicy> {
  const key = storageKey(pageUrl);
  const useShared = ['youtube', 'bilibili'].includes(downloadPlatformDirectory(pageUrl));
  const stored = await storage.get(useShared ? [SHARED_POLICY_KEY, key] : key);
  const shared = useShared ? stored[SHARED_POLICY_KEY] : undefined;
  const value = isPolicy(shared) ? shared : stored[key];
  if (isPolicy(value))
    return value.mode === 'custom'
      ? {
          mode: 'custom',
          directory: createCustomDownloadDirectoryMetadata(
            value.directory.handleId,
            value.directory.name,
            value.directory.selectedAt,
          ),
        }
      : { mode: value.mode };
  const settings =
    typeof chrome !== 'undefined' && chrome.storage?.sync
      ? (await chrome.storage.sync.get('foxfetch:settings'))['foxfetch:settings']
      : undefined;
  return {
    mode:
      (settings as { download?: { saveAs?: boolean } } | undefined)?.download?.saveAs === true
        ? 'ask'
        : 'automatic',
  };
}

export async function saveMergeDownloadPathPolicy(
  pageUrl: string,
  value: MergeDockPathMode | MergeDownloadPathPolicy,
  storage: StorageAreaLike = chrome.storage.local,
): Promise<MergeDownloadPathPolicy> {
  const policy: MergeDownloadPathPolicy =
    typeof value === 'string'
      ? value === 'custom'
        ? (() => {
            throw new TypeError('自定义保存位置缺少目录信息');
          })()
        : { mode: value }
      : isPolicy(value)
        ? value.mode === 'custom'
          ? {
              mode: 'custom',
              directory: createCustomDownloadDirectoryMetadata(
                value.directory.handleId,
                value.directory.name,
                value.directory.selectedAt,
              ),
            }
          : { mode: value.mode }
        : (() => {
            throw new TypeError('无效的保存位置策略');
          })();
  const useShared = ['youtube', 'bilibili'].includes(downloadPlatformDirectory(pageUrl));
  assertNewVideoSavePolicy(pageUrl, policy);
  if (useShared) {
    if (storage !== chrome.storage.local) throw new Error('保存位置必须通过同一设置协调器提交');
    const result = await settingsOrder.savePolicy(
      downloadPlatformDirectory(pageUrl) as 'youtube' | 'bilibili',
      policy.mode as 'automatic' | 'ask',
    );
    if (result.status === 'failed') throw new Error(result.error);
    if (result.status !== 'saved' && result.status !== 'receipt-pending')
      throw new Error('保存位置结果尚未确认，请保留当前值并重新打开检查，不要重复写入');
    return policy;
  }
  await storage.set({
    [storageKey(pageUrl)]: policy,
    ...(useShared ? { [SHARED_POLICY_KEY]: policy } : {}),
    ...(useShared && policy.mode === 'custom' ? { [LAST_DIRECTORY_KEY]: policy.directory } : {}),
  });
  return policy;
}

export async function getLastVideoDirectory(
  storage: StorageAreaLike = chrome.storage.local,
): Promise<MergeDockDirectorySelection | undefined> {
  const directory = (await storage.get(LAST_DIRECTORY_KEY))[LAST_DIRECTORY_KEY];
  const value = { mode: 'custom', directory };
  return isPolicy(value) && value.mode === 'custom' ? value.directory : undefined;
}

export function presentMergeDownloadPath(
  pageUrl: string,
  policy: MergeDownloadPathPolicy,
): { savePath: string; pathMode: MergeDockPathMode } {
  // Keep a damaged task visible for cancellation and recovery. This view
  // does not authorize publication or replace the original fixed policy.
  if (!isPolicy(policy)) return { savePath: '保存位置记录无效，请重新选择位置。', pathMode: 'ask' };
  return {
    savePath:
      policy.mode === 'custom'
        ? policy.directory.name
        : policy.mode === 'ask'
          ? '下载时由系统选择保存位置'
          : displayDownloadDirectory(pageUrl, 'video'),
    pathMode: policy.mode,
  };
}
