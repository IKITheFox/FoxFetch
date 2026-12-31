import type {
  AppSettings,
  DownloadActivityOwner,
  DownloadRecord,
  MediaAsset,
} from '../../shared/types';
import { normalizeMediaTitle } from '../../shared/media-title';
import {
  basenameFromPath,
  extensionFromMime,
  extensionFromUrl,
  mediaOutputFilename,
} from '../../shared/utils';
import { upsertDownloadRecord } from './history';
import {
  installMediaRequestContext,
  mediaRequestContextRequired,
  releaseMediaRequestContext,
  ownedMediaRequestContexts,
} from './request-context';
import { buildDownloadDirectory } from './download-path';
import { runtimePerformance } from '../diagnostics/runtime-performance';
import { createBackgroundWorkflowActivity } from '../detector/background-workflow-activity';
import type { RequestRuleLease } from '../../shared/request-rule-lease';

const batchStartHistoryObservation = (() => {
  try {
    return { owner: {}, activity: createBackgroundWorkflowActivity() };
  } catch {
    // Optional observation must not prevent ordinary downloads from starting.
    return undefined;
  }
})();

/** Source-private batch-start tails only, not native download completion or a
 * complete Worker credential. A public fail-fast result cannot retire siblings. */
export function readDownloadBatchStartHistoryObservation() {
  try {
    if (batchStartHistoryObservation) {
      const { local } = batchStartHistoryObservation.activity.read();
      return {
        complete: false as const,
        scope: 'download-batch-start-local-v1' as const,
        owner: local.known ? batchStartHistoryObservation.owner : undefined,
        local,
      };
    }
  } catch {
    // Missing local evidence refuses optional receipts, not business work.
  }
  return {
    complete: false as const,
    scope: 'download-batch-start-local-v1' as const,
    owner: undefined,
    local: { known: false, settled: false, epoch: 0, pending: 0, queuedTimers: 0 },
  };
}

const DOCUMENT_EXTENSIONS = new Set(['htm', 'html', 'xhtml']);
const DOCUMENT_MIMES = new Set(['text/html', 'application/xhtml+xml']);
const REQUEST_CONTEXT_ERROR = '无法建立媒体请求上下文，下载已中止。';

type InlineDownloadResolver = (asset: MediaAsset) => Promise<MediaAsset>;
type DownloadDispatch = (start: () => Promise<number>, asset: MediaAsset) => Promise<number>;
interface DownloadPreparation {
  resolveInlineAsset?: InlineDownloadResolver;
  dispatch?: DownloadDispatch;
  settleInlineReadFailure?: boolean;
}

export function directDownloadValidationError(asset: MediaAsset): string | undefined {
  if (!asset.downloadable || asset.url.startsWith('blob:')) {
    return 'Blob 媒体需要先解析真实来源，不能直接下载。';
  }

  const mime = asset.mime?.split(';', 1)[0]?.trim().toLowerCase();
  if (mime && DOCUMENT_MIMES.has(mime)) {
    return '检测到的是网页文档而不是媒体文件，请重新扫描或解析真实来源。';
  }

  const strongMediaMime = Boolean(
    mime &&
    (mime.startsWith('image/') ||
      mime.startsWith('video/') ||
      mime.startsWith('audio/') ||
      mime.includes('mpegurl') ||
      mime.includes('dash+xml')),
  );
  const extension =
    extensionFromMime(mime) ?? asset.extension?.toLowerCase() ?? extensionFromUrl(asset.url);
  if (!strongMediaMime && extension && DOCUMENT_EXTENSIONS.has(extension)) {
    return '检测到的是网页文档而不是媒体文件，请重新扫描或解析真实来源。';
  }
  return undefined;
}

function extensionFromFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  const dot = filename.lastIndexOf('.');
  return dot > -1 && dot < filename.length - 1 ? filename.slice(dot + 1) : undefined;
}

export function buildDownloadFilename(
  asset: MediaAsset,
  pageTitle: string,
  _index: number,
  _legacyTemplate?: string,
): string {
  const extension = asset.extension ?? extensionFromFilename(asset.filename);
  const filename = mediaOutputFilename(
    normalizeMediaTitle(pageTitle, asset.pageUrl),
    extension ? `.${extension}` : '',
    'Current page',
  );
  return `${buildDownloadDirectory(asset.pageUrl, asset.kind)}/${filename}`;
}

async function persistDirectDownloadRecord(record: DownloadRecord, searchedFrom?: DownloadRecord): Promise<DownloadRecord> {
  const history = await upsertDownloadRecord(record, { preserveTerminal: true, ...(searchedFrom && { searchedFrom }) });
  return history.find((item) => item.id === record.id) ?? record;
}

/** Retain ownership on failure; a later terminal event or explicit clear can retry. */
export async function releaseSettledDownloadContext(
  record: DownloadRecord,
): Promise<DownloadRecord> {
  const snapshot = structuredClone(record);
  if (
    snapshot.requestRuleId == null ||
    (snapshot.state !== 'complete' && snapshot.state !== 'interrupted')
  )
    return snapshot;
  try {
    await releaseMediaRequestContext(snapshot.requestRuleId, snapshot.id);
    delete snapshot.requestRuleId;
  } catch {
    runtimePerformance.count('download.ruleReleaseFailure');
  }
  return snapshot;
}

export async function startAssetDownload(
  asset: MediaAsset,
  pageTitle: string,
  index: number,
  settings: AppSettings,
  owner?: DownloadActivityOwner,
  resolveAsset?: (asset: MediaAsset) => Promise<MediaAsset>,
): Promise<DownloadRecord> {
  return startOwnedAssetDownload(
    structuredClone(asset),
    pageTitle,
    index,
    structuredClone(settings),
    owner && structuredClone(owner),
    resolveAsset,
  );
}

async function startOwnedAssetDownload(
  asset: MediaAsset,
  pageTitle: string,
  index: number,
  settings: AppSettings,
  owner?: DownloadActivityOwner,
  resolveAsset?: InlineDownloadResolver,
  dispatch?: DownloadDispatch,
  inlineOwner?: MediaAsset,
): Promise<DownloadRecord> {
  if (asset.inlineImage) {
    if (!resolveAsset) throw new Error('图片需要从原页面读取，请重新扫描后下载。');
    let resolved: MediaAsset;
    try {
      resolved = await resolveAsset(asset);
    } catch (error) {
      if (!inlineOwner) throw error;
      // No URL or native download was created. Return only a per-selection
      // failure so the UI can remove accepted siblings from the next retry.
      const now = Date.now();
      return {
        id: crypto.randomUUID(),
        assetId: inlineOwner.id,
        kind: 'image',
        filename: buildDownloadFilename(inlineOwner, pageTitle, index),
        url: '',
        state: 'interrupted',
        error: '图片需要从原页面读取，请重新扫描后下载。',
        createdAt: now,
        updatedAt: now,
        ...(owner && { owner: { ...owner } }),
      };
    }
    asset = structuredClone(resolved);
  }
  const validationError = directDownloadValidationError(asset);
  if (validationError) throw new Error(validationError);

  const now = Date.now();
  const record: DownloadRecord = {
    id: crypto.randomUUID(),
    assetId: asset.id,
    filename: buildDownloadFilename(asset, pageTitle, index),
    url: asset.kind === 'image' && asset.url.startsWith('data:') ? '' : asset.url,
    kind: asset.kind,
    state: 'queued',
    createdAt: now,
    updatedAt: now,
    ...(owner ? { owner: { ...owner } } : {}),
  };
  await persistDirectDownloadRecord(record);

  let requestRuleId: DownloadRecord['requestRuleId'];
  let reservation: RequestRuleLease | undefined;
  let preparedSave: Promise<PromiseSettledResult<DownloadRecord>> | undefined;
  if (mediaRequestContextRequired(asset)) {
    requestRuleId = await installMediaRequestContext(asset, 'download', record.id, (lease) => {
      reservation = lease;
      preparedSave = persistDirectDownloadRecord({ ...record, requestRuleId: lease }).then(
        (value) => ({ status: 'fulfilled', value }),
        (reason: unknown) => ({ status: 'rejected', reason }),
      );
    }).catch(() => undefined);
    if (requestRuleId == null) {
      // A worker/API failure may occur after reserving a rule, but before its
      // install acknowledgement. Never start a download with uncertain context.
      // Let any queued prepared write settle before publishing the failure.
      await preparedSave;
      const reserved = reservation ?? (await ownedMediaRequestContexts(record.id, 'download').catch(() => []))[0];
      const failed: DownloadRecord = {
        ...record,
        state: 'interrupted',
        error: REQUEST_CONTEXT_ERROR,
        updatedAt: Date.now(),
        ...(reserved ? { requestRuleId: reserved } : {}),
      };
      return persistDirectDownloadRecord(await releaseSettledDownloadContext(failed));
    }
  }
  const prepared = requestRuleId == null ? record : { ...record, requestRuleId };

  let started: DownloadRecord;
  try {
    if (requestRuleId != null) {
      const saved = await preparedSave;
      if (!saved) await persistDirectDownloadRecord(prepared);
      else if (saved.status === 'rejected') throw saved.reason;
    }
    const start = () => chrome.downloads.download({
      url: asset.url,
      filename: record.filename,
      saveAs: settings.download.saveAs,
      conflictAction: 'uniquify',
    });
    const chromeDownloadId = await (dispatch ? dispatch(start, asset) : start());
    started = {
      ...prepared,
      chromeDownloadId,
      state: 'downloading',
      updatedAt: Date.now(),
    };
  } catch (error) {
    const failed: DownloadRecord = {
      ...prepared,
      state: 'interrupted',
      error: error instanceof Error ? error.message : String(error),
      updatedAt: Date.now(),
    };
    return persistDirectDownloadRecord(await releaseSettledDownloadContext(failed));
  }

  // From here Chrome has accepted the download. A history failure cannot undo
  // that side effect: retain its id, actual state and any active request rule.
  let latest = started;
  let searchedFrom: DownloadRecord | undefined;
  try {
    latest = await persistDirectDownloadRecord(started);
    searchedFrom = latest;
  } catch {
    runtimePerformance.count('download.historyFailure');
  }
  try {
    const matches = await chrome.downloads.search({ id: started.chromeDownloadId });
    // An exact-ID lookup must identify a single download before it can settle
    // history or release the request context.
    const item = matches.length === 1 ? matches[0] : undefined;
    if (
      item && Object.is(item.id, started.chromeDownloadId) &&
      (item.state === 'complete' || item.state === 'interrupted' || item.state === 'in_progress') &&
      !(latest.state === 'complete' && item.state !== 'complete') &&
      !(
        (latest.state === 'complete' || latest.state === 'interrupted') &&
        item.state === 'in_progress'
      )
    ) {
      const state = item.state === 'complete' || item.state === 'interrupted' ? item.state : 'downloading';
      const filename = item.filename ? basenameFromPath(item.filename) : latest.filename;
      if (state !== latest.state || filename !== latest.filename || (item.error && item.error !== latest.error)) {
        latest = {
          ...latest,
          filename,
          state,
          ...(item.error ? { error: item.error } : {}),
          updatedAt: Date.now(),
        };
        if (state === 'complete') delete latest.error;
      }
    }
  } catch {
    // An unavailable search is not evidence that Chrome failed to start.
  }
  latest = await releaseSettledDownloadContext(latest);
  try {
    // Also re-read ordered terminal history after an empty/rejected search.
    return await persistDirectDownloadRecord(latest, searchedFrom);
  } catch {
    runtimePerformance.count('download.historyFailure');
    return {
      ...latest,
      error: latest.error ?? '下载请求已交给 Chrome，但记录暂未保存；请在浏览器下载列表查看状态。',
    };
  }
}

export async function startBatchDownloads(
  assets: MediaAsset[],
  pageTitle: string,
  settings: AppSettings,
  owner?: DownloadActivityOwner,
  preparation?: InlineDownloadResolver | DownloadPreparation,
): Promise<DownloadRecord[]> {
  assets = structuredClone(assets);
  settings = structuredClone(settings);
  owner = owner && structuredClone(owner);
  const resolveAsset = typeof preparation === 'function' ? preparation : preparation?.resolveInlineAsset;
  const dispatch = typeof preparation === 'function' ? undefined : preparation?.dispatch;
  const settleInline = typeof preparation !== 'function' && preparation?.settleInlineReadFailure === true;
  const results: DownloadRecord[] = [];
  const limit = Math.max(1, Math.min(8, settings.download.concurrentDownloads));
  let nextIndex = 0;

  async function worker(): Promise<void> {
    const ticket = batchStartHistoryObservation?.activity.begin();
    try {
      while (nextIndex < assets.length) {
        const index = nextIndex;
        nextIndex += 1;
        const asset = assets[index];
        if (!asset) continue;
        // A resolver can mutate its input, including nested values shared by
        // the batch's asset snapshot. Keep that callback's input separate.
        results[index] = await startOwnedAssetDownload(
          asset.inlineImage && resolveAsset ? structuredClone(asset) : asset,
          pageTitle,
          index,
          settings,
          owner,
          resolveAsset,
          dispatch,
          settleInline && asset.kind === 'image' && asset.inlineImage ? asset : undefined,
        );
      }
    } finally {
      batchStartHistoryObservation?.activity.end(ticket);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, assets.length) }, () => worker()));
  return results.filter((record): record is DownloadRecord => record != null);
}
