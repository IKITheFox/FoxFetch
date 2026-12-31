import { createBackgroundWorkflowActivity } from '../modules/detector/background-workflow-activity';
import { createNativePermissionHistoryObservation } from '../modules/permissions/native-permission-history-observation';
import {
  budgetedSessionStorage,
  estimateSessionBytes,
  isSessionQuotaError,
  isSessionWriteBusyError,
} from '../modules/storage/session-budget';
import { settingsOrder } from '../modules/storage/settings-order';
import { SettingsFanoutScheduler } from '../modules/storage/settings-fanout';
import { createSessionMutationLock } from '../modules/storage/session-mutation-lock';
import { saveOwnedYouTubeSelectionDrafts } from '../modules/storage/youtube-selection-drafts';
import {
  ensureDocumentMediaAgent,
  ensureDocumentMediaAgentMounted,
  scanDocumentMediaAgents,
} from '../modules/detector/agent-injection';
import {
  installLocalPerformanceConsole,
  runtimePerformance,
} from '../modules/diagnostics/runtime-performance';
import { classifyStateExceptScanTime } from '../modules/diagnostics/state-equivalence';
import { compareMergeJobRevisions } from '../shared/merge-job-revision';
import type { AgentMainCertificateObservation } from '../shared/agent-main-certificate';
import { AGENT_BUILD_ID, AGENT_GLOBAL_KEY } from '../shared/agent-identity';
import {
  createAgentStateCommitCoordinator,
  type AgentCommitCandidate,
} from '../modules/detector/agent-state-commit-coordinator';
import { createAgentStateCommitRuntime, type AgentPairingWait } from '../modules/detector/agent-state-commit-runtime';
import { createAgentWorkerPrimaryEvidence } from '../modules/detector/agent-worker-primary-evidence';
import {
  captureAgentCommittedState,
  type AgentCommitOwner,
} from '../modules/detector/agent-commit-receipts';
import {
  agentMainCertificateResync,
  createAgentActiveTopDocumentProbe,
  createAgentMainCertificateProbe,
  matchesConsumedMainSources,
  readAgentIsolatedDocumentIdentity,
  readAgentFrameTimingObservation,
  type AgentFrameTimingObservation,
  readBilibiliMainEvidenceForScan,
  readAgentMainCertificateRequest,
} from '../modules/detector/agent-main-certificate';
import {
  readBilibiliPageRequestObservation,
  type BilibiliPageRequestObservation,
} from '../modules/detector/bilibili-main-document-certificate';
import {
  agentStateCommitResync,
  isAgentStateCommitCheck,
  readAgentStateCommitCheck,
  readAgentStateCommitPublication,
  validAgentCommitNonce,
} from '../modules/detector/agent-state-commit-protocol';
import type { AgentStateCommitPublication } from '../shared/agent-state-commit';
import {
  agentWorkerDomainResync,
  readAgentWorkerDomainRequest,
} from '../modules/detector/agent-worker-domain-protocol';
import { createPendingMaintenance } from '../modules/storage/pending-maintenance';
import { queryCleanupTabIds, sweepClosedTabState } from '../modules/storage/closed-tab-maintenance';
import { createCacheSessionCleanup } from '../modules/resolver/cache-session-cleanup';
import {
  readOwnedMseCacheHistory,
  removeAbandonedCacheSession,
} from '../modules/resolver/mse-cache-ownership';
import { createMseCacheWorkerEvidence } from '../modules/resolver/mse-cache-worker-evidence';
import { canRepeatMergeDownload, selectRepeatTracks } from '../modules/jobs/repeat-download';
import { createWorkerResourceCenterPresence } from '../modules/jobs/worker-resource-center-presence';
import { browserDownloadInterrupted, browserDownloadRejected } from '../modules/jobs/browser-download-failure';
import {
  bindLegacyBilibiliSources,
  bilibiliSourcesStillObserved,
  createBilibiliJobIdentity,
  isBilibiliMergeJob,
  parseBilibiliJobIdentity,
  selectBilibiliOriginalTracks,
  verifyBilibiliJobSources,
  BILIBILI_SOURCE_RESELECT_MESSAGE,
} from '../modules/jobs/bilibili-source-binding';
import { YouTubeSelectionPreferences } from '../modules/youtube/selection-preferences';
import { YOUTUBE_SOURCE_PERMISSIONS } from '../modules/youtube/source-permissions';
import { YouTubePermissionContinuation } from '../modules/youtube/permission-continuation';
import { YouTubeDockPermissionCapabilities } from '../modules/youtube/dock-permission-capability';
import { resolveYouTubeDirectSession } from '../modules/youtube/sources/direct-session';
import { DIRECT_DOWNLOAD_ADMISSION_EXPIRED, MAX_ASSETS_PER_TAB } from '../shared/constants';
import {
  createCacheRestartIntentStore,
  CACHE_RESTART_TTL_MS,
  CACHE_RESTART_RETRY_MESSAGE,
  type CacheRestartIntent,
} from '../modules/resolver/cache-restart-intents';
import type {
  ActiveMediaFingerprint,
  ActiveTabInfo,
  AgentEvent,
  AgentRequest,
  AgentSnapshot,
  ApiResponse,
  AppSettings,
  DownloadRecord,
  DownloadActivityOwner,
  ExtensionEvent,
  MediaAsset,
  MediaElementInfo,
  MediaAccessIntentAction,
  MediaAccessIntentResult,
  MediaAccessIntentStaged,
  MediaDockProductDownloadMode,
  MediaDockResourceSnapshot,
  MergeDockDirectorySelection,
  MergeDirectoryPickerContext,
  MergeDirectoryPickerOpened,
  MergeDockPathChoice,
  MergeDockView,
  MediaProductDownloadResult,
  MergeJobCreated,
  MergeJobSeed,
  MergeJobSourceLocation,
  PlaybackCommand,
  PlaybackCommandResult,
  PermissionGatedMediaAction,
  PermissionGatedMediaIntent,
  PermissionGatedMediaIntentResult,
  PermissionGatedMediaIntentStaged,
  ResolvedSourceDownload,
  ScanStateHandoff,
  SourceCaptureStarted,
  SourceCaptureView,
  TabMediaState,
  UiRequest,
} from '../shared/types';
import { sameActiveMediaIdentity } from '../modules/playback/playback-manager';
import { validateBoundMediaArtwork } from '../modules/media-products/media-artwork';
import {
  createMediaArtworkIdentity,
  selectDocumentBoundMainWorldManifest,
  validateMediaArtworkIdentityReply,
  type DocumentBoundMainWorldManifest,
} from '../modules/media-products/media-artwork-identity';
import {
  assessMediaScanSettlement,
  BILIBILI_PAGE_RANGE_CHUNK_BYTES,
  BILIBILI_PAGE_RANGE_MAX_TRACK_BYTES,
  extractMainWorldMediaManifest,
  fetchCapturedBilibiliPageRangeMainWorld,
  cancelCapturedBilibiliPageRangeMainWorld,
  isSupportedMediaVideoPage,
  MEDIA_SETTLEMENT_RETRY_DELAYS_MS,
  mainWorldProviderIdentity,
  mergeValidatedMainWorldAssets,
  replacedMainWorldSources,
  validateMainWorldMediaManifest,
  type MainWorldMediaManifestSnapshot,
  type BilibiliPageRangeRequest,
  type BilibiliPageRangeResult,
} from '../modules/detector';
import { isAllowedBilibiliMediaUrl } from '../modules/detector/bilibili-media';
import {
  extractYouTubeInspection,
  isYouTubePage,
  validateYouTubeInspection,
  youTubeStatusText,
  type YouTubeInspection,
} from '../modules/youtube/inspection';
import {
  YouTubeBackgroundTasks,
  assertYouTubeTaskOwnerReady,
  type YouTubeTaskOwner,
} from '../modules/youtube/background-task';
import { YouTubeDirectoryGrants } from '../modules/youtube/directory-grant';
import { YouTubeDirectoryPickers } from '../modules/youtube/directory-picker';
import { YouTubeTaskJournal } from '../modules/youtube/task-journal';
import { createYouTubeSelectionPlan } from '../modules/youtube/selection';
import { automaticYouTubePlans, resolutionKey } from '../modules/youtube/automatic-selection';
import { resolveYouTubePageSession } from '../modules/youtube/sources/resolve-session';
import { YouTubeContextObservationPool } from '../modules/youtube/sources/context-observation-pool';
import {
  observeYouTubeSetupRequests,
  readYouTubeSetupHistoryObservation,
  waitForYouTubeRequestContext,
} from '../modules/youtube/sources/request-context';
import type { YouTubeExecutionStatus } from '../modules/youtube/offscreen-executor';
import {
  bindRouteGenerationCommit,
  claimRouteGeneration,
  confirmProvisionalSameDocument,
  finalizeProvisionalDocumentReplacement,
  GenerationAwareTaskQueue,
  GenerationTaskTimeoutError,
  nextWorkerGeneration,
  rebaseSameMediaRouteState,
  safeWorkerGenerationBase,
  seedDocumentReplacementRouteGeneration,
  seedRouteGeneration,
  tabScanGeneration,
  type RouteGenerationMarker,
  type RouteGenerationSource,
} from '../modules/detector/route-convergence';
import {
  decideAgentDocumentAdmission,
  type AgentDocumentLifecycle,
} from '../modules/detector/agent-document-admission';
import { sameBilibiliDockVideo, siteMediaRouteKey } from '../modules/detector/site-media';
import { BILIBILI_MANIFEST_HOOK_VERSION } from '../modules/detector/bilibili-manifest-capture-main';
import {
  BILIBILI_MANIFEST_INSTALL_STATE_KEY,
  hasMountedBilibiliScanHooks,
  inspectBilibiliManifestMainWorld,
  type BilibiliManifestProbe,
} from '../modules/detector/bilibili-scan-hook-preflight';
import {
  bilibiliMediaResourceFamily,
  buildMediaProducts,
  enrichBilibiliNetworkAsset,
  claimMediaDockPermissionFromMessage,
  mediaDockPermissionModesForProduct,
  MediaDockProductGrantBroker,
  currentVideoPlaybackAnchor,
  providerIdentityMatchesPage,
  presentMediaProduct,
  productDownloadOptions,
  productQuality,
  productQualityOptions,
  selectProductDownload,
  validateMediaProductDownload,
  type MediaDockProductGrantInput,
  type MediaProduct,
  type MediaProductTrack,
  type MediaProductPlaybackAnchor,
} from '../modules/media-products';
import { matchesCurrentBilibiliPart } from '../modules/media-products/media-trust';
import { basenameFromPath, mediaOutputFilename, mergeMediaAssets, stableId } from '../shared/utils';
import { normalizeMediaTitle } from '../shared/media-title';
import { sameRequestRuleReference } from '../shared/request-rule-lease';
import { prepareRepeatedSeparatePageRecovery } from '../modules/jobs/page-assisted-recovery';
import {
  readDownloadBatchStartHistoryObservation,
  releaseSettledDownloadContext,
  startBatchDownloads,
} from '../modules/downloads/manager';
import {
  CustomSaveJournal,
  createCustomSaveHistorySource,
  type CustomSaveEntry,
  type CustomSaveRequest,
} from '../modules/downloads/custom-save-journal';
import {
  createCustomSaveSettlementQueue,
  CustomSaveSettlementBusyError,
} from '../modules/downloads/custom-save-settlement';
import { deriveCustomSaveOwnerKey } from '../modules/jobs/store';
import { isMergeProgressOperationId } from '../modules/jobs/offscreen-protocol';
import { isVerifiedOutputEvent } from '../modules/jobs/offscreen-merge-status';
import type {
  MergeCustomSaveAcknowledgement,
  MergeOutputReadyAcknowledgement,
} from '../modules/jobs/offscreen-protocol';
import {
  createNativeDownloadEventObservation,
  notifyDownloadActivity,
  presentDownloadActivity,
  sameDownloadActivityOwner,
} from '../modules/downloads/activity';
import {
  createOffscreenActivityProbe,
  MergeOffscreenStatusUnavailableError,
  readMergeOffscreenStatus,
  readNativeOffscreenIdentity,
} from '../modules/jobs/offscreen-activity-probe';
import {
  createOffscreenOutputRootProbe,
  createOffscreenWorkerEvidence,
} from '../modules/jobs/offscreen-worker-evidence';
import {
  ChromeMergeJobStore,
  MergeDirectoryPolicyQueue,
  MergeDirectoryPickerSessionBroker,
  MergeDockGrantBroker,
  MergeJobRequestContextLease,
  MergeJobCancelledError,
  MERGE_OFFSCREEN_DOCUMENT_PATH,
  canTransitionMergeJob,
  claimMergeDockPermissionFromMessage,
  commitMergeDirectoryPolicy,
  getMergeDownloadPathPolicy,
  assertNewVideoSavePolicy,
  publicationSavePolicy,
  hasRetainedMergeJobSources,
  mergeJobAcceptsWork,
  cancelMergeJobWithLifecycle,
  requireSettledMergeCancellation,
  isMergeOffscreenEvent,
  openMergeWorkspace,
  MergeWorkspaceDeliveryUnknownError,
  openBoundMergeDirectoryPicker,
  restoreMergeDockForOwner,
  presentMergeDockJob,
  presentMergeDownloadPath,
  presentRememberedMergeDirectory,
  resolveRememberedMergeDirectory,
  saveMergeDownloadPathPolicy,
  mergeJobFromSeed,
  saveMergeJobSeed,
  touchMergeJob,
  transitionMergeJob,
  updateMergeJobProgress,
  mergeWorkspaceReceiverAbsent,
  updateMergeWorkspace,
  type MergeJob,
  type MergePublicationAttempt,
  type MergePublicationDownload,
  type MergeDownloadPathPolicy,
  type MergeJobState,
  type CustomDirectoryOutputKind,
  type MergeOffscreenCommand,
  type MergeOffscreenEvent,
  type MergeOffscreenStatusResponse,
} from '../modules/jobs';
import type {
  MergeFailureDetail,
  RemuxProgress,
  SeparateTrackMergeRequest,
} from '../modules/merge';
import type {
  CompletedStandardSeparateExport,
  StandardSeparateOutputKind,
  StandardSeparateOutputOutcome,
} from '../modules/exports';
import {
  MediaAccessIntentBroker,
  PendingMediaAccessIntentStore,
  PendingPermissionIntentStore,
  PermissionDownloadAttemptStore,
  PermissionIntentBroker,
  FULL_MEDIA_ACCESS_PERMISSIONS,
  assertDirectMediaAssetPermissions,
  assertDirectMediaDownloadContext,
  assertMediaAccessIntentContext,
  assertPermissionIntentBundle,
  assertPermissionMediaContext,
  createPermissionIntent,
  hasFullMediaAccess,
  hasPermissionIntentAccess,
  narrowMediaPermissions,
  requestFullMediaAccess,
  requiredPermissionBundle,
  runIdempotentPermissionDownloads,
  validatePermissionActionAssets,
} from '../modules/permissions';
import {
  isMediaRequestRuleObservationCurrent,
  readMediaRequestRuleObservation,
  releaseMediaRequestRuleObservation,
  releaseMediaRequestContexts,
  ownedMediaRequestContexts,
  readMediaRequestContextHistoryObservation,
  sameMediaRequestRuleObservations,
  verifyMediaRequestContexts,
  type MediaRequestRuleObservation,
} from '../modules/downloads/request-context';
import {
  buildDownloadDirectory,
  displayDownloadDirectory,
  downloadPlatformDirectory,
} from '../modules/downloads/download-path';
import {
  ExtensionDirectoryHandleStore,
  verifyDirectoryPermission,
} from '../modules/downloads/directory-handle-store';
import {
  authoritativeNetworkAssetKeys,
  canAdoptQuarantinedNetworkAsset,
  readNetworkObserverStoppedScope,
  readNetworkObserverWorkerScope,
  startNetworkObserver,
  stopNetworkObserver,
  type NetworkRequestContext,
} from '../modules/network/observer';
import { readBilibiliTrackProbeWorkerScope } from '../modules/network/bilibili-track-sniffer';
import {
  resolveNetworkMediaCandidates,
  type NetworkMediaObservation,
} from '../modules/network/media-observation';
import {
  getDownloadHistory,
  clearSettledDownloadHistory,
  clearDownloadRequestRule,
  isDownloadHistoryDomainCurrent,
  observeDownloadHistoryDomain,
  releaseDownloadHistoryDomain,
  sameDownloadHistoryDomain,
  settleCustomDownloadRecord,
  settleOwnedNativeDownloadRecord,
  interruptDownloadRecordUnlessComplete,
  upsertDownloadRecord,
  updateDownloadByChromeId,
} from '../modules/downloads/history';
import { inspectExactNativeDownload } from '../modules/downloads/native-download-identity';
import { PermissionDownloadRecoveryUncertainError } from '../modules/permissions/download-recovery-error';
import { openSettingsPage } from '../modules/settings-entry';
import {
  issueSettingsFrame,
  verifySettingsFrame,
  releaseSettingsFrame,
} from '../modules/settings-frame-session';
import { getSettings, initializeSettingsOnInstall } from '../modules/storage/settings';
import {
  acknowledgePendingNetworkAssets,
  appendPendingNetworkAsset,
  captureConsumedMainSourceWitness,
  clearTabState,
  createRouteTransitionState,
  getMainWorldAssetSnapshot,
  type ConsumedMainSourceWitness,
  type MainWorldSnapshotEstimate,
  type MainWorldSnapshotPredecessor,
  readConsumedMainWorldAssets,
  readStoredNetworkEvidence,
  readTabStateForDockPublication,
  watchStoredNetworkContinuity,
  watchTabCatalogContinuity,
  retireEmptyMainWorldSource,
  watchConsumedMainWorldAssets,
  getTabState,
  getTabStateWithCatalogOwner,
  mergeAgentSnapshots,
  peekPendingNetworkAssets,
  saveMainWorldAssetSnapshot,
  saveEmptyMainWorldSource,
  setTabState,
  setOwnedTabState,
  setOwnedCatalogTabState,
  settleCatalogScanQuotaError,
  sameAgentCatalogProjection,
  sweepExpiredPendingNetworkAssets,
  type PersistedPendingNetworkAsset,
} from '../modules/storage/tab-state';
import { createWorkerTabSourceEvidence } from '../modules/storage/worker-tab-source-evidence';
import {
  captureProtectedAssetIds,
  isExpiredNetworkAsset,
} from '../modules/storage/network-retention';
import {
  normalizeBlobCaptureOrigin,
  type BlobCaptureSession,
  type BlobCaptureSessionOwner,
} from '../modules/resolver/capture-session';
import {
  CAPTURE_OVERLOAD_MESSAGE,
  CAPTURE_PERSISTENCE_MESSAGE,
  type CaptureObservationFailureCause,
  CaptureObservationOverloadError,
  captureObservationInputBytes,
  createCaptureObservationAdmission,
  type CaptureObservationOwnerClaim,
} from '../modules/resolver/capture-observation-admission';
import { createCaptureObservationRouting } from '../modules/resolver/capture-observation-routing';
import { resolveCaptureSessionMedia } from '../modules/resolver/capture-resolution';
import { resolveCacheCapturePageUrl } from '../modules/resolver/cache-capture-context';
import { selectCachedNetworkTrackPair } from '../modules/resolver/cached-track-policy';
import {
  clearMseDownloadFallbacksForTab,
  rememberMseDownloadFallbacks,
  shouldStartMseCacheFallback,
  takeMseDownloadFallback,
  type MseDownloadFallbackContext,
} from '../modules/resolver/download-fallback';
import type { MseCaptureHookInstallResult } from '../modules/resolver/mse-capture-main';
import { ensureMseCaptureHook } from '../modules/resolver/mse-hook-injection';
import {
  initializeCaptureSessionOwners,
  isCaptureSessionHistoryCurrent,
  mutateCaptureSessions,
  observeCaptureSessionHistory,
  peekCaptureSessionOwnerForTab,
  readCaptureSessionForTab,
  readCaptureSessionOwnerForTab,
  releaseCaptureSessionHistory,
  removeCaptureSessionsForTab,
  sameCaptureSessionHistory,
  setCaptureSessionOwnerRetirementHandler,
  withCurrentCaptureSession,
  withRecoveryCaptureView,
} from '../modules/resolver/store';
import {
  CaptureRecoveryRequiredError,
  CAPTURE_RECOVERY_MESSAGE,
} from '../modules/resolver/capture-recovery';
import { sameSessionSnapshot } from '../modules/storage/session-snapshot';
import { createDirectoryHandleWorkerEvidence } from '../modules/downloads/directory-handle-authority';

const nativeDownloadEventObservation = createNativeDownloadEventObservation();
function readNativeDownloadHistorySource() {
  return {
    ...nativeDownloadEventObservation.read(),
    extensionId: chrome.runtime.id,
    downloads: chrome.downloads,
  };
}
function readWorkerOperationScope({
  owner,
  local,
}: {
  owner: object | undefined;
  local: { known: boolean; settled: boolean; epoch: number };
}) {
  if (owner && local.known) return { owner, epoch: local.epoch, settled: local.settled };
}
// Actual entry/settlement accounting, not a complete Worker authorization.
const backgroundWorkflowActivity = createBackgroundWorkflowActivity((tabId) => [
  captureObservationAdmission.readHistoryObservation(),
  captureObservationRouting.readHistoryObservation(),
  readYouTubeSetupHistoryObservation(),
  youtubeBackgroundTasks.readHistoryObservation(),
  nativeDownloadEventObservation.read(),
  readWorkerOperationScope(readDownloadBatchStartHistoryObservation()),
  readWorkerOperationScope(readMediaRequestContextHistoryObservation()),
  readNetworkObserverWorkerScope(),
  readBilibiliTrackProbeWorkerScope(),
  pendingMaintenance.readWorkerScope(),
  closedTabMaintenance.readWorkerScope(),
  cacheSessionMaintenance.readWorkerScope(),
  resourceCenterPresence.readWorkerScope(),
  readCacheRestartWorkerScope(),
  cacheRestartStore.readWorkerScope(),
  ...readTabLocalWorkerSources(tabId),
]);
const nativePermissionHistoryOwner = createNativePermissionHistoryObservation();
let offscreenWorkerProbe: ReturnType<typeof createOffscreenActivityProbe> | undefined;
const offscreenWorkerEvidence = createOffscreenWorkerEvidence(
  (live) => (offscreenWorkerProbe ??= createOffscreenActivityProbe())(live),
  () => backgroundWorkflowActivity.read().local,
  createOffscreenOutputRootProbe(),
  createDirectoryHandleWorkerEvidence(),
);
let youtubeDirectoryWorkerSource:
  | ReturnType<
      typeof import('../modules/youtube/directory-receipt-store').createYouTubeDirectoryHistorySource
    >
  | undefined;
let customSaveWorkerEvidence: ReturnType<typeof createCustomSaveHistorySource> | undefined;
const mseCacheWorkerEvidence = createMseCacheWorkerEvidence(
  () => cacheSessionCleanup,
  readOwnedMseCacheHistory,
);

function success<T>(data: T): ApiResponse<T> {
  return { ok: true, data };
}

function failure(error: unknown, code?: string): ApiResponse<never> {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
    ...(code ? { code } : {}),
  };
}

async function getActiveTab(): Promise<chrome.tabs.Tab> {
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs[0];
  if (!tab?.id) throw new Error('找不到当前标签页');
  return tab;
}

async function resolveTab(tabId?: number): Promise<chrome.tabs.Tab> {
  if (tabId != null) return chrome.tabs.get(tabId);
  return getActiveTab();
}

function canInject(url?: string): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url) || /^file:\/\//i.test(url);
}

function isAutomaticMediaSite(url?: string): boolean {
  if (!url) return false;
  try {
    const hostname = new URL(url).hostname.toLowerCase();
    return (
      hostname === 'bilibili.com' ||
      hostname.endsWith('.bilibili.com') ||
      hostname === 'youtube.com' ||
      hostname.endsWith('.youtube.com') ||
      hostname === 'youtube-nocookie.com' ||
      hostname.endsWith('.youtube-nocookie.com')
    );
  } catch {
    return false;
  }
}

function isBilibiliVideoPage(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return (
      (parsed.hostname === 'bilibili.com' || parsed.hostname.endsWith('.bilibili.com')) &&
      /\/video\/BV[0-9A-Za-z]+/u.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

async function ensureMediaAgent(tabId: number, frameId = 0): Promise<void> {
  if (
    (await getSettings()).youtubeEnabled === false &&
    isYouTubePage((await chrome.tabs.get(tabId)).url ?? '')
  )
    return;
  await ensureDocumentMediaAgent(tabId, frameId);
}

async function sendAgentRequest(
  tabId: number,
  frameId: number,
  request: AgentRequest,
): Promise<unknown> {
  try {
    return await chrome.tabs.sendMessage(tabId, request, { frameId });
  } catch {
    await ensureMediaAgent(tabId, frameId);
    return chrome.tabs.sendMessage(tabId, request, { frameId });
  }
}

async function reinjectOpenAutomaticMediaAgents(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(
    tabs.flatMap((tab) =>
      tab.id != null && isAutomaticMediaSite(tab.url) && canInject(tab.url)
        ? [
            (async () => {
              // A newly installed/reloaded extension has no document_start
              // lifecycle in tabs that were already open. Restore the MAIN
              // Bilibili manifest observer before the isolated Agent so the
              // next SPA playurl request cannot pass through an unobserved gap.
              if (isBilibiliVideoPage(tab.url)) {
                await ensureBilibiliManifestHook(tab.id!, tab.url);
              }
              await ensureMediaAgent(tab.id!);
            })(),
          ]
        : [],
    ),
  );
}

async function installMseCaptureHook(
  tabId: number,
  frameId?: number,
  ownsWork?: () => boolean,
  expectedDocumentId?: string,
): Promise<MseCaptureHookInstallResult['health']> {
  return ensureMseCaptureHook(tabId, frameId, undefined, ownsWork, expectedDocumentId);
}

const BILIBILI_MANIFEST_RECOVERY_SCRIPT_PATH = 'bilibili-manifest-recovery.js';
const BILIBILI_MANIFEST_INSTALL_STATE_VERSION = BILIBILI_MANIFEST_HOOK_VERSION;
const BILIBILI_MANIFEST_HOOK_CHECK_EVENT = 'foxfetch:bilibili-manifest-hook-check';

type BoundBilibiliManifestHookProbe = BilibiliManifestProbe & {
  pageUrl: string;
  documentId: string;
};

async function probeBilibiliManifestHook(
  tabId: number,
): Promise<BoundBilibiliManifestHookProbe | undefined> {
  const results = await chrome.scripting
    .executeScript<[string, number], BilibiliManifestProbe>({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: inspectBilibiliManifestMainWorld,
      args: [BILIBILI_MANIFEST_INSTALL_STATE_KEY, BILIBILI_MANIFEST_INSTALL_STATE_VERSION],
    })
    .catch(() => []);
  const item = results[0];
  if (results.length !== 1 || item?.frameId !== 0 || !item.documentId || !item.result?.pageUrl) {
    return undefined;
  }
  return { ...item.result, pageUrl: item.result.pageUrl, documentId: item.documentId };
}

/** Recover MAIN capture for already-open pages after extension reload. */
async function ensureBilibiliManifestHook(
  tabId: number,
  expectedPageUrl?: string,
  ownsScan?: () => boolean,
): Promise<boolean> {
  if (ownsScan?.() === false) return false;
  let probe = await probeBilibiliManifestHook(tabId);
  if (ownsScan?.() === false || !probe ||
      (expectedPageUrl !== undefined && probe.pageUrl !== expectedPageUrl)) return false;
  if (probe.healthy) return true;
  const { documentId, pageUrl } = probe;
  const target = { tabId, documentIds: [documentId] };
  if (probe.installed) {
    await chrome.scripting
      .executeScript<[string, string], void>({
        target,
        world: 'MAIN',
        func: (eventName, expectedUrl) => {
          if (window.location.href === expectedUrl) window.dispatchEvent(new Event(eventName));
        },
        args: [BILIBILI_MANIFEST_HOOK_CHECK_EVENT, pageUrl],
      })
      .catch(() => undefined);
    if (ownsScan?.() === false) return false;
    probe = await probeBilibiliManifestHook(tabId);
    if (ownsScan?.() === false || !probe || probe.documentId !== documentId || probe.pageUrl !== pageUrl)
      return false;
    if (probe.healthy) return true;
  }
  await chrome.scripting
    .executeScript({
      target,
      world: 'MAIN',
      files: [BILIBILI_MANIFEST_RECOVERY_SCRIPT_PATH],
    })
    .catch(() => undefined);
  if (ownsScan?.() === false) return false;
  probe = await probeBilibiliManifestHook(tabId);
  return ownsScan?.() !== false &&
    probe?.documentId === documentId && probe.pageUrl === pageUrl && probe.healthy;
}

async function startMseCacheCaptureForFrame(
  tabId: number,
  frameId: number,
  pageTitle: string,
  reason?: string,
  restartAtBeginning = false,
  expectedPageUrl?: string,
  expectedMedia?: ActiveMediaFingerprint,
  expectedDocumentId?: string,
  restartRequestId?: string,
  restartCreatedAt?: number,
  restartExpiresAt?: number,
  assertFallbackCurrent?: () => void,
): Promise<string> {
  const hasRestartDeadline = restartCreatedAt !== undefined || restartExpiresAt !== undefined;
  const assertRestartDispatchDeadline = () => {
    assertFallbackCurrent?.();
    if (!hasRestartDeadline) return;
    const currentTime = Date.now();
    if (
      typeof restartCreatedAt !== 'number' ||
      typeof restartExpiresAt !== 'number' ||
      !Number.isFinite(restartCreatedAt) ||
      !Number.isFinite(restartExpiresAt) ||
      restartCreatedAt < 0 ||
      restartExpiresAt - restartCreatedAt !== CACHE_RESTART_TTL_MS ||
      !expectedDocumentId ||
      !restartRequestId ||
      !(restartCreatedAt <= currentTime && restartExpiresAt > currentTime)
    )
      throw new Error(CACHE_RESTART_RETRY_MESSAGE);
  };
  assertRestartDispatchDeadline();
  if (frameId !== 0) {
    throw new Error('媒体位于嵌套播放器，请在视频原始页面打开后使用缓存下载');
  }
  const navigationToken = cacheControlNavigationToken(tabId);
  try {
    const expectedEpoch = navigationEpoch(tabId);
    const committedNavigation = hasRestartDeadline ? 'complete' : false;
    const initialTab = hasRestartDeadline
      ? await assertTabOperationCurrent(tabId, expectedEpoch, expectedPageUrl ?? null,
          undefined, undefined, committedNavigation)
      : await chrome.tabs.get(tabId);
    assertRestartDispatchDeadline();
    const capturePageUrl = expectedPageUrl ?? initialTab.url;
    if (isYouTubePage(capturePageUrl ?? '')) throw new Error('YouTube 缓存下载暂未开放。');
    if (!capturePageUrl || initialTab.url !== capturePageUrl) {
      throw new StaleTabOperationError('页面已切换，已取消过期的缓存捕获请求');
    }
    if (expectedDocumentId) {
      const document = await readCacheRestartDocument(tabId);
      assertRestartDispatchDeadline();
      if (document.documentId !== expectedDocumentId || document.pageUrl !== capturePageUrl)
        throw new StaleTabOperationError();
    }
    assertRestartDispatchDeadline();
    const hookHealth = await installMseCaptureHook(
      tabId,
      frameId,
      () => {
        assertRestartDispatchDeadline();
        assertCacheControlNavigationToken(tabId, navigationToken);
        if (navigationEpoch(tabId) !== expectedEpoch) throw new StaleTabOperationError();
        return true;
      },
      expectedDocumentId,
    );
    assertRestartDispatchDeadline();
    if (hookHealth === 'reload-required') {
      if (hasRestartDeadline) throw new Error(CACHE_RESTART_RETRY_MESSAGE);
      if (expectedDocumentId || assertFallbackCurrent) {
        await resetCacheAndReload(
          tabId, frameId, capturePageUrl, expectedEpoch, navigationToken,
          expectedDocumentId, assertFallbackCurrent,
        );
      } else {
        await resetCacheAndReload(tabId, frameId, capturePageUrl, expectedEpoch, navigationToken);
      }
      return 'reload-pending';
    }
    if (hookHealth === 'unsupported') {
      throw new Error('当前页面未提供可捕获的 Media Source Extensions 数据');
    }
    const hookSupported = true;
    await assertTabOperationCurrent(tabId, expectedEpoch, capturePageUrl, undefined, undefined, committedNavigation);
    assertCacheControlNavigationToken(tabId, navigationToken);
    assertRestartDispatchDeadline();
    const sessionId = restartRequestId ?? crypto.randomUUID();
    // Persist ownership before the document can write any cache. A closed tab's
    // cleanup is then recoverable without depending on its dying iframe/Worker.
    await cacheSessionCleanup.register(sessionId, tabId);
    assertRestartDispatchDeadline();
    requestCacheSessionCleanup();
    await assertTabOperationCurrent(tabId, expectedEpoch, capturePageUrl, undefined, undefined, committedNavigation);
    assertCacheControlNavigationToken(tabId, navigationToken);
    const request: AgentRequest = {
      type: 'AGENT_START_MSE_CACHE_CAPTURE',
      sessionId,
      title: pageTitle,
      ...(reason ? { reason } : {}),
      hookSupported,
      ...(restartAtBeginning ? { restartAtBeginning: true } : {}),
      expectedPageUrl: capturePageUrl,
      ...(expectedMedia ? { expectedMedia } : {}),
    };
    // Fence native command admission, not an already-dispatched operation's ACK.
    assertRestartDispatchDeadline();
    const response = (await (expectedDocumentId
      ? sendCacheDocumentRequest(tabId, expectedDocumentId, request)
      : sendAgentRequest(tabId, frameId, request))) as ApiResponse<AgentSnapshot> | undefined;
    if (!response?.ok) throw new Error(response?.error || '缓存捕获 Agent 未响应');
    await assertTabOperationCurrent(tabId, expectedEpoch, capturePageUrl);
    assertCacheControlNavigationToken(tabId, navigationToken);
    if (response.data.pageUrl !== capturePageUrl) {
      throw new StaleTabOperationError('页面已切换，缓存捕获响应已过期');
    }
    if (expectedMedia && !sameActiveMediaIdentity(expectedMedia, response.data.activeMedia, true)) {
      throw new StaleTabOperationError('播放器已切换，缓存捕获响应已过期');
    }
    if (resourceCenterPresence.has(tabId)) await setMediaDockSuppressed(tabId, true);
    return sessionId;
  } finally {
    releaseCacheControlNavigationToken(tabId, navigationToken);
  }
}

async function triggerMseCacheFallback(
  context: Pick<MseDownloadFallbackContext, 'tabId' | 'assetId'>,
  reason?: string,
  record?: DownloadRecord,
  sourceTabId?: number,
): Promise<boolean> {
  if (
    (record && record.assetId !== context.assetId) ||
    (record?.owner && record.owner.tabId !== context.tabId) ||
    (sourceTabId !== undefined && sourceTabId !== context.tabId)
  ) return false;
  if (!shouldStartMseCacheFallback(reason)) return false;
  const state = await getTabState(context.tabId);
  const asset = state?.assets.find((candidate) => candidate.id === context.assetId);
  if (!state || !asset || (asset.kind !== 'video' && asset.kind !== 'audio')) return false;
  const owner = record?.owner;
  if (owner?.pageIdentity?.startsWith('bilibili:') || state.providerIdentity?.startsWith('bilibili:') ||
      asset.representation?.provider === 'bilibili' || (state.pageUrl && isBilibiliVideoPage(state.pageUrl))) {
    // A delayed native interruption can arrive after another part has reused
    // this tab, asset id or player. Never adopt a new document for that request.
    if (!owner?.documentId || state.tabId !== context.tabId || state.status !== 'ready' ||
        !sameDownloadActivityOwner(downloadActivityOwner(state), owner) ||
        asset.frameId !== 0 || asset.kind !== record?.kind || asset.url !== record.url ||
        asset.pageUrl !== state.pageUrl || !matchesCurrentBilibiliPart(asset, state)) return false;
    const watch = watchTabCatalogContinuity(context.tabId);
    if (!watch) return false;
    try {
      const admission = captureDirectDownloadAdmission(context.tabId, state, owner.documentId);
      const assertCurrent = () => {
        admission.assertCurrent();
        if (!watch.current()) throw new StaleTabOperationError();
      };
      const latest = await readTabStateForDockPublication(context.tabId, {
        documentId: owner.documentId, pageUrl: state.pageUrl,
      }, state);
      const selected = latest?.assets.find(item => item.id === asset.id);
      if (!latest || latest.status !== 'ready' || latest.pageUrl !== state.pageUrl ||
          latest.providerIdentity !== state.providerIdentity ||
          !sameDownloadActivityOwner(downloadActivityOwner(latest), owner) ||
          !selected || selected.url !== asset.url || selected.pageUrl !== state.pageUrl ||
          selected.frameId !== asset.frameId || selected.kind !== asset.kind ||
          selected.representation?.bvid !== asset.representation?.bvid ||
          selected.representation?.cid !== asset.representation?.cid ||
          !matchesCurrentBilibiliPart(selected, latest)) return false;
      assertCurrent();
      await startMseCacheCaptureForFrame(
        context.tabId, asset.frameId, state.pageTitle, reason, false,
        state.pageUrl, state.activeMedia, owner.documentId, undefined, undefined, undefined, assertCurrent,
      );
      return true;
    } finally {
      watch.release();
    }
  }
  await startMseCacheCaptureForFrame(context.tabId, asset.frameId, state.pageTitle, reason);
  return true;
}

async function armMseCacheFallbacks(
  tabId: number,
  records: readonly DownloadRecord[],
): Promise<Set<string>> {
  const startedAssetIds = new Set<string>();
  const eligible = records.filter(
    (record) => record.state !== 'complete' && (record.kind === 'video' || record.kind === 'audio'),
  );
  if (eligible.length === 0) return startedAssetIds;
  await rememberMseDownloadFallbacks(tabId, eligible);

  for (const record of eligible) {
    if (record.state !== 'interrupted') continue;
    if (record.chromeDownloadId != null) {
      const context = await takeMseDownloadFallback(record.chromeDownloadId);
      if (!context) continue;
      const started = await triggerMseCacheFallback(context, record.error, record, tabId).catch(() => false);
      if (started) startedAssetIds.add(record.assetId);
    } else {
      const started = await triggerMseCacheFallback(
        { tabId, assetId: record.assetId },
        record.error,
        record,
        tabId,
      ).catch(() => false);
      if (started) startedAssetIds.add(record.assetId);
    }
  }

  const pending = new Map<number, DownloadRecord | null>();
  for (const record of eligible) {
    const id = record.chromeDownloadId;
    if (id == null || record.state === 'interrupted') continue;
    pending.set(id, pending.has(id) ? null : record);
  }
  if (!pending.size) return startedAssetIds;
  // onChanged can settle an ID before its fallback context is persisted.
  // Like the native event handler, never choose a winner among duplicate IDs.
  const latestById = new Map<number, DownloadRecord | null>();
  for (const record of await getDownloadHistory()) {
    const id = record.chromeDownloadId;
    if (id == null || !pending.has(id)) continue;
    latestById.set(id, latestById.has(id) ? null : record);
  }
  for (const [downloadId, original] of pending) {
    const latest = latestById.get(downloadId);
    if (
      !original || latest === null || latest?.state === 'complete' ||
      (latest && (latest.id !== original.id || latest.assetId !== original.assetId ||
        (latest.owner && latest.owner.tabId !== tabId)))
    ) {
      await takeMseDownloadFallback(downloadId).catch(() => {
        runtimePerformance.count('download.fallbackSettlementFailure');
      });
      continue;
    }
    if (latest?.state !== 'interrupted') continue;
    const context = await takeMseDownloadFallback(downloadId);
    if (context) {
      const started = await triggerMseCacheFallback(context, latest.error, latest, tabId).catch(() => false);
      if (started) startedAssetIds.add(context.assetId);
    }
  }
  return startedAssetIds;
}

const downloadActivityRevisions = new Map<number, number>();
const pendingDownloadStarts = new Map<string, number>();

function downloadActivityOwner(state: TabMediaState): DownloadActivityOwner {
  const documentId = tabFrameDocuments.get(state.tabId)?.get(0);
  return {
    tabId: state.tabId,
    pageIdentity: siteMediaRouteKey(state.pageUrl),
    mediaEpoch: state.mediaEpoch ?? 0,
    ...(documentId ? { documentId } : {}),
  };
}

function downloadActivityKey(owner: DownloadActivityOwner): string {
  return JSON.stringify([owner.tabId, owner.pageIdentity, owner.mediaEpoch, owner.documentId]);
}

async function pushDownloadActivity(
  tabId: Parameters<typeof pushDownloadActivityWorkflowBody>[0],
  knownOwner?: DownloadActivityOwner,
): ReturnType<typeof pushDownloadActivityWorkflowBody> {
  return backgroundWorkflowActivity.task(() => pushDownloadActivityWorkflowBody(tabId, knownOwner));
}

async function pushDownloadActivityWorkflowBody(
  tabId: number,
  knownOwner?: DownloadActivityOwner,
): Promise<void> {
  const revision = Math.max(Date.now(), (downloadActivityRevisions.get(tabId) ?? 0) + 1);
  downloadActivityRevisions.set(tabId, revision);
  let owner = knownOwner;
  if (!owner?.documentId || owner.tabId !== tabId) {
    const state = await getTabState(tabId);
    if (!state) return;
    owner = downloadActivityOwner(state);
  }
  const documentId = owner.documentId;
  const ownsNotice = () =>
    downloadActivityRevisions.get(tabId) === revision &&
    tabFrameDocuments.get(tabId)?.get(0) === documentId;
  if (!documentId || !ownsNotice()) return;
  const records = await getDownloadHistory();
  if (!ownsNotice()) return;
  // The start notice can reuse its admitted owner, but still needs a fresh
  // read after history I/O before sending to that document.
  const latest = await getTabState(tabId);
  if (
    !latest ||
    !ownsNotice() ||
    !sameDownloadActivityOwner(downloadActivityOwner(latest), owner)
  )
    return;
  const activity = presentDownloadActivity(
    records,
    owner,
    revision,
    Date.now(),
    pendingDownloadStarts.get(downloadActivityKey(owner)) ?? 0,
  );
  const request: AgentRequest = { type: 'AGENT_UPDATE_DOWNLOAD_ACTIVITY', activity };
  await chrome.tabs
    .sendMessage(tabId, request, { documentId })
    .catch(() => undefined);
}

function captureDirectDownloadAdmission(tabId: number, state: TabMediaState, sourceDocumentId?: string) {
  let checkDispatchTime: (() => void) | undefined;
  if (state.tabId !== tabId) throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  const observedOwner = downloadActivityOwner(state);
  const owner = sourceDocumentId ? { ...observedOwner, documentId: sourceDocumentId } : observedOwner;
  const epoch = navigationEpoch(tabId);
  const { documentId } = owner;
  const mediaEpoch = currentMediaEpoch(tabId);
  const pageUrl = state.pageUrl;
  const provider = state.providerIdentity;
  const expectedMediaEpoch = state.mediaEpoch ?? 0;
  const assertCurrent = () => {
    const currentDocument = tabFrameDocuments.get(tabId)?.get(0);
    const wrongDocument = sourceDocumentId
      ? currentDocument !== undefined && currentDocument !== sourceDocumentId
      : currentDocument !== documentId;
    if (navigationEpoch(tabId) !== epoch || tabsNavigating.has(tabId) ||
        wrongDocument ||
        (documentId && retiredTabDocuments.get(tabId)?.has(documentId)) ||
        currentMediaEpoch(tabId) !== mediaEpoch ||
        (mediaEpoch !== UNKNOWN_MEDIA_EPOCH && mediaEpoch !== expectedMediaEpoch))
      throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  };
  return {
    owner,
    assertCurrent,
    bindDispatchTime(check: () => void) {
      if (checkDispatchTime) throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
      checkDispatchTime = check;
    },
    async dispatch(start: () => Promise<number>, asset: MediaAsset): Promise<number> {
      assertCurrent();
      if (sourceDocumentId) await readPermissionSourceDocument(tabId, pageUrl, sourceDocumentId);
      // A new Bilibili part can reuse the same URL, document, player and media
      // epoch. Hold the catalog observation across the final native tab check.
      const bound = (provider?.startsWith('bilibili:') || asset?.representation?.provider === 'bilibili') &&
        (asset.kind === 'video' || asset.kind === 'audio');
      const watch = bound ? watchTabCatalogContinuity(tabId) : undefined;
      try {
        if (bound) {
          if (!watch || !documentId) throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
          const latest = await readTabStateForDockPublication(tabId, { documentId, pageUrl }, state);
          const original = state.assets.find(item => item.id === asset.id);
          const selected = latest?.assets.find(item => item.id === asset.id);
          // Enriched product tracks may have acquired a representation during
          // aggregation. Compare both raw observations before using that view.
          if (!watch.current() || !latest || latest.status !== 'ready' ||
              latest.tabId !== tabId || latest.pageUrl !== pageUrl ||
              latest.providerIdentity !== provider || (latest.mediaEpoch ?? 0) !== expectedMediaEpoch ||
              !original || original.url !== asset.url ||
              original.representation?.bvid !== selected?.representation?.bvid ||
              original.representation?.cid !== selected?.representation?.cid ||
              !selected?.downloadable || selected.pageUrl !== pageUrl || selected.url !== asset.url ||
              selected.frameId !== asset.frameId || selected.kind !== asset.kind ||
              !matchesCurrentBilibiliPart(asset, latest) || !matchesCurrentBilibiliPart(selected, latest))
            throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
        }
        const current = await assertTabOperationCurrent(tabId, epoch, pageUrl, mediaEpoch, undefined, true)
          .catch(() => undefined);
        if (current?.id !== tabId || current.status === 'loading' || (watch && !watch.current()))
          throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
        assertCurrent();
        // The original permission attempt can expire while waiting on the
        // document, catalog or tab. No await may separate this check and start.
        try {
          checkDispatchTime?.();
        } catch {
          throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
        }
        return start();
      } finally {
        watch?.release();
      }
    },
  };
}

async function startAssetDownloads(
  tabId: Parameters<typeof startAssetDownloadsWorkflowBody>[0],
  state: Parameters<typeof startAssetDownloadsWorkflowBody>[1],
  selected: Parameters<typeof startAssetDownloadsWorkflowBody>[2],
  admission?: ReturnType<typeof captureDirectDownloadAdmission>,
): ReturnType<typeof startAssetDownloadsWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    startAssetDownloadsWorkflowBody(tabId, state, selected, admission),
  );
}

async function startAssetDownloadsWorkflowBody(
  tabId: number,
  state: TabMediaState,
  selected: readonly MediaAsset[],
  admission?: ReturnType<typeof captureDirectDownloadAdmission>,
): Promise<DownloadRecord[]> {
  if (isYouTubePage(state.pageUrl) && selected.some((asset) => asset.kind !== 'image'))
    throw new Error('YouTube 完整下载尚未验证，本版仅提供来源识别。');
  admission?.assertCurrent();
  const owner = admission?.owner ?? downloadActivityOwner(state);
  const pendingKey = downloadActivityKey(owner);
  pendingDownloadStarts.set(pendingKey, (pendingDownloadStarts.get(pendingKey) ?? 0) + 1);
  let records: DownloadRecord[];
  try {
    notifyDownloadActivity(() => pushDownloadActivity(tabId, owner));
    const settings = await getSettings();
    admission?.assertCurrent();
    records = await startBatchDownloads(
      [...selected],
      state.pageTitle,
      settings,
      owner,
      {
        settleInlineReadFailure: selected.length > 1 && downloadPlatformDirectory(state.pageUrl) === 'bilibili',
        resolveInlineAsset: async (asset) => ({
          ...asset,
          url: await loadInlineImage(tabId, state.pageUrl, asset, false),
        }),
        ...(admission && { dispatch: admission.dispatch }),
      },
    );
  } finally {
    const remaining = (pendingDownloadStarts.get(pendingKey) ?? 1) - 1;
    if (remaining > 0) pendingDownloadStarts.set(pendingKey, remaining);
    else pendingDownloadStarts.delete(pendingKey);
    notifyDownloadActivity(() => pushDownloadActivity(tabId));
  }
  const cacheStartedAssetIds = await armMseCacheFallbacks(tabId, records);
  await broadcast({ type: 'DOWNLOADS_UPDATED', downloads: await getDownloadHistory() });
  const selectedById = new Map(selected.map((asset) => [asset.id, asset] as const));

  return records.map((record) => {
    if (record.state !== 'interrupted') return record;
    if (cacheStartedAssetIds.has(record.assetId)) {
      return {
        ...record,
        error: `常规下载失败，已切换到网页缓存捕获；回到视频页从头播放${record.error ? `（${record.error}）` : ''}`,
      };
    }
    const asset = selectedById.get(record.assetId);
    if ((asset?.kind === 'video' || asset?.kind === 'audio') && asset.frameId !== 0) {
      return {
        ...record,
        error: `常规下载失败；媒体位于嵌套播放器，请在视频原始页面打开后使用缓存下载${record.error ? `（${record.error}）` : ''}`,
      };
    }
    return record;
  });
}

function originPermissionPattern(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return undefined;
  }
}

class StaleTabOperationError extends Error {
  constructor(message = '页面正在自动更新，请稍后再试') {
    super(message);
    this.name = 'StaleTabOperationError';
  }
}

const WORKER_GENERATION_BASE = safeWorkerGenerationBase();
let workerGenerationOffset = 0;

function allocateWorkerGeneration(current: number): number {
  workerGenerationOffset += 1;
  return nextWorkerGeneration(WORKER_GENERATION_BASE, current, workerGenerationOffset);
}

const tabNavigationEpochs = new Map<number, number>();
const tabCompletionAdmissions = new Map<number, { issued: number; admitted: number; pending: number }>();
const tabMediaEpochs = new Map<number, number>();
const tabRouteGenerations = new Map<number, RouteGenerationMarker>();
const tabsNavigating = new Set<number>();
const tabNavigationGateTimers = new Map<number, ReturnType<typeof setTimeout>>();
const tabNavigationGates = new Map<number, symbol>();
const tabFrameDocuments = new Map<number, Map<number, string>>();
const retiredTabDocuments = new Map<number, Set<string>>();
type CacheRestartFlight = {
  epoch: number;
  completionCurrent?: () => boolean;
  blockedGate?: symbol;
  result: Promise<{ documentId: string; pageUrl: string } | undefined>;
};
const cacheRestartInFlight = new Map<number, CacheRestartFlight>();
const cacheResetInFlight = new Set<number>();
const cacheRestartWorkerId = crypto.randomUUID();
const cacheRestartStore = createCacheRestartIntentStore(budgetedSessionStorage);
// Live proof of the one reload issued by this worker. Lost on worker stop =>
// explicit retry, not adoption of an arbitrary new same-URL document.
const cacheReloadHandoffs = new Map<
  number,
  {
    requestId: string;
    pageUrl: string;
    expiresAt: number;
    loadingCount: number;
    invalid: boolean;
  }
>();
// Route epochs intentionally coalesce closely-spaced tabs/Agent events. A
// destructive control action also needs to notice *every* native loading/URL
// event, including a second same-URL document inside that coalescing window.
// One identity per tab with live control calls; released on settlement,
// navigation or removal. Failed lookups must not retain arbitrary tab IDs.
const cacheControlNavigationTokens = new Map<number, { token: symbol; users: number }>();
const cacheRestartScopeOwner = {};
let cacheRestartScopeEpoch = {};
let cacheControlOperations = 0;
const UNKNOWN_MEDIA_EPOCH = -1;
const PENDING_NETWORK_ASSET_TTL_MS = 15_000;
const MAX_PENDING_NETWORK_ASSETS_PER_TAB = 64;
const PENDING_AGENT_PAGE_CHANGE_TTL_MS = 3_000;
const NAVIGATION_GATE_RECHECK_MS = 500;
const NAVIGATION_GATE_MAX_AGE_MS = 8_000;

interface PendingAgentPageChange {
  event: Extract<AgentEvent, { type: 'AGENT_PAGE_CHANGED' }>;
  documentId?: string;
  documentLifecycle?: AgentDocumentLifecycle;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
  claimed?: true;
}

const pendingAgentPageChanges = new Map<number, PendingAgentPageChange>();

function readCacheRestartWorkerScope() {
  return {
    owner: cacheRestartScopeOwner,
    epoch: cacheRestartScopeEpoch,
    settled: cacheControlOperations === 0 && cacheReloadHandoffs.size === 0,
  };
}

function cacheControlNavigationToken(tabId: number): symbol {
  let entry = cacheControlNavigationTokens.get(tabId);
  if (!entry) {
    entry = { token: Symbol('cache-control-navigation'), users: 0 };
    cacheControlNavigationTokens.set(tabId, entry);
  }
  entry.users++;
  cacheControlOperations++;
  cacheRestartScopeEpoch = {};
  return entry.token;
}

function releaseCacheControlNavigationToken(tabId: number, token: symbol): void {
  // Native navigation can already have invalidated the token. Its operation
  // still keeps the Worker window busy until this caller's finally runs.
  cacheControlOperations--;
  const entry = cacheControlNavigationTokens.get(tabId);
  if (entry?.token !== token) return;
  entry.users--;
  if (entry.users === 0) cacheControlNavigationTokens.delete(tabId);
}

function assertCacheControlNavigationToken(tabId: number, token: symbol): void {
  if (cacheControlNavigationTokens.get(tabId)?.token !== token) throw new StaleTabOperationError();
}

async function readCacheRestartIntent(tabId: number): Promise<CacheRestartIntent | undefined> {
  return cacheRestartStore.read(tabId);
}

async function readCacheRestartDocument(
  tabId: number,
): Promise<{ documentId: string; pageUrl: string }> {
  const [result] = await chrome.scripting.executeScript<[], string>({
    target: { tabId, frameIds: [0] },
    world: 'ISOLATED',
    func: () => location.href,
  });
  if (!result?.documentId || typeof result.result !== 'string') throw new StaleTabOperationError();
  return { documentId: result.documentId, pageUrl: result.result };
}

async function prepareCacheRestartDocument(
  tabId: number,
  documentId: string,
  pageUrl: string,
  assertCurrent?: () => void,
): Promise<void> {
  const results = await scanDocumentMediaAgents(
    tabId, { documentIds: [documentId] }, pageUrl, undefined, undefined, undefined, assertCurrent,
  );
  assertCurrent?.();
  const result = results.find((item) => item.documentId === documentId && item.frameId === 0);
  if (
    !result ||
    (result.result as AgentSnapshot | undefined)?.pageUrl !== pageUrl ||
    !registerInjectedFrameDocument(tabId, 0, documentId, pageUrl)
  )
    throw new StaleTabOperationError();
}

async function sendCacheDocumentRequest(
  tabId: number,
  documentId: string,
  request: AgentRequest,
): Promise<unknown> {
  // Do not retry an ambiguous control delivery or fall back to frameId.
  return chrome.tabs.sendMessage(tabId, request, { documentId });
}

async function showCacheRestartRetry(
  tabId: number,
  assertOwner: () => void,
  expected?: CacheRestartIntent,
): Promise<void> {
  const assertCurrent = () => {
    assertOwner();
    if (tabsNavigating.has(tabId)) throw new StaleTabOperationError();
  };
  assertCurrent();
  const document = await readCacheRestartDocument(tabId);
  assertCurrent();
  if (expected && document.pageUrl !== expected.pageUrl) return;
  await prepareCacheRestartDocument(tabId, document.documentId, document.pageUrl, assertCurrent);
  await cacheRestartStore.dispatchRetryNotice(tabId, expected, () => {
    assertCurrent();
    return sendCacheDocumentRequest(tabId, document.documentId, {
      type: 'AGENT_CACHE_RESTART_NOTICE',
      pageUrl: document.pageUrl,
      message: CACHE_RESTART_RETRY_MESSAGE,
    });
  }, document.pageUrl);
}

function observeCacheReloadNavigation(
  tabId: number,
  changeInfo: { status?: string; url?: string },
  pageUrl?: string,
): void {
  const handoff = cacheReloadHandoffs.get(tabId);
  if (!handoff) return;
  if (handoff.expiresAt <= Date.now()) {
    cacheReloadHandoffs.delete(tabId);
    return;
  }
  if (changeInfo.status === 'loading') handoff.loadingCount++;
  if ((changeInfo.url ?? pageUrl) !== handoff.pageUrl || handoff.loadingCount > 1)
    handoff.invalid = true;
  // The first loading event invalidates the pre-reload document token; later
  // complete/AUTO_ACTIVATE observers must not manufacture a second handoff.
}

async function resetCacheAndReload(
  tabId: number,
  frameId = 0,
  expectedPageUrl?: string,
  expectedEpoch = navigationEpoch(tabId),
  expectedNavigationToken?: symbol,
  expectedDocumentId?: string,
  assertFallbackCurrent?: () => void,
): Promise<void> {
  if (cacheResetInFlight.has(tabId)) throw new Error('正在刷新并重新捕获，请稍后再试。');
  cacheResetInFlight.add(tabId);
  const navigationToken = cacheControlNavigationToken(tabId);
  let ownedIntent: CacheRestartIntent | undefined;
  try {
    if (frameId !== 0) throw new Error('媒体位于嵌套播放器，请在视频原始页面打开后使用缓存下载');
    if (expectedNavigationToken !== undefined && expectedNavigationToken !== navigationToken) {
      throw new StaleTabOperationError();
    }
    const tab = await chrome.tabs.get(tabId);
    assertCacheControlNavigationToken(tabId, navigationToken);
    if (!tab.url || !canInject(tab.url)) throw new Error('当前页面无法刷新并重新捕获');
    if (
      navigationEpoch(tabId) !== expectedEpoch ||
      tabsNavigating.has(tabId) ||
      (expectedPageUrl !== undefined && tab.url !== expectedPageUrl)
    ) {
      throw new StaleTabOperationError();
    }
    // Validate the document that issued the click before reading/removing any
    // current retry intent. Same-URL reloads cannot be distinguished by URL.
    const sourceDocument = await readCacheRestartDocument(tabId);
    await assertTabOperationCurrent(tabId, expectedEpoch, tab.url);
    assertCacheControlNavigationToken(tabId, navigationToken);
    if (
      sourceDocument.pageUrl !== tab.url ||
      (expectedDocumentId !== undefined && sourceDocument.documentId !== expectedDocumentId)
    )
      throw new StaleTabOperationError();
    const existing = await readCacheRestartIntent(tabId);
    // Preserve the request's original document across both storage waits. A
    // fresh tab lookup alone would silently adopt the user's newer page.
    await assertTabOperationCurrent(tabId, expectedEpoch, tab.url);
    assertCacheControlNavigationToken(tabId, navigationToken);
    assertFallbackCurrent?.();
    if (
      existing?.pageUrl === tab.url &&
      existing.workerId === cacheRestartWorkerId &&
      existing.phase !== 'retry-required' &&
      existing.attempts >= existing.maxAttempts
    ) {
      await cacheRestartStore.replace(existing);
      throw new Error('刷新后仍无法启动缓存功能，请重新打开视频页面后重试。');
    }
    const now = Date.now();
    const intent: CacheRestartIntent = {
      schemaVersion: 2,
      requestId: crypto.randomUUID(),
      workerId: cacheRestartWorkerId,
      sourceDocumentId: sourceDocument.documentId,
      phase: 'prepared',
      tabId,
      frameId,
      pageUrl: tab.url,
      pageTitle: tab.title || '当前页面',
      createdAt: now,
      expiresAt: now + CACHE_RESTART_TTL_MS,
      attempts: 1,
      maxAttempts: 1,
    };
    ownedIntent = intent;
    await cacheRestartStore.put(intent);
    const reloading: CacheRestartIntent = { ...intent, phase: 'reloading' };
    if (!(await cacheRestartStore.replace(intent, reloading))) {
      const currentTime = Date.now();
      if (!(intent.createdAt <= currentTime && intent.expiresAt > currentTime))
        throw new Error(CACHE_RESTART_RETRY_MESSAGE);
      throw new StaleTabOperationError();
    }
    ownedIntent = reloading;
    await assertTabOperationCurrent(tabId, expectedEpoch, tab.url);
    assertCacheControlNavigationToken(tabId, navigationToken);
    const currentTime = Date.now();
    if (!(intent.createdAt <= currentTime && intent.expiresAt > currentTime))
      throw new Error(CACHE_RESTART_RETRY_MESSAGE);
    assertFallbackCurrent?.();
    cacheReloadHandoffs.set(tabId, {
      requestId: intent.requestId,
      pageUrl: intent.pageUrl,
      expiresAt: intent.expiresAt,
      loadingCount: 0,
      invalid: false,
    });
    await chrome.tabs.reload(tabId);
  } catch (error) {
    if (ownedIntent) {
      if (cacheReloadHandoffs.get(tabId)?.requestId === ownedIntent.requestId)
        cacheReloadHandoffs.delete(tabId);
      const retry: CacheRestartIntent = { ...ownedIntent, phase: 'retry-required' };
      const markedForRetry = await cacheRestartStore.replace(ownedIntent, retry).catch(() => false);
      if (markedForRetry && error instanceof Error && error.message === CACHE_RESTART_RETRY_MESSAGE)
        await showCacheRestartRetry(
          tabId,
          () => assertCacheControlNavigationToken(tabId, navigationToken),
          retry,
        ).catch(() => undefined);
    }
    throw error;
  } finally {
    cacheResetInFlight.delete(tabId);
    releaseCacheControlNavigationToken(tabId, navigationToken);
  }
}

async function resumeCacheRestart(
  tabId: number,
  currentUrl?: string,
  senderDocumentId?: string,
  ownsCompletion?: () => boolean,
  releasedGate?: symbol,
): Promise<boolean> {
  const epoch = navigationEpoch(tabId);
  let flight = cacheRestartInFlight.get(tabId);
  if (!flight) {
    const navigationToken = cacheControlNavigationToken(tabId);
    const pending: CacheRestartFlight = {
      epoch,
      result: Promise.resolve()
        .then(() => resumeCacheRestartOnce(tabId, pending, navigationToken, currentUrl, senderDocumentId))
        .finally(() => {
          if (cacheRestartInFlight.get(tabId) === pending) cacheRestartInFlight.delete(tabId);
        }),
    };
    cacheRestartInFlight.set(tabId, pending);
    flight = pending;
  }
  if (flight.epoch === epoch && ownsCompletion?.()) flight.completionCurrent = ownsCompletion;
  const target = await flight.result;
  if (!target && releasedGate !== undefined && flight.blockedGate === releasedGate &&
      tabNavigationGates.get(tabId) === releasedGate && !tabsNavigating.has(tabId) &&
      navigationEpoch(tabId) === epoch && ownsCompletion?.()) {
    // The shared attempt returned at the gate before preparing or dispatching.
    return resumeCacheRestart(tabId, currentUrl, senderDocumentId, ownsCompletion);
  }
  return target !== undefined &&
    (currentUrl === undefined || currentUrl === target.pageUrl) &&
    (senderDocumentId === undefined || senderDocumentId === target.documentId);
}

async function resumeCacheRestartOnce(
  tabId: number,
  flight: CacheRestartFlight,
  navigationToken: symbol,
  currentUrl?: string,
  senderDocumentId?: string,
): CacheRestartFlight['result'] {
  let expectedEpoch = flight.epoch;
  const tabIsCompleted = (tab: chrome.tabs.Tab | undefined) =>
    tab?.id === tabId && tab.status === 'complete' && tab.pendingUrl === undefined;
  // A concurrent native completion can satisfy a stale AUTO_ACTIVATE sender
  // only inside this attempt's existing navigation and handoff ownership.
  const completionOwnsTab = (tab: chrome.tabs.Tab | undefined) =>
    flight.completionCurrent?.() === true && tabIsCompleted(tab);
  const notifyRetry = (expected?: CacheRestartIntent) =>
    showCacheRestartRetry(
      tabId,
      () => {
        assertCacheControlNavigationToken(tabId, navigationToken);
        if (cacheResetInFlight.has(tabId)) throw new StaleTabOperationError();
      },
      expected,
    ).catch(() => undefined);
  try {
    if (navigationEpoch(tabId) !== expectedEpoch ||
        cacheControlNavigationTokens.get(tabId)?.token !== navigationToken) return;
    const intent = await readCacheRestartIntent(tabId);
    if (!intent) {
      if (await cacheRestartStore.needsRetry(tabId)) await notifyRetry();
      return;
    }
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const pageUrl = tab?.url;
    if (
      navigationEpoch(tabId) !== expectedEpoch ||
      cacheControlNavigationTokens.get(tabId)?.token !== navigationToken
    ) {
      return;
    }
    if (tabsNavigating.has(tabId)) {
      const gate = tabNavigationGates.get(tabId);
      if (gate !== undefined) flight.blockedGate = gate;
      return;
    }
    if (tab && !tabIsCompleted(tab)) return;
    const senderUrlCurrent = currentUrl === undefined || currentUrl === pageUrl;
    if (!senderUrlCurrent && !completionOwnsTab(tab)) return;
    if (!pageUrl || pageUrl !== intent.pageUrl || !canInject(pageUrl)) {
      await cacheRestartStore.replace(intent);
      return;
    }
    const handoff = cacheReloadHandoffs.get(tabId);
    if (
      intent.phase !== 'reloading' ||
      intent.workerId !== cacheRestartWorkerId ||
      handoff?.requestId !== intent.requestId ||
      handoff.invalid
    ) {
      await notifyRetry(intent);
      return;
    }
    // complete/AUTO_ACTIVATE can precede the actual reload. Do not start on
    // the source document or claim a handoff before the native loading event.
    if (handoff.loadingCount !== 1) return;
    const targetDocument = await readCacheRestartDocument(tabId);
    const confirmedTab = await assertTabOperationCurrent(tabId, expectedEpoch, intent.pageUrl);
    assertCacheControlNavigationToken(tabId, navigationToken);
    if (
      !tabIsCompleted(confirmedTab) ||
      handoff.invalid ||
      cacheReloadHandoffs.get(tabId) !== handoff ||
      targetDocument.documentId === intent.sourceDocumentId ||
      targetDocument.pageUrl !== intent.pageUrl
    )
      return;
    const requiresCompletion = !senderUrlCurrent ||
      (senderDocumentId !== undefined && targetDocument.documentId !== senderDocumentId);
    if (requiresCompletion && !completionOwnsTab(confirmedTab)) return;
    const ownsPreparation = () =>
      cacheReloadHandoffs.get(tabId) === handoff && !handoff.invalid &&
      !tabsNavigating.has(tabId) &&
      (!requiresCompletion || flight.completionCurrent?.() === true);
    const expired = () => {
      const now = Date.now();
      return !(intent.createdAt <= now && intent.expiresAt > now);
    };
    const retryExpired = async () => {
      const retry: CacheRestartIntent = { ...intent, phase: 'retry-required' };
      if (await cacheRestartStore.replace(intent, retry)) await notifyRetry(retry);
    };
    // Installing the first Agent legitimately admits this exact document and
    // can advance a provisional route epoch. Settle that before issuing any
    // capture command; never adopt a native navigation during preparation.
    try {
      await prepareCacheRestartDocument(tabId, targetDocument.documentId, intent.pageUrl, () => {
        assertCacheControlNavigationToken(tabId, navigationToken);
        if (!ownsPreparation()) throw new StaleTabOperationError();
        if (expired()) throw new Error(CACHE_RESTART_RETRY_MESSAGE);
      });
    } catch (error) {
      assertCacheControlNavigationToken(tabId, navigationToken);
      if (!ownsPreparation()) return;
      if (!expired()) throw error;
      await retryExpired();
      return;
    }
    assertCacheControlNavigationToken(tabId, navigationToken);
    if (!ownsPreparation()) return;
    expectedEpoch = navigationEpoch(tabId);
    const preparedTab = await assertTabOperationCurrent(tabId, expectedEpoch, intent.pageUrl);
    if (!tabIsCompleted(preparedTab) || (requiresCompletion && !completionOwnsTab(preparedTab))) return;
    const starting: CacheRestartIntent = {
      ...intent,
      phase: 'starting',
      targetDocumentId: targetDocument.documentId,
    };
    if (!(await cacheRestartStore.replace(intent, starting))) {
      if (expired()) await retryExpired();
      return;
    }
    try {
      const dispatchTab = await assertTabOperationCurrent(tabId, expectedEpoch, intent.pageUrl, undefined, undefined, 'complete');
      assertCacheControlNavigationToken(tabId, navigationToken);
      if (requiresCompletion && !completionOwnsTab(dispatchTab)) throw new StaleTabOperationError();
      const currentTime = Date.now();
      if (!(intent.createdAt <= currentTime && intent.expiresAt > currentTime))
        throw new Error(CACHE_RESTART_RETRY_MESSAGE);
      await startMseCacheCaptureForFrame(
        tabId,
        intent.frameId,
        intent.pageTitle,
        undefined,
        true,
        intent.pageUrl,
        undefined,
        targetDocument.documentId,
        intent.requestId,
        intent.createdAt,
        intent.expiresAt,
      );
      if (
        navigationEpoch(tabId) !== expectedEpoch ||
        tabsNavigating.has(tabId) ||
        cacheControlNavigationTokens.get(tabId)?.token !== navigationToken
      )
        return;
      await cacheRestartStore.replace(starting);
      if (cacheReloadHandoffs.get(tabId)?.requestId === intent.requestId)
        cacheReloadHandoffs.delete(tabId);
      return targetDocument;
    } catch {
      // Delivery may already have started capture: never replay automatically.
      const retry: CacheRestartIntent = { ...starting, phase: 'retry-required' };
      if (await cacheRestartStore.replace(starting, retry)) await notifyRetry(retry);
      if (cacheReloadHandoffs.get(tabId)?.requestId === intent.requestId)
        cacheReloadHandoffs.delete(tabId);
      return;
    }
  } finally {
    // Release only the consumed handoff; do not remove a newer reset's proof.
    const handoff = cacheReloadHandoffs.get(tabId);
    if (handoff && handoff.expiresAt <= Date.now()) cacheReloadHandoffs.delete(tabId);
    releaseCacheControlNavigationToken(tabId, navigationToken);
  }
}

function navigationEpoch(tabId: number): number {
  return tabNavigationEpochs.get(tabId) ?? WORKER_GENERATION_BASE;
}

function currentMediaEpoch(tabId: number): number {
  // -1 means the freshly awakened MV3 worker has not hydrated this tab yet.
  // The completed observation is quarantined until persisted/Agent state gives
  // it a generation instead of being incorrectly stamped as epoch zero.
  return tabMediaEpochs.get(tabId) ?? UNKNOWN_MEDIA_EPOCH;
}

function sameHttpOrigin(left: string, right: string): boolean {
  try {
    const leftUrl = new URL(left);
    const rightUrl = new URL(right);
    return (
      (leftUrl.protocol === 'http:' || leftUrl.protocol === 'https:') &&
      leftUrl.origin === rightUrl.origin
    );
  } catch {
    return false;
  }
}

function clearPendingAgentPageChange(tabId: number): void {
  const pending = pendingAgentPageChanges.get(tabId);
  if (pending?.timer) backgroundWorkflowActivity.clearTimeout(pending.timer);
  pendingAgentPageChanges.delete(tabId);
}

function schedulePendingAgentPageChangeCheck(tabId: number, delayMs = 80): void {
  const pending = pendingAgentPageChanges.get(tabId);
  if (!pending || pending.timer || pending.claimed) return;
  pending.timer = backgroundWorkflowActivity.setTimeout(() => {
    const latest = pendingAgentPageChanges.get(tabId);
    if (latest !== pending) return;
    delete pending.timer;
    void consumePendingAgentPageChange(tabId).catch(() => undefined);
  }, delayMs);
}

function queuePendingAgentPageChange(
  tabId: number,
  event: Extract<AgentEvent, { type: 'AGENT_PAGE_CHANGED' }>,
  documentId?: string,
  documentLifecycle?: AgentDocumentLifecycle,
): void {
  clearPendingAgentPageChange(tabId);
  pendingAgentPageChanges.set(tabId, {
    event: { ...event },
    ...(documentId ? { documentId } : {}),
    ...(documentLifecycle ? { documentLifecycle } : {}),
    expiresAt: Date.now() + PENDING_AGENT_PAGE_CHANGE_TTL_MS,
  });
  schedulePendingAgentPageChangeCheck(tabId);
}

async function consumePendingAgentPageChange(
  tabId: Parameters<typeof consumePendingAgentPageChangeWorkflowBody>[0],
): ReturnType<typeof consumePendingAgentPageChangeWorkflowBody> {
  return backgroundWorkflowActivity.task(() => consumePendingAgentPageChangeWorkflowBody(tabId));
}

async function consumePendingAgentPageChangeWorkflowBody(tabId: number): Promise<boolean> {
  const pending = pendingAgentPageChanges.get(tabId);
  if (!pending || pending.claimed) return false;
  if (pending.expiresAt <= Date.now()) {
    clearPendingAgentPageChange(tabId);
    return false;
  }
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  // A replacement or another consumer may have retired this entry during the native read.
  if (pendingAgentPageChanges.get(tabId) !== pending || pending.claimed) return false;
  if (pending.expiresAt <= Date.now()) {
    clearPendingAgentPageChange(tabId);
    return false;
  }
  if (
    !tab?.url ||
    !sameHttpOrigin(tab.url, pending.event.pageUrl) ||
    siteMediaRouteKey(tab.url) !== siteMediaRouteKey(pending.event.pageUrl)
  ) {
    schedulePendingAgentPageChangeCheck(tabId, 120);
    return false;
  }
  pending.claimed = true;
  if (pending.timer) {
    backgroundWorkflowActivity.clearTimeout(pending.timer);
    delete pending.timer;
  }
  try {
    return (
      (await handleAgentPageChanged(
        tabId,
        0,
        pending.event,
        pending.documentId,
        pending.documentLifecycle,
        pending,
      )) === true
    );
  } finally {
    delete pending.claimed;
    if (pendingAgentPageChanges.get(tabId) === pending) {
      if (pending.expiresAt <= Date.now()) clearPendingAgentPageChange(tabId);
      else schedulePendingAgentPageChangeCheck(tabId, 120);
    }
  }
}

function clearTabNavigationGate(tabId: number): void {
  tabsNavigating.delete(tabId);
  const timer = tabNavigationGateTimers.get(tabId);
  if (timer) backgroundWorkflowActivity.clearTimeout(timer);
  tabNavigationGateTimers.delete(tabId);
}

function scheduleNavigationGateRecovery(tabId: number, openedAt: number): void {
  const previousTimer = tabNavigationGateTimers.get(tabId);
  if (previousTimer) backgroundWorkflowActivity.clearTimeout(previousTimer);
  const gate = tabNavigationGates.get(tabId);
  const ownsGate = () => tabsNavigating.has(tabId) && tabNavigationGates.get(tabId) === gate;
  const timer = backgroundWorkflowActivity.setTimeout(() => {
    if (tabNavigationGateTimers.get(tabId) !== timer || !ownsGate()) return;
    tabNavigationGateTimers.delete(tabId);
    void backgroundWorkflowActivity.run(async () => {
      if (!ownsGate()) return;
      if (await consumePendingAgentPageChange(tabId)) return;
      if (!ownsGate()) return;
      const route = tabRouteGenerations.get(tabId);
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!ownsGate()) return;
      if (
        tab?.id === tabId && tab.url && tab.pendingUrl === undefined &&
        tab.status === 'complete' && tabRouteGenerations.get(tabId) === route &&
        (!route || route.pageUrl === tab.url)
      ) {
        // A same-document transition may miss its complete event. Confirm the
        // current tab before reopening otherwise blocked work.
        clearTabNavigationGate(tabId);
        if (canInject(tab.url)) {
          const loading = tab.active === false ? sameAddressLoadingDocuments.get(tabId) : undefined;
          if (loading?.pageUrl === tab.url && loading.documentId === route?.documentId &&
              loading.epoch === navigationEpoch(tabId) && !captureReloadTabs.has(tabId)) {
            const epoch = loading.epoch;
            const admission = tabCompletionAdmissions.get(tabId) ?? { issued: 0, admitted: 0, pending: 0 };
            tabCompletionAdmissions.set(tabId, admission);
            const admitted = admission.admitted;
            admission.pending++;
            // A native completion can take over after its own preflight. Keep
            // this fallback on the shared admission without advancing its order.
            const ownsCompletion = () => navigationEpoch(tabId) === epoch &&
              tabNavigationGates.get(tabId) === gate && !tabsNavigating.has(tabId) &&
              tabCompletionAdmissions.get(tabId) === admission && admission.admitted === admitted;
            try {
              await scanCompletedBilibiliTab(tabId, tab.url, ownsCompletion, tab).catch(() => undefined);
            } finally {
              admission.pending--;
              if (admission.pending === 0 && tabCompletionAdmissions.get(tabId) === admission)
                tabCompletionAdmissions.delete(tabId);
            }
            return;
          }
          await ensureMediaAgent(tabId, 0).catch(() => undefined);
          if (tabNavigationGates.get(tabId) === gate && !tabsNavigating.has(tabId))
            await scanTab(tabId).catch(() => undefined);
        }
        return;
      }
      // Stop polling at the original limit. A later native completion or
      // matching Agent can still reopen this gate.
      if (Date.now() - openedAt < NAVIGATION_GATE_MAX_AGE_MS)
        scheduleNavigationGateRecovery(tabId, openedAt);
    });
  }, NAVIGATION_GATE_RECHECK_MS);
  tabNavigationGateTimers.set(tabId, timer);
}

function markTabNavigating(tabId: number): void {
  invalidateAgentStateCommit(tabId);
  tabNavigationGates.set(tabId, Symbol());
  tabsNavigating.add(tabId);
  scheduleNavigationGateRecovery(tabId, Date.now());
}

const pendingMaintenance = createPendingMaintenance(
  () => sweepExpiredPendingNetworkAssets(),
  () => runtimePerformance.count('pending.failure'),
);

const closedTabMaintenance = createPendingMaintenance(
  () =>
    sweepClosedTabState({
      keys: () => budgetedSessionStorage.getKeys(),
      liveTabIds: queryCleanupTabIds,
      serialize: serializeTabStateMutation,
      clear: clearTabState,
    }),
  () => runtimePerformance.count('tab.cleanupFailure'),
);

const cacheSessionCleanup = createCacheSessionCleanup({
  storage: () => chrome.storage.local,
  tabs: queryCleanupTabIds,
  remove: removeAbandonedCacheSession,
});
let cacheCleanupRetries = 0;
const cacheSessionMaintenance = createPendingMaintenance(
  async () => {
    if (await cacheSessionCleanup.sweep()) retryCacheSessionCleanup();
  },
  () => {
    runtimePerformance.count('cache.sweepFailure');
    retryCacheSessionCleanup();
  },
  2_500,
);
function retryCacheSessionCleanup(): void {
  if (cacheCleanupRetries <= 0) return;
  cacheCleanupRetries--;
  cacheSessionMaintenance.schedule();
}
function requestCacheSessionCleanup(): void {
  cacheCleanupRetries = 5;
  void cacheSessionMaintenance.run();
}

function quarantineNetworkAsset(
  tabId: number,
  asset: MediaAsset,
  context: NetworkRequestContext,
): Promise<void> {
  const now = Date.now();
  // Same ordering as onRemoved cleanup: a late probe cannot recreate state
  // after cleanup. If removal happens during the append, cleanup follows it.
  // The append adapter reserves its bounded budget before retaining a snapshot
  // or waiting on this tab queue; do not add an unaccounted outer clone.
  return appendPendingNetworkAsset(
    tabId,
    { asset: { ...asset }, context: { ...context }, expiresAt: now + PENDING_NETWORK_ASSET_TTL_MS },
    MAX_PENDING_NETWORK_ASSETS_PER_TAB,
    now,
    (append) =>
      serializeTabStateMutation(tabId, async () => {
        const tab = await chrome.tabs.get(tabId).catch(() => undefined);
        if (!tab) return;
        await append();
        pendingMaintenance.schedule();
      }),
  ).catch((error: unknown) => {
    runtimePerformance.count('pending.failure');
    throw error;
  });
}

async function drainPendingNetworkAssets(tabId: number, state: TabMediaState): Promise<void> {
  const now = Date.now();
  const pending = await peekPendingNetworkAssets(tabId, now);
  const handled: PersistedPendingNetworkAsset[] = [];
  const authoritativeAssetIds = new Set(
    state.assets
      .filter((asset) => asset.detectedBy.some((source) => source !== 'network'))
      .flatMap(authoritativeNetworkAssetKeys),
  );
  for (const candidate of pending) {
    if (candidate.expiresAt <= Date.now()) continue;
    const currentDocumentId = tabFrameDocuments.get(tabId)?.get(candidate.context.frameId);
    if (
      candidate.context.documentId &&
      currentDocumentId &&
      candidate.context.documentId !== currentDocumentId
    ) {
      handled.push(candidate);
      continue;
    }
    const enriched =
      candidate.asset.kind === 'video' || candidate.asset.kind === 'audio'
        ? enrichBilibiliNetworkAsset(
            candidate.asset as MediaAsset & { kind: 'video' | 'audio' },
            state.assets,
            state.pageUrl,
            state.providerIdentity,
          )
        : undefined;
    // mediaEpoch/old Referer identify when the request happened, not what it
    // belongs to. After document/TTL eviction, ownership must be independently
    // proven by the current route, exact authoritative asset, or exact BVID/CID
    // plus DASH resource family.
    if (
      !enriched &&
      !canAdoptQuarantinedNetworkAsset(candidate.asset, state.pageUrl, authoritativeAssetIds)
    ) {
      continue;
    }
    const reboundContext: NetworkRequestContext = {
      frameId: candidate.context.frameId,
      mediaEpoch: state.mediaEpoch ?? 0,
      routeKey: siteMediaRouteKey(state.pageUrl),
      ...(currentDocumentId ? { documentId: currentDocumentId } : {}),
    };
    try {
      // Replaying must never create a fresh quarantine entry with a new TTL.
      // A route/epoch race is retryable, not a successful merge acknowledgement.
      if (
        await tryMergeNetworkAsset(
          tabId,
          enriched ?? candidate.asset,
          reboundContext,
          false,
          candidate.expiresAt,
        )
      ) {
        handled.push(candidate);
      } else {
        runtimePerformance.count('pending.retry');
      }
    } catch {
      runtimePerformance.count('pending.failure');
      // Keep the original entry and expiry so a service-worker restart or a
      // transient state race retries it without extending its lifetime.
    }
  }
  await acknowledgePendingNetworkAssets(tabId, handled, Date.now());
}

function bumpNavigationEpoch(tabId: number, retireDocuments = true): number {
  invalidateAgentStateCommit(tabId);
  clearMediaSettlementRetry(tabId);
  clearMainWorldAssets(tabId);
  // Persisted quarantine intentionally survives same-document route edges and
  // worker restarts. TTL/document evidence and ownership proof gate adoption.
  const next = allocateWorkerGeneration(navigationEpoch(tabId));
  tabNavigationEpochs.set(tabId, next);
  if (retireDocuments) {
    tabMediaEpochs.delete(tabId);
    const documents = tabFrameDocuments.get(tabId);
    if (documents) {
      for (const documentId of documents.values()) retireTabDocument(tabId, documentId);
    }
    tabFrameDocuments.delete(tabId);
  }
  return next;
}

function ensureRouteGeneration(
  tabId: number,
  pageUrl: string,
  documentId?: string,
): RouteGenerationMarker {
  const current = tabRouteGenerations.get(tabId);
  if (current) return current;
  const seeded = seedRouteGeneration(pageUrl, navigationEpoch(tabId), documentId);
  tabRouteGenerations.set(tabId, seeded);
  return seeded;
}

function carryEquivalentDockDiscovery(
  tabId: number,
  previous: RouteGenerationMarker | undefined,
  confirmed: RouteGenerationMarker,
): void {
  const read = mediaDockManifestReads.get(tabId);
  const proof = read?.discovery;
  // Only the owning pending Dock can follow an equivalent native binding.
  // Leave the ordinary marker replacement visible to all other consumers.
  if (proof && proof.route === previous) proof.route = confirmed;
  const draft = read?.pendingDraft;
  if (draft && draft.route === previous) draft.route = confirmed;
  carryCompletedHistoryManifestRoute(tabId, previous, confirmed);
}

function carryCompletedHistoryManifestRoute(
  tabId: number,
  previous: RouteGenerationMarker | undefined,
  confirmed: RouteGenerationMarker,
  confirmedAt?: number,
): void {
  const pending = observedManifestCompletions.get(tabId);
  const completed = pending?.completedResult;
  if (!pending || !completed || !previous || completed.route !== previous ||
      !historyManifestCompletionCurrent(tabId, pending)) return;

  if (confirmedAt !== undefined) {
    // This path only carries the catalog proof across an exact native commit.
    // A different route or any other pairing transition breaks continuity.
    const { awaitingAgentUntil, ...route } = previous;
    if (!previous.awaitingAgent || awaitingAgentUntil === undefined || awaitingAgentUntil >= confirmedAt ||
        Object.hasOwn(previous, 'provisionalDocumentId') || Object.hasOwn(previous, 'awaitingTabsUntil') ||
        Object.hasOwn(previous, 'awaitingTrailingTabsUntil') ||
        !sameSessionSnapshot({ ...route, awaitingAgent: false }, confirmed)) return;
    runtimePerformance.count('agent.historyManifestCompletedResultAgentPairingRetired');
  }

  // Keep the historic marker on the original scan coverage.
  completed.route = confirmed;
}

function bindCurrentRouteGenerationCommit(
  tabId: number,
  pageUrl: string,
  epoch: number,
  documentId?: string,
  confirmedAt?: number,
): boolean {
  const previous = tabRouteGenerations.get(tabId);
  const marker = bindRouteGenerationCommit(
    previous,
    pageUrl,
    epoch,
    documentId,
    confirmedAt,
  );
  if (!marker) return false;
  if (sameSessionSnapshot(previous, marker)) {
    carryEquivalentDockDiscovery(tabId, previous, marker);
  } else {
    invalidateAgentStateCommit(tabId);
    if (confirmedAt !== undefined && documentId && documentId === previous?.documentId)
      carryCompletedHistoryManifestRoute(tabId, previous, marker, confirmedAt);
  }
  tabRouteGenerations.set(tabId, marker);
  return true;
}

function beginRouteGeneration(
  tabId: number,
  pageUrl: string,
  source: RouteGenerationSource,
  options: { documentNavigation?: boolean; urlChanged?: boolean; documentId?: string } = {},
): {
  epoch: number;
  advanced: boolean;
  sameMediaRoute: boolean;
  pairedSpaTransition: boolean;
} {
  invalidateAgentStateCommit(tabId);
  const previous = tabRouteGenerations.get(tabId);
  const claim = claimRouteGeneration(
    previous,
    {
      pageUrl,
      source,
      ...(options.documentNavigation ? { documentNavigation: true } : {}),
      ...(options.urlChanged ? { urlChanged: true } : {}),
      ...(options.documentId ? { documentId: options.documentId } : {}),
    },
    navigationEpoch(tabId),
  );
  const epoch = claim.advanced
    ? bumpNavigationEpoch(tabId, options.documentNavigation === true)
    : navigationEpoch(tabId);
  tabRouteGenerations.set(tabId, { ...claim.marker, epoch });
  if (previous && previous.pageUrl !== claim.marker.pageUrl &&
      mediaDockManifestReads.get(tabId)?.pageUrl === previous.pageUrl) {
    // An SPA can keep the same document and media generation. Its old URL
    // still loses the right to scan or publish for the new address.
    mediaDockManifestReads.delete(tabId);
  }
  return {
    epoch,
    advanced: claim.advanced,
    sameMediaRoute: claim.sameMediaRoute,
    pairedSpaTransition: claim.pairedSpaTransition,
  };
}

async function assertTabOperationCurrent(
  tabId: number,
  expectedEpoch: number,
  expectedUrl: string | null,
  expectedMediaEpoch = UNKNOWN_MEDIA_EPOCH,
  exact?: { documentId: string; confirmedAt?: number },
  requireCommittedNavigation: boolean | 'bilibili' | 'complete' = false,
): Promise<chrome.tabs.Tab> {
  if (exact) delete exact.confirmedAt;
  if (
    navigationEpoch(tabId) !== expectedEpoch ||
    tabsNavigating.has(tabId) ||
    (expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH && currentMediaEpoch(tabId) !== expectedMediaEpoch)
  ) {
    throw new StaleTabOperationError();
  }
  const currentTab = await chrome.tabs.get(tabId);
  if (
    navigationEpoch(tabId) !== expectedEpoch ||
    tabsNavigating.has(tabId) ||
    (expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
      currentMediaEpoch(tabId) !== expectedMediaEpoch) ||
    (expectedUrl !== null && currentTab.url !== expectedUrl) ||
    (requireCommittedNavigation === 'complete' &&
      (currentTab.id !== tabId || currentTab.status !== 'complete' || currentTab.pendingUrl !== undefined)) ||
    (currentTab.pendingUrl !== undefined &&
      (requireCommittedNavigation === true ||
        (requireCommittedNavigation === 'bilibili' && isBilibiliVideoPage(currentTab.url))))
  ) {
    throw new StaleTabOperationError();
  }
  if (
    exact &&
    currentTab.id === tabId &&
    currentTab.status === 'complete' &&
    currentTab.pendingUrl === undefined &&
    tabFrameDocuments.get(tabId)?.get(0) === exact.documentId &&
    !retiredTabDocuments.get(tabId)?.has(exact.documentId)
  )
    exact.confirmedAt = Date.now();
  return currentTab;
}

async function isTabRouteCommitCurrent(
  tabId: number,
  expectedEpoch: number,
  expectedPageUrl: string,
  documentId?: string,
  exact?: { confirmedAt?: number },
): Promise<boolean> {
  if (exact) delete exact.confirmedAt;
  if (navigationEpoch(tabId) !== expectedEpoch || tabsNavigating.has(tabId)) return false;
  const currentTab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (
    !currentTab?.url ||
    currentTab.pendingUrl !== undefined ||
    navigationEpoch(tabId) !== expectedEpoch ||
    tabsNavigating.has(tabId) ||
    siteMediaRouteKey(currentTab.url) !== siteMediaRouteKey(expectedPageUrl)
  ) {
    return false;
  }
  if (!documentId) return true;
  if (retiredTabDocuments.get(tabId)?.has(documentId)) return false;
  const currentDocumentId = tabFrameDocuments.get(tabId)?.get(0);
  if (
    exact &&
    currentTab.id === tabId &&
    currentTab.status === 'complete' &&
    currentDocumentId === documentId &&
    currentTab.url === expectedPageUrl
  )
    exact.confirmedAt = Date.now();
  return !currentDocumentId || currentDocumentId === documentId;
}

async function isNetworkAssetCommitCurrent(
  tabId: number,
  expectedEpoch: number,
  expectedPageUrl: string,
  context: NetworkRequestContext,
): Promise<boolean> {
  if (
    navigationEpoch(tabId) !== expectedEpoch ||
    tabsNavigating.has(tabId) ||
    currentMediaEpoch(tabId) !== context.mediaEpoch
  ) {
    return false;
  }
  const observedDocument = tabFrameDocuments.get(tabId)?.get(context.frameId);
  const frameCurrent = () =>
    tabFrameDocuments.get(tabId)?.get(context.frameId) === observedDocument &&
    (!context.documentId ||
      ((!observedDocument || observedDocument === context.documentId) &&
        !retiredTabDocuments.get(tabId)?.has(context.documentId)));
  const currentTab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (
    !currentTab?.url ||
    currentTab.pendingUrl !== undefined ||
    navigationEpoch(tabId) !== expectedEpoch ||
    tabsNavigating.has(tabId) ||
    currentMediaEpoch(tabId) !== context.mediaEpoch ||
    siteMediaRouteKey(currentTab.url) !== siteMediaRouteKey(expectedPageUrl) ||
    context.routeKey !== siteMediaRouteKey(currentTab.url)
  ) {
    return false;
  }
  if (!frameCurrent()) return false;
  const current = await getTabState(tabId);
  return Boolean(
    current &&
    frameCurrent() &&
    currentMediaEpoch(tabId) === context.mediaEpoch &&
    navigationEpoch(tabId) === expectedEpoch &&
    !tabsNavigating.has(tabId) &&
    siteMediaRouteKey(current.pageUrl) === siteMediaRouteKey(expectedPageUrl) &&
    (current.mediaEpoch ?? 0) === context.mediaEpoch,
  );
}

function retireTabDocument(tabId: number, documentId: string): void {
  invalidateAgentStateCommit(tabId);
  if (mediaDockManifestReads.get(tabId)?.documentId === documentId)
    mediaDockManifestReads.delete(tabId);
  const retired = retiredTabDocuments.get(tabId) ?? new Set<string>();
  retired.add(documentId);
  while (retired.size > 256) {
    const oldest = retired.values().next().value as string | undefined;
    if (!oldest) break;
    retired.delete(oldest);
  }
  retiredTabDocuments.set(tabId, retired);
}

function admitFrameDocument(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  documentLifecycle: AgentDocumentLifecycle | undefined,
  replacementProof?: 'active_ready' | 'current_injection',
  pageUrl?: string,
): boolean {
  const documents = tabFrameDocuments.get(tabId) ?? new Map<number, string>();
  const currentDocumentId = documents.get(frameId);
  const decision = decideAgentDocumentAdmission({
    ...(documentId ? { incomingDocumentId: documentId } : {}),
    ...(currentDocumentId ? { currentDocumentId } : {}),
    ...(retiredTabDocuments.get(tabId)
      ? { retiredDocumentIds: retiredTabDocuments.get(tabId)! }
      : {}),
    ...(documentLifecycle ? { lifecycle: documentLifecycle } : {}),
    ...(replacementProof ? { replacementProof } : {}),
  });
  if (!decision.accepted) return false;
  if (!documentId) return replacementProof === 'current_injection';
  if (currentDocumentId !== documentId || decision.restoreRetired)
    invalidateAgentStateCommit(tabId);
  if (decision.replaceCurrent && currentDocumentId) {
    if (frameId === 0 && pageUrl) {
      const finalizedProvisionalRoute = finalizeProvisionalDocumentReplacement(
        tabRouteGenerations.get(tabId),
        pageUrl,
        currentDocumentId,
        documentId,
      );
      for (const existingDocumentId of documents.values()) {
        retireTabDocument(tabId, existingDocumentId);
      }
      documents.clear();
      const epoch = finalizedProvisionalRoute
        ? navigationEpoch(tabId)
        : bumpNavigationEpoch(tabId, false);
      if (finalizedProvisionalRoute) {
        clearMediaSettlementRetry(tabId);
        clearMainWorldAssets(tabId);
        // The route epoch was already allocated by tabs/read, but an
        // executeScript pass may still be returning from the provisional old
        // document. A new active READY retires that result without counting a
        // second navigation generation; the scan started below will receive a
        // fresh scan id. A current_injection proof is itself that fresh scan
        // and must be allowed to finish (not invalidate its own id).
        if (replacementProof === 'active_ready') {
          tabScanIds.set(tabId, (tabScanIds.get(tabId) ?? 0) + 1);
          tabScanFlights.get(tabId)?.clear();
        }
      }
      tabMediaEpochs.delete(tabId);
      tabRouteGenerations.set(
        tabId,
        finalizedProvisionalRoute ??
          seedDocumentReplacementRouteGeneration(pageUrl, epoch, documentId),
      );
      clearPendingAgentPageChange(tabId);
      clearCaptureAnalysisTimer(tabId);
      clearCaptureTimeout(tabId);
      bumpCaptureObservationGeneration(tabId);
      captureReloadTabs.delete(tabId);
      void backgroundWorkflowActivity
        .run(() => mediaDockGrantBroker.clearTab(tabId))
        .catch(() => undefined);
      void backgroundWorkflowActivity
        .run(() => clearMergeDirectoryPickersForSourceTab(tabId))
        .catch(() => undefined);
      mediaDockLastPushedRevision.delete(tabId);
      retireCaptureObservationForTab(tabId);
      void backgroundWorkflowActivity
        .run(() => removeCaptureSessionsForTab(tabId))
        .catch(() => undefined);
      void backgroundWorkflowActivity
        .run(() => clearMseDownloadFallbacksForTab(tabId))
        .catch(() => undefined);
    } else {
      retireTabDocument(tabId, currentDocumentId);
    }
  }
  documents.set(frameId, documentId);
  tabFrameDocuments.set(tabId, documents);
  if (decision.restoreRetired) {
    const retired = retiredTabDocuments.get(tabId);
    retired?.delete(documentId);
    if (retired?.size === 0) retiredTabDocuments.delete(tabId);
  }
  if (replacementProof && frameId === 0 && pageUrl) {
    const marker = tabRouteGenerations.get(tabId);
    if (marker && marker.routeKey === siteMediaRouteKey(pageUrl)) {
      const confirmed = confirmProvisionalSameDocument(marker, pageUrl, documentId) ??
        { ...marker, documentId };
      if (sameSessionSnapshot(marker, confirmed))
        carryEquivalentDockDiscovery(tabId, marker, confirmed);
      tabRouteGenerations.set(tabId, confirmed);
    }
  }
  return true;
}

function rememberFrameDocument(
  tabId: number,
  frameId: number,
  documentId?: string,
  documentLifecycle?: AgentDocumentLifecycle,
): boolean {
  return admitFrameDocument(tabId, frameId, documentId, documentLifecycle);
}

function registerReadyFrameDocument(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  documentLifecycle: AgentDocumentLifecycle | undefined,
  pageUrl: string,
): boolean {
  return admitFrameDocument(tabId, frameId, documentId, documentLifecycle, 'active_ready', pageUrl);
}

function registerInjectedFrameDocument(
  tabId: number,
  frameId: number,
  documentId: string | undefined,
  pageUrl: string,
): boolean {
  return admitFrameDocument(tabId, frameId, documentId, undefined, 'current_injection', pageUrl);
}

function currentNetworkDocumentId(
  tabId: number,
  frameId: number,
  explicitDocumentId?: string,
): string {
  return (
    explicitDocumentId ??
    tabFrameDocuments.get(tabId)?.get(frameId) ??
    `tab-${tabId}:epoch-${navigationEpoch(tabId)}:frame-${frameId}`
  );
}

const tabStateMutationTails = new Map<number, Promise<void>>();
const agentStateCommitMutations = new Map<number, object>();

let agentStateCommitCoordinator: ReturnType<typeof createAgentStateCommitCoordinator> | undefined;
const agentStateCommitRuntime = createAgentStateCommitRuntime({
  runtimeId: () => chrome.runtime.id,
  getTab: async (tabId) => {
    const before = readDownloadBatchStartHistoryObservation();
    if (!before.local.known || !before.local.settled || !before.owner) return {};
    const contextBefore = readMediaRequestContextHistoryObservation();
    if (!contextBefore.local.known || !contextBefore.local.settled || !contextBefore.owner)
      return {};
    const queueBefore = backgroundWorkflowActivity.readTabStateWindow(tabId);
    if (queueBefore.kind === 'unknown' || queueBefore.kind === 'busy') return {};
    const tab = await chrome.tabs.get(tabId);
    const nativeTab = {
      ...(tab.id === undefined ? {} : { id: tab.id }),
      ...(tab.url === undefined ? {} : { url: tab.url }),
      ...(tab.pendingUrl === undefined ? {} : { pendingUrl: tab.pendingUrl }),
      ...(tab.status === undefined ? {} : { status: tab.status }),
    };
    const after = readDownloadBatchStartHistoryObservation();
    const contextAfter = readMediaRequestContextHistoryObservation();
    if (
      !after.local.known ||
      !after.local.settled ||
      after.owner !== before.owner ||
      after.local.epoch !== before.local.epoch ||
      !contextAfter.local.known ||
      !contextAfter.local.settled ||
      contextAfter.owner !== contextBefore.owner ||
      contextAfter.local.epoch !== contextBefore.local.epoch
    )
      return {};
    if (
      queueBefore.kind === 'readonly' &&
      !backgroundWorkflowActivity.isTabStateWindowCurrent(queueBefore.proof)
    )
      return {};
    return nativeTab;
  },
  readLive: (tabId) => {
    const documents = tabFrameDocuments.get(tabId);
    if (!documents || documents.size === 0 || documents.size > 128) return undefined;
    return {
      navigationEpoch: navigationEpoch(tabId),
      mediaEpoch: currentMediaEpoch(tabId),
      navigating: tabsNavigating.has(tabId),
      captureGeneration: captureObservationGenerations.get(tabId) ?? null,
      route: tabRouteGenerations.get(tabId),
      frames: [...documents]
        .map(([frameId, documentId]) => ({ frameId, documentId }))
        .sort((a, b) => a.frameId - b.frameId),
      retiredDocumentIds: [...(retiredTabDocuments.get(tabId) ?? [])],
    };
  },
  onInvalidate: (tabId) => agentStateCommitCoordinator?.invalidateTab(tabId),
});

function invalidateAgentStateCommit(tabId: number): number | undefined {
  return agentStateCommitRuntime.invalidateTab(tabId);
}

function beginAgentStateCommitMutation(tabId: number): object | undefined {
  if (invalidateAgentStateCommit(tabId) === undefined) {
    agentStateCommitMutations.delete(tabId);
    return undefined;
  }
  // Only opted-in runtime tabs allocate a slot (the runtime caps these at 64).
  const ticket = {};
  agentStateCommitMutations.set(tabId, ticket);
  return ticket;
}

function currentAgentStateCommitMutationGeneration(
  tabId: number,
  ticket: object | undefined,
): number | undefined {
  if (!ticket || agentStateCommitMutations.get(tabId) !== ticket) return undefined;
  // The actual write may already have delivered its own native onChanged.
  // Never ignore that event; capture its fresh runtime generation only after
  // the enqueue ticket proves no later mutable operation has been admitted.
  return agentStateCommitRuntime.sourceGeneration(tabId);
}

function prepareWorkerPrimaryPublication(
  owner: AgentCommitOwner,
  state: TabMediaState,
  dockPublicationId?: string,
) {
  const { tabId, documentId, pageUrl, mediaEpoch, navigationEpoch: epoch } = owner;
  const products = mediaDockProducts(state);
  const expectedContext = {
    tabId,
    pageUrl,
    mediaEpoch,
    mediaIdentity: mediaDockIdentity(state),
    snapshotRevision: mediaDockRevision(state, products),
  };
  const dockPublication =
    dockPublicationId === undefined ? undefined : mediaDockHistoryPublications.get(tabId);
  if (dockPublicationId !== undefined) {
    const settlement = assessStateSettlement(tabId, state, products);
    if (
      !dockPublication ||
      dockPublication.id !== dockPublicationId ||
      dockPublication.pageUrl !== pageUrl ||
      dockPublication.documentId !== documentId ||
      dockPublication.navigationEpoch !== epoch ||
      dockPublication.mediaEpoch !== mediaEpoch ||
      state.status !== 'ready' ||
      settlement.status !== 'complete' ||
      dockPublication.revision !==
        mediaDockPresentationRevision(expectedContext.snapshotRevision, settlement) ||
      !sameSessionSnapshot(dockPublication.state, state, { ignoreObjectKeyOrder: true })
    )
      return;
  }
  return () => {
    const context = mediaDockGrantBroker.readHistoryContextIdentity(
      expectedContext,
      dockPublication?.tokens,
    );
    const route = tabRouteGenerations.get(tabId);
    const mutation = agentStateCommitMutations.get(tabId);
    const sequence = mediaDockRequestSequences.get(tabId);
    const retry = mediaSettlementRetries.get(tabId);
    if (
      !context ||
      !route ||
      !mutation ||
      sequence === undefined ||
      !Number.isSafeInteger(sequence) ||
      sequence <= 0 ||
      (dockPublication &&
        (mediaDockHistoryPublications.get(tabId) !== dockPublication ||
          sequence !== dockPublication.sequence ||
          context !== dockPublication.grantContext)) ||
      tabFrameDocuments.get(tabId)?.get(0) !== documentId ||
      navigationEpoch(tabId) !== epoch ||
      currentMediaEpoch(tabId) !== mediaEpoch ||
      agentStateCommitRuntime.sourceGeneration(tabId) !== owner.sourceGeneration ||
      mergeDockRestoredDocuments.get(tabId) !== documentId ||
      tabsNavigating.has(tabId) ||
      pendingDownloadStarts.size !== 0 ||
      retry?.running ||
      retry?.timer !== undefined
    )
      return;
    return [
      context,
      route,
      mutation,
      sequence,
      mediaDockLastPushedRevision.get(tabId) ?? null,
      captureObservationGenerations.get(tabId) ?? null,
      downloadActivityRevisions.get(tabId) ?? null,
      retry ?? null,
      retry?.nextDelayIndex ?? null,
      ...(dockPublication ? [dockPublication] : []),
    ];
  };
}

type WorkerTabActivationWatch = { epoch: object; scopes: number };
// The optional READ/CHECK uses short leases. Ordinary tab selection should
// not wake an idle Worker just to maintain an unused activation history.
const workerTabActivationWatches = new Map<number, WorkerTabActivationWatch>();
const workerTabActivationScopes = new WeakMap<object, {
  tabId: number; watch: WorkerTabActivationWatch; epoch: object;
}>();
let workerTabActivationEvent: typeof chrome.tabs.onActivated | undefined;

function noteWorkerTabActivation({ tabId }: { tabId: number }): void {
  const watch = workerTabActivationWatches.get(tabId);
  if (watch) watch.epoch = {};
}

function isWorkerTabActivationObserved(): boolean {
  try {
    return workerTabActivationEvent !== undefined &&
      chrome.tabs.onActivated === workerTabActivationEvent &&
      workerTabActivationEvent.hasListener(noteWorkerTabActivation);
  } catch {
    return false;
  }
}

function stopUnusedWorkerTabActivationObservation(): void {
  if (workerTabActivationWatches.size || !workerTabActivationEvent) return;
  const event = workerTabActivationEvent;
  workerTabActivationEvent = undefined;
  try {
    event.removeListener(noteWorkerTabActivation);
  } catch {
    // The released observation owns no scope even if the native API throws.
  }
}

function retireWorkerTabActivationWatch(tabId: number): void {
  workerTabActivationWatches.delete(tabId);
  stopUnusedWorkerTabActivationObservation();
}

function dropWorkerTabActivationScope(tabId: number, watch: WorkerTabActivationWatch): void {
  if (workerTabActivationWatches.get(tabId) === watch && --watch.scopes === 0)
    retireWorkerTabActivationWatch(tabId);
}

function workerTabActivationScopeMatches(scope: object): boolean {
  if (!isWorkerTabActivationObserved()) return false;
  const current = workerTabActivationScopes.get(scope);
  return current !== undefined &&
    workerTabActivationWatches.get(current.tabId) === current.watch &&
    current.epoch === current.watch.epoch;
}

function captureWorkerTabActivationScope(tabId: number): object | undefined {
  if (!workerTabActivationEvent) {
    try {
      const event = chrome.tabs.onActivated;
      if (!event) return;
      workerTabActivationEvent = event;
      event.addListener(noteWorkerTabActivation);
    } catch {
      stopUnusedWorkerTabActivationObservation();
      return;
    }
  }
  if (!isWorkerTabActivationObserved()) {
    stopUnusedWorkerTabActivationObservation();
    return;
  }
  const watch = workerTabActivationWatches.get(tabId) ?? { epoch: {}, scopes: 0 };
  workerTabActivationWatches.set(tabId, watch);
  watch.scopes++;
  const epoch = watch.epoch;
  const scope = backgroundWorkflowActivity.captureTabStateScope(tabId);
  if (!scope) {
    dropWorkerTabActivationScope(tabId, watch);
    return;
  }
  workerTabActivationScopes.set(scope, { tabId, watch, epoch });
  if (!workerTabActivationScopeMatches(scope)) {
    releaseWorkerTabActivationScope(scope);
    return;
  }
  return scope;
}

function isWorkerTabActivationScopeCurrent(scope: object): boolean {
  return backgroundWorkflowActivity.isTabStateScopeCurrent(scope) &&
    workerTabActivationScopeMatches(scope);
}

function sameWorkerTabActivationScopes(previous: object, fresh: object): boolean {
  return backgroundWorkflowActivity.sameTabStateScopes(previous, fresh) &&
    workerTabActivationScopeMatches(previous) && workerTabActivationScopeMatches(fresh);
}

function retireWorkerTabActivationScope(scope: object): void {
  const current = workerTabActivationScopes.get(scope);
  if (!current) return;
  workerTabActivationScopes.delete(scope);
  dropWorkerTabActivationScope(current.tabId, current.watch);
}

function releaseWorkerTabActivationScope(scope: object): void {
  backgroundWorkflowActivity.releaseTabStateScope(scope);
  retireWorkerTabActivationScope(scope);
}

function ensureAgentStateCommitCoordinator() {
  // Legacy traffic does not allocate a Worker UUID or read persisted proof.
  return (agentStateCommitCoordinator ??= createAgentStateCommitCoordinator({
    readOwner: agentStateCommitRuntime.readOwner,
    sourceGeneration: agentStateCommitRuntime.sourceGeneration,
    readBarrier: serializeTabStateReceiptRead,
    workerDomains: createAgentWorkerPrimaryEvidence(prepareWorkerPrimaryPublication),
    probeWorkerDocument: createAgentActiveTopDocumentProbe(),
    workerReadScopes: {
      captureTabStateScope: captureWorkerTabActivationScope,
      isTabStateScopeCurrent: isWorkerTabActivationScopeCurrent,
      sameTabStateScopes: sameWorkerTabActivationScopes,
      retireTabStateScope: retireWorkerTabActivationScope,
      releaseTabStateScope: releaseWorkerTabActivationScope,
    },
    workerCaptureHistory: {
      observe: observeCaptureSessionHistory,
      current: isCaptureSessionHistoryCurrent,
      same: sameCaptureSessionHistory,
      release: releaseCaptureSessionHistory,
    },
    workerDownloadHistory: {
      observe: (owner, read, live) =>
        observeDownloadHistoryDomain(
          {
            tabId: owner.tabId,
            pageIdentity: siteMediaRouteKey(owner.pageUrl),
            mediaEpoch: owner.mediaEpoch,
            documentId: owner.documentId,
          },
          read,
          live,
          readNativeDownloadHistorySource,
        ),
      current: (handle) => isDownloadHistoryDomainCurrent(handle),
      same: (previous, fresh) => sameDownloadHistoryDomain(previous, fresh),
      release: (handle) => releaseDownloadHistoryDomain(handle),
    },
    workerEvidenceSources: [
      {
        parallelRead: true,
        observe: (_owner, read, live) => settingsOrder.observeHistoryDomain(read, live),
        current: (handle) => settingsOrder.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => settingsOrder.sameHistoryDomain(previous, fresh),
        release: (handle) => settingsOrder.releaseHistoryDomain(handle),
      },
      {
        observe: (_owner, read, live) =>
          nativePermissionHistoryOwner.observeHistoryDomain(read, live),
        current: (handle) => nativePermissionHistoryOwner.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => nativePermissionHistoryOwner.sameHistoryDomain(previous, fresh),
        release: (handle) => nativePermissionHistoryOwner.releaseHistoryDomain(handle),
      },
      {
        observe: (_owner, read, live) => mediaAccessIntentStore.observeHistoryDomain(read, live),
        current: (handle) => mediaAccessIntentStore.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => mediaAccessIntentStore.sameHistoryDomain(previous, fresh),
        release: (handle) => mediaAccessIntentStore.releaseHistoryDomain(handle),
      },
      {
        observe: (_owner, read, live) =>
          permissionMediaIntentStore.observeHistoryDomain(read, live),
        current: (handle) => permissionMediaIntentStore.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => permissionMediaIntentStore.sameHistoryDomain(previous, fresh),
        release: (handle) => permissionMediaIntentStore.releaseHistoryDomain(handle),
      },
      {
        observe: (_owner, read, live) =>
          permissionDownloadAttemptStore.observeHistoryDomain(read, live),
        current: (handle) => permissionDownloadAttemptStore.isHistoryDomainCurrent(handle),
        same: (previous, fresh) =>
          permissionDownloadAttemptStore.sameHistoryDomain(previous, fresh),
        release: (handle) => permissionDownloadAttemptStore.releaseHistoryDomain(handle),
      },
      {
        observe: (_owner, read, live) => mergeJobStore.observeHistoryDomain(read, live),
        current: (handle) => mergeJobStore.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => mergeJobStore.sameHistoryDomain(previous, fresh),
        release: (handle) => mergeJobStore.releaseHistoryDomain(handle),
      },
      {
        observe: (owner, read) => mediaDockGrantBroker.observeHistoryGrantDomain(owner.tabId, read),
        current: (handle) => mediaDockGrantBroker.isHistoryGrantObservationCurrent(handle),
        same: (previous, fresh) =>
          mediaDockGrantBroker.sameHistoryGrantObservation(previous, fresh),
        release: (handle) => mediaDockGrantBroker.releaseHistoryGrantObservation(handle),
      },
      {
        observe: (_owner, read) => mergeDockGrantBroker.observeHistoryGrantDomain(read),
        current: (handle) => mergeDockGrantBroker.isHistoryGrantOwnershipCurrent(handle),
        same: (previous, fresh) =>
          mergeDockGrantBroker.sameHistoryGrantObservations(previous, fresh),
        release: (handle) => mergeDockGrantBroker.releaseHistoryGrantObservation(handle),
      },
      {
        observe: (_owner, read, live) => {
          const before = youtubeBackgroundTasks.readHistoryObservation();
          const ids = youtubeBackgroundTasks.readHistoryJobIds();
          if (!before.settled || !ids) return Promise.resolve(undefined);
          return youtubeTaskJournal.observeHistoryDomain(
            read,
            () => {
              if (!live()) return false;
              const now = youtubeBackgroundTasks.readHistoryObservation();
              return now.settled && now.owner === before.owner && now.epoch === before.epoch;
            },
            ids,
          );
        },
        current: (handle) => youtubeTaskJournal.isHistoryDomainCurrent(handle),
        same: (previous, fresh) => youtubeTaskJournal.sameHistoryDomain(previous, fresh),
        release: (handle) => youtubeTaskJournal.releaseHistoryDomain(handle),
      },
      {
        observe: async (_owner, read, live) => {
          if (!youtubeDirectoryWorkerSource) {
            const module = await read(() => import('../modules/youtube/directory-receipt-store'));
            if (!module || !live()) return;
            youtubeDirectoryWorkerSource ??= module.createYouTubeDirectoryHistorySource();
          }
          return youtubeDirectoryWorkerSource.observeHistoryDomain(read, live);
        },
        current: (handle) => youtubeDirectoryWorkerSource?.isHistoryDomainCurrent(handle) ?? false,
        same: (previous, fresh) =>
          youtubeDirectoryWorkerSource?.sameHistoryDomain(previous, fresh) ?? false,
        release: (handle) => youtubeDirectoryWorkerSource?.releaseHistoryDomain(handle),
      },
      {
        parallelRead: true,
        observe: (owner, read, live) => offscreenWorkerEvidence.observe(owner, read, live),
        current: (handle, owner) => offscreenWorkerEvidence.current(handle, owner),
        same: (previous, fresh) => offscreenWorkerEvidence.same(previous, fresh),
        release: (handle) => offscreenWorkerEvidence.release(handle),
      },
      {
        parallelRead: 'media-storage',
        observe: (_owner, read, live) => {
          if (!live()) return Promise.resolve(undefined);
          const source = (customSaveWorkerEvidence ??= createCustomSaveHistorySource({
            origin: chrome.runtime.getURL(''),
          }));
          return source.observeHistoryDomain(read, live);
        },
        current: (handle) => customSaveWorkerEvidence?.isHistoryDomainCurrent(handle) ?? false,
        same: (previous, fresh) =>
          customSaveWorkerEvidence?.sameHistoryDomain(previous, fresh) ?? false,
        release: (handle) => customSaveWorkerEvidence?.releaseHistoryDomain(handle),
      },
      {
        parallelRead: 'media-storage',
        observe: (owner, read, live) => mseCacheWorkerEvidence.observe(owner, read, live),
        current: (handle, owner) => mseCacheWorkerEvidence.current(handle, owner),
        same: (previous, fresh) => mseCacheWorkerEvidence.same(previous, fresh),
        release: (handle) => mseCacheWorkerEvidence.release(handle),
      },
      {
        ...createWorkerTabSourceEvidence(),
        parallelRead: 'tab-network',
      },
      {
        parallelRead: 'tab-network',
        observe: async (_owner, read, live) => {
          let accepting = true;
          let owned: MediaRequestRuleObservation | undefined;
          try {
            const proof = await read(async () => {
              const actual = await readMediaRequestRuleObservation(() => accepting && live(), {
                requireRegistryEvents: true,
              });
              if (!accepting) {
                if (actual) releaseMediaRequestRuleObservation(actual);
                return;
              }
              owned = actual;
              return actual;
            });
            if (proof?.state !== 'idle' || proof !== owned || !live()) return;
            owned = undefined;
            return proof;
          } finally {
            accepting = false;
            if (owned) releaseMediaRequestRuleObservation(owned);
          }
        },
        current: (handle) =>
          isMediaRequestRuleObservationCurrent(handle as MediaRequestRuleObservation),
        same: (previous, fresh) =>
          sameMediaRequestRuleObservations(
            previous as MediaRequestRuleObservation,
            fresh as MediaRequestRuleObservation,
          ),
        release: (handle) =>
          releaseMediaRequestRuleObservation(handle as MediaRequestRuleObservation),
      },
    ],
    probeMain: createAgentMainCertificateProbe({ readConsumedMain: readConsumedMainWorldAssets }),
    watchConsumedMain: watchConsumedMainWorldAssets,
  }));
}

function agentCommitPublicationForSender(
  event: unknown,
  sender: chrome.runtime.MessageSender,
): AgentStateCommitPublication | undefined {
  if (
    sender.id !== chrome.runtime.id ||
    sender.frameId !== 0 ||
    sender.documentLifecycle !== 'active' ||
    !sender.documentId ||
    !Number.isSafeInteger(sender.tab?.id) ||
    sender.tab!.id! < 0
  )
    return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(event, 'commitPublication');
    const publication =
      descriptor && Object.hasOwn(descriptor, 'value')
        ? readAgentStateCommitPublication(descriptor.value)
        : undefined;
    if (!publication || agentStateCommitRuntime.track(sender.tab!.id!) === undefined)
      return undefined;
    return publication;
  } catch {
    return undefined;
  }
}

function enqueueTabStateOperation<T>(
  tabId: number,
  operation: () => Promise<T>,
  workflowTicket: ReturnType<typeof backgroundWorkflowActivity.begin> = undefined,
  readonly = false,
): Promise<T> {
  const queueTicket = backgroundWorkflowActivity.beginTabStateEntry(tabId, readonly);
  const previous = tabStateMutationTails.get(tabId) ?? Promise.resolve();
  const invoke = function (this: unknown, ...args: unknown[]): Promise<T> {
    backgroundWorkflowActivity.enterTabStateEntry(queueTicket);
    // Preserve the Promise caller's original this/arguments and exact result.
    return Reflect.apply<unknown, unknown[], Promise<T>>(operation, this, args);
  };
  const result = previous.then(invoke, invoke);
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  tabStateMutationTails.set(tabId, settled);
  void settled.then(() => {
    try {
      if (tabStateMutationTails.get(tabId) === settled) tabStateMutationTails.delete(tabId);
    } finally {
      backgroundWorkflowActivity.endTabStateEntry(queueTicket);
      if (workflowTicket !== undefined) backgroundWorkflowActivity.end(workflowTicket);
    }
  });
  return result;
}

function serializeTabStateMutation<T>(
  tabId: number,
  operation: (mutationTicket: object | undefined) => Promise<T>,
): Promise<T> {
  // Capture the ticket at enqueue, not after earlier work has settled. Even a
  // later failed/no-op mutation must invalidate an earlier publication.
  const mutationTicket = beginAgentStateCommitMutation(tabId);
  const workflowTicket = backgroundWorkflowActivity.begin();
  return enqueueTabStateOperation(tabId, () => operation(mutationTicket), workflowTicket);
}

function serializeTabStateReceiptRead<T>(tabId: number, operation: () => Promise<T>): Promise<T> {
  // A read occupies the same FIFO, but must not invalidate its own receipt.
  return enqueueTabStateOperation(tabId, operation, undefined, true);
}

let settingsFanout: SettingsFanoutScheduler | undefined;
function ensureSettingsPublisher(): void {
  if (settingsFanout) return;
  settingsFanout = new SettingsFanoutScheduler({
    queryTabs: async () => {
      const tabs = await chrome.tabs.query({});
      // Extension/internal pages receive the runtime publication, not the media
      // Agent command. Keep unknown/missing URLs conservative: they still need
      // a valid reply rather than being mistaken for proof of no recipient.
      return tabs.filter(
        (tab) =>
          typeof tab?.url !== 'string' ||
          !/^(?:about|chrome(?:-untrusted|-extension|-search)?|devtools):/i.test(tab.url),
      );
    },
    readFrames: async (tabId) => {
      const state = await getTabState(tabId);
      return [
        ...new Set([
          0,
          ...(state?.assets.map((asset) => asset.frameId) ?? []),
          ...(state?.mediaElements.map((element) => element.frameId) ?? []),
        ]),
      ];
    },
    sendFrame: async (tabId, frameId, receipt) => {
      const response: unknown = await chrome.tabs.sendMessage(
        tabId,
        { type: 'AGENT_APPLY_SETTINGS_V2', receipt },
        { frameId },
      );
      // MediaAgent sends ApiResponse<capability>. The scheduler independently
      // checks the inner exact stamp/status; a bare/old/error reply is not ACK.
      if (
        response === null ||
        typeof response !== 'object' ||
        Array.isArray(response) ||
        Reflect.ownKeys(response).length !== 2 ||
        !Object.hasOwn(response, 'ok') ||
        !Object.hasOwn(response, 'data') ||
        (response as { ok: unknown }).ok !== true
      )
        throw new Error('SETTINGS_AGENT_REPLY_UNCONFIRMED');
      return (response as { data: unknown }).data;
    },
    broadcast: async (receipt) => {
      try {
        await chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED_V2', receipt });
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'Could not establish connection. Receiving end does not exist.' &&
          typeof chrome.runtime.getContexts === 'function'
        ) {
          try {
            // A view that opens after this publication starts with a durable V2
            // read. A present or unknown view still needs the normal retry.
            const extension = new URL(chrome.runtime.getURL(''));
            const contexts = await chrome.runtime.getContexts({
              contextTypes: ['TAB', 'POPUP', 'SIDE_PANEL'],
            });
            const settingsViews = [
              '/options.html',
              '/popup.html',
              '/sidepanel.html',
              '/settings-float.html',
            ];
            if (
              Array.isArray(contexts) &&
              Array.from(contexts).every((context) => {
                if (typeof context?.documentUrl !== 'string') return false;
                const url = new URL(context.documentUrl);
                return (
                  url.protocol === 'chrome-extension:' &&
                  url.host === extension.host &&
                  !url.username &&
                  !url.password &&
                  !settingsViews.includes(decodeURIComponent(url.pathname))
                );
              })
            )
              return;
          } catch {
            // Without an actual recipient snapshot, keep the desired receipt.
          }
        }
        throw error;
      }
    },
    ack: (stamp) => settingsOrder.journal.ackDesired(stamp),
  });
  try {
    // Bind the actual scheduler; an optional observation failure cannot block
    // the established publisher or initialize settings authority for proof.
    settingsOrder.bindHistoryFanout(settingsFanout);
  } catch {
    /* Ordinary settings publication remains independent of optional proof. */
  }
  settingsOrder.setPublisher((receipt) => settingsFanout!.publish(receipt));
}

// Only overlapping delivery attempts share a counter. No catalog or tab
// identity is retained once their presence checks and dispatches finish.
const tabBroadcastOrder = new Map<number, { active: number; issued: number; dispatched: number }>();

async function broadcast(event: ExtensionEvent, ownsEvent?: () => boolean): Promise<void> {
  const tab = event.type === 'TAB_STATE_UPDATED' ? event.state.tabId : undefined;
  const order = tab === undefined ? undefined : tabBroadcastOrder.get(tab) ??
    { active: 0, issued: 0, dispatched: 0 };
  if (order && tab !== undefined) {
    order.active++;
    tabBroadcastOrder.set(tab, order);
  }
  const ticket = order ? ++order.issued : 0;
  const admit = () => {
    if (ownsEvent && !ownsEvent()) return false;
    if (order) {
      if (ticket <= order.dispatched) return false;
      order.dispatched = ticket;
    }
    return true;
  };
  try {
    // Only extension pages consume this durable snapshot. Keep a fresh
    // presence query per update, with the original bounded fail-open path.
    let absent = false;
    if (event.type === 'TAB_STATE_UPDATED' && typeof chrome.runtime.getContexts === 'function') {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const contexts = await Promise.race([
          backgroundWorkflowActivity.task(() =>
            chrome.runtime.getContexts({ contextTypes: ['TAB', 'POPUP', 'SIDE_PANEL'] }),
          ),
          new Promise<undefined>((resolve) => {
            deadline = backgroundWorkflowActivity.setTimeout(() => resolve(undefined), 100);
          }),
        ]);
        absent = Array.isArray(contexts) && contexts.length === 0;
      } catch {
        // A failed lookup does not establish that there are no listeners.
      } finally {
        if (deadline != null) backgroundWorkflowActivity.clearTimeout(deadline);
      }
    }
    // A newer durable snapshot with no listeners still supersedes old
    // lookups. A future view will read it from storage.
    if (absent) {
      admit();
      return;
    }
    // task invokes its callback synchronously. Release order ownership at
    // dispatch, even if a listener never resolves the response.
    return backgroundWorkflowActivity.task(async () => {
      if (admit()) await chrome.runtime.sendMessage(event);
    }).catch(() => undefined);
  } catch {
    // The event is already persisted, including when a listener disappears.
  } finally {
    if (order && tab !== undefined && --order.active === 0) tabBroadcastOrder.delete(tab);
  }
}

const mediaDockGrantBroker = new MediaDockProductGrantBroker();
const mediaDockPushTimers = new Map<number, { handle: ReturnType<typeof setTimeout> }>();
const mediaDockLastPushedRevision = new Map<
  number,
  Readonly<{
    revision: string;
    requestSequence: number | undefined;
    navigationEpoch: number;
    mediaEpoch: number | undefined;
    pageIdentity: string | undefined;
  }>
>();
const mediaDockRequestSequences = new Map<number, number>();
type DockHistoryRecipient = { pageUrl: string; documentId: string };
type DockManifestReadAdmission = DockHistoryRecipient & {
  discoveryOnly?: true;
  manifestDetectorNonce?: string;
  // Identifies only the empty loading notice emitted by this scan. Never
  // confers a discovery order, a settled result or a publication receipt.
  pendingDraft?: {
    route: RouteGenerationMarker;
    observedAt: number;
    deadline: number;
    mediaEpoch: number;
    scanId: number;
    nonce: string;
    sender: WeakRef<chrome.runtime.MessageSender>;
  };
  discovery?: { order: bigint; route: RouteGenerationMarker; mediaEpoch: number };
  completedScan?: WeakRef<TabMediaState>;
};
const mediaDockManifestReads = new Map<number, DockManifestReadAdmission>();
const mediaDockRecoverySenders = new WeakMap<DockManifestReadAdmission, chrome.runtime.MessageSender>();
const MAX_DOCK_HISTORY_PUBLICATION_BYTES = 512 * 1024;
const mediaDockHistoryPublications = new Map<
  number,
  Readonly<
    DockHistoryRecipient & {
      id: string;
      navigationEpoch: number;
      mediaEpoch: number;
      sequence: number;
      revision: string;
      grantContext: object;
      tokens: readonly string[];
      state: TabMediaState;
      bytes: number;
    }
  >
>();

function nextMediaDockRequestSequence(tabId: number): number {
  const next = allocateWorkerGeneration(
    mediaDockRequestSequences.get(tabId) ?? WORKER_GENERATION_BASE,
  );
  mediaDockRequestSequences.set(tabId, next);
  mediaDockHistoryPublications.delete(tabId);
  return next;
}

function mediaDockPlaybackAnchor(state: TabMediaState): MediaProductPlaybackAnchor | undefined {
  return currentVideoPlaybackAnchor(state);
}

function mediaDockIdentity(state: TabMediaState): string {
  const active = state.activeMedia;
  if (active) {
    return stableId(
      [
        active.routeKey,
        active.mediaEpoch,
        active.elementId,
        active.lifecycleGeneration,
        active.frameId,
        active.kind,
        active.sourceUrl ?? '',
      ].join('\u0000'),
    );
  }
  const anchor = state.mediaElements[0];
  if (!anchor) return 'no-active-media';
  return stableId(
    [
      anchor.elementId,
      anchor.lifecycleGeneration,
      anchor.frameId,
      anchor.kind,
      anchor.sourceUrl ?? '',
    ].join('\u0000'),
  );
}

function activeMediaForRoute(
  pageUrl: string,
  mediaEpoch: number,
  active: ActiveMediaFingerprint | undefined,
): ActiveMediaFingerprint | undefined {
  return active?.routeKey === siteMediaRouteKey(pageUrl) && active.mediaEpoch === mediaEpoch
    ? active
    : undefined;
}

function mediaDockProducts(state: TabMediaState): MediaProduct[] {
  if (isYouTubePage(state.pageUrl)) return [];
  const anchor = mediaDockPlaybackAnchor(state);
  const assets = state.assets.filter(
    (asset) =>
      !asset.detectedBy.includes('manifest') ||
      state.providerIdentity == null ||
      providerIdentityMatchesPage(state.pageUrl, state.providerIdentity),
  );
  return buildMediaProducts(assets, {
    pageUrl: state.pageUrl,
    pageTitle: state.pageTitle,
    ...(anchor ? { anchor } : {}),
    ...(state.providerIdentity ? { providerIdentity: state.providerIdentity } : {}),
  }).filter(
    (product) =>
      product.videoTracks.length > 0 &&
      (product.capabilities.complete || product.capabilities.videoOnly),
  );
}

/**
 * Recover the exact logical product tracks for legacy/source-capture asset pairs.
 * A raw asset id alone is not proof that two signed URLs belong together; only
 * return metadata when the current product graph binds both assets to one strong
 * stream identity. This lets those older entry points reuse CDN mirrors and the
 * provider identity without relaxing cross-video safety.
 */
function exactMergeTracksForAssets(
  state: TabMediaState,
  video: MediaAsset,
  audio: MediaAsset,
): { videoTrack: MediaProductTrack; audioTrack: MediaProductTrack } | undefined {
  for (const product of mediaDockProducts(state)) {
    const videoTrack = product.videoTracks.find((track) =>
      track.sources.some((source) => source.id === video.id),
    );
    const audioTrack = product.audioTracks.find((track) =>
      track.sources.some((source) => source.id === audio.id),
    );
    if (
      videoTrack?.streamIdentity &&
      audioTrack?.streamIdentity &&
      videoTrack.streamIdentity === audioTrack.streamIdentity
    ) {
      return { videoTrack, audioTrack };
    }
  }
  return undefined;
}

interface MediaSettlementRetry {
  key: string;
  nextDelayIndex: number;
  running: boolean;
  startingScan?: true;
  timer?: ReturnType<typeof setTimeout>;
}

const mediaSettlementRetries = new Map<number, MediaSettlementRetry>();

// A state write may be confirmed while a missing track still needs discovery.
// This scope is only for the immediate recovery receipt, never Dock readiness.
function scanRecoverySettlementScope(
  tabId: number,
  settlement: ReturnType<typeof assessStateSettlement>,
  runningScan?: () => boolean,
): (() => boolean) | undefined {
  if (settlement.status === 'complete') return () => true;
  if (settlement.status !== 'settling' || settlement.reason !== 'incomplete' || !settlement.shouldRetry)
    return;
  const retry = mediaSettlementRetries.get(tabId);
  if (runningScan) {
    if (!retry || !retry.running || retry.timer !== undefined || retry.key !== settlement.key ||
        !runningScan()) return;
    const { key, nextDelayIndex } = retry;
    if (!Number.isSafeInteger(nextDelayIndex) || nextDelayIndex < 1 ||
        nextDelayIndex >= MEDIA_SETTLEMENT_RETRY_DELAYS_MS.length) return;
    return () => mediaSettlementRetries.get(tabId) === retry && retry.key === key &&
      retry.running && retry.timer === undefined && retry.nextDelayIndex === nextDelayIndex && runningScan();
  }
  if (!retry || retry.running || retry.key !== settlement.key || retry.timer == null) return;
  const { timer, nextDelayIndex, key } = retry;
  if (!Number.isSafeInteger(nextDelayIndex) || nextDelayIndex < 0 ||
      nextDelayIndex >= MEDIA_SETTLEMENT_RETRY_DELAYS_MS.length) return;
  return () => mediaSettlementRetries.get(tabId) === retry && retry.key === key &&
    !retry.running && retry.timer === timer && retry.nextDelayIndex === nextDelayIndex;
}

function settlementRetryExhausted(tabId: number, key: string): boolean {
  const retry = mediaSettlementRetries.get(tabId);
  return Boolean(
    retry?.key === key &&
    !retry.running &&
    !retry.timer &&
    retry.nextDelayIndex >= MEDIA_SETTLEMENT_RETRY_DELAYS_MS.length,
  );
}

function assessStateSettlement(
  tabId: number,
  state: TabMediaState,
  products: readonly MediaProduct[] = mediaDockProducts(state),
) {
  const input = {
    pageUrl: state.pageUrl,
    mediaEpoch: state.mediaEpoch ?? 0,
    mediaElements: state.mediaElements,
    products,
  };
  const key = JSON.stringify([siteMediaRouteKey(state.pageUrl), state.mediaEpoch ?? 0]);
  return assessMediaScanSettlement({
    ...input,
    retryExhausted: settlementRetryExhausted(tabId, key),
  });
}

async function rememberMainWorldAssets(
  tabId: number,
  state: TabMediaState,
  assets: readonly MediaAsset[],
  documentId?: string,
  providerIdentity?: string,
  assertFreshManifestOwner?: () => void,
  certificate?: AgentMainCertificateObservation['main'],
  previousEstimate?: MainWorldSnapshotEstimate,
): Promise<void> {
  // The empty storage path only reads the old snapshot. Publication does not use it.
  if (assets.length === 0) return;
  await saveMainWorldAssetSnapshot(
    tabId,
    state.pageUrl,
    state.mediaEpoch ?? 0,
    assets,
    documentId,
    providerIdentity,
    assertFreshManifestOwner,
    certificate,
    previousEstimate,
  );
}

async function mainWorldAssetsFor(
  tabId: number,
  pageUrl: string,
  mediaEpoch: number,
  documentId?: string,
  providerIdentity?: string,
  observeEstimate?: (estimate: MainWorldSnapshotEstimate) => void,
  predecessor?: MainWorldSnapshotPredecessor,
): Promise<readonly MediaAsset[]> {
  return getMainWorldAssetSnapshot(tabId, pageUrl, mediaEpoch, documentId, providerIdentity, observeEstimate, predecessor);
}

function clearMainWorldAssets(tabId: number): void {
  // Persisted snapshots are generation-scoped by URL, media epoch and document
  // id. Leave the previous record in session storage until the next validated
  // snapshot atomically replaces it; an asynchronous remove could otherwise
  // race that replacement during a rapid SPA transition.
  void tabId;
}

function clearMediaSettlementRetry(tabId: number): void {
  const retry = mediaSettlementRetries.get(tabId);
  if (retry?.timer) backgroundWorkflowActivity.clearTimeout(retry.timer);
  mediaSettlementRetries.delete(tabId);
}

function reconcileMediaSettlementRetry(tabId: number, state: TabMediaState): void {
  if (state.status !== 'ready') return;
  const settlement = assessStateSettlement(tabId, state);
  if (settlement.status === 'complete') {
    clearMediaSettlementRetry(tabId);
    return;
  }
  if (!settlement.shouldRetry) return;

  let retry = mediaSettlementRetries.get(tabId);
  if (retry?.key !== settlement.key) {
    clearMediaSettlementRetry(tabId);
    retry = { key: settlement.key, nextDelayIndex: 0, running: false };
    mediaSettlementRetries.set(tabId, retry);
  }
  if (
    retry.running ||
    retry.timer ||
    retry.nextDelayIndex >= MEDIA_SETTLEMENT_RETRY_DELAYS_MS.length
  ) {
    return;
  }

  const delay = MEDIA_SETTLEMENT_RETRY_DELAYS_MS[retry.nextDelayIndex];
  retry.timer = backgroundWorkflowActivity.setTimeout(() => {
    const activeRetry = mediaSettlementRetries.get(tabId);
    if (activeRetry !== retry) return;
    delete retry.timer;
    retry.nextDelayIndex += 1;
    retry.running = true;
    void backgroundWorkflowActivity.run(async () => {
      try {
        const current = await getTabState(tabId);
        if (mediaSettlementRetries.get(tabId) !== retry || !current || current.status !== 'ready') return;
        const currentSettlement = assessMediaScanSettlement({
          pageUrl: current.pageUrl,
          mediaEpoch: current.mediaEpoch ?? 0,
          mediaElements: current.mediaElements,
          products: mediaDockProducts(current),
        });
        if (!currentSettlement.shouldRetry || currentSettlement.key !== retry.key) {
          clearMediaSettlementRetry(tabId);
          return;
        }
        // Only the synchronously entered scan can claim this retry. Never
        // extend that privilege to another scan while the promise settles.
        retry.startingScan = true;
        let scanning: Promise<TabMediaState>;
        try {
          scanning = scanTab(tabId);
        } finally {
          delete retry.startingScan;
        }
        await scanning.catch(() => undefined);
      } finally {
        const latestRetry = mediaSettlementRetries.get(tabId);
        if (latestRetry === retry) {
          retry.running = false;
          const nextDelayIndex = retry.nextDelayIndex;
          const latest = await getTabState(tabId);
          // A later reconciliation can schedule or start another attempt on
          // this same retry while the previous scan's read is outstanding.
          if (
            latest &&
            mediaSettlementRetries.get(tabId) === retry &&
            retry.timer === undefined &&
            retry.nextDelayIndex === nextDelayIndex
          ) {
            reconcileMediaSettlementRetry(tabId, latest);
            if (assessStateSettlement(tabId, latest).status === 'degraded') {
              scheduleMediaDockSnapshot(tabId);
            }
          }
        }
      }
    });
  }, delay);
}

function needsMediaConvergence(state: TabMediaState | undefined): boolean {
  if (!state) return true;
  if (!isSupportedMediaVideoPage(state.pageUrl)) return false;
  if (state.status !== 'ready') return true;
  return assessStateSettlement(state.tabId, state).shouldRetry;
}

const MEDIA_DOCK_STALE_RETRY_DELAYS_MS = [0, 80, 200] as const;

function waitForRouteSettlement(delayMs: number): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  return new Promise((resolve) => backgroundWorkflowActivity.setTimeout(resolve, delayMs));
}

async function convergedMediaDockSnapshot(
  tabId: Parameters<typeof convergedMediaDockSnapshotWorkflowBody>[0],
  force: Parameters<typeof convergedMediaDockSnapshotWorkflowBody>[1],
  historyRecipient?: DockHistoryRecipient,
  manifestRefresh?: true,
  historyManifestNonce?: string,
  recoverySender: chrome.runtime.MessageSender | undefined = undefined,
  discoveryOnly?: { pageUrl: string; completed?: true; mediaEpoch: number },
): ReturnType<typeof convergedMediaDockSnapshotWorkflowBody> {
  const manifestRecipient =
    force && manifestRefresh && historyRecipient && isBilibiliVideoPage(historyRecipient.pageUrl)
      ? historyRecipient
      : undefined;
  if (manifestRecipient && retiredTabDocuments.get(tabId)?.has(manifestRecipient.documentId))
    return pendingMediaDockSnapshot(tabId, manifestRecipient.pageUrl);
  const route = manifestRecipient && tabRouteGenerations.get(tabId);
  const mediaEpoch = manifestRecipient ? currentMediaEpoch(tabId) : UNKNOWN_MEDIA_EPOCH;
  const settledRoute =
    manifestRecipient && route?.documentId === manifestRecipient.documentId &&
    route.pageUrl === manifestRecipient.pageUrl && route.epoch === navigationEpoch(tabId) &&
    !route.awaitingAgent && route.awaitingAgentUntil === undefined &&
    route.awaitingTabsUntil === undefined && route.awaitingTrailingTabsUntil === undefined &&
    route.provisionalDocumentId === undefined && mediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    !tabsNavigating.has(tabId) && tabFrameDocuments.get(tabId)?.get(0) === manifestRecipient.documentId
      ? route
      : undefined;
  const previous = mediaDockManifestReads.get(tabId);
  if (discoveryOnly && (previous || !manifestRecipient || discoveryOnly.mediaEpoch !== mediaEpoch ||
      tabFrameDocuments.get(tabId)?.get(0) !== manifestRecipient.documentId ||
      retiredTabDocuments.get(tabId)?.has(manifestRecipient.documentId)))
    return pendingMediaDockSnapshot(tabId, discoveryOnly.pageUrl);
  const admission: DockManifestReadAdmission | undefined = manifestRecipient &&
    (!previous || settledRoute || (previous.documentId === manifestRecipient.documentId &&
      previous.pageUrl === manifestRecipient.pageUrl))
    ? { ...manifestRecipient,
        ...(discoveryOnly && { discoveryOnly: true as const }),
        ...(historyManifestNonce !== undefined && validAgentCommitNonce(historyManifestNonce) &&
          { manifestDetectorNonce: historyManifestNonce }),
      } : undefined;
  if (admission) {
    if (recoverySender && admission.manifestDetectorNonce)
      mediaDockRecoverySenders.set(admission, recoverySender);
    if (settledRoute) {
      // Keep ordering through the asynchronous state read. A new scan still
      // receives its own launch order and the ordinary manual precedence.
      admission.discovery = { order: ++tabScanRequestOrder, route: settledRoute, mediaEpoch };
    }
    mediaDockManifestReads.set(tabId, admission);
  }
  const ownsRead = admission ? () => {
    if (mediaDockManifestReads.get(tabId) !== admission) return false;
    if (!admission.discovery) return true;
    const current = tabRouteGenerations.get(tabId);
    // An incomplete route still takes native discovery. A known replacement
    // retires even a pending read that started with settled discovery rights.
    return current?.pageUrl === undefined || current.documentId === undefined ||
      (current.pageUrl === admission.pageUrl && current.documentId === admission.documentId);
  } : undefined;
  try {
    return await backgroundWorkflowActivity.task(() =>
      convergedMediaDockSnapshotWorkflowBody(
        tabId, force, admission ?? historyRecipient, manifestRefresh, historyManifestNonce, ownsRead,
        discoveryOnly,
      ),
    );
  } finally {
    if (admission && mediaDockManifestReads.get(tabId) === admission) mediaDockManifestReads.delete(tabId);
  }
}

interface HistoryManifestCompletion {
  run: symbol; observedAt: number; epoch: number; mediaEpoch: number;
  documentId: string; pageUrl: string; nonce: string; timeOrigin: number;
  dockClaim?: { ownsRead: (() => boolean) | undefined; sealed: boolean };
  retired?: true;
  completionScan?: HistoryManifestScanCommit;
  completedResult?: { state: WeakRef<TabMediaState>; route: RouteGenerationMarker };
  storedNetwork?: NonNullable<Awaited<ReturnType<typeof readStoredNetworkEvidence>>>;
  storedNetworkContinuity?: NonNullable<ReturnType<typeof watchStoredNetworkContinuity>>;
}

interface HistoryManifestScanCommit {
  documentId: string; pageUrl: string; mediaEpoch: number; providerIdentity: string;
  certificate: AgentMainCertificateObservation['main']; empty: boolean;
  frames?: HistoryManifestFrame[];
  frameTree?: HistoryManifestFrameTree;
  frameOwnerCoverage?: boolean;
  frameTiming?: HistoryManifestFrameTiming[];
  frameScanIds?: Array<[frameId: number, scanId: string]>;
  framePlaybackObserved?: true;
  pageRequests?: { nonce: string; observation: BilibiliPageRequestObservation };
  network?: HistoryManifestNetworkScope & { permissionCurrent: () => boolean };
  networkDrain?: Promise<boolean>;
}

type HistoryManifestFrame = [frameId: number, documentId: string, pageUrl: string];
type HistoryManifestFrameTiming = [frameId: number, timeOrigin: number, timing: string];
type HistoryManifestFrameTree = {
  nodes: Array<[frameId: number, path: number[], childCount: number]>;
  closed: boolean;
};

function historyManifestFrames(
  rows: readonly chrome.scripting.InjectionResult<unknown>[],
): HistoryManifestFrame[] | undefined {
  if (rows.length < 1 || rows.length > 64) return;
  const frameIds = new Set<number>(), documentIds = new Set<string>();
  const frames: HistoryManifestFrame[] = [];
  for (const { frameId, documentId, result } of rows) {
    const pageUrl = result && typeof result === 'object' && 'pageUrl' in result ? result.pageUrl : undefined;
    if (!Number.isSafeInteger(frameId) || frameId < 0 || !documentId || typeof pageUrl !== 'string' || !pageUrl ||
        frameIds.has(frameId) || documentIds.has(documentId)) return;
    frameIds.add(frameId);
    documentIds.add(documentId);
    frames.push([frameId, documentId, pageUrl]);
  }
  return frameIds.has(0) ? frames.sort(([left], [right]) => left - right) : undefined;
}

function historyManifestFrameTiming(
  rows: readonly chrome.scripting.InjectionResult<AgentFrameTimingObservation>[],
  frames: readonly HistoryManifestFrame[],
): HistoryManifestFrameTiming[] | undefined {
  if (!sameSessionSnapshot(historyManifestFrames(rows), frames)) return;
  const timing: HistoryManifestFrameTiming[] = [];
  for (const { frameId, result } of rows) {
    if (!result?.complete || !Number.isFinite(result.timeOrigin) || result.timeOrigin <= 0 ||
        !result.timing || !/^[a-f0-9]{64}$/u.test(result.timing)) return;
    timing.push([frameId, result.timeOrigin, result.timing]);
  }
  return timing.sort(([left], [right]) => left - right);
}

/** A closed set of exposed WindowProxy slots, scoped to document-tree frames. */
function historyManifestFrameTree(
  rows: readonly chrome.scripting.InjectionResult<AgentFrameTimingObservation>[],
  frames: readonly HistoryManifestFrame[],
): HistoryManifestFrameTree | undefined {
  if (!sameSessionSnapshot(historyManifestFrames(rows), frames)) return;
  const nodes: HistoryManifestFrameTree['nodes'] = [];
  const paths = new Map<string, number>();
  const validOrdinal = (value: number) =>
    Number.isSafeInteger(value) && value >= 0 && value <= 63 && !Object.is(value, -0);
  let childSlots = 0;
  for (const { frameId, result } of rows) {
    const tree = result?.complete ? result.frameTree : undefined;
    if (!tree || !Array.isArray(tree.path) || tree.path.length > 63 ||
        !validOrdinal(tree.childCount) || (frameId === 0) !== (tree.path.length === 0)) return;
    const slots = Array.from(tree.path);
    if (!slots.every(validOrdinal)) return;
    const key = slots.join('/');
    if (paths.has(key)) return;
    paths.set(key, tree.childCount);
    childSlots += tree.childCount;
    nodes.push([frameId, slots, tree.childCount]);
  }
  // With unique paths, each non-root row must occupy a distinct slot of a
  // returned parent. Requiring the same number of slots as rows closes the tree.
  const closed = childSlots === nodes.length - 1 && nodes.every(([, slots]) =>
    slots.length === 0 || slots[slots.length - 1]! < (paths.get(slots.slice(0, -1).join('/')) ?? 0));
  return { nodes: nodes.sort(([left], [right]) => left - right), closed };
}

function historyManifestFrameOwners(
  rows: readonly chrome.scripting.InjectionResult<AgentFrameTimingObservation>[],
  tree: HistoryManifestFrameTree | undefined,
): boolean | undefined {
  const coverage = rows.map(({ result }) => result?.complete ? result.frameTree?.ownerCoverage : undefined);
  if (tree?.closed === false || coverage.includes(false)) return false;
  if (tree?.closed === true && coverage.every((value) => value === true)) return true;
}

function compareHistoryManifestFrameEndpoints(
  first: Pick<HistoryManifestScanCommit,
    'documentId' | 'pageUrl' | 'frames' | 'frameTiming' | 'frameScanIds' | 'framePlaybackObserved' |
    'frameTree' | 'frameOwnerCoverage'>,
  timeOrigin: number,
  earlyRows: readonly chrome.scripting.InjectionResult<AgentFrameTimingObservation>[] | undefined,
  lateRows: readonly chrome.scripting.InjectionResult<AgentFrameTimingObservation>[] | undefined,
) {
  const boundFrames = (rows: typeof earlyRows) => {
    if (!rows) return;
    const frames = historyManifestFrames(rows);
    if (frames?.[0]?.[1] !== first.documentId || frames[0][2] !== first.pageUrl) return;
    const origins = new Map<number, number>();
    for (const { frameId, result } of rows) {
      if (!result?.complete || !Number.isFinite(result.timeOrigin) || result.timeOrigin <= 0) return;
      origins.set(frameId, result.timeOrigin);
    }
    if (origins.get(0) === timeOrigin)
      return { frames, origins: frames.map(([id]) => origins.get(id)) };
  };
  const early = boundFrames(earlyRows);
  const late = boundFrames(lateRows);
  const frames = early && late
    ? sameSessionSnapshot(first.frames, early.frames) && sameSessionSnapshot(early, late)
    : undefined;
  let frameTiming: boolean | undefined;
  if (frames && earlyRows && lateRows && first.frames && first.frameTiming) {
    const before = historyManifestFrameTiming(earlyRows, first.frames);
    const after = historyManifestFrameTiming(lateRows, first.frames);
    if (before && after)
      frameTiming = sameSessionSnapshot(first.frameTiming, before) && sameSessionSnapshot(before, after);
  }
  let frameInputs: boolean | undefined;
  let framePlayback: boolean | undefined;
  if (frames && earlyRows && lateRows && first.frameScanIds &&
      first.frameScanIds.length === first.frames?.length) {
    const expected = new Map(first.frameScanIds);
    const observed = [...earlyRows, ...lateRows].map(({ frameId, result }) => {
      const evidence = result?.complete ? result.scanInputs : undefined;
      return evidence && expected.has(frameId) && evidence.id === expected.get(frameId)
        ? evidence : undefined;
    });
    if (observed.every((evidence) => typeof evidence?.current === 'boolean'))
      frameInputs = observed.every((evidence) => evidence?.current === true);
    if (first.framePlaybackObserved === true &&
        observed.every((evidence) => typeof evidence?.playbackCurrent === 'boolean'))
      framePlayback = observed.every((evidence) => evidence?.playbackCurrent === true);
  }
  let frameCoverage: boolean | undefined;
  let frameOwners: boolean | undefined = first.frameOwnerCoverage === false ? false : undefined;
  if (first.frameTree && (!first.frameTree.closed || frames === false)) frameCoverage = false;
  if ((first.frameTree || first.frameOwnerCoverage !== undefined) && frames && earlyRows && lateRows && first.frames) {
    const earlyTree = historyManifestFrameTree(earlyRows, first.frames);
    const lateTree = historyManifestFrameTree(lateRows, first.frames);
    if (first.frameTree?.closed && earlyTree && lateTree)
      frameCoverage = earlyTree.closed && lateTree.closed &&
        sameSessionSnapshot(first.frameTree.nodes, earlyTree.nodes) &&
        sameSessionSnapshot(earlyTree.nodes, lateTree.nodes);
    const earlyOwners = historyManifestFrameOwners(earlyRows, earlyTree);
    const lateOwners = historyManifestFrameOwners(lateRows, lateTree);
    if (earlyOwners === false || lateOwners === false) frameOwners = false;
    else if (frameCoverage === true && first.frameOwnerCoverage === true && earlyOwners === true && lateOwners === true)
      frameOwners = true;
  }
  return { frames, frameTiming, ...(frameInputs === undefined ? {} : { frameInputs }),
    ...(framePlayback === undefined ? {} : { framePlayback }),
    ...(frameCoverage === undefined ? {} : { frameCoverage }),
    ...(frameOwners === undefined ? {} : { frameOwners }) };
}

async function readHistoryManifestPageRequests(tabId: number, documentId: string, nonce: string, begin: boolean) {
  try {
    const results = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] },
      world: 'MAIN', func: readBilibiliPageRequestObservation, args: [nonce, begin] });
    const item = results[0];
    if (results.length !== 1 || item?.frameId !== 0 || item.documentId !== documentId) return;
    const value = item.result;
    if (typeof value?.pageUrl !== 'string' || !Number.isFinite(value.timeOrigin) || value.timeOrigin <= 0 ||
        !Number.isSafeInteger(value.fetch) || value.fetch < 0 || !Number.isSafeInteger(value.xhr) || value.xhr < 0) return;
    return value;
  } catch {
    return undefined;
  }
}

async function beginHistoryManifestPageRequests(tabId: number, documentId: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const nonce = crypto.randomUUID();
    const observation = await Promise.race([
      backgroundWorkflowActivity.task(() => readHistoryManifestPageRequests(tabId, documentId, nonce, true)),
      new Promise<undefined>((resolve) => {
        deadline = backgroundWorkflowActivity.setTimeout(() => resolve(undefined), 80);
      }),
    ]);
    if (observation?.fetch === 0 && observation.xhr === 0) return { nonce, observation };
  } catch {
    return undefined;
  } finally {
    if (deadline !== undefined) backgroundWorkflowActivity.clearTimeout(deadline);
  }
}

type HistoryManifestNetworkScope = NonNullable<ReturnType<typeof readHistoryManifestNetworkScope>>;
type HistoryManifestNetworkMode = 'native' | 'absent';

function readHistoryManifestNetworkScope(mode: HistoryManifestNetworkMode = 'native') {
  const observer = mode === 'absent'
    ? readNetworkObserverStoppedScope()
    : readNetworkObserverWorkerScope(true, true);
  const trackProbe = readBilibiliTrackProbeWorkerScope();
  if (observer && trackProbe && (mode === 'native' || trackProbe.settled))
    return { mode, observer, trackProbe };
}

async function observeHistoryManifestNetworkPermission(
  live: () => boolean,
  mode: HistoryManifestNetworkMode,
) {
  let observing = true;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const observeGrant = mode === 'absent'
      ? nativePermissionHistoryOwner.observeWebRequestAbsence
      : nativePermissionHistoryOwner.observeWebRequestCoverage;
    const permission = await Promise.race([
      observeGrant(
        (operation) => backgroundWorkflowActivity.task(operation),
        () => observing && live(),
      ),
      new Promise<undefined>((resolve) => {
        deadline = backgroundWorkflowActivity.setTimeout(() => {
          observing = false;
          resolve(undefined);
        }, 80);
      }),
    ]);
    if (observing && live() && permission?.()) return permission;
  } catch {
    // Optional evidence never owns discovery.
  } finally {
    observing = false;
    if (deadline !== undefined) backgroundWorkflowActivity.clearTimeout(deadline);
  }
}

function sameSettledHistoryManifestNetwork(
  before: HistoryManifestNetworkScope, after: HistoryManifestNetworkScope,
): boolean {
  return before.mode === after.mode && before.observer.settled && after.observer.settled &&
    before.observer.owner === after.observer.owner && before.observer.epoch === after.observer.epoch &&
    before.trackProbe.settled && after.trackProbe.settled &&
    before.trackProbe.owner === after.trackProbe.owner && before.trackProbe.epoch === after.trackProbe.epoch;
}

const observedManifestCompletions = new Map<number, HistoryManifestCompletion>();
function retireHistoryManifestStorageContinuity(pending: HistoryManifestCompletion | undefined): void {
  const continuity = pending?.storedNetworkContinuity;
  if (!pending || !continuity) return;
  delete pending.storedNetworkContinuity;
  continuity.release();
}
function sealHistoryManifestDockRequest(pending: HistoryManifestCompletion | undefined): void {
  const claim = pending?.dockClaim;
  if (!claim) return;
  claim.sealed = true;
  claim.ownsRead = undefined;
}
function releaseHistoryManifestDockRequest(tabId: number, pending: HistoryManifestCompletion | undefined): void {
  if (!pending) return;
  sealHistoryManifestDockRequest(pending);
  if (observedManifestCompletions.get(tabId) === pending) observedManifestCompletions.delete(tabId);
  retireHistoryManifestStorageContinuity(pending);
}
function forgetHistoryManifestCompletion(tabId: number): void {
  const pending = observedManifestCompletions.get(tabId);
  if (!pending) return;
  pending.retired = true;
  releaseHistoryManifestDockRequest(tabId, pending);
}
// Retained context only. A loading event still retires the live registration.
const sameAddressLoadingDocuments = new Map<number, {
  epoch: number; pageUrl: string; documentId: string; mediaEpoch: number;
  mainBeforeLoading?: ConsumedMainSourceWitness;
  captureSessionsCleared?: true;
  committedLoadingState?: TabMediaState;
  readmitted?: { route: RouteGenerationMarker; handoff: ScanStateHandoff; ownsCompletion(): boolean };
}>();

function historyManifestCompletionCurrent(
  tabId: number, pending: HistoryManifestCompletion, allowUnknownMedia = false,
): boolean {
  const age = performance.now() - pending.observedAt;
  const mediaEpoch = currentMediaEpoch(tabId);
  return !pending.retired && pending.run === runtimePerformance.observationRun() && age >= 0 && age < 2_000 &&
    navigationEpoch(tabId) === pending.epoch &&
    (mediaEpoch === pending.mediaEpoch || (allowUnknownMedia && mediaEpoch === UNKNOWN_MEDIA_EPOCH)) &&
    tabFrameDocuments.get(tabId)?.get(0) === pending.documentId &&
    !retiredTabDocuments.get(tabId)?.has(pending.documentId) && !tabsNavigating.has(tabId);
}

function historyManifestScanMatchesCompletion(
  pending: HistoryManifestCompletion, scan: HistoryManifestScanCommit,
): boolean {
  return scan.documentId === pending.documentId && scan.pageUrl === pending.pageUrl &&
    scan.mediaEpoch === pending.mediaEpoch && scan.certificate.complete === true &&
    scan.certificate.timeOrigin === pending.timeOrigin;
}

function readCompletedHistoryManifestResult(
  tabId: number, pending: HistoryManifestCompletion,
): TabMediaState | undefined {
  const completed = pending.completedResult;
  const state = completed?.state.deref();
  if (!completed || !state || !pending.completionScan || observedManifestCompletions.get(tabId) !== pending ||
      !historyManifestCompletionCurrent(tabId, pending)) return;
  const coverage = completedTopScanCoverage.get(state);
  const queue = tabScanFlights.get(tabId);
  const admission = queue && tabScanAdmissions.get(queue);
  if (coverage?.historyManifest === pending.completionScan && queue && !queue.hasActiveFlight() &&
      admission && admission === coverage.admission.deref() &&
      tabScanIds.get(tabId) === coverage.scanId &&
      completed.route === tabRouteGenerations.get(tabId) &&
      coverage.navigationEpoch === pending.epoch && coverage.documentId === pending.documentId &&
      coverage.mediaEpoch === pending.mediaEpoch) return state;
}

function observeHistoryManifestDockRequest(
  tabId: number, currentTab: chrome.tabs.Tab, recipient: DockHistoryRecipient, nonce: string,
  ownsRead?: () => boolean,
): HistoryManifestCompletion | undefined {
  const pending = observedManifestCompletions.get(tabId);
  if (!pending) return;
  if (!historyManifestCompletionCurrent(tabId, pending)) {
    forgetHistoryManifestCompletion(tabId);
    return;
  }
  if (pending.dockClaim || ownsRead?.() === false || pending.nonce !== nonce ||
      currentTab.id !== tabId || currentTab.active !== false ||
      currentTab.status !== 'complete' || currentTab.pendingUrl !== undefined ||
      currentTab.url !== pending.pageUrl || recipient.pageUrl !== pending.pageUrl ||
      recipient.documentId !== pending.documentId) return;
  // Consume the nonce once, but let its producer finish while this read
  // passes through the existing state-read boundary.
  pending.dockClaim = { ownsRead, sealed: false };
  runtimePerformance.count('agent.historyManifestDockMatched');
  return pending;
}

async function observeCommittedHistoryManifestScan(
  tabId: number,
  pending: HistoryManifestCompletion,
  observation: HistoryManifestScanCommit,
  snapshot: MediaDockResourceSnapshot,
): Promise<void> {
  const current = () =>
    snapshot.requestSequence !== undefined &&
    mediaDockRequestSequences.get(tabId) === snapshot.requestSequence &&
    historyManifestCompletionCurrent(tabId, pending);
  if (
    snapshot.status !== 'ready' ||
    !snapshot.historyPublicationId ||
    snapshot.navigationEpoch !== pending.epoch ||
    snapshot.mediaEpoch !== pending.mediaEpoch ||
    !historyManifestScanMatchesCompletion(pending, observation) ||
    !current()
  )
    return;
  const consumed = await readConsumedMainWorldAssets({
    tabId,
    documentId: pending.documentId,
    pageUrl: pending.pageUrl,
    mediaEpoch: pending.mediaEpoch,
  });
  if (
    !current() ||
    !consumed?.certificate ||
    consumed.providerIdentity !== observation.providerIdentity ||
    (consumed.assets.length === 0) !== observation.empty ||
    !sameSessionSnapshot(observation.certificate, consumed.certificate)
  )
    return;
  const nativeTab = await chrome.tabs.get(tabId);
  if (
    !current() ||
    nativeTab.id !== tabId ||
    nativeTab.url !== pending.pageUrl ||
    nativeTab.pendingUrl !== undefined ||
    nativeTab.status !== 'complete' ||
    nativeTab.active !== false
  )
    return;
  runtimePerformance.count('agent.historyManifestDockScanCommitted');
  const completionScan = pending.completionScan;
  if (
    completionScan?.providerIdentity === observation.providerIdentity &&
    completionScan.empty === observation.empty &&
    sameSessionSnapshot(completionScan.certificate, observation.certificate)
  )
    runtimePerformance.count('agent.historyManifestCompletionCommitMatched');
}

/** Observe fresh MAIN before the normal later scan can overwrite the stored source. */
async function observeHistoryManifestMainBeforeScan(
  tabId: number, pending: HistoryManifestCompletion,
  ownsRead?: () => boolean,
): Promise<void> {
  const first = pending.completionScan;
  if (!first || !historyManifestScanMatchesCompletion(pending, first) ||
      !historyManifestCompletionCurrent(tabId, pending) || ownsRead?.() === false) return;
  const owner = { tabId, documentId: pending.documentId, pageUrl: pending.pageUrl,
    mediaEpoch: pending.mediaEpoch };
  const storedBefore = pending.storedNetwork;
  const storageAbort = new AbortController();
  const firstNetwork = first.network;
  const budgetMs = 80;
  const expiresAt = performance.now() + budgetMs;
  let observing = true;
  const current = () => observing && performance.now() < expiresAt &&
    ownsRead?.() !== false && historyManifestCompletionCurrent(tabId, pending);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const comparison = await Promise.race([
      backgroundWorkflowActivity.task(async () => {
        const stored = await readConsumedMainWorldAssets(owner);
        if (!current() || !stored?.certificate || stored.providerIdentity !== first.providerIdentity ||
            (stored.assets.length === 0) !== first.empty ||
            !sameSessionSnapshot(stored.certificate, first.certificate)) return undefined;
        const initialNetwork = firstNetwork?.permissionCurrent()
          ? readHistoryManifestNetworkScope(firstNetwork.mode) : undefined;
        let networkPermission: (() => boolean) | undefined;
        let networkPermissionPending = initialNetwork !== undefined;
        if (initialNetwork) {
          void observeHistoryManifestNetworkPermission(current, initialNetwork.mode).then((permission) => {
            networkPermission = permission;
            networkPermissionPending = false;
          });
        }
        const readMain = () => chrome.scripting.executeScript<[], unknown>({
          target: { tabId, documentIds: [owner.documentId] },
          world: 'MAIN', files: ['bilibili-main-consumed-proof.js'],
        });
        // This read does not reactivate Agents or claim unavailable frames.
        const readFrames = first.frames && (() =>
          chrome.scripting.executeScript<[null, string, string], AgentFrameTimingObservation | Promise<AgentFrameTimingObservation>>({
            target: { tabId, allFrames: true }, world: 'ISOLATED',
            func: first.frameTiming ? readAgentFrameTimingObservation : readAgentIsolatedDocumentIdentity,
            ...(first.frameTiming && first.frameScanIds && {
              args: [null, AGENT_GLOBAL_KEY, AGENT_BUILD_ID] as [null, string, string],
            }),
          }).catch(() => undefined));
        const frameGeneration = readFrames && agentStateCommitRuntime.sourceGeneration(tabId);
        const [native, frameRows] = await Promise.all([
          readMain(),
          readFrames?.(),
        ]);
        if (!current()) return undefined;
        const fresh = readBilibiliMainEvidenceForScan(native, owner.documentId, owner.pageUrl);
        if (!fresh || fresh.certificate.timeOrigin !== pending.timeOrigin) return undefined;
        const readCompleted = pending.completedResult
          ? () => readCompletedHistoryManifestResult(tabId, pending) : undefined;
        const [storedAfter, lateFrameRows] = await Promise.all([
          storedBefore && readStoredNetworkEvidence(owner, storageAbort.signal, current, readCompleted),
          frameRows && readFrames?.(),
        ]);
        if (!current()) return undefined;
        // Other reads can outlive the first MAIN observation without changing
        // the document identity. Compare a second exact endpoint after them.
        const finalNative = await readMain();
        if (!current()) return undefined;
        const finalMain = readBilibiliMainEvidenceForScan(finalNative, owner.documentId, owner.pageUrl);
        if (!finalMain || finalMain.certificate.timeOrigin !== pending.timeOrigin)
          return undefined;
        const [currentTab, latest] = await Promise.all([
          chrome.tabs.get(tabId), readConsumedMainWorldAssets(owner),
        ]);
        if (!current() || currentTab.id !== tabId || currentTab.active !== false ||
            currentTab.status !== 'complete' || currentTab.pendingUrl !== undefined ||
            currentTab.url !== owner.pageUrl ||
            !sameSessionSnapshot(stored, latest, { ignoreObjectKeyOrder: true })) return undefined;
        // The page request observer is consumed by one read. Keep it alive
        // through the last MAIN, frame and storage checks.
        const pageRequests = first.pageRequests
          ? await readHistoryManifestPageRequests(tabId, owner.documentId, first.pageRequests.nonce, false)
          : undefined;
        if (!current()) return undefined;
        const frameComparison = compareHistoryManifestFrameEndpoints(first, pending.timeOrigin, frameRows, lateFrameRows);
        const finalNetwork = initialNetwork && readHistoryManifestNetworkScope(initialNetwork.mode);
        const comparisonTime = Date.now();
        const storageComparable = storedBefore && storedAfter &&
          storedAfter.observedAt >= storedBefore.observedAt && comparisonTime >= storedAfter.observedAt &&
          comparisonTime < Math.min(storedBefore.expiresAt, storedAfter.expiresAt);
        return {
          main: sameSessionSnapshot(fresh.certificate, first.certificate) &&
            matchesConsumedMainSources(stored, fresh.manifest, owner.pageUrl) &&
            sameSessionSnapshot(finalMain.certificate, first.certificate) &&
            matchesConsumedMainSources(stored, finalMain.manifest, owner.pageUrl),
          ...frameComparison,
          frameGeneration,
          pageRequests: pageRequests && first.pageRequests && pageRequests.pageUrl === owner.pageUrl &&
              pageRequests.timeOrigin === pending.timeOrigin
            ? pageRequests.fetch !== first.pageRequests.observation.fetch || pageRequests.xhr !== first.pageRequests.observation.xhr
            : undefined,
          networkPermissionPending,
          network: initialNetwork && finalNetwork && networkPermission
            ? { initialNetwork, finalNetwork, networkPermission } : undefined,
          storage: storageComparable && storedBefore && storedAfter ? {
            pending: storedBefore.pending === storedAfter.pending,
            catalog: storedBefore.catalog === storedAfter.catalog,
            completedCatalog: storedAfter.completedCatalog,
          } : undefined,
        };
      }),
      new Promise<undefined>((resolve) => {
        deadline = backgroundWorkflowActivity.setTimeout(() => {
          observing = false;
          resolve(undefined);
        }, budgetMs);
      }),
    ]);
    if (!comparison || !current()) return;
    runtimePerformance.count(comparison.main
      ? 'agent.historyManifestPreflightMainCurrent' : 'agent.historyManifestPreflightMainChanged');
    const frameOwnerCurrent = comparison.frameGeneration !== undefined &&
      comparison.frameGeneration === agentStateCommitRuntime.sourceGeneration(tabId);
    const frames = comparison.frames === true && !frameOwnerCurrent ? undefined : comparison.frames;
    const frameTiming = frameOwnerCurrent ? comparison.frameTiming : undefined;
    if (frames !== undefined) runtimePerformance.count(frames
      ? 'agent.historyManifestPreflightFramesCurrent' : 'agent.historyManifestPreflightFramesChanged');
    runtimePerformance.count(frameTiming === undefined ? 'agent.historyManifestPreflightFrameTimingUnavailable'
      : frameTiming ? 'agent.historyManifestPreflightFrameTimingCurrent' : 'agent.historyManifestPreflightFrameTimingChanged');
    if (first.frameScanIds) {
      const frameInputs = frameOwnerCurrent ? comparison.frameInputs : undefined;
      runtimePerformance.count(frameInputs === undefined ? 'agent.historyManifestPreflightFrameInputsUnavailable'
        : frameInputs ? 'agent.historyManifestPreflightFrameInputsCurrent' : 'agent.historyManifestPreflightFrameInputsChanged');
      const framePlayback = frameOwnerCurrent ? comparison.framePlayback : undefined;
      runtimePerformance.count(framePlayback === undefined ? 'agent.historyManifestPreflightFramePlaybackUnavailable'
        : framePlayback ? 'agent.historyManifestPreflightFramePlaybackCurrent'
          : 'agent.historyManifestPreflightFramePlaybackRejected');
    }
    if (first.frameTree) {
      const frameCoverage = frameOwnerCurrent ? comparison.frameCoverage : undefined;
      runtimePerformance.count(frameCoverage === undefined ? 'agent.historyManifestPreflightFrameSlotsUnavailable'
        : frameCoverage ? 'agent.historyManifestPreflightFrameSlotsCurrent'
          : 'agent.historyManifestPreflightFrameSlotsRejected');
    }
    if (first.frameTree || first.frameOwnerCoverage !== undefined) {
      const owners = frameOwnerCurrent ? comparison.frameOwners : undefined;
      runtimePerformance.count(owners === undefined ? 'agent.historyManifestPreflightFrameOwnersUnavailable'
        : owners ? 'agent.historyManifestPreflightFrameOwnersCurrent'
          : 'agent.historyManifestPreflightFrameOwnersRejected');
    }
    runtimePerformance.count(comparison.pageRequests === undefined ? 'agent.historyManifestPreflightPageRequestsUnavailable'
      : comparison.pageRequests ? 'agent.historyManifestPreflightPageRequestsStarted' : 'agent.historyManifestPreflightPageRequestsUnchanged');
    const checkedNetwork = comparison.network;
    const currentNetwork = checkedNetwork?.networkPermission() && firstNetwork?.permissionCurrent()
      ? readHistoryManifestNetworkScope(firstNetwork.mode) : undefined;
    const networkUnchanged = checkedNetwork && currentNetwork && firstNetwork
      ? sameSettledHistoryManifestNetwork(firstNetwork, checkedNetwork.initialNetwork) &&
        sameSettledHistoryManifestNetwork(checkedNetwork.initialNetwork, checkedNetwork.finalNetwork) &&
        sameSettledHistoryManifestNetwork(checkedNetwork.finalNetwork, currentNetwork)
      : undefined;
    if (firstNetwork?.mode === 'absent') {
      runtimePerformance.count('agent.historyManifestPreflightNetworkUnavailable');
      if (networkUnchanged === true)
        runtimePerformance.count('agent.historyManifestPreflightNoWebRequestSource');
    } else {
      runtimePerformance.count(networkUnchanged === undefined ? 'agent.historyManifestPreflightNetworkUnavailable'
        : networkUnchanged ? 'agent.historyManifestPreflightNetworkCurrent' : 'agent.historyManifestPreflightNetworkChanged');
    }
    if (comparison.networkPermissionPending)
      runtimePerformance.count('agent.historyManifestPreflightNetworkPermissionPending');
    if (comparison.storage) {
      runtimePerformance.count(comparison.storage.pending
        ? 'agent.historyManifestPreflightPendingNetworkCurrent' : 'agent.historyManifestPreflightPendingNetworkChanged');
      runtimePerformance.count(comparison.storage.catalog
        ? 'agent.historyManifestPreflightCatalogNetworkCurrent' : 'agent.historyManifestPreflightCatalogNetworkChanged');
    } else runtimePerformance.count('agent.historyManifestPreflightStorageUnavailable');
    const continuity = pending.storedNetworkContinuity?.state();
    const endpointsEqual = comparison.storage?.pending && comparison.storage.catalog;
    runtimePerformance.count(continuity === 'changed' ? 'agent.historyManifestPreflightStorageContinuityChanged'
      : endpointsEqual && continuity === 'unchanged' ? 'agent.historyManifestPreflightStorageContinuityUnchanged'
        : 'agent.historyManifestPreflightStorageContinuityUnavailable');
    let completedCatalog: NonNullable<typeof comparison.storage>['completedCatalog'];
    if (pending.completedResult) {
      completedCatalog = frameOwnerCurrent && endpointsEqual && continuity === 'unchanged' &&
        readCompletedHistoryManifestResult(tabId, pending)
          ? comparison.storage?.completedCatalog : undefined;
      runtimePerformance.count(completedCatalog === 'current' ? 'agent.historyManifestPreflightCompletedCatalogCurrent'
        : completedCatalog === 'changed' ? 'agent.historyManifestPreflightCompletedCatalogChanged'
          : completedCatalog === 'pending' ? 'agent.historyManifestPreflightCompletedCatalogPending'
            : 'agent.historyManifestPreflightCompletedCatalogUnavailable');
    }
    // Count the whole witness from this attempt. Individual positive counters
    // can come from different reads and do not establish joint continuity.
    if (!current()) return;
    const joint = [
      comparison.main, frames, frameTiming,
      frameOwnerCurrent ? comparison.frameInputs : undefined,
      frameOwnerCurrent ? comparison.framePlayback : undefined,
      frameOwnerCurrent ? comparison.frameCoverage : undefined,
      frameOwnerCurrent ? comparison.frameOwners : undefined,
      comparison.pageRequests === undefined ? undefined : !comparison.pageRequests,
      networkUnchanged, comparison.storage?.pending, comparison.storage?.catalog,
      continuity === 'unchanged' ? true : continuity === 'changed' ? false : undefined,
      completedCatalog === undefined ? undefined : completedCatalog === 'current',
    ];
    runtimePerformance.count(joint.includes(false)
      ? 'agent.historyManifestPreflightJointRejected'
      : joint.every((proof) => proof === true)
        ? 'agent.historyManifestPreflightJointCurrent'
        : 'agent.historyManifestPreflightJointUnavailable');
  } catch {
    // Optional evidence does not change the normal Dock scan or response.
  } finally {
    observing = false;
    storageAbort.abort();
    retireHistoryManifestStorageContinuity(pending);
    if (deadline !== undefined) backgroundWorkflowActivity.clearTimeout(deadline);
  }
}

function pendingMediaDockSnapshot(
  tabId: number,
  pageUrl: string,
  requestSequence?: number,
): MediaDockResourceSnapshot {
  return {
    status: 'loading',
    products: [],
    message: '页面媒体正在更新',
    navigationEpoch: navigationEpoch(tabId),
    // A pending read that never entered snapshot creation must not claim a
    // publication sequence from a newer request.
    ...(requestSequence === undefined ? {} : { sequence: requestSequence, requestSequence }),
    pageIdentity: siteMediaRouteKey(pageUrl),
  };
}

function recordSettledDockDiscovery(
  tabId: number, state: TabMediaState, discoveryStartedThrough: bigint,
): void {
  const read = mediaDockManifestReads.get(tabId);
  const discovery = read?.discovery;
  if (read && discovery && discovery.order <= discoveryStartedThrough)
    read.completedScan = new WeakRef(state);
}

async function readSettledDockDiscovery(
  tabId: number, recipient: DockHistoryRecipient, state: TabMediaState | undefined,
  ownsRead: (() => boolean) | undefined,
): Promise<TabMediaState | undefined> {
  const read = mediaDockManifestReads.get(tabId);
  const discovery = read?.discovery;
  const completed = read?.completedScan?.deref();
  const coverage = completed && completedTopScanCoverage.get(completed);
  const queue = tabScanFlights.get(tabId);
  const admission = queue && tabScanAdmissions.get(queue);
  if (read !== recipient || !discovery || !completed || !coverage || !queue || !admission ||
      !state || completed.status !== 'ready' || completed.tabId !== tabId ||
      completed.pageUrl !== recipient.pageUrl || completed.mediaEpoch !== discovery.mediaEpoch ||
      coverage.documentId !== recipient.documentId || coverage.mediaEpoch !== discovery.mediaEpoch ||
      discovery.order > coverage.discoveryStartedThrough ||
      coverage.admission.deref() !== admission) return;
  const current = () => {
    // A native commit may carry this read to an equivalent marker while the
    // scan retains the historical marker it actually covered.
    const route = discovery.route;
    return ownsRead?.() === true && mediaDockManifestReads.get(tabId) === read &&
      tabScanFlights.get(tabId) === queue && tabScanAdmissions.get(queue) === admission &&
      !queue.hasActiveFlight() && tabScanIds.get(tabId) === coverage.scanId &&
      tabRouteGenerations.get(tabId) === route &&
      (coverage.route === route || sameSessionSnapshot(coverage.route, route)) &&
      navigationEpoch(tabId) === coverage.navigationEpoch &&
      currentMediaEpoch(tabId) === coverage.mediaEpoch && tabFrameDocuments.get(tabId)?.get(0) === recipient.documentId &&
      !retiredTabDocuments.get(tabId)?.has(recipient.documentId) && !tabsNavigating.has(tabId);
  };
  const sameState = (value: TabMediaState | undefined) =>
    sameSessionSnapshot(completed, value, { ignoreObjectKeyOrder: true, allowUndefined: true });
  if (!current()) return;
  const settled = sameState(state);
  const pending = coverage.pendingScan;
  if (!settled && (
    !pending || state.status !== 'scanning' || state.tabId !== tabId ||
    state.pageUrl !== recipient.pageUrl || state.scanPendingId !== pending.id ||
    state.mediaEpoch !== pending.mediaEpoch
  )) return;
  // The scan can finish while the earlier GET waits for storage. Native
  // readback still has to confirm the same settled tab before using its result.
  const isSettledTab = (tab: chrome.tabs.Tab | undefined): tab is chrome.tabs.Tab =>
    tab?.id === tabId && tab.url === recipient.pageUrl && tab.active === false &&
    tab.status === 'complete' && tab.pendingUrl === undefined;
  let synchronized = state;
  if (!settled) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!isSettledTab(tab) || !current()) return;
    const fresh = await synchronizeStateForRead(tab).catch(() => undefined);
    if (!fresh || !current() || !sameState(fresh)) return;
    synchronized = fresh;
  }
  const catalog = watchTabCatalogContinuity(tabId);
  if (!catalog) return;
  try {
    const latest = await getTabState(tabId, recipient).catch(() => undefined);
    if (!current() || !sameState(latest) || !catalog.current()) return;
    // Keep the stored proof current through the final native tab read.
    const freshTab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!isSettledTab(freshTab) || !current() || !catalog.current()) return;
    return synchronized;
  } finally {
    catalog.release();
  }
}

async function convergedMediaDockSnapshotWorkflowBody(
  tabId: number,
  force: boolean,
  historyRecipient?: DockHistoryRecipient,
  manifestRefresh?: true,
  historyManifestNonce?: string,
  ownsRead: (() => boolean) | undefined = undefined,
  hiddenDiscovery?: { pageUrl: string; completed?: true; mediaEpoch?: number },
): Promise<MediaDockResourceSnapshot> {
  // A superseded manifest read has no snapshot sequence or grant ownership.
  const loading = () => pendingMediaDockSnapshot(tabId, historyRecipient?.pageUrl ?? '');
  const manifestAddress = force && manifestRefresh ? historyRecipient?.pageUrl : undefined;
  let sawStaleTransition = false;
  for (const delayMs of MEDIA_DOCK_STALE_RETRY_DELAYS_MS) {
    await waitForRouteSettlement(delayMs);
    if (ownsRead?.() === false) return loading();
    let pending: HistoryManifestCompletion | undefined;
    try {
      const currentTab = await chrome.tabs.get(tabId);
      if (ownsRead?.() === false) return loading();
      // A same-document seek can change the URL without changing the video.
      // Use the live address for synchronization. This cannot issue grants.
      if (hiddenDiscovery &&
          (currentTab.id !== tabId || !currentTab.url || currentTab.pendingUrl !== undefined ||
            new URL(currentTab.url).origin !== new URL(hiddenDiscovery.pageUrl).origin ||
            siteMediaRouteKey(currentTab.url) !== siteMediaRouteKey(hiddenDiscovery.pageUrl)))
        return loading();
      if (manifestAddress !== undefined && currentTab.url !== manifestAddress) return loading();
      if (
        currentTab.url &&
        currentTab.pendingUrl !== undefined &&
        isBilibiliVideoPage(currentTab.url)
      ) {
        return pendingMediaDockSnapshot(tabId, currentTab.url);
      }
      pending =
        force && manifestRefresh && historyRecipient && typeof historyManifestNonce === 'string'
          ? observeHistoryManifestDockRequest(
              tabId,
              currentTab,
              historyRecipient,
              historyManifestNonce,
              ownsRead,
            )
          : undefined;
      let observation: HistoryManifestScanCommit | undefined;
      let state = await synchronizeStateForRead(currentTab);
      sealHistoryManifestDockRequest(pending);
      if (ownsRead?.() === false) return loading();
      if (currentTab.url && canInject(currentTab.url)) {
        if (force) {
          let covered: TabMediaState | undefined;
          if (manifestRefresh && historyRecipient) {
            if (mediaDockManifestReads.get(tabId)?.completedScan) {
              covered = await readSettledDockDiscovery(tabId, historyRecipient, state, ownsRead);
              if (ownsRead?.() === false) return loading();
            }
            if (!covered && pending?.completionScan) {
              // Keep the ordinary admission decision from before the diagnostic wait.
              await observeHistoryManifestMainBeforeScan(tabId, pending, ownsRead);
            }
          }
          if (ownsRead?.() === false) return loading();
          if (covered) state = covered;
          else {
            if (pending && historyRecipient) {
              state = await scanTab(tabId, true, undefined, historyRecipient, (committed) => {
                observation = committed;
              });
            } else
              state =
                manifestRefresh && historyRecipient
                  ? await scanTab(tabId, true, undefined, historyRecipient)
                  : await scanTab(tabId, true);
          }
        } else if (needsMediaConvergence(state)) state = await scanTab(tabId);
      }
      if (ownsRead?.() === false) return loading();
      // The unopened view has no request to bind cards or grants to. Discovery
      // and its retries still run on the original passive read path.
      if (hiddenDiscovery) {
        if (currentTab.url && canInject(currentTab.url) && state) {
          if (hiddenDiscovery.mediaEpoch !== undefined) {
            const fresh = await chrome.tabs.get(tabId);
            if (!historyRecipient || !ownsRead?.() || currentTab.active !== false ||
                fresh.id !== tabId || fresh.active !== false || fresh.status !== 'complete' ||
                fresh.pendingUrl !== undefined || fresh.url !== currentTab.url ||
                state.status !== 'ready' || state.tabId !== tabId || state.pageUrl !== fresh.url ||
                state.mediaEpoch !== hiddenDiscovery.mediaEpoch ||
                currentMediaEpoch(tabId) !== hiddenDiscovery.mediaEpoch || tabsNavigating.has(tabId) ||
                tabFrameDocuments.get(tabId)?.get(0) !== historyRecipient.documentId ||
                retiredTabDocuments.get(tabId)?.has(historyRecipient.documentId)) return loading();
          }
          hiddenDiscovery.completed = true;
        }
        return loading();
      }
      const snapshot = createMediaDockSnapshot(state, tabId, undefined, historyRecipient, true, undefined, ownsRead);
      if (!pending || !observation) return snapshot;
      const settled = await snapshot;
      const completion = pending;
      const commit = observation;
      // The ready snapshot already passed its publication checks. Keep the
      // optional readback observable without making the reply wait for it.
      void backgroundWorkflowActivity
        .task(() => observeCommittedHistoryManifestScan(tabId, completion, commit, settled))
        .catch(() => undefined);
      return settled;
    } catch (error) {
      if (!(error instanceof StaleTabOperationError)) throw error;
      sawStaleTransition = true;
    } finally {
      releaseHistoryManifestDockRequest(tabId, pending);
    }
  }

  // Route cancellation is an internal control-flow signal, not a user-facing
  // failure. Return a current-generation loading snapshot; PAGE_CHANGED and the
  // generation-aware scan queue will continue convergence automatically.
  if (hiddenDiscovery) return loading();
  const currentTab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (ownsRead?.() === false) return loading();
  if (manifestAddress !== undefined && currentTab?.url !== manifestAddress) return loading();
  if (
    currentTab?.url &&
    isBilibiliVideoPage(currentTab.url) &&
    currentTab.pendingUrl !== undefined
  ) {
    return pendingMediaDockSnapshot(tabId, currentTab.url);
  }
  const latest = await getTabState(tabId);
  if (ownsRead?.() === false) return loading();
  if (!sawStaleTransition)
    return createMediaDockSnapshot(latest, tabId, undefined, undefined, true, undefined, ownsRead);
  let loadingState: TabMediaState | undefined;
  if (currentTab?.url && latest?.pageUrl === currentTab.url) {
    loadingState = { ...latest, status: 'scanning' };
    delete loadingState.error;
  } else if (currentTab?.url) {
    loadingState = createRouteTransitionState(
      tabId,
      currentTab.url,
      currentTab.title || '当前页面',
      latest,
    );
  } else {
    loadingState = latest;
  }
  return createMediaDockSnapshot(loadingState, tabId, undefined, undefined, true, undefined, ownsRead);
}

function mediaDockPresentationRevision(
  revision: string,
  settlement: ReturnType<typeof assessStateSettlement>,
): string {
  return `${revision}:${settlement.status}:${settlement.reason}`;
}

function mediaDockRevision(
  state: TabMediaState,
  products: readonly MediaProduct[],
  forPresentation = false,
): string {
  const cards = products.map((product) => presentMediaProduct(product, undefined, undefined, true));
  const revision = stableId(
    JSON.stringify({
      pageUrl: state.pageUrl,
      mediaEpoch: state.mediaEpoch ?? 0,
      mediaIdentity: mediaDockIdentity(state),
      status: state.status,
      error: state.error ?? '',
      cards,
    }),
  );
  // A retry can settle without changing the product or its download grant.
  return forPresentation && !isYouTubePage(state.pageUrl)
    ? mediaDockPresentationRevision(revision, assessStateSettlement(state.tabId, state, products))
    : revision;
}

type PreparedMediaDockCatalog = {
  state: TabMediaState;
  products: readonly MediaProduct[];
  settlement: ReturnType<typeof assessStateSettlement>;
  grantRevision: string;
  invalidationOnly?: true;
};

async function createMediaDockSnapshot(
  state: Parameters<typeof createMediaDockSnapshotWorkflowBody>[0],
  tabId: Parameters<typeof createMediaDockSnapshotWorkflowBody>[1] = undefined,
  expectedNavigationEpoch: Parameters<typeof createMediaDockSnapshotWorkflowBody>[2] = undefined,
  historyRecipient?: DockHistoryRecipient,
  verifyReadOwner: Parameters<typeof createMediaDockSnapshotWorkflowBody>[4] = undefined,
  preparedCatalog?: PreparedMediaDockCatalog,
  ownsRead?: () => boolean,
): ReturnType<typeof createMediaDockSnapshotWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    createMediaDockSnapshotWorkflowBody(
      state,
      tabId,
      expectedNavigationEpoch,
      historyRecipient,
      verifyReadOwner,
      preparedCatalog,
      ownsRead,
    ),
  );
}

async function createMediaDockSnapshotWorkflowBody(
  state: TabMediaState | undefined,
  tabId = state?.tabId,
  expectedNavigationEpoch = tabId == null ? undefined : navigationEpoch(tabId),
  historyRecipient?: DockHistoryRecipient,
  verifyReadOwner = false,
  preparedCatalog?: PreparedMediaDockCatalog,
  ownsRead?: () => boolean,
): Promise<MediaDockResourceSnapshot> {
  if (tabId != null && ownsRead?.() === false)
    return pendingMediaDockSnapshot(tabId, historyRecipient?.pageUrl ?? state?.pageUrl ?? '');
  const mediaEpoch = state?.mediaEpoch ?? 0;
  const mediaEpochAtStart = state && isBilibiliVideoPage(state.pageUrl)
    ? currentMediaEpoch(state.tabId) : undefined;
  if (state && mediaEpochAtStart !== undefined && mediaEpochAtStart !== UNKNOWN_MEDIA_EPOCH &&
      mediaEpochAtStart !== mediaEpoch)
    return pendingMediaDockSnapshot(state.tabId, state.pageUrl);
  const requestSequence = tabId == null ? undefined : nextMediaDockRequestSequence(tabId);
  const snapshotGeneration =
    tabId == null
      ? {}
      : {
          navigationEpoch: expectedNavigationEpoch ?? navigationEpoch(tabId),
          ...(requestSequence == null ? {} : { sequence: requestSequence, requestSequence }),
          ...(state?.mediaEpoch == null ? {} : { mediaEpoch: state.mediaEpoch }),
          ...(state?.pageUrl
            ? { pageIdentity: siteMediaRouteKey(state.pageUrl) }
            : tabRouteGenerations.get(tabId)?.routeKey
              ? { pageIdentity: tabRouteGenerations.get(tabId)!.routeKey }
              : {}),
        };
  if (!state) {
    return {
      status: 'idle',
      products: [],
      message: '等待识别当前视频',
      ...snapshotGeneration,
    };
  }
  if (isYouTubePage(state.pageUrl)) {
    const inspected = await readYouTubeInspection(state.tabId, state.pageUrl);
    const youtube = inspected?.view;
    const currentTab = await chrome.tabs.get(state.tabId);
    if (
      siteMediaRouteKey(currentTab.url ?? '') !== siteMediaRouteKey(state.pageUrl) ||
      (expectedNavigationEpoch != null &&
        navigationEpoch(state.tabId) !== expectedNavigationEpoch) ||
      (inspected?.documentId && inspected.documentId !== tabFrameDocuments.get(state.tabId)?.get(0))
    )
      throw new StaleTabOperationError();
    if (youtube)
      await serializeTabStateMutation(state.tabId, async () => {
        const current = await getTabState(state.tabId);
        if (
          current &&
          current.pageUrl === state.pageUrl &&
          current.mediaEpoch === state.mediaEpoch &&
          (!inspected.documentId ||
            inspected.documentId === tabFrameDocuments.get(state.tabId)?.get(0))
        )
          await setTabState({ ...current, youtube });
      });
    return {
      status: 'ready',
      products: [],
      ...snapshotGeneration,
      ...(youtube ? { youtube } : {}),
      revision: stableId(JSON.stringify(youtube ?? state.pageUrl)),
      message: youtube ? youTubeStatusText(youtube) : '正在读取当前视频信息。',
    };
  }
  // GET replies can be adopted by the controller. A native reload can become
  // pending before the tabs listener retires the previously committed owner.
  // Pushes remain invalidation signals and do not use this GET read fence.
  const guardRead = verifyReadOwner && mediaEpochAtStart !== undefined;
  const documentAtStart = guardRead ? tabFrameDocuments.get(state.tabId)?.get(0) : undefined;
  const ownsSnapshot = () =>
    ownsRead?.() !== false &&
    (mediaEpochAtStart === undefined || currentMediaEpoch(state.tabId) === mediaEpochAtStart) &&
    (!guardRead || (
      navigationEpoch(state.tabId) === expectedNavigationEpoch &&
      !tabsNavigating.has(state.tabId) &&
      mediaDockRequestSequences.get(state.tabId) === requestSequence &&
      tabFrameDocuments.get(state.tabId)?.get(0) === documentAtStart &&
      (!documentAtStart || !retiredTabDocuments.get(state.tabId)?.has(documentAtStart)) &&
      (!historyRecipient ||
        (historyRecipient.pageUrl === state.pageUrl &&
          (!documentAtStart || historyRecipient.documentId === documentAtStart)))
    ));
  const readOwnerCurrent = async () => {
    const liveTab = await chrome.tabs.get(state.tabId).catch(() => undefined);
    return liveTab?.id === state.tabId && liveTab.url === state.pageUrl &&
      liveTab.pendingUrl === undefined && ownsSnapshot();
  };
  if ((guardRead && !(await readOwnerCurrent())) || !ownsSnapshot()) {
    return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
  }
  const initial =
    !verifyReadOwner &&
    !historyRecipient &&
    tabId === state.tabId &&
    preparedCatalog?.state === state
      ? preparedCatalog
      : undefined;
  const products = initial?.products ?? mediaDockProducts(state);
  const settlement = initial?.settlement ?? assessStateSettlement(state.tabId, state, products);
  const grantRevision = initial?.grantRevision ?? mediaDockRevision(state, products);
  const revision = mediaDockPresentationRevision(grantRevision, settlement);
  const invalidationOnly = initial?.invalidationOnly === true;
  const mediaIdentity = mediaDockIdentity(state);
  if (!ownsSnapshot()) return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
  const grantContext = {
    tabId: state.tabId,
    pageUrl: state.pageUrl,
    mediaEpoch,
    mediaIdentity,
    snapshotRevision: grantRevision,
  };
  if (!invalidationOnly) mediaDockGrantBroker.activateContext(grantContext);
  const requests: MediaDockProductGrantInput[] = [];
  const plans = invalidationOnly ? [] : products.map((product) => {
    const qualityOptions = productQualityOptions(product);
    const selected = productQuality(product, product.defaultQualityId);
    const selectedQualityId = selected?.label ? selected.id : undefined;
    const start = requests.length;
    const fallbackView = qualityOptions.length === 0
      ? presentMediaProduct(product, state.activeMedia?.duration, product.defaultQualityId)
      : undefined;
    const qualities = qualityOptions.length ? qualityOptions.map(({ id }) => id) : [undefined];
    for (const qualityId of qualities) {
      const allowedModes = (fallbackView?.options ?? productDownloadOptions(product, qualityId))
        .filter((option) => option.available !== false)
        .map((option) => option.mode);
      requests.push({
        ...grantContext,
        productId: product.id,
        ...(qualityId !== undefined && { qualityId }),
        allowedModes,
        permissionModes: qualityId !== undefined ? allowedModes : mediaDockPermissionModesForProduct(product),
      });
    }
    return { product, qualityOptions, selectedQualityId, start, fallbackView };
  });
  if (!ownsSnapshot()) return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
  let tokens: string[] = [];
  let overCapacity = false;
  if (!invalidationOnly) {
    try {
      tokens = await mediaDockGrantBroker.issueMany(requests);
    } catch (error) {
      if (!(error instanceof RangeError) || error.message !== 'MEDIA_DOCK_GRANT_BATCH_LIMIT')
        throw error;
      overCapacity = true;
    }
  }
  if (!ownsSnapshot()) return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
  const cards = overCapacity ? [] : plans.map(({ product, qualityOptions, selectedQualityId, start, fallbackView }) => {
    const qualityGrants = qualityOptions.map((quality, index) => ({
      token: tokens[start + index]!,
      id: quality.id,
      label: quality.label,
      ...(quality.detail ? { detail: quality.detail } : {}),
      completeAvailable: quality.completeAvailable,
      ...(quality.dynamicRange ? { dynamicRange: quality.dynamicRange } : {}),
      fidelityState: quality.completeCheckRequired
        ? ('checking' as const)
        : quality.completeAvailable ? ('ready' as const) : ('blocked' as const),
      ...(quality.completeUnavailableReason && {
        completeUnavailableReason: quality.completeUnavailableReason,
        mergeBlockedReason: quality.completeUnavailableReason,
      }),
      ...(quality.completeCheckRequired ? { completeCheckRequired: true } : {}),
      videoOnlyAvailable: quality.videoOnlyAvailable,
    }));
    const defaultIndex = qualityOptions.findIndex((quality) => quality.id === selectedQualityId);
    // Qualified cards use the locale current after persistence, as before.
    const view = fallbackView ?? presentMediaProduct(product, state.activeMedia?.duration, product.defaultQualityId);
    const defaultGrant = qualityGrants[Math.max(0, defaultIndex)];
    return {
      ...view,
      id: product.id,
      renderKey: product.id,
      grantToken: defaultGrant?.token ?? tokens[start]!,
      ...(defaultGrant && { qualities: qualityGrants }),
    };
  });
  if (!ownsSnapshot()) return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
  let publicationState = state;
  if (guardRead) {
    const catalog = watchTabCatalogContinuity(state.tabId);
    if (!catalog) return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
    try {
      const scope = documentAtStart ? { documentId: documentAtStart, pageUrl: state.pageUrl } : undefined;
      const latest = await readTabStateForDockPublication(state.tabId, scope, state).catch(() => undefined);
      if (!latest || !ownsSnapshot() || !catalog.current())
        return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
      // An unchanged catalog may have a newer scan time. Compare the whole
      // body before reusing the already built products for the presentation.
      const before = { ...state, scannedAt: 0 };
      const after = { ...latest, scannedAt: 0 };
      if (!sameSessionSnapshot(before, after, { ignoreObjectKeyOrder: true, allowUndefined: true }) ||
          mediaDockRevision(latest, products, true) !== revision ||
          !(await readOwnerCurrent()) || !catalog.current()) {
        return pendingMediaDockSnapshot(state.tabId, state.pageUrl, requestSequence);
      }
      publicationState = latest;
    } finally {
      catalog.release();
    }
  }
  if (overCapacity) {
    return {
      status: 'error',
      products: [],
      revision,
      error: '当前页面的下载选项超过 64 项，请在单个视频页面打开下载面板。',
      ...snapshotGeneration,
    };
  }
  if (state.status === 'scanning' || settlement.status === 'settling') {
    return {
      status: 'loading',
      products: cards,
      revision,
      message:
        settlement.reason === 'incomplete'
          ? '画面轨道已发现，正在继续匹配当前视频的音轨'
          : '正在识别当前视频的可下载轨道',
      ...snapshotGeneration,
    };
  }
  if (state.status === 'error') {
    return {
      status: 'error',
      products: cards,
      revision,
      error: state.error || '媒体识别暂时失败',
      ...snapshotGeneration,
    };
  }
  if (settlement.status === 'degraded') {
    return {
      status: 'ready',
      products: cards,
      revision,
      message:
        products.length > 0
          ? '已显示找到的媒体轨道，视频和音频信息尚未匹配完整。'
          : '本轮识别已结束，暂未发现可安全下载的成品视频',
      ...snapshotGeneration,
    };
  }
  const historyPublicationId =
    state.status === 'ready' &&
    settlement.status === 'complete' &&
    historyRecipient &&
    recordMediaDockHistoryPublication(
      publicationState,
      historyRecipient,
      expectedNavigationEpoch,
      requestSequence,
      revision,
      grantRevision,
      mediaIdentity,
      cards,
    );
  return {
    status: 'ready',
    products: cards,
    revision,
    message: products.length > 0 ? '视频资源已识别' : '尚未识别到可安全下载的视频资源',
    ...snapshotGeneration,
    ...(historyPublicationId && { historyPublicationId }),
  };
}

/** Record only a ready reply for a live native top-frame GET. Invalidation
 * pushes use the old business path and cannot issue an adoption credential. */
function recordMediaDockHistoryPublication(
  state: TabMediaState,
  recipient: DockHistoryRecipient,
  epoch: number | undefined,
  sequence: number | undefined,
  revision: string,
  grantRevision: string,
  mediaIdentity: string,
  cards: readonly Pick<MediaDockResourceSnapshot['products'][number], 'grantToken' | 'qualities'>[],
): string | undefined {
  const { pageUrl, tabId, mediaEpoch } = state;
  if (
    pageUrl !== recipient.pageUrl ||
    !isBilibiliVideoPage(pageUrl) ||
    tabFrameDocuments.get(tabId)?.get(0) !== recipient.documentId ||
    retiredTabDocuments.get(tabId)?.has(recipient.documentId) ||
    tabsNavigating.has(tabId) ||
    epoch === undefined ||
    navigationEpoch(tabId) !== epoch ||
    mediaEpoch === undefined ||
    currentMediaEpoch(tabId) !== mediaEpoch ||
    sequence === undefined ||
    mediaDockRequestSequences.get(tabId) !== sequence
  )
    return;
  try {
    if (cards.length > 64) return;
    const issued = new Set<string>();
    for (const card of cards) {
      if (!card.grantToken || (card.qualities?.length ?? 0) > 64) return;
      issued.add(card.grantToken);
      for (const quality of card.qualities ?? []) issued.add(quality.token);
      if (issued.size > 64) return;
    }
    const tokens = Object.freeze([...issued]);
    const grantContext = mediaDockGrantBroker.readHistoryContextIdentity(
      {
        tabId,
        pageUrl,
        mediaEpoch,
        mediaIdentity,
        snapshotRevision: grantRevision,
      },
      tokens,
    );
    if (!grantContext) return;
    const id = crypto.randomUUID();
    const captured = captureAgentCommittedState(state);
    if (!validAgentCommitNonce(id) || !captured) return;
    const bytes = captured.bytes + tokens.reduce((sum, token) => sum + 2 * token.length + 16, 0);
    if (bytes > MAX_DOCK_HISTORY_PUBLICATION_BYTES) return;
    let used = 0;
    for (const publication of mediaDockHistoryPublications.values()) used += publication.bytes;
    for (const [oldTab, publication] of mediaDockHistoryPublications) {
      if (
        mediaDockHistoryPublications.size < 64 &&
        used + bytes <= MAX_DOCK_HISTORY_PUBLICATION_BYTES
      )
        break;
      mediaDockHistoryPublications.delete(oldTab);
      used -= publication.bytes;
    }
    mediaDockHistoryPublications.set(
      tabId,
      Object.freeze({
        ...recipient,
        id,
        navigationEpoch: epoch,
        mediaEpoch,
        sequence,
        revision,
        grantContext,
        tokens,
        state: captured.state,
        bytes,
      }),
    );
    return id;
  } catch {
    // A diagnostic proof cannot interfere with delivering the ordinary snapshot.
    return undefined;
  }
}

async function pushMediaDockSnapshot(
  tabId: Parameters<typeof pushMediaDockSnapshotWorkflowBody>[0],
  providedState?: Parameters<typeof pushMediaDockSnapshotWorkflowBody>[1],
  force: Parameters<typeof pushMediaDockSnapshotWorkflowBody>[2] = undefined,
): ReturnType<typeof pushMediaDockSnapshotWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    pushMediaDockSnapshotWorkflowBody(tabId, providedState, force),
  );
}

async function pushMediaDockSnapshotWorkflowBody(
  tabId: number,
  providedState?: TabMediaState,
  force = false,
): Promise<void> {
  const expectedNavigationEpoch = navigationEpoch(tabId);
  const state = providedState ?? (await getTabState(tabId));
  if (navigationEpoch(tabId) !== expectedNavigationEpoch) return;
  const liveMediaEpoch = state && isBilibiliVideoPage(state.pageUrl) ? currentMediaEpoch(tabId) : undefined;
  const products = state ? mediaDockProducts(state) : [];
  const grantRevision = state ? mediaDockRevision(state, products) : 'idle';
  const settlement =
    state && !isYouTubePage(state.pageUrl)
      ? assessStateSettlement(state.tabId, state, products)
      : undefined;
  const revision = settlement
    ? mediaDockPresentationRevision(grantRevision, settlement)
    : grantRevision;
  if (!force && mediaDockLastPushedRevision.get(tabId)?.revision === revision) return;
  // The Agent uses the revision as an invalidation and obtains grants by GET.
  // Reuse the exact initial catalog here, then confirm the stored revision.
  const snapshot = await createMediaDockSnapshot(
    state,
    tabId,
    expectedNavigationEpoch,
    undefined,
    false,
    state && settlement ? { state, products, settlement, grantRevision, invalidationOnly: true } : undefined,
  );
  const ownsRequest = () =>
    snapshot.requestSequence !== undefined &&
    navigationEpoch(tabId) === expectedNavigationEpoch &&
    (liveMediaEpoch === undefined || currentMediaEpoch(tabId) === liveMediaEpoch) &&
    mediaDockRequestSequences.get(tabId) === snapshot.requestSequence;
  if (!ownsRequest()) return;
  const latest = await getTabState(tabId);
  if (
    !ownsRequest() ||
    (state && !latest) ||
    (latest &&
      (snapshot.pageIdentity !== siteMediaRouteKey(latest.pageUrl) ||
        snapshot.mediaEpoch !== latest.mediaEpoch ||
        revision !== mediaDockRevision(latest, mediaDockProducts(latest), true))) ||
    !ownsRequest()
  ) {
    return;
  }
  // Retire previously issued grants for a changed context after the readback.
  // No grant is minted by an invalidation message.
  if (state && settlement) {
    mediaDockGrantBroker.activateContext({
      tabId: state.tabId,
      pageUrl: state.pageUrl,
      mediaEpoch: state.mediaEpoch ?? 0,
      mediaIdentity: mediaDockIdentity(state),
      snapshotRevision: grantRevision,
    });
  }
  // A scheduled push may read the draft written by this hidden discovery.
  // Only its own active scan can identify the draft. Joining a scan or
  // opening a normal GET with a nonce confers no such ownership.
  const draft = !force && snapshot.status === 'loading' && state?.status === 'scanning' &&
    latest?.status === 'scanning' && state.scanPendingId && latest.scanPendingId === state.scanPendingId &&
    latest.pageUrl === state.pageUrl && settlement?.reason === 'complete' &&
    settlement.status === 'complete' && !settlement.shouldRetry
    ? mediaDockManifestReads.get(tabId) : undefined;
  const pairing = draft?.discoveryOnly && !draft.discovery ? draft.pendingDraft : undefined;
  const proof = draft?.discovery ?? pairing;
  const queue = draft?.discoveryOnly && proof && tabScanFlights.get(tabId);
  const attempt = queue && tabScanPreparations.get(queue)?.attempt;
  const witness = queue && tabScanPendingWrites.get(queue);
  const ownedDraft = draft && proof && queue && attempt && witness &&
    proof.route === tabRouteGenerations.get(tabId) && proof.mediaEpoch === liveMediaEpoch &&
    witness.id === state?.scanPendingId && witness.documentId === draft.documentId &&
    witness.navigationEpoch === expectedNavigationEpoch && witness.mediaEpoch === liveMediaEpoch &&
    witness.pageUrl === draft.pageUrl && witness.scanId === tabScanIds.get(tabId) &&
    attempt.scanId === witness.scanId && attempt.manifestDetectorRead === draft &&
    attempt.pendingWritten && !attempt.adoptedScope && !attempt.expired &&
    queue.hasActiveFlight() && attempt.current();
  let provisional = ownedDraft;
  if (ownedDraft && pairing) {
    const now = Date.now();
    const sender = pairing.sender.deref();
    provisional = Number.isSafeInteger(now) && now >= pairing.observedAt && now < pairing.deadline &&
      mediaDockManifestReads.get(tabId) === draft && draft.pendingDraft === pairing &&
      pairing.route === tabRouteGenerations.get(tabId) &&
      pairing.scanId === witness.scanId && pairing.nonce === draft.manifestDetectorNonce &&
      !!sender && sender === mediaDockRecoverySenders.get(draft) &&
      pairing.route.documentId === draft.documentId && pairing.route.pageUrl === draft.pageUrl &&
      pairing.route.epoch === expectedNavigationEpoch && pairing.route.awaitingAgent === true &&
      pairing.route.awaitingAgentUntil === pairing.deadline &&
      !Object.hasOwn(pairing.route, 'awaitingTabsUntil') &&
      !Object.hasOwn(pairing.route, 'awaitingTrailingTabsUntil') &&
      !Object.hasOwn(pairing.route, 'provisionalDocumentId') &&
      !tabNavigationGateTimers.has(tabId);
  }
  const read = provisional ? draft : !force && snapshot.status === 'ready' && state?.status === 'ready' &&
    settlement?.status === 'complete' ? mediaDockManifestReads.get(tabId) : undefined;
  const nonce = read?.manifestDetectorNonce;
  const scoped = read && nonce && read.pageUrl === state?.pageUrl &&
    snapshot.mediaEpoch !== undefined && snapshot.mediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    snapshot.mediaEpoch === liveMediaEpoch &&
    tabFrameDocuments.get(tabId)?.get(0) === read.documentId &&
    !retiredTabDocuments.get(tabId)?.has(read.documentId) && !tabsNavigating.has(tabId)
    ? { nonce, documentId: read.documentId, route: tabRouteGenerations.get(tabId) } : undefined;
  // Only a complete catalog can wait without a discovery pass.
  const deferIfHidden = !force && !read && snapshot.status === 'ready' &&
    state?.status === 'ready' && settlement?.reason === 'complete' &&
    liveMediaEpoch !== undefined && liveMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    snapshot.mediaEpoch === liveMediaEpoch && !tabsNavigating.has(tabId);
  const pending = !force && snapshot.status === 'loading' && state?.status === 'ready' &&
    settlement?.status === 'settling' && settlement.reason === 'incomplete' && settlement.shouldRetry &&
    liveMediaEpoch !== undefined && liveMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    snapshot.mediaEpoch === liveMediaEpoch && !tabsNavigating.has(tabId) && !mediaDockManifestReads.has(tabId)
    ? mediaSettlementRetries.get(tabId) : undefined;
  // A passive scan can transiently publish "loading" for an otherwise
  // complete catalog. Keep the same immediate convergence work in the
  // Worker if the exact hidden document still has no card consumer.
  const continueHiddenRead = !force && state?.status === 'scanning' && snapshot.status === 'loading' &&
    settlement?.status === 'complete' && settlement.reason === 'complete' && !settlement.shouldRetry &&
    liveMediaEpoch !== undefined && liveMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    snapshot.mediaEpoch === liveMediaEpoch && !tabsNavigating.has(tabId) && !mediaDockManifestReads.has(tabId);
  const documentId = continueHiddenRead ||
    (pending && !pending.running && pending.timer != null && pending.key === settlement?.key)
    ? tabFrameDocuments.get(tabId)?.get(0) : undefined;
  const discoverForHidden = documentId && !retiredTabDocuments.get(tabId)?.has(documentId)
    ? documentId : undefined;
  // A complete event can lag behind the transition's publication timer.
  // Do not invent a media epoch or suppress delivery to a real reload.
  const transition = !force && liveMediaEpoch === UNKNOWN_MEDIA_EPOCH &&
    state?.status === 'scanning' && !state.scanPendingId && state.mediaEpoch === undefined &&
    snapshot.status === 'loading' && !Object.hasOwn(snapshot, 'mediaEpoch') &&
    snapshot.products.length === 0 && !mediaDockManifestReads.has(tabId) && tabsNavigating.has(tabId)
    ? sameAddressLoadingDocuments.get(tabId) : undefined;
  const keepQueuedInitialRead = transition && !transition.readmitted &&
    transition.epoch === expectedNavigationEpoch && transition.pageUrl === state?.pageUrl &&
    transition.committedLoadingState?.scannedAt === state?.scannedAt &&
    transition.committedLoadingState?.status === 'scanning' &&
    retiredTabDocuments.get(tabId)?.has(transition.documentId) && !tabFrameDocuments.get(tabId)?.get(0);
  const request: AgentRequest = {
    type: 'AGENT_SET_MEDIA_PRODUCTS',
    snapshot: !scoped ? snapshot : provisional
      ? { ...snapshot, pendingHistoryScanNonce: scoped.nonce }
      : { ...snapshot, pendingHistoryReadNonce: scoped.nonce },
    ...(deferIfHidden && { deferIfHidden: true }),
    ...(keepQueuedInitialRead && { keepQueuedInitialRead: true }),
    ...(discoverForHidden && { discoverForHidden: true }),
    ...(discoverForHidden && continueHiddenRead && { continueHiddenRead: true }),
  };
  const destination = scoped?.documentId ?? discoverForHidden;
  const response = (await chrome.tabs
    .sendMessage(tabId, request, destination ? { documentId: destination } : { frameId: 0 })
    .catch(() => undefined)) as ApiResponse<unknown> | undefined;
  // A reply confirms delivery to that particular reader. A replacement
  // at the same URL may still need the same revision.
  const ownsPush = () => ownsRequest() &&
    (!destination || (tabFrameDocuments.get(tabId)?.get(0) === destination &&
      !retiredTabDocuments.get(tabId)?.has(destination) && !tabsNavigating.has(tabId))) &&
    (!scoped || (mediaDockManifestReads.get(tabId) === read &&
      read?.manifestDetectorNonce === scoped.nonce && read.documentId === scoped.documentId &&
      read.pageUrl === state?.pageUrl && tabRouteGenerations.get(tabId) === scoped.route));
  // The provisional delivery cannot acknowledge a settled revision.
  if (response?.ok && ownsPush() && !(scoped && provisional)) {
    const pushed = {
      revision,
      requestSequence: snapshot.requestSequence,
      navigationEpoch: expectedNavigationEpoch,
      mediaEpoch: snapshot.mediaEpoch,
      pageIdentity: snapshot.pageIdentity,
    };
    mediaDockLastPushedRevision.set(tabId, pushed);
    void pushDownloadActivity(tabId).catch(() => undefined);
    if (discoverForHidden && response.data === 'discover-hidden' && state) {
      const discovery: { pageUrl: string; completed?: true } = { pageUrl: state.pageUrl };
      try {
        await convergedMediaDockSnapshotWorkflowBody(
          tabId, false, undefined, undefined, undefined, ownsPush, discovery,
        );
      } finally {
        // An interrupted lookup must not suppress the next notice, nor retire
        // a replacement that arrived during this asynchronous handoff.
        if (!discovery.completed && mediaDockLastPushedRevision.get(tabId) === pushed)
          mediaDockLastPushedRevision.delete(tabId);
      }
    }
  }
}

function scheduleMediaDockSnapshot(tabId: number): void {
  const epoch = navigationEpoch(tabId);
  const previous = mediaDockPushTimers.get(tabId);
  if (previous) {
    mediaDockPushTimers.delete(tabId);
    backgroundWorkflowActivity.clearTimeout(previous.handle);
    if (navigationEpoch(tabId) !== epoch || mediaDockPushTimers.has(tabId)) return;
  }
  const timer = {
    handle: backgroundWorkflowActivity.setTimeout(() => {
      if (mediaDockPushTimers.get(tabId) !== timer) return;
      mediaDockPushTimers.delete(tabId);
      // A delayed callback must not read the next navigation's scanning
      // draft. That navigation schedules its own publication.
      if (navigationEpoch(tabId) !== epoch) return;
      void pushMediaDockSnapshot(tabId).catch(() => undefined);
    }, 80),
  };
  const registered = mediaDockPushTimers.get(tabId);
  if (registered || navigationEpoch(tabId) !== epoch) {
    if (registered?.handle !== timer.handle) backgroundWorkflowActivity.clearTimeout(timer.handle);
    return;
  }
  mediaDockPushTimers.set(tabId, timer);
}

const resourceCenterPresence = createWorkerResourceCenterPresence({
  setTimeout: (callback, delay) => backgroundWorkflowActivity.setTimeout(callback, delay),
  clearTimeout: (timer) => backgroundWorkflowActivity.clearTimeout(timer),
  setDockSuppressed: setMediaDockSuppressed,
});

async function setMediaDockSuppressed(
  tabId: Parameters<typeof setMediaDockSuppressedWorkflowBody>[0],
  suppressed: Parameters<typeof setMediaDockSuppressedWorkflowBody>[1],
): ReturnType<typeof setMediaDockSuppressedWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    setMediaDockSuppressedWorkflowBody(tabId, suppressed),
  );
}

async function setMediaDockSuppressedWorkflowBody(
  tabId: number,
  suppressed: boolean,
): Promise<void> {
  const request: AgentRequest = {
    type: 'AGENT_SET_MEDIA_DOCK',
    mode: suppressed ? 'suppressed' : 'launcher',
  };
  await chrome.tabs.sendMessage(tabId, request, { frameId: 0 }).catch(() => undefined);
}

// One short-lived acknowledgement per existing document map. No timer or
// media payload is retained. An overlapping write invalidates both attempts.
const badgeWrites = new WeakMap<Map<number, string>, {
  pending: number;
  overlapping: boolean;
  confirmed?: { documentId: string; epoch: number; media: number; pageUrl: string; text: string; at: number };
}>();

async function updateBadge(tabId: number, state?: TabMediaState, ownsState?: () => boolean): Promise<void> {
  if (ownsState && !ownsState()) return;
  const count = state?.assets.length ?? 0;
  const text = count > 0 ? String(Math.min(count, 999)) : '';
  const documents = tabFrameDocuments.get(tabId);
  const documentId = documents?.get(0);
  const epoch = navigationEpoch(tabId);
  const media = currentMediaEpoch(tabId);
  const current = () => {
    const route = tabRouteGenerations.get(tabId);
    return !ownsState && !!documentId && state?.status === 'ready' && state.tabId === tabId &&
      media >= 0 && state.mediaEpoch === media && currentMediaEpoch(tabId) === media &&
      navigationEpoch(tabId) === epoch && !tabsNavigating.has(tabId) &&
      tabFrameDocuments.get(tabId) === documents && documents?.get(0) === documentId &&
      !retiredTabDocuments.get(tabId)?.has(documentId) && route?.documentId === documentId &&
      route.epoch === epoch && route.awaitingAgent === false &&
      route.awaitingAgentUntil === undefined && route.awaitingTabsUntil === undefined &&
      route.awaitingTrailingTabsUntil === undefined && route.provisionalDocumentId === undefined &&
      route.pageUrl === state.pageUrl && isBilibiliVideoPage(state.pageUrl);
  };
  const writes = documents && (badgeWrites.get(documents) ?? { pending: 0, overlapping: false });
  const at = performance.now();
  const prior = writes?.confirmed;
  if (prior && prior.documentId === documentId && prior.epoch === epoch && prior.media === media &&
      prior.pageUrl === state?.pageUrl && prior.text === text &&
      at >= prior.at && at - prior.at < 80 && current()) return;
  const eligible = documents && writes && !writes.pending && current();
  if (documents && writes) {
    delete writes.confirmed;
    writes.overlapping = writes.pending > 0;
    writes.pending++;
    badgeWrites.set(documents, writes);
  }
  try {
    await chrome.action.setBadgeText({ tabId, text });
    if (count > 0 && (!ownsState || ownsState())) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#6857F5' });
    }
    if (eligible && documentId && state && writes && !writes.overlapping && current()) {
      writes.confirmed = { documentId, epoch, media, pageUrl: state.pageUrl, text, at };
    }
  } finally {
    if (writes) writes.pending--;
  }
}

const CAPTURE_QUIET_WINDOW_MS = 900;
const CAPTURE_TIMEOUT_MS = 2 * 60_000;
interface CaptureAnalysisTimer {
  captureId: string;
  generation: number;
  timer: ReturnType<typeof setTimeout>;
}

const captureAnalysisTimers = new Map<number, CaptureAnalysisTimer>();
const captureTimeoutTimers = new Map<
  number,
  { captureId: string; timer: ReturnType<typeof setTimeout> }
>();
const captureObservationGenerations = new Map<number, number>();
// Object identity separates successive reloads even at the same URL and epoch.
interface CaptureReload {
  captureId: string;
  url: string;
  phase: 'preparing' | 'dispatch' | 'loading';
}
const captureReloadTabs = new Map<number, CaptureReload>();

const captureObservationAdmission = createCaptureObservationAdmission((owner, cause = 'overload') =>
  captureObservationRouting.fail(owner, (target) => failOverloadedCapture(target, cause)),
);
const captureObservationRouting = createCaptureObservationRouting(captureObservationAdmission);
setCaptureSessionOwnerRetirementHandler((owner) => captureObservationAdmission.retire(owner));

function sameCaptureObservationOwner(
  left: BlobCaptureSessionOwner,
  right: BlobCaptureSessionOwner,
): boolean {
  return (
    left.id === right.id &&
    left.documentId === right.documentId &&
    left.binding.tabId === right.binding.tabId &&
    left.binding.frameId === right.binding.frameId &&
    left.binding.blobAssetId === right.binding.blobAssetId &&
    left.binding.elementId === right.binding.elementId
  );
}

function retireCaptureObservationForTab(tabId: number): void {
  captureReloadTabs.delete(tabId);
  const owner = peekCaptureSessionOwnerForTab(tabId);
  if (owner) captureObservationRouting.retire(owner.id);
}

/** Kept independently of request bodies: control notices can outlive normal
 * work after an actual native failure. Only known ownership scalars survive.
 */
function createCaptureObservationFence(
  tabId: number,
  frameId: number,
  mediaEpoch: number | undefined,
  expectedNavigationEpoch: number,
  nativeDocumentId: string,
): () => boolean {
  return () => {
    const liveDocumentId = tabFrameDocuments.get(tabId)?.get(frameId);
    return (
      navigationEpoch(tabId) === expectedNavigationEpoch &&
      (mediaEpoch == null || currentMediaEpoch(tabId) === mediaEpoch) &&
      (!liveDocumentId || liveDocumentId === nativeDocumentId) &&
      !retiredTabDocuments.get(tabId)?.has(nativeDocumentId)
    );
  };
}

async function failOverloadedCapture(
  owner: BlobCaptureSessionOwner,
  cause: CaptureObservationFailureCause = 'overload',
): Promise<'committed' | 'stale'> {
  const tabId = owner.binding.tabId;
  const expectedEpoch = navigationEpoch(tabId);
  const code =
    cause === 'persistence'
      ? 'CAPTURE_OBSERVATION_PERSISTENCE_FAILED'
      : 'CAPTURE_OBSERVATION_OVERLOADED';
  const failed = await mutateCaptureSessions((registry) => {
    const current = registry.getOwner(owner.id);
    if (
      !current ||
      !sameCaptureObservationOwner(current, owner) ||
      navigationEpoch(tabId) !== expectedEpoch
    )
      return undefined;
    if (current.state === 'resolved' || current.state === 'cancelled') return undefined;
    if (current.state === 'failed') {
      const existing = registry.get(current.id);
      return existing?.failure?.code === code ? existing : undefined;
    }
    return registry.transition(current.id, 'failed', {
      failure: {
        code,
        message: cause === 'persistence' ? CAPTURE_PERSISTENCE_MESSAGE : CAPTURE_OVERLOAD_MESSAGE,
        retryable: true,
      },
    });
  });
  if (!failed) return 'stale';
  clearCaptureAnalysisTimer(tabId, owner.id);
  clearCaptureTimeout(tabId, owner.id);
  await publishCaptureSession(failed);
  return 'committed';
}

function clearCaptureAnalysisTimer(tabId: number, captureId?: string): void {
  const scheduled = captureAnalysisTimers.get(tabId);
  if (!scheduled || (captureId != null && scheduled.captureId !== captureId)) return;
  backgroundWorkflowActivity.clearTimeout(scheduled.timer);
  captureAnalysisTimers.delete(tabId);
}

function clearCaptureTimeout(tabId: number, captureId?: string): void {
  const scheduled = captureTimeoutTimers.get(tabId);
  if (!scheduled || (captureId != null && scheduled.captureId !== captureId)) return;
  backgroundWorkflowActivity.clearTimeout(scheduled.timer);
  captureTimeoutTimers.delete(tabId);
}

async function failCaptureOnTimeout(
  tabId: Parameters<typeof failCaptureOnTimeoutWorkflowBody>[0],
  captureId: Parameters<typeof failCaptureOnTimeoutWorkflowBody>[1],
): ReturnType<typeof failCaptureOnTimeoutWorkflowBody> {
  return backgroundWorkflowActivity.task(() => failCaptureOnTimeoutWorkflowBody(tabId, captureId));
}

async function failCaptureOnTimeoutWorkflowBody(tabId: number, captureId: string): Promise<void> {
  clearCaptureAnalysisTimer(tabId, captureId);
  clearCaptureTimeout(tabId, captureId);
  const failed = await mutateCaptureSessions((registry) => {
    const current = registry.get(captureId);
    if (!current || current.binding.tabId !== tabId) return undefined;
    if (
      current.state === 'resolved' ||
      current.state === 'failed' ||
      current.state === 'cancelled'
    ) {
      return current;
    }
    return registry.transition(captureId, 'failed', {
      failure: {
        code: 'CAPTURE_TIMEOUT',
        message: '查找媒体地址超时，请重新开始并从头播放视频。',
        retryable: true,
      },
    });
  });
  if (failed) await publishCaptureSession(failed);
}

function scheduleCaptureTimeout(
  tabId: number,
  captureId: string,
  delay = CAPTURE_TIMEOUT_MS,
): void {
  clearCaptureTimeout(tabId);
  const timer = backgroundWorkflowActivity.setTimeout(
    () => {
      const scheduled = captureTimeoutTimers.get(tabId);
      if (!scheduled || scheduled.captureId !== captureId || scheduled.timer !== timer) return;
      captureTimeoutTimers.delete(tabId);
      if (captureReloadTabs.get(tabId)?.captureId === captureId) captureReloadTabs.delete(tabId);
      void failCaptureOnTimeout(tabId, captureId).catch(() => undefined);
    },
    Math.max(1, delay),
  );
  captureTimeoutTimers.set(tabId, { captureId, timer });
}

function bumpCaptureObservationGeneration(tabId: number): number {
  invalidateAgentStateCommit(tabId);
  const next = (captureObservationGenerations.get(tabId) ?? 0) + 1;
  captureObservationGenerations.set(tabId, next);
  return next;
}

function captureMessage(
  session: BlobCaptureSession,
  candidateCount: number,
  hasPlaylist: boolean,
  hasPair: boolean,
): string | undefined {
  switch (session.state) {
    case 'permission_required':
      return '需要完整检测权限，才能观察播放器从其他 CDN 域名加载的媒体请求。';
    case 'reload_required':
      return '已获得权限。刷新页面后，FoxFetch 将从播放开始时收集媒体地址。';
    case 'waiting_for_playback':
      return '实时监听已经开启，请播放或拖动一下视频；若仍无结果，再使用刷新重试。';
    case 'capturing':
      if (hasPlaylist) return '已发现分片媒体清单，正在继续寻找可直接读取的音视频轨。';
      if (candidateCount > 0) return `已找到 ${candidateCount} 个媒体来源，正在匹配视频和音频。`;
      return '请播放视频几秒，FoxFetch 会自动识别播放器发起的媒体请求。';
    case 'analyzing':
      return '正在去重 Range 请求并确认最可靠的下载组合。';
    case 'resolved':
      if (session.observations.length === 0 && hasPair) {
        return '已直接复用当前标签页刚捕获的视频轨和音频轨，无需重新刷新页面。';
      }
      return hasPair
        ? '已找到分离的视频轨和音频轨，将在合并工作台中自动封装。'
        : '已找到一个高置信度的直接媒体源。';
    case 'failed':
      return session.failure?.message;
    case 'cancelled':
      return '已停止查找媒体地址，正在清除临时请求信息。';
  }
}

function sourceCaptureView(session: BlobCaptureSession, state: TabMediaState): SourceCaptureView {
  if (session.recoveryRequired)
    return {
      id: session.id,
      tabId: session.binding.tabId,
      blobAssetId: session.binding.blobAssetId,
      status: 'recovery_required',
      startedAt: session.createdAt,
      updatedAt: session.updatedAt,
      observationCount: session.recoveryRequired.observationCount,
      candidateCount: 0,
      message: CAPTURE_RECOVERY_MESSAGE,
    };
  const boundKind = state.assets.find((asset) => asset.id === session.binding.blobAssetId)?.kind;
  const resolution = resolveCaptureSessionMedia(
    session,
    {
      pageUrl: state.pageUrl,
      pageTitle: state.pageTitle,
      ...(boundKind === 'video' || boundKind === 'audio' ? { expectedKind: boundKind } : {}),
    },
    session.state === 'resolved',
  );
  const resolvedAssets = session.resolvedAssetIds
    .map((id) => state.assets.find((asset) => asset.id === id))
    .filter((asset): asset is MediaAsset => Boolean(asset));
  const video = resolvedAssets.find((asset) => asset.kind === 'video');
  const audio = resolvedAssets.find((asset) => asset.kind === 'audio');
  const hasPair = Boolean(video && audio);
  const direct = hasPair ? undefined : resolvedAssets[0];
  const message = captureMessage(
    session,
    resolution.candidateCount,
    resolution.hasPlaylist,
    hasPair,
  );
  return {
    id: session.id,
    tabId: session.binding.tabId,
    blobAssetId: session.binding.blobAssetId,
    status: session.state,
    startedAt: session.createdAt,
    updatedAt: session.updatedAt,
    observationCount: session.observations.length,
    candidateCount: Math.max(resolution.candidateCount, resolvedAssets.length),
    ...(direct ? { directAssetId: direct.id } : {}),
    ...(video && audio ? { videoAssetId: video.id, audioAssetId: audio.id } : {}),
    ...(message ? { message } : {}),
    ...(session.failure ? { error: session.failure.message } : {}),
  };
}

async function publishCaptureSession(
  session: BlobCaptureSession,
  assets: readonly MediaAsset[] = [],
): Promise<SourceCaptureView> {
  // The state and capture queues release before badge and broadcast ACKs.
  const ticket = backgroundWorkflowActivity.begin();
  try {
    if (session.recoveryRequired && assets.length > 0) throw new CaptureRecoveryRequiredError();
    const guard = session.recoveryRequired ? withRecoveryCaptureView : withCurrentCaptureSession;
    const tabId = session.binding.tabId;
    const expectedNavigationEpoch = navigationEpoch(tabId);
    const expectedEpoch = currentMediaEpoch(tabId);
    const frameId = session.binding.frameId;
    const expectedDocument = tabFrameDocuments.get(tabId)?.get(frameId);
    const assertNavigationOwner = () => {
      if (tabsNavigating.has(tabId) || navigationEpoch(tabId) !== expectedNavigationEpoch ||
          currentMediaEpoch(tabId) !== expectedEpoch ||
          tabFrameDocuments.get(tabId)?.get(frameId) !== expectedDocument ||
          (expectedDocument && session.documentId && session.documentId !== expectedDocument)) {
        throw new StaleTabOperationError();
      }
    };
    const state = await serializeTabStateMutation(tabId, async () => {
      const tab = await chrome.tabs.get(tabId);
      const current = await getTabState(tabId);
      return guard(session, async () => {
        assertNavigationOwner();
        if (tab.id !== tabId || !tab.url || (current && (
          current.tabId !== tabId || current.pageUrl !== tab.url ||
          (expectedEpoch !== UNKNOWN_MEDIA_EPOCH && current.mediaEpoch !== undefined &&
            current.mediaEpoch !== expectedEpoch)
        ))) throw new StaleTabOperationError();
        const assetMap = new Map((current?.assets ?? []).map((asset) => [asset.id, asset]));
        for (const asset of assets) {
          const previous = assetMap.get(asset.id);
          assetMap.set(asset.id, previous ? mergeMediaAssets(previous, asset) : asset);
        }
        const base: TabMediaState = {
          tabId,
          pageUrl: current?.pageUrl || tab.url || '',
          pageTitle: current?.pageTitle || tab.title || '当前页面',
          scannedAt: Date.now(),
          status: current?.status === 'error' ? 'ready' : (current?.status ?? 'idle'),
          assets: [...assetMap.values()]
            .sort((left, right) => right.discoveredAt - left.discoveredAt)
            .slice(0, MAX_ASSETS_PER_TAB),
          mediaElements: current?.mediaElements ?? [],
          ...(current?.mediaEpoch == null ? {} : { mediaEpoch: current.mediaEpoch }),
          ...(current?.activeMedia ? { activeMedia: current.activeMedia } : {}),
          ...(current?.providerIdentity !== undefined ? { providerIdentity: current.providerIdentity } : {}),
          ...(current?.status === 'scanning' && typeof current.scanPendingId === 'string' &&
            current.scanPendingId.length > 0 && current.scanPendingId.length <= 128
            ? { scanPendingId: current.scanPendingId } : {}),
        };
        const artwork = validateBoundMediaArtwork(current?.artwork, base);
        if (artwork) base.artwork = artwork;
        const next: TabMediaState = { ...base, sourceCapture: sourceCaptureView(session, base) };
        // The tab queue and exact capture registry guard own this source through
        // settlement. Project only after admission and publish the real commit:
        // quota reclamation may have reduced assets from the proposed state.
        const committed = await setOwnedTabState(next, assertNavigationOwner);
        assertNavigationOwner();
        return committed;
      });
    });
    if (!state) throw new StaleTabOperationError();
    const publishEffect = async (effect: () => Promise<void>) => {
      let pending: Promise<void> | undefined;
      const current = await guard(session, () => {
        assertNavigationOwner();
        // Start dispatch while ownership is checked, but do not hold the registry
        // queue while waiting for badge or Port acknowledgements.
        pending = effect();
        return true;
      });
      if (!current) throw new StaleTabOperationError();
      await pending;
      assertNavigationOwner();
    };
    await publishEffect(() => updateBadge(tabId, state));
    await publishEffect(() => broadcast({ type: 'TAB_STATE_UPDATED', state }));
    return state.sourceCapture!;
  } finally {
    backgroundWorkflowActivity.end(ticket);
  }
}

async function clearCaptureView(
  tabId: number,
  expected: string | SourceCaptureView,
): Promise<void> {
  const ticket = backgroundWorkflowActivity.begin();
  try {
    const expectedEpoch = navigationEpoch(tabId);
    const ownsNavigation = () =>
      !tabsNavigating.has(tabId) && navigationEpoch(tabId) === expectedEpoch;
    let publication: Promise<void> | undefined;
    await serializeTabStateMutation(tabId, async () => {
      const current = await getTabState(tabId);
      if (!ownsNavigation() || !current?.sourceCapture) return;
      const matches =
        typeof expected === 'string'
          ? current.sourceCapture.id === expected
          : sameSessionSnapshot(current.sourceCapture, expected);
      if (!matches) return;
      const next: TabMediaState = { ...current };
      delete next.sourceCapture;
      const committed = await setOwnedTabState(next, () => {
        if (!ownsNavigation()) throw new StaleTabOperationError();
      });
      // Start only the owned notification inside the tab queue; acknowledgements
      // must not keep later tab mutations waiting. Accepted writes are not undone.
      if (ownsNavigation())
        publication = broadcast({ type: 'TAB_STATE_UPDATED', state: committed });
    });
    await publication;
  } finally {
    backgroundWorkflowActivity.end(ticket);
  }
}

const mergeJobStore = new ChromeMergeJobStore(
  chrome.storage.local,
  budgetedSessionStorage,
  Date.now,
  verifyLegacyBilibiliMergeJob,
);

async function verifyLegacyBilibiliMergeJob(job: MergeJob): Promise<MergeJob | undefined> {
  const tabId = job.ownerTabId;
  if (tabId == null || !job.ownerPageUrl || job.ownerMediaEpoch == null) return undefined;
  const documentId = tabFrameDocuments.get(tabId)?.get(0);
  const epoch = navigationEpoch(tabId);
  if (!documentId || tabsNavigating.has(tabId) || retiredTabDocuments.get(tabId)?.has(documentId))
    return undefined;
  const state = await getTabState(tabId);
  if (
    !state?.providerIdentity ||
    state.pageUrl !== job.ownerPageUrl ||
    state.mediaEpoch !== job.ownerMediaEpoch
  )
    return undefined;
  try {
    await assertTabOperationCurrent(tabId, epoch, job.ownerPageUrl, job.ownerMediaEpoch);
    const bound = await bindLegacyBilibiliSources(
      job,
      mediaDockProducts(state),
      documentId,
      state.providerIdentity,
    );
    if (!bound) return undefined;
    await assertTabOperationCurrent(tabId, epoch, job.ownerPageUrl, job.ownerMediaEpoch);
    const latest = await getTabState(tabId);
    if (
      tabFrameDocuments.get(tabId)?.get(0) !== documentId ||
      retiredTabDocuments.get(tabId)?.has(documentId) ||
      !latest ||
      latest.pageUrl !== state.pageUrl ||
      latest.mediaEpoch !== state.mediaEpoch ||
      latest.providerIdentity !== state.providerIdentity
    )
      return undefined;
    // A digest await cannot license a subsequently replaced representation.
    if (!bilibiliSourcesStillObserved(bound, mediaDockProducts(latest))) return undefined;
    // Same-URL reloads can finish before onUpdated/AGENT_READY updates our maps.
    // Ask Chrome which document actually owns frame 0; URL equality and the
    // cached document ID alone cannot prove that the old document still exists.
    const [liveDocument] = await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [0] },
        world: 'ISOLATED',
        func: () => location.href,
      })
      .catch(() => []);
    if (
      liveDocument?.documentId !== documentId ||
      liveDocument.result !== job.ownerPageUrl ||
      navigationEpoch(tabId) !== epoch ||
      tabsNavigating.has(tabId) ||
      tabFrameDocuments.get(tabId)?.get(0) !== documentId ||
      retiredTabDocuments.get(tabId)?.has(documentId)
    )
      return undefined;
    return { ...job, ...bound };
  } catch (error) {
    if (error instanceof StaleTabOperationError) return undefined;
    throw error;
  }
}

async function assertMergeSourceProof(job: MergeJob): Promise<void> {
  if (
    isBilibiliMergeJob(job) &&
    (!hasRetainedMergeJobSources(job) || !(await verifyBilibiliJobSources(job)))
  )
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
}
const mergeDockGrantBroker = new MergeDockGrantBroker();
const mergeDirectoryPolicyQueue = new MergeDirectoryPolicyQueue();
const mergeDirectoryHandleStore = new ExtensionDirectoryHandleStore({
  origin: chrome.runtime.getURL(''),
});
const mergeDirectoryPickerSessionBroker = new MergeDirectoryPickerSessionBroker(
  undefined,
  undefined,
  undefined,
  (sessionId) =>
    mergeDirectoryHandleStore.removeStaged(`pending-${sessionId}`, { includeLegacyPending: true }),
);
// Progress can stop without a final dock publication. Retain only one throttle
// window after each commit, independently of delivery or the job's lifetime.
function createMergeProgressWindow() {
  type Publication = { operationId: string | undefined; at: number };
  const entries = new Map<string, Publication & { expires: number }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  function sweep() {
    timer = undefined;
    const now = performance.now();
    for (const [id, entry] of entries) {
      if (entry.expires > now) {
        timer = setTimeout(sweep, Math.ceil(entry.expires - now));
        return;
      }
      entries.delete(id);
    }
  }
  return {
    get size() { return entries.size; },
    get(id: string) { return entries.get(id); },
    set(id: string, value: Publication) {
      // Reinsert updates at the tail so the earliest expiration stays first.
      entries.delete(id);
      entries.set(id, { ...value, expires: performance.now() + 300 });
      if (timer === undefined) timer = setTimeout(sweep, 300);
    },
    delete(id: string) {
      entries.delete(id);
      if (!entries.size && timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
const mergeProgressPublishedAt = createMergeProgressWindow();
const mergeDockRestoredDocuments = new Map<number, string>();
const mergeCancellationFences = new Set<string>();
const mergeCancellationTasks = new Map<string, Promise<MergeDockView>>();
const pendingSaveCancellations = new WeakSet<Promise<void>>();
const mergePublicationTasks = new Map<string, Promise<void>>();
// A small in-memory backup covers the narrow interval before the local job
// journal is committed. The job's publicationDownloads field is the durable
// source used after a service-worker restart.
const mergePublicationFallback = new Map<number, MergePublicationDownload & { jobId: string }>();
const MERGE_EXPORT_STORAGE_PREFIX = 'foxfetch:merge-export:';
const SEPARATE_EXPORT_STORAGE_PREFIX = 'foxfetch:separate-export:';
const SEPARATE_EXPORT_GROUP_STORAGE_PREFIX = 'foxfetch:separate-export-group:';
const CUSTOM_EXPORT_STORAGE_PREFIX = 'foxfetch:custom-export:';
// V2 owns a separate IDB journal. Legacy session records remain read-only:
// adding a nonce to an old ambiguous write would not prove it never ran.
const customSaveJournal = new CustomSaveJournal({ origin: chrome.runtime.getURL('') });
const customSaveSettlementQueue = createCustomSaveSettlementQueue();
let creatingMergeOffscreen: Promise<void> | null = null;

interface PendingMergeExport {
  jobId: string;
  blobUrl: string;
  outputSizeBytes: number;
  recordId: string;
  progressOperationId?: string;
}

interface PendingSeparateExport {
  jobId: string;
  outputKind: StandardSeparateOutputKind;
  outputSizeBytes: number;
  recordId: string;
  progressOperationId?: string;
}

interface PendingSeparateGroupOutput {
  kind: StandardSeparateOutputKind;
  state: 'failed' | 'starting' | 'downloading' | 'complete' | 'interrupted';
  outputSizeBytes?: number;
  recordId?: string;
  downloadId?: number;
  error?: string;
  nativeError?: string;
  failure?: MergeFailureDetail;
}

interface PendingSeparateExportGroup {
  jobId: string;
  progressOperationId?: string;
  outputs: Record<StandardSeparateOutputKind, PendingSeparateGroupOutput>;
}

interface PendingCustomExportOutput {
  kind: CustomDirectoryOutputKind;
  fileName: string;
  expectedSizeBytes: number;
  record: DownloadRecord;
}

interface PendingCustomExport {
  jobId: string;
  handleId: string;
  mode: 'merge' | 'separate';
  outputs: Partial<Record<CustomDirectoryOutputKind, PendingCustomExportOutput>>;
}

function publicationDownloadRef(
  jobId: string,
  ref: MergePublicationDownload,
): MergePublicationDownload & { jobId: string } {
  return { jobId, ...ref };
}

/** Only an exact empty result proves absence for an accepted browser download. */
async function searchPublicationDownload(
  downloadId: number,
): Promise<chrome.downloads.DownloadItem | undefined> {
  if (!Number.isSafeInteger(downloadId) || downloadId < 0 || Object.is(downloadId, -0))
    throw new Error('NATIVE_PUBLICATION_DOWNLOAD_UNCERTAIN');
  const items = await chrome.downloads.search({ id: downloadId });
  if (!Array.isArray(items) || items.length > 1)
    throw new Error('NATIVE_PUBLICATION_DOWNLOAD_UNCERTAIN');
  if (items.length === 0) return;
  const item = items[0];
  if (
    item?.id !== downloadId ||
    (item.state !== 'in_progress' && item.state !== 'complete' && item.state !== 'interrupted') ||
    (item.byExtensionId !== undefined && item.byExtensionId !== chrome.runtime.id)
  )
    throw new Error('NATIVE_PUBLICATION_DOWNLOAD_UNCERTAIN');
  return item;
}

async function preparePublicationAttempt(
  jobId: string,
  attempt: MergePublicationAttempt,
  operationId?: string,
): Promise<boolean> {
  try {
    const prepared = await mergeJobStore.commitObservedLifecycle(jobId, job => {
      if (job.progressOperationId !== operationId || !mergeJobAcceptsWork(job) ||
          mergeCancellationFences.has(jobId)) return;
      const current = (job.publicationAttempts ?? []).filter(
        (entry) => entry.attemptId !== attempt.attemptId,
      );
      return touchMergeJob({
        ...job,
        publicationPending: true,
        publicationAttempts: [...current, { ...attempt }].slice(-2),
      });
    });
    return !!prepared;
  } catch {
    // Admission must fail closed: a native download is not started without a
    // durable prepared record that can explain an interrupted dispatch.
    return false;
  }
}

async function rememberAcceptedPublication(
  jobId: string,
  ref: MergePublicationDownload,
  attemptId?: string,
  recovering = false,
): Promise<'deferred' | void> {
  const fallback = publicationDownloadRef(jobId, ref);
  // A live Chrome acknowledgement is new evidence. A restart snapshot
  // must first prove it still belongs to the current journal.
  if (!recovering) mergePublicationFallback.set(ref.downloadId, fallback);
  let validated = false;
  let converted = false;
  try {
    const saved = await mergeJobStore.commitObservedLifecycle(jobId, job => {
      if (recovering) {
        if (job.storageRecoveryRequired || job.id !== jobId) return;
        const matches = (entry: MergePublicationDownload | MergePublicationAttempt) =>
          entry.downloadId === ref.downloadId && entry.kind === ref.kind &&
          entry.recordId === ref.recordId && entry.outputSizeBytes === ref.outputSizeBytes &&
          entry.progressOperationId === ref.progressOperationId;
        const memory = mergePublicationFallback.get(ref.downloadId);
        if (memory && (memory.jobId !== jobId || !matches(memory))) return;
        const refs = job.publicationDownloads ?? [];
        const existing = refs.find(entry => entry.downloadId === ref.downloadId);
        if (refs.some(entry => (entry.downloadId === ref.downloadId ||
            entry.recordId === ref.recordId) && !matches(entry))) return;
        const attempt = job.publicationAttempts?.find(entry => entry.attemptId === attemptId);
        if (!attempt) {
          converted = !!existing;
          return;
        }
        if (attempt.state !== 'accepted' || !matches(attempt) || (!existing && refs.length >= 2))
          return;
        validated = true;
      }
      const current = (job.publicationDownloads ?? []).filter(
        (entry) => entry.downloadId !== ref.downloadId,
      );
      const attempts = attemptId
        ? (job.publicationAttempts ?? []).filter((entry) => entry.attemptId !== attemptId)
        : job.publicationAttempts;
      const patch = {
        ...job,
        ...(job.progressOperationId === ref.progressOperationId &&
          (!recovering || !['completed', 'failed', 'cancelled', 'blocked_drm'].includes(job.state))
          ? { publicationPending: true } : {}),
        publicationDownloads: [...current, { ...ref }].slice(-2),
      };
      delete patch.publicationAttempts;
      if (attempts?.length) patch.publicationAttempts = attempts;
      return touchMergeJob(patch);
    });
    if (recovering && !saved && !converted) return 'deferred';
  } catch {
    if (recovering) {
      // A failed write after a verified read can still use the accepted ID.
      // A failed read or a lost revision cannot attest to it.
      if (!validated || mergePublicationFallback.has(ref.downloadId)) return 'deferred';
      mergePublicationFallback.set(ref.downloadId, fallback);
    }
    // The accepted browser download remains authoritative. onChanged and the
    // next worker recovery can use the in-memory ref or retry the job journal;
    // this path must never convert a saved file into a startup failure.
  }
}

async function forgetPreparedPublication(jobId: string, attemptId: string): Promise<void> {
  // A sibling download may be accepted while a failed dispatch unwinds.
  // Retire only a still-prepared attempt inside the store's mutation queue.
  await mergeJobStore.commitObservedLifecycle(jobId, job => {
    if (!job.publicationAttempts?.length) return;
    const remaining = job.publicationAttempts.filter(
      entry => entry.attemptId !== attemptId || entry.state !== 'prepared',
    );
    if (remaining.length === job.publicationAttempts.length) return;
    const next = { ...job };
    delete next.publicationAttempts;
    if (remaining.length) next.publicationAttempts = remaining;
    return touchMergeJob(next);
  }).catch(() => undefined);
}

async function publicationRefFor(
  downloadId: number,
  kind?: MergePublicationDownload['kind'],
): Promise<(MergePublicationDownload & { jobId: string }) | undefined> {
  const fallback = mergePublicationFallback.get(downloadId);
  if (fallback && (!kind || fallback.kind === kind)) return fallback;
  const jobs = await mergeJobStore.list().catch(() => []);
  for (const job of jobs) {
    const ref = job.publicationDownloads?.find(
      (entry) => entry.downloadId === downloadId && (!kind || entry.kind === kind),
    );
    if (ref) return publicationDownloadRef(job.id, ref);
  }
  return undefined;
}

async function forgetAcceptedPublication(
  jobId: string,
  downloadIds: readonly number[],
): Promise<void> {
  const capturedFallbacks = downloadIds.flatMap((downloadId) => {
    const ref = mergePublicationFallback.get(downloadId);
    return ref?.jobId === jobId ? [[downloadId, ref] as const] : [];
  });
  const retired = await mergeJobStore.commitObservedLifecycle(jobId, job => {
    const refs = job.publicationDownloads;
    if (!refs?.length) return;
    const remaining = refs.filter(entry => !downloadIds.includes(entry.downloadId));
    if (remaining.length === refs.length) return;
    const next = { ...job };
    delete next.publicationDownloads;
    if (remaining.length) next.publicationDownloads = remaining;
    if (!remaining.length && ['completed', 'failed', 'cancelled', 'blocked_drm'].includes(next.state) &&
        refs.some(ref => ref.progressOperationId === next.progressOperationId)) {
      const otherAttempts = next.publicationAttempts?.filter(
        attempt => attempt.progressOperationId !== next.progressOperationId,
      );
      delete next.publicationAttempts;
      if (otherAttempts?.length) next.publicationAttempts = otherAttempts;
    }
    return touchMergeJob(next);
  });
  if (!retired) return;
  for (const [downloadId, captured] of capturedFallbacks) {
    if (mergePublicationFallback.get(downloadId) === captured)
      mergePublicationFallback.delete(downloadId);
  }
}

const mergeExportStarts = new Map<
  string,
  { blobUrl: string; progressOperationId: string | undefined; task: Promise<void> }
>();
const separateExportStarts = new Set<string>();
const separateExportFinalizers = new Map<string, Promise<'history-pending' | void>>();
interface DeferredSeparateFinalization {
  downloadId: number;
  state: 'complete' | 'interrupted';
  error?: string;
  reasonRecordId?: string;
}
// At most one terminal notice per output kind for each active publication.
const deferredSeparateFinalizations = new Map<
  string,
  Map<StandardSeparateOutputKind, DeferredSeparateFinalization>
>();

function pendingMergeExportKey(downloadId: number): string {
  return `${MERGE_EXPORT_STORAGE_PREFIX}${downloadId}`;
}

function pendingSeparateExportKey(downloadId: number): string {
  return `${SEPARATE_EXPORT_STORAGE_PREFIX}${downloadId}`;
}

function pendingSeparateExportGroupKey(jobId: string): string {
  return `${SEPARATE_EXPORT_GROUP_STORAGE_PREFIX}${jobId}`;
}

function pendingCustomExportKey(jobId: string): string {
  return `${CUSTOM_EXPORT_STORAGE_PREFIX}${jobId}`;
}

async function customSaveOwnerKey(job: MergeJob): Promise<string> {
  return deriveCustomSaveOwnerKey(job, crypto);
}

async function sendCustomSaveRequest(request: CustomSaveRequest): Promise<void> {
  await sendMergeOffscreenCommand({
    channel: 'foxfetch-merge-offscreen-v1',
    target: 'offscreen',
    type: 'SAVE_CUSTOM',
    ...(request.progressOperationId ? { progressOperationId: request.progressOperationId } : {}),
    jobId: request.jobId,
    version: 2,
    requestId: request.requestId,
    receiptId: request.receiptId,
    handleId: request.handleId,
    fileNames: Object.fromEntries(
      Object.values(request.outputs).map((output) => [output.kind, output.fileName]),
    ),
  });
}

function mergeOwnerPageUrl(job: MergeJob): string {
  return job.ownerPageUrl ?? job.videoContext?.pageUrl ?? job.audioContext?.pageUrl ?? '';
}

function mergeRequestFromJob(job: MergeJob): SeparateTrackMergeRequest {
  if (
    isBilibiliMergeJob(job) &&
    (!hasRetainedMergeJobSources(job) || !parseBilibiliJobIdentity(job.bilibiliIdentity))
  )
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  return {
    video: {
      url: job.videoUrl,
      credentials: 'include',
      ...(job.videoMimeType ? { declaredMimeType: job.videoMimeType } : {}),
      ...(job.videoStreamIdentity ? { streamIdentity: job.videoStreamIdentity } : {}),
      ...(job.videoDynamicRange
        ? {
            dynamicRange: {
              provider: 'bilibili' as const,
              range: job.videoDynamicRange,
              remuxable: job.videoDynamicRangeRemuxable ?? 'unknown',
            },
          }
        : {}),
      ...(job.videoSources?.length
        ? {
            sources: job.videoSources.map((source) => ({
              ...source,
              credentials: 'include' as const,
            })),
          }
        : {}),
    },
    audio: {
      url: job.audioUrl,
      credentials: 'include',
      ...(job.audioMimeType ? { declaredMimeType: job.audioMimeType } : {}),
      ...(job.audioStreamIdentity ? { streamIdentity: job.audioStreamIdentity } : {}),
      ...(job.audioSources?.length
        ? {
            sources: job.audioSources.map((source) => ({
              ...source,
              credentials: 'include' as const,
            })),
          }
        : {}),
    },
    preferredContainer: 'auto',
    fileName: job.fileName,
    ...((job.title || job.coverUrl) && {
      metadata: {
        ...(job.title ? { title: job.title } : {}),
        ...(job.coverUrl ? { coverUrl: job.coverUrl } : {}),
      },
    }),
  };
}

function currentMergeCoverUrl(state: TabMediaState, video: MediaAsset): string | undefined {
  const active = state.activeMedia;
  const exactActivePoster = active
    ? state.mediaElements.find(
        (element) =>
          element.kind === 'video' &&
          element.elementId === active.elementId &&
          element.lifecycleGeneration === active.lifecycleGeneration &&
          element.frameId === active.frameId,
      )?.poster
    : undefined;
  const sameTrackPoster =
    video.poster ??
    state.mediaElements.find(
      (element) =>
        element.kind === 'video' &&
        element.frameId === video.frameId &&
        (video.duration == null ||
          element.duration == null ||
          Math.abs(video.duration - element.duration) <= 1),
    )?.poster;
  for (const candidate of [exactActivePoster, sameTrackPoster]) {
    if (!candidate || candidate.length > 16_384) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href;
    } catch {
      // A merge job never retains unresolved or non-network poster values.
    }
  }
  return undefined;
}

function withoutMergeRequestRules(job: MergeJob): MergeJob {
  const next = { ...job };
  delete next.requestRuleIds;
  return next;
}

async function mergeDockView(
  job: MergeJob,
  onPublication?: (
    publication: Awaited<ReturnType<MergeDockGrantBroker['acquirePublication']>>,
  ) => void,
): Promise<MergeDockView> {
  // An action response can finish after a newer worker notification. Re-read
  // the stored lifecycle rather than publishing the action's stale argument.
  job = (await mergeJobStore.get(job.id)) ?? job;
  const pageUrl = mergeOwnerPageUrl(job);
  const currentPolicy = await getMergeDownloadPathPolicy(pageUrl);
  const policy = job.savePathPolicy === undefined ? currentPolicy : job.savePathPolicy;
  const remembered = await presentRememberedMergeDirectory(pageUrl, mergeDirectoryHandleStore);
  // Finish fallible reads/projection before issuing capabilities. Otherwise a
  // rejected sibling of getOrIssue can leave tokens with no returned view to
  // revoke. Placeholder tokens never leave this local projection.
  const view: MergeDockView = {
    ...presentMergeDockJob(
      job,
      { actionToken: '', pathToken: '' },
      presentMergeDownloadPath(pageUrl, policy),
    ),
    saveLocationConfirmationRequired: currentPolicy.mode === 'custom',
    savePreferenceMode: currentPolicy.mode,
    ...(remembered ? { rememberedDirectory: remembered } : {}),
  };
  const conflict = mergeDockGrantBroker.publicationConflict(job);
  if (conflict) {
    // Only the view changes. Return closes the panel without cancelling
    // a download whose owner could not be established.
    view.state = 'failed';
    view.phase = 'failed';
    view.status = view.error = conflict;
    view.progress = null;
    view.busy = true;
    view.mergeEnabled = view.separateEnabled = view.cancelEnabled = view.cancelRetryable = false;
    view.returnRequiresConfirmation = false;
    if (view.diagnostics) {
      view.diagnostics = {
        stage: conflict, errorCode: 'PUBLICATION_CONFLICT',
        readBytes: view.diagnostics.readBytes, totalBytes: view.diagnostics.totalBytes,
        startedAt: view.diagnostics.startedAt, lastProgressAt: view.diagnostics.lastProgressAt,
      };
    }
  }
  if (!onPublication) return { ...view, ...(await mergeDockGrantBroker.getOrIssue(job, 'response')) };
  const publication = await mergeDockGrantBroker.acquirePublication(job);
  onPublication(publication);
  return { ...view, ...publication.tokens };
}

async function publishMergeDock(
  job: Parameters<typeof publishMergeDockWorkflowBody>[0],
  open: Parameters<typeof publishMergeDockWorkflowBody>[1] = undefined,
  progressOnly: Parameters<typeof publishMergeDockWorkflowBody>[2] = undefined,
): ReturnType<typeof publishMergeDockWorkflowBody> {
  return backgroundWorkflowActivity.task(() => publishMergeDockWorkflowBody(job, open, progressOnly));
}

async function publishMergeDockWorkflowBody(
  job: MergeJob,
  open = false,
  progressOnly = false,
): Promise<MergeDockView | undefined> {
  if (job.ownerTabId == null) return;
  let view: MergeDockView | undefined;
  let publication: Awaited<ReturnType<MergeDockGrantBroker['acquirePublication']>> | undefined;
  let delivered: boolean | 'unknown' = false;
  const isCurrentOwner = async () => {
    const ownerTab = await chrome.tabs.get(job.ownerTabId!);
    if (ownerTab.url !== mergeOwnerPageUrl(job)) return false;
    const ownerState = await getTabState(job.ownerTabId!);
    return Boolean(
      ownerState &&
      ownerState.pageUrl === mergeOwnerPageUrl(job) &&
      (ownerState.mediaEpoch ?? 0) === (job.ownerMediaEpoch ?? 0),
    );
  };
  try {
    // Recovery iterates historical tasks too. Do not mint capabilities for a
    // closed or changed source simply to construct a view that cannot be sent.
    if (!(await isCurrentOwner())) return;
    if (progressOnly && !open) {
      const probe = mergeDockGrantBroker.absentForProgress(job, mergeWorkspaceReceiverAbsent);
      if (probe && ((await probe) || !(await isCurrentOwner()))) return;
    }
    view = await mergeDockView(job, (lease) => {
      publication = lease;
    });
    // View construction awaits storage. The source can disappear during that
    // wait, including before the broker activates its generation.
    if (!(await isCurrentOwner())) return;
    if (open) {
      await ensureMediaAgent(job.ownerTabId, 0);
      await openMergeWorkspace(job.ownerTabId, view);
    } else {
      await updateMergeWorkspace(job.ownerTabId, view);
    }
    delivered = true;
    return view;
  } catch (error) {
    if (error instanceof MergeWorkspaceDeliveryUnknownError) delivered = 'unknown';
    // A closed or navigating source tab must not turn a valid background job
    // into a failure. Reopening the same task will publish its stored state.
    return;
  } finally {
    // Exact-token cleanup cannot delete a later job's replacement pair. Keep
    // failure observable rather than claiming a successful revocation.
    await publication?.settle(delivered);
  }
}

async function restoreMergeDockForTab(
  state: Parameters<typeof restoreMergeDockForTabWorkflowBody>[0],
): ReturnType<typeof restoreMergeDockForTabWorkflowBody> {
  return backgroundWorkflowActivity.task(() => restoreMergeDockForTabWorkflowBody(state));
}

async function restoreMergeDockForTabWorkflowBody(state: TabMediaState): Promise<void> {
  await restoreMergeDockForOwner(await mergeJobStore.list(), state, publishMergeDock);
}

function mergeHostPatterns(job: MergeJob): string[] {
  const patterns = new Set<string>();
  for (const raw of [
    job.videoUrl,
    ...(job.videoSources ?? []).map((source) => source.url),
    job.audioUrl,
    ...(job.audioSources ?? []).map((source) => source.url),
  ]) {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('只支持 http/https 媒体来源');
    }
    patterns.add(`${url.protocol}//${url.hostname}/*`);
  }
  return [...patterns];
}

async function hasMergeHostPermissions(job: MergeJob): Promise<boolean> {
  return chrome.permissions.contains({ origins: mergeHostPatterns(job) }).catch(() => false);
}

function ensureMergeOffscreenDocument(): Promise<void> {
  // Share the native presence read as well as creation. A delayed empty
  // snapshot from a second caller can arrive after the first create settles.
  return (creatingMergeOffscreen ??= backgroundWorkflowActivity.run(() =>
    Promise.resolve()
      .then(async () => {
        if (await readNativeOffscreenIdentity(chrome.runtime)) return;
        await chrome.offscreen.createDocument({
          url: MERGE_OFFSCREEN_DOCUMENT_PATH,
          reasons: ['WORKERS', 'BLOBS'],
          justification: '在不打开新窗口的情况下流式合并、验证并导出用户选择的媒体。',
        });
      })
      .finally(() => {
        creatingMergeOffscreen = null;
      }),
  ));
}

async function mergeOffscreenDocumentExists(): Promise<boolean> {
  return (await readNativeOffscreenIdentity(chrome.runtime)) !== null;
}

async function getMergeOffscreenStatus(
  jobId: string,
): Promise<MergeOffscreenStatusResponse | undefined> {
  try {
    return await readMergeOffscreenStatus(chrome.runtime, jobId);
  } catch (error) {
    if (error instanceof MergeOffscreenStatusUnavailableError) return undefined;
    throw error;
  }
}

async function verifyRepeatDispatch(job: MergeJob): Promise<void> {
  const tabId = job.ownerTabId;
  const proof = parseBilibiliJobIdentity(job.bilibiliIdentity);
  if (tabId == null || !proof) throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  const epoch = navigationEpoch(tabId);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.id !== tabId || tab.status !== 'complete' ||
      tab.pendingUrl !== undefined || tab.url !== job.ownerPageUrl)
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  await verifyRepeatDocument(job);
  const latest = await assertMergeTaskAcceptsWork(job.id, job);
  if (latest.revision !== job.revision || latest.state !== job.state ||
      latest.repeatAction !== job.repeatAction || latest.ownerTabId !== tabId ||
      latest.ownerPageUrl !== job.ownerPageUrl || latest.ownerMediaEpoch !== job.ownerMediaEpoch ||
      latest.bilibiliIdentity?.documentId !== proof.documentId ||
      navigationEpoch(tabId) !== epoch || tabsNavigating.has(tabId) ||
      currentMediaEpoch(tabId) !== job.ownerMediaEpoch ||
      tabFrameDocuments.get(tabId)?.get(0) !== proof.documentId ||
      retiredTabDocuments.get(tabId)?.has(proof.documentId))
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
}

async function sendMergeOffscreenCommand(
  command: MergeOffscreenCommand,
  failedSeparateRetry?: MergeJob,
): Promise<void> {
  await ensureMergeOffscreenDocument();
  if (['PREFLIGHT', 'START', 'START_SEPARATE', 'SAVE_CUSTOM'].includes(command.type)) {
    if (command.type === 'SAVE_CUSTOM' && command.progressOperationId !== undefined)
      await assertMergeTaskAcceptsWork(command.jobId, command);
    else {
      const job = await assertMergeTaskAcceptsWork(command.jobId);
      if (failedSeparateRetry && (
        command.type !== 'START_SEPARATE' || job.id !== failedSeparateRetry.id ||
        job.revision !== failedSeparateRetry.revision ||
        job.bilibiliIdentity?.documentId !== failedSeparateRetry.bilibiliIdentity?.documentId ||
        !isBilibiliMergeJob(job)
      )) throw new MergeJobCancelledError();
      if ((failedSeparateRetry || job?.repeatAction) && command.type !== 'SAVE_CUSTOM' && isBilibiliMergeJob(job)) {
        if (!('progressOperationId' in command) || !command.progressOperationId ||
            job.progressOperationId !== command.progressOperationId ||
            job.state !== (command.type === 'PREFLIGHT' ? 'resolving' : 'fetching'))
          throw new MergeJobCancelledError();
        await verifyRepeatDispatch(job);
      }
    }
    if (mergeCancellationFences.has(command.jobId)) throw new MergeJobCancelledError();
  }
  const response = (await chrome.runtime.sendMessage(command)) as
    { ok?: boolean; queued?: boolean } | undefined;
  if (!response?.ok) throw new Error('后台合并程序未响应。');
}

async function sendPageStageOffscreenCommand(
  command: Extract<
    MergeOffscreenCommand,
    {
      type: 'PAGE_STAGE_BEGIN' | 'PAGE_STAGE_CHUNK' | 'PAGE_STAGE_COMMIT' | 'PAGE_STAGE_ABORT';
    }
  >,
): Promise<{ persistedBytes?: number; trackBytes?: number; readBytes?: number }> {
  await ensureMergeOffscreenDocument();
  if (command.type !== 'PAGE_STAGE_ABORT') await assertMergeTaskAcceptsWork(command.jobId);
  if (command.type !== 'PAGE_STAGE_ABORT' && mergeCancellationFences.has(command.jobId))
    throw new MergeJobCancelledError();
  const response = (await chrome.runtime.sendMessage(command)) as
    | {
        ok?: boolean;
        persistedBytes?: number;
        trackBytes?: number;
        readBytes?: number;
        error?: string;
      }
    | undefined;
  if (!response?.ok) throw new Error(response?.error || '后台合并程序无法接收页面缓存。');
  return response;
}

async function ensureMergeRequestContext(job: MergeJob): Promise<MergeJob> {
  await assertMergeSourceProof(job);
  const stored = await assertMergeTaskAcceptsWork(job.id);
  if (job.repeatAction && isBilibiliMergeJob(job)) {
    // Separate export can already have a projected ready state in memory.
    if (stored.progressOperationId !== job.progressOperationId ||
        stored.repeatAction !== job.repeatAction ||
        stored.bilibiliIdentity?.documentId !== job.bilibiliIdentity?.documentId)
      throw new MergeJobCancelledError();
    await verifyRepeatDispatch(stored);
  }
  // Only the new-work path may collect reservations left before a task save.
  // A late terminal cleanup must use its captured generation, not current owner lookup.
  const previousRuleIds = structuredClone(job.requestRuleIds ?? []);
  const reserved = await ownedMediaRequestContexts(job.id, 'merge');
  await releaseMediaRequestContexts([...previousRuleIds, ...reserved], job.id);
  const lease = new MergeJobRequestContextLease();
  let requestRuleIds: NonNullable<MergeJob['requestRuleIds']>;
  try {
    requestRuleIds = await lease.ensure(job);
    await assertMergeTaskAcceptsWork(job.id);
    // The rule installation crosses several asynchronous native boundaries.
    // A cancellation/progress callback may therefore have committed a newer
    // job while the lease was being installed.  Never save the pre-install
    // argument blindly: bind the lease to the newest same-source snapshot and
    // use a revision CAS so a second writer cannot be overwritten either.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const latest = await mergeJobStore.get(job.id);
      if (!latest || !mergeJobAcceptsWork(latest)) throw new MergeJobCancelledError();
      if (
        latest.videoUrl !== job.videoUrl ||
        latest.audioUrl !== job.audioUrl ||
        latest.ownerTabId !== job.ownerTabId ||
        latest.ownerMediaEpoch !== job.ownerMediaEpoch ||
        mergeOwnerPageUrl(latest) !== mergeOwnerPageUrl(job)
      ) {
        throw new MergeJobCancelledError();
      }
      const latestRuleIds = latest.requestRuleIds ?? [];
      const sameReferences = (
        left: readonly (typeof requestRuleIds)[number][],
        right: readonly (typeof requestRuleIds)[number][],
      ): boolean =>
        left.length === right.length &&
        left.every((ref, index) => sameRequestRuleReference(ref, right[index]));
      // A second ensure may have won the race and persisted a different lease
      // generation. Never replace that generation with this lease; release our
      // private handle and let the caller use the already-persisted snapshot.
      // The original ids are exempt because they were deliberately released
      // before this installation and may still be present in a stale snapshot.
      if (
        latestRuleIds.length > 0 &&
        !sameReferences(latestRuleIds, previousRuleIds) &&
        !sameReferences(latestRuleIds, requestRuleIds)
      ) {
        await lease.release();
        return latest;
      }
      const latestRevision = latest.revision ?? 0;
      const base = compareMergeJobRevisions(latestRevision, job.revision ?? 0) > 0 ? latest : job;
      const protectedJob = touchMergeJob({
        ...withoutMergeRequestRules(base),
        ...(requestRuleIds.length > 0 ? { requestRuleIds } : {}),
      });
      if (await mergeJobStore.saveIfRevision(protectedJob, latestRevision)) return protectedJob;
      job = latest;
    }
    throw new Error('合并任务状态更新过于频繁，请重试。');
  } catch (error) {
    await lease.release().catch(() => undefined);
    throw error;
  }
}

async function releaseMergeRequestContext(
  job: MergeJob,
  strict = false,
  deferSave = false,
): Promise<MergeJob> {
  try {
    await releaseMediaRequestContexts(job.requestRuleIds ?? [], job.id);
  } catch (error) {
    runtimePerformance.count('download.ruleReleaseFailure');
    if (strict) throw error;
    return job; // Preserve failure/terminal state and the exact unreleased generation.
  }
  const clean = withoutMergeRequestRules(job);
  if (job.requestRuleIds?.length && !deferSave) await mergeJobStore.save(clean);
  return clean;
}

function advanceMergeJob(
  job: MergeJob,
  target: 'fetching' | 'muxing' | 'saving' | 'verifying',
): MergeJob {
  const order: Array<'fetching' | 'muxing' | 'saving' | 'verifying'> = [
    'fetching',
    'muxing',
    'saving',
    'verifying',
  ];
  let next = job;
  const targetIndex = order.indexOf(target);
  for (const state of order.slice(0, targetIndex + 1)) {
    if (next.state === state) continue;
    const currentIndex = order.indexOf(next.state as (typeof order)[number]);
    if (currentIndex > order.indexOf(state)) continue;
    if (next.state === 'ready' || order.includes(next.state as (typeof order)[number])) {
      next = transitionMergeJob(next, state);
    }
  }
  return next;
}

function mergeProgressState(
  phase: RemuxProgress['phase'],
): 'fetching' | 'muxing' | 'saving' | 'verifying' | null {
  if (phase === 'fetching') return 'fetching';
  if (phase === 'muxing') return 'muxing';
  if (phase === 'saving') return 'saving';
  if (phase === 'verifying') return 'verifying';
  return null;
}

async function commitMergeLifecycleAfterRuleRelease(
  job: MergeJob,
  project: (current: MergeJob) => MergeJob | undefined,
  strict = false,
): Promise<MergeJob | undefined> {
  const clean = await releaseMergeRequestContext(job, strict, true);
  const released = clean.requestRuleIds?.length ? [] : (job.requestRuleIds ?? []);
  return mergeJobStore.commitObservedLifecycle(job.id, latest => {
    const remaining = (latest.requestRuleIds ?? []).filter(
      rule => !released.some(previous => sameRequestRuleReference(previous, rule)),
    );
    if (strict && remaining.length) return;
    if (!released.length) return project(latest);
    return project({
      ...withoutMergeRequestRules(latest),
      ...(remaining.length ? { requestRuleIds: remaining } : {}),
    });
  });
}

async function failMergeJob(
  job: MergeJob,
  failure: MergeFailureDetail,
  observation?: Pick<Extract<MergeOffscreenEvent, { type: 'FAILED' }>, 'progressOperationId'> &
    { type?: MergeOffscreenEvent['type']; outputs?: PendingSeparateExportGroup['outputs']; jobId?: string;
      savedSeparateOutput?: Partial<MergePublicationDownload> },
  acceptsOwner?: (candidate: MergeJob) => boolean,
): Promise<MergeJob> {
  const stored = await mergeJobStore.get(job.id);
  const current = stored ?? job;
  const acceptsFailure = (candidate: MergeJob) =>
    (!acceptsOwner || acceptsOwner(candidate)) &&
    !mergeCancellationFences.has(candidate.id) &&
    mergeJobAcceptsWork(candidate) &&
    (!observation ||
      (candidate.progressOperationId === observation.progressOperationId &&
        ['resolving', 'fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(candidate.state)));
  if ((observation && !stored) || !acceptsFailure(current)) return current;
  const projectFailure = (source: MergeJob): MergeJob => {
    // Never infer a rejected pair from its representative error alone: an
    // accepted sibling can still own a native download or a pending receipt.
    const rejectedPair = observation?.type === undefined && observation?.jobId === source.id &&
      !!observation.outputs && (['video', 'audio'] as const).every(kind => {
        const output = observation.outputs?.[kind];
        return output?.kind === kind && output.state === 'interrupted' &&
          output.downloadId === undefined && output.failure?.reason === 'BROWSER_DOWNLOAD_REJECTED';
      });
    const target: MergeJobState =
      failure.code === 'DRM_PROTECTED' && canTransitionMergeJob(source.state, 'blocked_drm')
        ? 'blocked_drm'
        : 'failed';
    // A worker failure is never proof that its sibling reached disk. Recheck
    // the exact accepted download in the final mutation, before retiring it.
    const detail: NonNullable<MergeJob['failure']> = { ...failure };
    delete detail.savedSeparateTrack;
    const saved = observation?.type === undefined && observation?.jobId === source.id
      ? observation.savedSeparateOutput : undefined;
    if (saved && (saved.kind === 'video' || saved.kind === 'audio') &&
        typeof saved.recordId === 'string' && saved.recordId.length > 0 &&
        typeof saved.downloadId === 'number' && Number.isSafeInteger(saved.downloadId) &&
        saved.downloadId >= 0 && !Object.is(saved.downloadId, -0) &&
        typeof saved.outputSizeBytes === 'number' && Number.isSafeInteger(saved.outputSizeBytes) &&
        saved.outputSizeBytes > 0 && source.publicationDownloads?.some(ref =>
          ref.progressOperationId === source.progressOperationId && ref.kind === saved.kind &&
          ref.downloadId === saved.downloadId && ref.recordId === saved.recordId &&
          ref.outputSizeBytes === saved.outputSizeBytes)) {
      detail.savedSeparateTrack = saved.kind;
    }
    const patch = {
      failure: detail,
      progress: { ...source.progress, ratio: null, message: failure.message },
      // Only the local download call can confirm a pre-acceptance rejection.
      // Recheck ownership in the mutation queue after retiring the attempt.
      ...(observation && (failure.reason === 'DOWNLOAD_REGISTRATION_FAILED' ||
        ((rejectedPair || observation.type === 'MERGE_OUTPUT_READY' || observation.type === 'COMPLETED') &&
          failure.reason === 'BROWSER_DOWNLOAD_REJECTED')) &&
        !source.publicationDownloads?.length && !source.publicationAttempts?.length
        ? { publicationPending: false } : {}),
    };
    return canTransitionMergeJob(source.state, target)
      ? transitionMergeJob(source, target, patch)
      : touchMergeJob({ ...source, state: target, ...patch });
  };
  if (observation) {
    const failed = await commitMergeLifecycleAfterRuleRelease(current, latest =>
      acceptsFailure(latest) ? projectFailure(latest) : undefined,
    );
    if (!failed) return (await mergeJobStore.get(current.id)) ?? current;
    await publishMergeDock(failed);
    return failed;
  }
  const failed = await releaseMergeRequestContext(projectFailure(current));
  await mergeJobStore.save(failed);
  await publishMergeDock(failed);
  return failed;
}

const mergePreflightTasks = new Map<string, Promise<void>>();

function startMergePreflight(jobId: string): Promise<void> {
  const existing = mergePreflightTasks.get(jobId);
  if (existing) return existing;
  const workflowTicket = backgroundWorkflowActivity.begin();
  const task = startMergePreflightInternal(jobId)
    .catch((error: unknown) => {
      if (error instanceof MergeJobCancelledError || mergeCancellationFences.has(jobId)) return;
      throw error;
    })
    .finally(() => {
      try {
        if (mergePreflightTasks.get(jobId) === task) mergePreflightTasks.delete(jobId);
      } finally {
        backgroundWorkflowActivity.end(workflowTicket);
      }
    });
  mergePreflightTasks.set(jobId, task);
  return task;
}

async function startMergePreflightInternal(jobId: string): Promise<void> {
  let job = await mergeJobStore.get(jobId);
  if (
    !job ||
    !mergeJobAcceptsWork(job) ||
    mergeCancellationFences.has(jobId) ||
    ['ready', 'fetching', 'muxing', 'saving', 'verifying', 'completed'].includes(job.state)
  ) {
    return;
  }
  if (!canTransitionMergeJob(job.state, 'resolving')) return;
  job = transitionMergeJob(job, 'resolving', {
    progressOperationId: crypto.randomUUID(),
    progress: {
      phase: 'idle',
      ratio: null,
      readBytes: 0,
      totalBytes: null,
      message: '正在后台自动检查媒体兼容性…',
    },
  });
  await mergeJobStore.save(job);
  await publishMergeDock(job);

  try {
    await assertMergeSourceProof(job);
    const hasPermission = await hasMergeHostPermissions(job);
    await assertMergeTaskAcceptsWork(job.id);
    if (!hasPermission) {
      const denied = transitionMergeJob(job, 'permission_required', {
        failure: {
          code: 'HOST_PERMISSION_REQUIRED',
          message: '需要媒体来源网站权限；授权后会自动继续。',
          retryable: true,
          canDownloadSeparately: true,
        },
        progress: { ...job.progress, message: '等待媒体来源网站权限' },
      });
      await mergeJobStore.save(denied);
      await publishMergeDock(denied);
      return;
    }
    job = await ensureMergeRequestContext(job);
    await sendMergeOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'PREFLIGHT',
      jobId: job.id,
      progressOperationId: job.progressOperationId,
      request: mergeRequestFromJob(job),
    });
  } catch (error) {
    await failMergeJob(job, {
      code: 'INTERNAL_ERROR',
      message: error instanceof Error ? error.message : String(error),
      retryable: true,
      canDownloadSeparately: true,
    }, job, candidate => candidate.state === 'resolving');
  }
}

async function createMergeJob(
  state: TabMediaState,
  video: MediaAsset,
  audio: MediaAsset,
  requestedJobId?: string,
  tracks?: { videoTrack: MediaProductTrack; audioTrack: MediaProductTrack },
  deferPreflight = false,
  repeat?: Required<Pick<MergeJob, 'repeatAction' | 'fileName' | 'preferredContainer'>>,
): Promise<MergeJobCreated> {
  const sourceNavigationEpoch = navigationEpoch(state.tabId);
  const sourceDocumentId = tabFrameDocuments.get(state.tabId)?.get(0);
  if (isYouTubePage(state.pageUrl))
    throw new Error('YouTube 完整下载尚未验证，本版仅提供来源识别。');
  if (!video.downloadable || !audio.downloadable) {
    throw new Error('Blob 或受限媒体不能直接进入合并任务');
  }
  const jobId = requestedJobId ?? crypto.randomUUID();
  if (!tracks) {
    for (const product of mediaDockProducts(state)) {
      const videoTrack = product.videoTracks.find((track) =>
        track.sources.some((source) => source.id === video.id),
      );
      const audioTrack = product.audioTracks.find((track) =>
        track.sources.some((source) => source.id === audio.id),
      );
      if (videoTrack && audioTrack) {
        tracks = { videoTrack, audioTrack };
        break;
      }
    }
  }
  const existing = requestedJobId ? await mergeJobStore.get(jobId) : undefined;
  if (existing?.storageRecoveryRequired) {
    // A new explicit selection gets a fresh identity, never overwrites the
    // quarantined original even when an old intent ID is supplied again.
    return createMergeJob(state, video, audio, undefined, tracks, deferPreflight, repeat);
  }
  if (existing?.cancellationRequestedAt != null || existing?.state === 'cancelled') {
    return createMergeJob(state, video, audio, undefined, tracks, deferPreflight, repeat);
  }
  if (
    existing &&
    existing.state !== 'failed' &&
    existing.state !== 'completed' &&
    existing.state !== 'blocked_drm'
  ) {
    await publishMergeDock(existing, true);
    if (!deferPreflight) void startMergePreflight(existing.id);
    return { jobId };
  }
  if (existing) {
    // A new user action must be rebuilt from the currently validated product;
    // never revive signed URLs or track choices from a terminal attempt.
    await mergeDockGrantBroker.clearJob(existing.id).catch(() => undefined);
    await mergeJobStore.remove(existing.id).catch(() => undefined);
  }
  const equivalentSources = (
    primary: MediaAsset,
    track: MediaProductTrack | undefined,
  ): MergeJobSourceLocation[] => {
    const seen = new Set([primary.url]);
    const locations: MergeJobSourceLocation[] = [];
    for (const source of track?.sources ?? []) {
      if (!source.downloadable || seen.has(source.url)) continue;
      try {
        const url = new URL(source.url);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      } catch {
        continue;
      }
      seen.add(source.url);
      locations.push({
        url: source.url,
        ...(source.mime ? { declaredMimeType: source.mime } : {}),
      });
      if (locations.length >= 15) break;
    }
    return locations;
  };
  const videoSources = equivalentSources(video, tracks?.videoTrack);
  const audioSources = equivalentSources(audio, tracks?.audioTrack);
  const coverUrl = currentMergeCoverUrl(state, video);
  const videoRepresentation = tracks?.videoTrack.representation ?? video.representation;
  const seed: MergeJobSeed = {
    id: jobId,
    ...(tracks
      ? {
          repeatSelection: {
            videoTrackId: tracks.videoTrack.id,
            audioTrackId: tracks.audioTrack.id,
          },
        }
      : {}),
    videoUrl: video.url,
    audioUrl: audio.url,
    ...(videoSources.length > 0 ? { videoSources } : {}),
    ...(audioSources.length > 0 ? { audioSources } : {}),
    ...(tracks?.videoTrack.streamIdentity
      ? { videoStreamIdentity: tracks.videoTrack.streamIdentity }
      : {}),
    ...(tracks?.audioTrack.streamIdentity
      ? { audioStreamIdentity: tracks.audioTrack.streamIdentity }
      : {}),
    ...(video.mime ? { videoMimeType: video.mime } : {}),
    ...(audio.mime ? { audioMimeType: audio.mime } : {}),
    ...(videoRepresentation?.provider === 'bilibili' && videoRepresentation.dynamicRange
      ? {
          videoDynamicRange: videoRepresentation.dynamicRange,
          videoDynamicRangeRemuxable:
            videoRepresentation.capabilities?.remuxable ??
            (videoRepresentation.dynamicRange === 'Dolby Vision' ? 'unsupported' : 'unknown'),
        }
      : {}),
    ...(coverUrl ? { coverUrl } : {}),
    videoContext: {
      pageUrl: video.pageUrl || state.pageUrl,
      ...(video.requestHeaders ? { requestHeaders: { ...video.requestHeaders } } : {}),
    },
    audioContext: {
      pageUrl: audio.pageUrl || state.pageUrl,
      ...(audio.requestHeaders ? { requestHeaders: { ...audio.requestHeaders } } : {}),
    },
    title: state.pageTitle,
    ownerTabId: state.tabId,
    ownerPageUrl: state.pageUrl,
    ownerMediaEpoch: state.mediaEpoch ?? 0,
    createdAt: Date.now(),
  };
  if (isBilibiliMergeJob(seed)) {
    if (!tracks || !sourceDocumentId) throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
    seed.bilibiliIdentity = await createBilibiliJobIdentity(seed, tracks, sourceDocumentId);
    await assertTabOperationCurrent(
      state.tabId,
      sourceNavigationEpoch,
      state.pageUrl,
      state.mediaEpoch ?? 0,
    );
    if (
      tabFrameDocuments.get(state.tabId)?.get(0) !== sourceDocumentId ||
      retiredTabDocuments.get(state.tabId)?.has(sourceDocumentId)
    )
      throw new StaleTabOperationError();
  }
  // Recovery must see the repeat guard even if the worker stops at the first save.
  const job = repeat
    ? { ...mergeJobFromSeed(seed, repeat), repeatAction: repeat.repeatAction }
    : await saveMergeJobSeed(seed);
  if (repeat) await mergeJobStore.save(job);
  await publishMergeDock(job, true);
  if (!deferPreflight) void startMergePreflight(job.id);
  return { jobId };
}

function mergeFailure(message: string, code: MergeFailureDetail['code'] = 'INTERNAL_ERROR') {
  return {
    code,
    message,
    retryable: true,
    canDownloadSeparately: true,
  } satisfies MergeFailureDetail;
}

interface BilibiliMergeIdentity {
  bvid: string;
  cid: string;
  value: string;
}

interface PageFallbackCandidate {
  url: string;
  kind: 'video' | 'audio';
  representationKey: string;
  declaredSize?: number;
}

interface PageFallbackLease {
  jobId: string;
  progressOperationId: string | undefined;
  tabId: number;
  pageUrl: string;
  navigationEpoch: number;
  mediaEpoch: number;
  documentId: string;
  identity: BilibiliMergeIdentity;
  cancellationId: string;
}

interface PageFallbackChunk {
  candidate: PageFallbackCandidate;
  result: Extract<BilibiliPageRangeResult, { ok: true }>;
}

const mergePageFallbackTasks = new Map<string, Promise<void>>();
const mergePageFallbackLeases = new Map<string, PageFallbackLease>();

function parseBilibiliMergeIdentity(value: string | undefined): BilibiliMergeIdentity | undefined {
  if (!value) return undefined;
  const [provider, rawBvid, rawCid, extra] = value.split(':');
  const bvid = rawBvid?.trim().toUpperCase();
  const cid = rawCid?.trim().replace(/^0+(?=\d)/u, '');
  if (
    provider !== 'bilibili' ||
    extra != null ||
    !bvid ||
    !/^BV[0-9A-Z]+$/u.test(bvid) ||
    !cid ||
    !/^\d+$/u.test(cid) ||
    cid === '0'
  ) {
    return undefined;
  }
  return { bvid, cid, value: `bilibili:${bvid}:${cid}` };
}

function pageFallbackCandidates(
  job: MergeJob,
  state: TabMediaState,
  identity: BilibiliMergeIdentity,
  kind: 'video' | 'audio',
): PageFallbackCandidate[] {
  const primaryUrl = kind === 'video' ? job.videoUrl : job.audioUrl;
  const sourceUrls = [
    primaryUrl,
    ...((kind === 'video' ? job.videoSources : job.audioSources) ?? []).map((source) => source.url),
  ];
  const matchingAssets = state.assets.filter(
    (asset) =>
      asset.kind === kind &&
      sourceUrls.includes(asset.url) &&
      isAllowedBilibiliMediaUrl(asset.url) &&
      asset.representation?.provider === 'bilibili' &&
      asset.representation.bvid?.toUpperCase() === identity.bvid &&
      asset.representation.cid === identity.cid &&
      typeof asset.representation.key === 'string' &&
      asset.representation.key.length > 0 &&
      asset.representation.key.length <= 256,
  );
  const primaryKeys = new Set(
    matchingAssets
      .filter((asset) => asset.url === primaryUrl)
      .map((asset) => asset.representation!.key),
  );
  if (primaryKeys.size !== 1) return [];
  const representationKey = [...primaryKeys][0]!;
  const candidates: PageFallbackCandidate[] = [];
  const seen = new Set<string>();
  for (const url of sourceUrls) {
    if (seen.has(url)) continue;
    const assets = matchingAssets.filter(
      (asset) => asset.url === url && asset.representation?.key === representationKey,
    );
    if (assets.length === 0) continue;
    const declaredSizes = new Set(
      assets
        .map((asset) => asset.size)
        .filter((size): size is number => Number.isSafeInteger(size) && Number(size) > 0),
    );
    if (declaredSizes.size > 1) continue;
    seen.add(url);
    candidates.push({
      url,
      kind,
      representationKey,
      ...(declaredSizes.size === 1 ? { declaredSize: [...declaredSizes][0] } : {}),
    });
  }
  return candidates;
}

async function assertPageFallbackCurrent(
  lease: PageFallbackLease,
  candidate?: PageFallbackCandidate,
): Promise<{ job: MergeJob; state: TabMediaState }> {
  await assertTabOperationCurrent(
    lease.tabId,
    lease.navigationEpoch,
    lease.pageUrl,
    lease.mediaEpoch,
  );
  const currentDocumentId = tabFrameDocuments.get(lease.tabId)?.get(0);
  if (
    currentDocumentId !== lease.documentId ||
    retiredTabDocuments.get(lease.tabId)?.has(lease.documentId)
  ) {
    throw new StaleTabOperationError();
  }
  const [job, state] = await Promise.all([
    mergeJobStore.get(lease.jobId),
    getTabState(lease.tabId),
  ]);
  if (
    !job ||
    job.progressOperationId !== lease.progressOperationId ||
    job.state !== 'resolving' ||
    !mergeJobAcceptsWork(job) ||
    mergeCancellationFences.has(job.id) ||
    job.pageAssistedAttempted !== true ||
    job.ownerTabId !== lease.tabId ||
    mergeOwnerPageUrl(job) !== lease.pageUrl ||
    (job.ownerMediaEpoch ?? 0) !== lease.mediaEpoch ||
    !hasRetainedMergeJobSources(job) ||
    !state ||
    state.pageUrl !== lease.pageUrl ||
    (state.mediaEpoch ?? 0) !== lease.mediaEpoch ||
    state.providerIdentity !== lease.identity.value
  ) {
    throw new StaleTabOperationError();
  }
  if (candidate) {
    const stillOwned = state.assets.some(
      (asset) =>
        asset.url === candidate.url &&
        asset.kind === candidate.kind &&
        asset.representation?.provider === 'bilibili' &&
        asset.representation.bvid?.toUpperCase() === lease.identity.bvid &&
        asset.representation.cid === lease.identity.cid &&
        asset.representation.key === candidate.representationKey,
    );
    if (!stillOwned) throw new StaleTabOperationError();
  }
  return { job, state };
}

async function fetchPageFallbackChunk(
  lease: PageFallbackLease,
  candidate: PageFallbackCandidate,
  start: number,
  end: number,
  revision?: number,
): Promise<Extract<BilibiliPageRangeResult, { ok: true }>> {
  await assertPageFallbackCurrent(lease, candidate);
  const request: BilibiliPageRangeRequest = {
    cancellationId: lease.cancellationId,
    bvid: lease.identity.bvid,
    cid: lease.identity.cid,
    ...(revision == null ? {} : { revision }),
    url: candidate.url,
    kind: candidate.kind,
    representationKey: candidate.representationKey,
    start,
    end,
  };
  const executions = await chrome.scripting.executeScript<
    [BilibiliPageRangeRequest],
    Promise<BilibiliPageRangeResult>
  >({
    target: { tabId: lease.tabId, documentIds: [lease.documentId] },
    world: 'MAIN',
    func: fetchCapturedBilibiliPageRangeMainWorld,
    args: [request],
  });
  const execution = executions.length === 1 ? executions[0] : undefined;
  const result = execution?.result;
  await assertPageFallbackCurrent(lease, candidate);
  if (execution?.documentId !== lease.documentId || !result?.ok) {
    const status = result && !result.ok && result.status != null ? ` HTTP ${result.status}` : '';
    const code = result && !result.ok ? result.code : 'NO_RESULT';
    throw new Error(`页面辅助分片校验失败（${code}${status}）。`);
  }
  const expectedBase64Length = Math.ceil(result.contentLength / 3) * 4;
  if (
    result.status !== 206 ||
    result.bvid !== lease.identity.bvid ||
    result.cid !== lease.identity.cid ||
    result.url !== candidate.url ||
    result.kind !== candidate.kind ||
    result.representationKey !== candidate.representationKey ||
    result.start !== start ||
    result.end > end ||
    result.contentLength !== result.end - result.start + 1 ||
    result.total <= result.end ||
    result.total > BILIBILI_PAGE_RANGE_MAX_TRACK_BYTES ||
    (candidate.declaredSize != null && result.total !== candidate.declaredSize) ||
    (revision != null && result.revision !== revision) ||
    typeof result.bytesBase64 !== 'string' ||
    result.bytesBase64.length !== expectedBase64Length ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(result.bytesBase64)
  ) {
    throw new Error('页面辅助分片的身份、范围或长度复核失败。');
  }
  return result;
}

async function findInitialPageFallbackChunk(
  lease: PageFallbackLease,
  candidates: PageFallbackCandidate[],
  revision?: number,
): Promise<PageFallbackChunk> {
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const result = await fetchPageFallbackChunk(
        lease,
        candidate,
        0,
        BILIBILI_PAGE_RANGE_CHUNK_BYTES - 1,
        revision,
      );
      return { candidate, result };
    } catch (error) {
      if (error instanceof StaleTabOperationError) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error('当前页面没有找到与所选轨道对应的缓存。');
}

async function publishPageFallbackProgress(
  lease: PageFallbackLease,
  readBytes: number,
  totalBytes: number,
): Promise<void> {
  const { job } = await assertPageFallbackCurrent(lease);
  const next: MergeJob = touchMergeJob({
    ...job,
    progress: {
      phase: 'fetching',
      ratio: totalBytes > 0 ? Math.min(1, readBytes / totalBytes) : null,
      readBytes,
      totalBytes,
      message: '后台直链受限，正在由当前页面安全分段读取媒体…',
    },
  });
  await mergeJobStore.save(next);
  await publishMergeDock(next);
}

async function runBilibiliPageFallback(
  initialJob: MergeJob,
  originalFailure: MergeFailureDetail,
): Promise<void> {
  const tabId = initialJob.ownerTabId;
  const pageUrl = mergeOwnerPageUrl(initialJob);
  const videoIdentity = parseBilibiliMergeIdentity(initialJob.videoStreamIdentity);
  const audioIdentity = parseBilibiliMergeIdentity(initialJob.audioStreamIdentity);
  const documentId = tabId == null ? undefined : tabFrameDocuments.get(tabId)?.get(0);
  const mediaEpoch = initialJob.ownerMediaEpoch;
  if (
    tabId == null ||
    !pageUrl ||
    !videoIdentity ||
    !audioIdentity ||
    videoIdentity.value !== audioIdentity.value ||
    !documentId ||
    initialJob.bilibiliIdentity?.documentId !== documentId ||
    mediaEpoch == null ||
    originalFailure.httpStatus !== 403
  ) {
    await failMergeJob(initialJob, originalFailure);
    return;
  }
  const lease: PageFallbackLease = {
    jobId: initialJob.id,
    progressOperationId: initialJob.progressOperationId,
    tabId,
    pageUrl,
    navigationEpoch: navigationEpoch(tabId),
    mediaEpoch,
    documentId,
    identity: videoIdentity,
    cancellationId: crypto.randomUUID(),
  };
  mergePageFallbackLeases.set(initialJob.id, lease);
  const stageId = crypto.randomUUID();
  let stageBegun = false;
  let stageCommitted = false;
  try {
    await assertMergeSourceProof(initialJob);
    const { job, state } = await assertPageFallbackCurrent(lease);
    const request = mergeRequestFromJob(job);
    if (request.drmSignals?.length) throw new Error('DRM 媒体不能进入页面辅助下载。');
    const videoCandidates = pageFallbackCandidates(job, state, videoIdentity, 'video');
    const audioCandidates = pageFallbackCandidates(job, state, videoIdentity, 'audio');
    if (videoCandidates.length === 0 || audioCandidates.length === 0) {
      throw new Error('当前页面没有找到与本次任务所选视频和音频一致的 Bilibili 媒体来源。');
    }

    const firstVideo = await findInitialPageFallbackChunk(lease, videoCandidates);
    const firstAudio = await findInitialPageFallbackChunk(
      lease,
      audioCandidates,
      firstVideo.result.revision,
    );
    if (firstAudio.result.revision !== firstVideo.result.revision) {
      throw new Error('页面缓存中的视频和音频来自不同版本的媒体信息。');
    }
    const totalBytes = firstVideo.result.total + firstAudio.result.total;
    if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) {
      throw new Error('页面辅助媒体总大小无效。');
    }

    await sendPageStageOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'PAGE_STAGE_BEGIN',
      jobId: job.id,
      stageId,
      request,
    });
    stageBegun = true;
    let readBytes = 0;
    let lastProgressAt = 0;
    const append = async (chunk: PageFallbackChunk): Promise<void> => {
      const response = await sendPageStageOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'PAGE_STAGE_CHUNK',
        jobId: job.id,
        stageId,
        track: chunk.candidate.kind,
        offset: chunk.result.start,
        totalBytes: chunk.result.total,
        byteLength: chunk.result.contentLength,
        bytesBase64: chunk.result.bytesBase64,
      });
      if (
        response.persistedBytes !== chunk.result.contentLength ||
        response.trackBytes !== chunk.result.end + 1
      ) {
        throw new Error('后台合并程序未能确认所有页面缓存片段已接收完成。');
      }
      readBytes += chunk.result.contentLength;
      const now = Date.now();
      if (now - lastProgressAt >= 500 || readBytes === totalBytes) {
        lastProgressAt = now;
        await publishPageFallbackProgress(lease, readBytes, totalBytes);
      }
    };
    await append(firstVideo);
    await append(firstAudio);

    const downloadRemainder = async (first: PageFallbackChunk): Promise<void> => {
      let offset = first.result.end + 1;
      const validator = first.result.resourceValidator;
      while (offset < first.result.total) {
        const result = await fetchPageFallbackChunk(
          lease,
          first.candidate,
          offset,
          Math.min(first.result.total - 1, offset + BILIBILI_PAGE_RANGE_CHUNK_BYTES - 1),
          first.result.revision,
        );
        if (
          result.total !== first.result.total ||
          (result.resourceValidator ?? null) !== (validator ?? null)
        ) {
          throw new Error('页面辅助媒体资源在分段读取期间发生变化。');
        }
        await append({ candidate: first.candidate, result });
        offset = result.end + 1;
      }
    };
    // Sequential transfer keeps at most one JSON/base64 chunk in the service worker.
    await downloadRemainder(firstVideo);
    await downloadRemainder(firstAudio);
    await assertPageFallbackCurrent(lease);
    const committed = await sendPageStageOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'PAGE_STAGE_COMMIT',
      jobId: job.id,
      stageId,
    });
    if (committed.readBytes !== totalBytes) {
      throw new Error('页面辅助缓存提交大小不匹配。');
    }
    stageCommitted = true;
    const current = await assertPageFallbackCurrent(lease);
    if (current.job.repeatAction === 'separate') {
      // A separate save must not depend on whether the pair can be merged.
      // Its exporter independently verifies both staged tracks before saving.
      await startSeparateExportExecution(current.job, true);
    } else {
      await sendMergeOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'PREFLIGHT',
        jobId: job.id,
        progressOperationId: initialJob.progressOperationId,
        request,
      });
    }
  } catch (error) {
    if (stageBegun && !stageCommitted) {
      await sendPageStageOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'PAGE_STAGE_ABORT',
        jobId: initialJob.id,
        stageId,
      }).catch(() => undefined);
    } else if (
      stageCommitted &&
      (await mergeJobStore.get(initialJob.id))?.progressOperationId === lease.progressOperationId
    ) {
      await sendMergeOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'CLEANUP',
        jobId: initialJob.id,
      }).catch(() => undefined);
    }
    const current = await mergeJobStore.get(initialJob.id);
    if (
      current?.state === 'resolving' &&
      current.progressOperationId === lease.progressOperationId &&
      mergeJobAcceptsWork(current) &&
      !mergeCancellationFences.has(current.id)
    ) {
      await failMergeJob(current, {
        code: 'NETWORK_FAILED',
        message:
          error instanceof StaleTabOperationError
            ? '页面或播放器已切换，页面辅助下载已安全停止并清理。'
            : `页面辅助下载失败：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        canDownloadSeparately: true,
      }, initialJob);
    }
  } finally {
    if (mergePageFallbackLeases.get(initialJob.id) === lease)
      mergePageFallbackLeases.delete(initialJob.id);
  }
}

async function handleMergeCapability(
  event: Extract<MergeOffscreenEvent, { type: 'CAPABILITY' }>,
): Promise<void> {
  const accepts = (job: MergeJob) =>
    job.progressOperationId === event.progressOperationId &&
    job.state === 'resolving' &&
    mergeJobAcceptsWork(job) &&
    !mergeCancellationFences.has(job.id);
  const job = await mergeJobStore.get(event.jobId);
  if (!job || !accepts(job)) return;
  const capability = event.capability;
  if (capability.canMerge) {
    const ready = await commitMergeLifecycleAfterRuleRelease(job, current => {
      if (!accepts(current)) return;
      return transitionMergeJob(current, 'ready', {
        plan: capability.plan,
        progress: {
          phase: 'idle',
          ratio: 0,
          readBytes: 0,
          totalBytes: capability.plan.estimatedInputBytes,
          message: '检查完成，可以合并下载。',
        },
      });
    });
    if (!ready) return;
    await publishMergeDock(ready);
    // Only a completed task's explicit repeat click may continue automatically.
    if (!ready.repeatAction) return;
    const latest = await mergeJobStore.get(ready.id);
    if (
      !latest ||
      latest.state !== 'ready' ||
      latest.progressOperationId !== ready.progressOperationId ||
      latest.repeatAction !== ready.repeatAction ||
      !mergeJobAcceptsWork(latest) ||
      mergeCancellationFences.has(latest.id)
    )
      return;
    if (latest.repeatAction === 'merge') {
      await startMergeExecution(latest);
    } else {
      await startSeparateExportExecution(latest);
    }
    return;
  }
  const failure = capability.failure;
  const canEnterPageFallback = (current: MergeJob) =>
    accepts(current) &&
    !current.pageAssistedAttempted &&
    !mergePageFallbackTasks.has(current.id);
  if (
    failure.httpStatus === 403 &&
    (failure.code === 'NETWORK_FAILED' || failure.code === 'SOURCE_UNREADABLE') &&
    canEnterPageFallback(job)
  ) {
    // Remove the captured rule generation before the page uses ambient credentials.
    const fallback = await commitMergeLifecycleAfterRuleRelease(job, current => {
      if (!canEnterPageFallback(current)) return;
      return touchMergeJob({
        ...current,
        pageAssistedAttempted: true,
        progressOperationId: crypto.randomUUID(),
        progress: {
          ...current.progress,
          phase: 'fetching',
          ratio: null,
          message: '媒体服务器拒绝了下载请求（403），正在检查能否通过当前页面分段读取。',
        },
      });
    }, true);
    if (!fallback) return;
    await publishMergeDock(fallback);
    const latest = await mergeJobStore.get(fallback.id);
    if (
      !latest?.pageAssistedAttempted ||
      latest.progressOperationId !== fallback.progressOperationId ||
      latest.state !== 'resolving' ||
      !mergeJobAcceptsWork(latest) ||
      mergeCancellationFences.has(latest.id)
    )
      return;
    const task = runBilibiliPageFallback(latest, failure).finally(() => {
      if (mergePageFallbackTasks.get(latest.id) === task) mergePageFallbackTasks.delete(latest.id);
    });
    mergePageFallbackTasks.set(latest.id, task);
    void task;
    return;
  }
  await failMergeJob(job, failure, event);
}

async function handleMergeProgress(
  event: Extract<MergeOffscreenEvent, { type: 'PROGRESS' }>,
): Promise<void> {
  const { progressOperationId } = event;
  let publishedAt = 0;
  const result = await mergeJobStore.commitObservedProgress(event, (current, progress) => {
    if (
      current.progressOperationId !== progressOperationId ||
      !mergeJobAcceptsWork(current) ||
      mergeCancellationFences.has(current.id) ||
      !['resolving', 'fetching', 'muxing', 'saving', 'verifying'].includes(current.state)
    )
      return;
    let job = current;
    const target = mergeProgressState(progress.phase);
    if (target && current.state !== 'resolving') job = advanceMergeJob(job, target);
    publishedAt = Date.now();
    const network = progress.network ?? job.progress.network;
    job = updateMergeJobProgress(job, {
      phase: progress.phase,
      ratio: progress.ratio,
      readBytes: progress.readBytes ?? job.progress.readBytes,
      totalBytes: progress.totalBytes ?? job.progress.totalBytes,
      message: progress.message,
      ...(progress.stage ? { stage: progress.stage } : {}),
      ...(network ? { network } : {}),
      lastProgressAt: publishedAt,
    });
    const last = mergeProgressPublishedAt.get(job.id);
    const stateChanged = current.state !== job.state;
    // A new stage can precede a long operation with no further progress events.
    const stageChanged =
      job.progress.stage !== undefined && job.progress.stage !== current.progress.stage;
    if (!stateChanged && !stageChanged && last && last.operationId === progressOperationId &&
        publishedAt >= last.at && publishedAt - last.at < 300 && progress.ratio !== 1) return;
    // Legacy jobs may derive their owner URL only from the private context.
    return { job, full: stateChanged || progress.ratio === 1 || current.ownerPageUrl === undefined };
  });
  if (result.status !== 'committed' || mergeCancellationFences.has(result.job.id)) return;
  mergeProgressPublishedAt.set(result.job.id, { operationId: progressOperationId, at: publishedAt });
  await publishMergeDock(result.job, false, true);
}

function mergeOutputName(job: MergeJob, extension: string): string {
  return mediaOutputFilename(
    normalizeMediaTitle(job.title ?? job.fileName, mergeOwnerPageUrl(job)),
    extension,
    'FoxFetch-media',
  );
}

async function hasPendingMergeExportForJob(
  jobId: string,
  output?: { progressOperationId?: string | undefined },
): Promise<boolean> {
  // A prepared native call without an ID is uncertain after a worker restart.
  // Leave it to journal recovery. A missing session key cannot authorize replay.
  const job = await mergeJobStore.get(jobId);
  if (output && job?.progressOperationId !== output.progressOperationId)
    throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
  if (
    job?.storageRecoveryRequired ||
    job?.publicationCommitted ||
    job?.publicationAttempts?.length ||
    job?.publicationDownloads?.length
  ) {
    return true;
  }
  for (const publication of mergePublicationFallback.values()) {
    if (publication.jobId === jobId) return true;
  }
  // A committed tombstone also prevents a duplicate COMPLETED callback from
  // starting a second publication for the same immutable job.
  if (await customSaveJournal.read(jobId)) return true;
  // Keep cooperating publication handoffs outside the complete read; otherwise
  // selective reads could miss a record moved between custom and merge keys.
  return createSessionMutationLock(() => globalThis.navigator?.locks)(async () => {
    const customKey = pendingCustomExportKey(jobId);
    if (isPendingCustomExport((await budgetedSessionStorage.get(customKey))[customKey]))
      return true;
    // Never materialize unrelated catalogs to inspect small publication records.
    // Older Chrome still uses the adapter's fresh getKeys full-read fallback;
    // neither batching nor this lock is a global physical-memory budget.
    const keys = (await budgetedSessionStorage.getKeys()).filter((key) =>
      key.startsWith(MERGE_EXPORT_STORAGE_PREFIX),
    );
    for (let offset = 0; offset < keys.length; offset += 8) {
      const batch = keys.slice(offset, offset + 8);
      const stored = await budgetedSessionStorage.get(batch);
      if (batch.some((key) => isPendingMergeExport(stored[key]) && stored[key].jobId === jobId)) {
        return true;
      }
    }
    return false;
  });
}

async function startVerifiedMergeDownload(
  event: Extract<MergeOffscreenEvent, { type: 'COMPLETED' | 'MERGE_OUTPUT_READY' }>,
): Promise<void> {
  const current = mergeExportStarts.get(event.jobId);
  if (current) {
    if (current.blobUrl !== event.blobUrl || current.progressOperationId !== event.progressOperationId)
      throw new Error('保存任务的成品归属已变化');
    return current.task;
  }
  if (mergePublicationTasks.has(event.jobId)) throw new Error('已有保存任务正在处理');
  const task = (async () => {
    if (await hasPendingMergeExportForJob(event.jobId, event)) return;
    await startVerifiedMergeDownloadUnlocked(event);
  })();
  mergeExportStarts.set(event.jobId, {
    blobUrl: event.blobUrl, progressOperationId: event.progressOperationId, task,
  });
  mergePublicationTasks.set(event.jobId, task);
  try {
    await task;
  } finally {
    mergeExportStarts.delete(event.jobId);
    if (mergePublicationTasks.get(event.jobId) === task) mergePublicationTasks.delete(event.jobId);
  }
}

async function beginVerifiedOffscreenPublication(
  job: MergeJob,
  operationId: string | undefined,
  message: string,
): Promise<MergeJob | undefined> {
  try {
    await assertMergeSourceProof(job);
  } catch (error) {
    // A quarantined source cannot become publishable by resending OUTPUT_READY.
    // Keep transient verification errors and ambiguous prior saves recoverable.
    if (job.sourceRecoveryRequired !== 'unverified' || !isMergeProgressOperationId(operationId) ||
        !(error instanceof Error) || error.message !== BILIBILI_SOURCE_RESELECT_MESSAGE) throw error;
    const ownsUnpublished = (current: MergeJob) =>
      current.id === job.id && current.createdAt === job.createdAt && current.viewKey === job.viewKey &&
      current.ownerTabId === job.ownerTabId && current.ownerPageUrl === job.ownerPageUrl &&
      current.ownerMediaEpoch === job.ownerMediaEpoch && current.progressOperationId === operationId &&
      current.sourceRecoveryRequired === 'unverified' && isBilibiliMergeJob(current) &&
      !hasRetainedMergeJobSources(current) && !current.publicationPending &&
      !current.publicationCommitted && !current.publicationAttempts?.length &&
      !current.publicationDownloads?.length && mergeJobAcceptsWork(current) &&
      !mergeCancellationFences.has(current.id);
    const active = (current: MergeJob) => ownsUnpublished(current) &&
      ['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(current.state);
    if (!active(job) || await hasPendingMergeExportForJob(job.id, { progressOperationId: operationId }) ||
        await hasPendingSeparateExportForJob(job.id)) throw error;

    const failed = await failMergeJob(job, {
      code: 'SOURCE_UNREADABLE',
      reason: 'SOURCE_IDENTITY_MISMATCH',
      message: BILIBILI_SOURCE_RESELECT_MESSAGE,
      retryable: false,
      canDownloadSeparately: false,
    }, { progressOperationId: operationId }, active);
    const persisted = await mergeJobStore.get(job.id);
    if (!persisted || !ownsUnpublished(persisted) || persisted.state !== 'failed' ||
        failed.state !== 'failed' || failed.revision !== persisted.revision ||
        persisted.failure?.reason !== 'SOURCE_IDENTITY_MISMATCH') throw error;
    // Wait for admission only. Offscreen deletion itself waits for this event's reply.
    await sendMergeOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1', target: 'offscreen', type: 'CLEANUP',
      jobId: job.id, progressOperationId: operationId,
    });
    return;
  }
  const committed = await mergeJobStore.commitObservedLifecycle(job.id, latest => {
    if (
      latest.progressOperationId !== operationId ||
      !mergeJobAcceptsWork(latest) ||
      mergeCancellationFences.has(latest.id) ||
      !['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(latest.state)
    ) return;
    const running = latest.state === 'paused'
      ? transitionMergeJob(latest, latest.resumeState ?? 'fetching')
      : latest;
    const verifying = advanceMergeJob(running, 'verifying');
    return {
      ...updateMergeJobProgress(verifying, {
        phase: 'verifying',
        ratio: 1,
        readBytes: verifying.progress.readBytes,
        totalBytes: verifying.progress.totalBytes,
        message,
      }),
      publicationPending: true,
    };
  });
  if (!committed) throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
  return committed;
}

async function startVerifiedMergeDownloadUnlocked(
  event: Extract<MergeOffscreenEvent, { type: 'COMPLETED' | 'MERGE_OUTPUT_READY' }>,
): Promise<void> {
  let job = await mergeJobStore.get(event.jobId);
  if (job?.progressOperationId !== event.progressOperationId)
    throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
  if (
    !job ||
    !mergeJobAcceptsWork(job) ||
    mergeCancellationFences.has(job.id) ||
    !['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state)
  ) {
    if (event.progressOperationId === undefined) await sendMergeOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'CLEANUP',
      jobId: event.jobId,
      progressOperationId: null,
    }).catch(() => undefined);
    return;
  }
  job = await beginVerifiedOffscreenPublication(
    job, event.progressOperationId, '文件检查已完成，正在请求浏览器保存。',
  );
  if (!job) return;
  await publishMergeDock(job);

  const pageUrl = mergeOwnerPageUrl(job);
  const policy = await publicationSavePolicy(pageUrl, job.savePathPolicy);
  await assertMergeTaskAcceptsWork(job.id, event);
  const fileName = mergeOutputName(job, event.result.plan.extension);
  const relativeName = `${buildDownloadDirectory(pageUrl, 'video')}/${fileName}`;
  const recordFilename =
    policy.mode === 'custom' ? `${policy.directory.name}/${fileName}` : relativeName;
  const now = Date.now();
  const record: DownloadRecord = {
    id: crypto.randomUUID(),
    assetId: `local-merge-${crypto.randomUUID()}`,
    filename: recordFilename,
    url: chrome.runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH),
    kind: 'video',
    state: 'queued',
    createdAt: now,
    updatedAt: now,
  };
  const reconcileAccepted = async (chromeDownloadId: number): Promise<void> => {
    try {
      const item = await searchPublicationDownload(chromeDownloadId);
      if (item?.state === 'complete' || item?.state === 'interrupted') {
        const downloads = await finalizeMergeExport(chromeDownloadId, item.state, item.error);
        if (downloads && downloads !== 'history-pending')
          await broadcast({ type: 'DOWNLOADS_UPDATED', downloads });
      }
    } catch {
      // downloads.onChanged remains authoritative where search is unavailable.
    }
  };
  let acceptedDownloadId: number | undefined;
  let publicationAttempt: MergePublicationAttempt | undefined;
  let customRequestPrepared = false;
  let rejectedDownload: MergeFailureDetail | undefined;
  try {
    // No native request exists yet. A failed history write must settle this
    // operation even when persisting the interrupted record also fails.
    try {
      await upsertDownloadRecord(record);
    } catch (error) {
      rejectedDownload = browserDownloadRejected('registration');
      throw error;
    }
    await assertMergeTaskAcceptsWork(job.id, event);
    if (policy.mode === 'custom') {
      const pending: CustomSaveRequest = {
        version: 2,
        requestId: crypto.randomUUID(),
        receiptId: crypto.randomUUID(),
        ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
        ownerKey: await customSaveOwnerKey(await assertMergeTaskAcceptsWork(job.id, event)),
        jobId: job.id,
        handleId: policy.directory.handleId,
        mode: 'merge',
        outputs: {
          merge: {
            kind: 'merge',
            fileName,
            expectedSizeBytes: event.result.verification.sizeBytes,
            record,
          },
        },
      };
      await assertMergeTaskAcceptsWork(job.id, event);
      await customSaveJournal.prepare(pending);
      customRequestPrepared = true;
      await sendCustomSaveRequest(pending);
      return;
    }
    publicationAttempt = {
      attemptId: crypto.randomUUID(),
      kind: 'merge',
      ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
      outputSizeBytes: event.result.verification.sizeBytes,
      recordId: record.id,
      state: 'prepared',
    };
    if (!(await preparePublicationAttempt(job.id, publicationAttempt, event.progressOperationId))) {
      rejectedDownload = browserDownloadRejected('registration');
      throw new Error(rejectedDownload.message);
    }
    await assertMergeTaskAcceptsWork(job.id, event);
    let chromeDownloadId: number;
    try {
      chromeDownloadId = await chrome.downloads.download({
        url: event.blobUrl,
        filename: relativeName,
        saveAs: policy.mode === 'ask',
        conflictAction: 'uniquify',
      });
    } catch (error) {
      rejectedDownload = browserDownloadRejected();
      throw error;
    }
    acceptedDownloadId = chromeDownloadId;
    const pending: PendingMergeExport = {
      jobId: job.id,
      blobUrl: event.blobUrl,
      outputSizeBytes: event.result.verification.sizeBytes,
      recordId: record.id,
      ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
    };
    // Chrome has accepted ownership of the Blob at this point. Persist a
    // small local fallback before best-effort session/history bookkeeping so a
    // quota or wrapper failure cannot make the task report startup failure.
    await rememberAcceptedPublication(
      job.id,
      {
        downloadId: chromeDownloadId,
        kind: 'merge',
        outputSizeBytes: pending.outputSizeBytes,
        recordId: record.id,
        ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
      },
      publicationAttempt.attemptId,
    );
    await Promise.all([
      budgetedSessionStorage.set({ [pendingMergeExportKey(chromeDownloadId)]: pending }),
      upsertDownloadRecord(
        { ...record, chromeDownloadId, state: 'downloading', updatedAt: Date.now() },
        { preserveTerminal: true },
      ),
    ]);
    if (
      mergeCancellationFences.has(job.id) ||
      !mergeJobAcceptsWork((await mergeJobStore.get(job.id)) ?? job)
    ) {
      await stopPublishedBrowserDownloads(job.id);
      return;
    }
    await reconcileAccepted(chromeDownloadId);
  } catch (error) {
    // Sending can fail after the receiver began writing. The durable prepared
    // request, not a missing transport ACK, decides whether any write may run.
    if (customRequestPrepared) return;
    // If chrome.downloads.download rejected, no browser file was accepted and
    // the normal failed-task path is correct. Once it returned an id, however,
    // session/history persistence is only reconciliation metadata; leave the
    // job pending and let downloads.onChanged/recovery settle it.
    const message = error instanceof Error ? error.message : String(error);
    if (acceptedDownloadId != null) {
      const accepted = await publicationRefFor(acceptedDownloadId, 'merge');
      // onChanged can settle history and retire the ref before the session
      // write rejects. Never replay startup failure or attach a different Blob.
      if (
        !accepted ||
        accepted.jobId !== job.id ||
        accepted.downloadId !== acceptedDownloadId ||
        accepted.recordId !== record.id ||
        accepted.outputSizeBytes !== event.result.verification.sizeBytes ||
        accepted.progressOperationId !== event.progressOperationId
      ) return;
      await budgetedSessionStorage
        .set({
          [pendingMergeExportKey(accepted.downloadId)]: {
            ...accepted,
            blobUrl: event.blobUrl,
          } satisfies PendingMergeExport,
        })
        .catch(() => undefined);
      await upsertDownloadRecord(
        {
          ...record,
          chromeDownloadId: accepted.downloadId,
          state: 'queued',
          error: `保存记录待同步：${message}`,
          updatedAt: Date.now(),
        },
        { preserveTerminal: true },
      ).catch(() => undefined);
      // An early terminal event can predate the ID binding. Failed bookkeeping
      // must not skip the only remaining immediate check of the accepted save.
      const current = await mergeJobStore.get(job.id).catch(() => undefined);
      if (current && current.progressOperationId === event.progressOperationId &&
          !mergeCancellationFences.has(job.id) && mergeJobAcceptsWork(current))
        await reconcileAccepted(accepted.downloadId);
      return;
    }
    if (publicationAttempt) await forgetPreparedPublication(job.id, publicationAttempt.attemptId);
    if (publicationAttempt || !rejectedDownload)
      await budgetedSessionStorage.remove(pendingCustomExportKey(job.id)).catch(() => undefined);
    await upsertDownloadRecord({
      ...record,
      state: 'interrupted',
      error: rejectedDownload?.message ?? message,
      updatedAt: Date.now(),
    }).catch(() => undefined);
    // The offscreen job may have changed while the command was in transit.
    // Explicit null binds legacy output; omission would clear any operation.
    if ((await mergeJobStore.get(job.id))?.progressOperationId === event.progressOperationId) {
      await sendMergeOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'CLEANUP',
        jobId: job.id,
        progressOperationId: event.progressOperationId ?? null,
      }).catch(() => undefined);
    }
    await failMergeJob(job, rejectedDownload ?? mergeFailure(message, 'OUTPUT_WRITE_FAILED'), event);
  }
}

async function finalizeMergeExport(
  downloadId: number,
  state: 'complete' | 'interrupted',
  error?: string,
  reasonRecordId?: string,
): Promise<DownloadRecord[] | 'history-pending' | undefined> {
  const storageKey = pendingMergeExportKey(downloadId);
  const stored = await budgetedSessionStorage
    .get(storageKey)
    .then((values) => values[storageKey] as PendingMergeExport | undefined)
    .catch(() => undefined);
  if (stored !== undefined && !isPendingMergeExport(stored)) return 'history-pending';
  // Live notifications can arrive without the restart conflict scan. A
  // session row must agree with any known owner of the browser download.
  const ref = await publicationRefFor(downloadId);
  if (!stored && ref?.kind !== 'merge') return;
  const publication = stored ?? ref;
  if (!publication) return;
  if (reasonRecordId !== undefined && reasonRecordId !== publication.recordId) error = undefined;
  const agrees = (entry: MergePublicationDownload | MergePublicationAttempt) =>
    entry.kind === 'merge' && entry.recordId === publication.recordId &&
    entry.outputSizeBytes === publication.outputSizeBytes &&
    entry.progressOperationId === publication.progressOperationId;
  if (!publication.jobId || !publication.recordId ||
      !Number.isSafeInteger(publication.outputSizeBytes) || publication.outputSizeBytes <= 0 ||
      (ref && (ref.jobId !== publication.jobId || ref.downloadId !== downloadId || !agrees(ref))))
    return 'history-pending';
  let conflict = false;
  const acceptsOwner = (owner: MergeJob) => {
    const overlaps = (entry: MergePublicationDownload | MergePublicationAttempt) =>
      entry.downloadId === downloadId || entry.recordId === publication.recordId;
    if (owner.id !== publication.jobId || owner.storageRecoveryRequired ||
        owner.publicationDownloads?.some(entry => overlaps(entry) &&
          (entry.downloadId !== downloadId || !agrees(entry))) ||
        owner.publicationAttempts?.some(entry => overlaps(entry) &&
          ((entry.downloadId !== undefined && entry.downloadId !== downloadId) || !agrees(entry))))
      conflict = true;
    return !conflict;
  };
  let job = await mergeJobStore.get(publication.jobId);
  if (job && !acceptsOwner(job)) return 'history-pending';
  if (!stored && !job) return;
  if (job?.progressOperationId !== publication.progressOperationId) job = undefined;
  if (job) {
    if (state === 'complete' && job.state !== 'completed') {
      job = await commitMergeLifecycleAfterRuleRelease(job, current => {
        if (!acceptsOwner(current) || current.progressOperationId !== publication.progressOperationId)
          return;
        if (current.state === 'completed') return current;
        return transitionMergeJob(
          { ...current, state: 'verifying', publicationCommitted: true },
          'completed',
          {
            outputSizeBytes: publication.outputSizeBytes,
            progress: { ...current.progress, ratio: 1, message: '保存成功' },
          },
        );
      }, true);
      if (job) await publishMergeDock(job);
    } else if (state === 'complete' && !job.repeatedByJobId) {
      // Completion may already be durable while the previous UI delivery failed.
      await publishMergeDock(job);
    } else if (state === 'interrupted' && job.state !== 'completed') {
      job = await failMergeJob(
        job,
        browserDownloadInterrupted(error),
        publication,
        acceptsOwner,
      );
      if (job.progressOperationId !== publication.progressOperationId) job = undefined;
    }
  }
  if (conflict) return 'history-pending';
  // A late interruption cannot reconcile the history of a verified completion.
  if (state === 'interrupted' && job?.state === 'completed') return 'history-pending';
  // Chrome may have delivered onChanged before the accepted ID reached history.
  // The exact publication still owns the terminal state and can bind the queued row.
  const history = await settleOwnedNativeDownloadRecord(
    publication.recordId,
    downloadId,
    state,
    error,
  ).catch(() => 'history-pending' as const);
  // A missing history row is settled. A failed write keeps both witnesses for
  // recovery, independent of cleanup of the already terminal browser save.
  if (history !== 'history-pending') {
    if (stored) await budgetedSessionStorage.remove(storageKey);
    await forgetAcceptedPublication(publication.jobId, [downloadId]);
  }
  if (job) await sendMergeOffscreenCommand({
    channel: 'foxfetch-merge-offscreen-v1',
    target: 'offscreen',
    type: 'CLEANUP',
    jobId: publication.jobId,
    progressOperationId: publication.progressOperationId ?? null,
  }).catch(() => undefined);
  return history;
}

function standardSeparateOutputLabel(kind: StandardSeparateOutputKind): string {
  return kind === 'video' ? '视频 MP4' : '原音轨';
}

function groupOutputFromOutcome(
  outcome: StandardSeparateOutputOutcome,
): PendingSeparateGroupOutput {
  return outcome.status === 'completed'
    ? {
        kind: outcome.kind,
        state: 'starting',
        outputSizeBytes: outcome.verification.sizeBytes,
      }
    : {
        kind: outcome.kind,
        state: 'failed',
        error: outcome.failure.message,
        failure: outcome.failure,
      };
}

function separateOutcomeByKind(
  result: CompletedStandardSeparateExport,
  kind: StandardSeparateOutputKind,
): StandardSeparateOutputOutcome {
  const outcome = result.outcomes.find((candidate) => candidate.kind === kind);
  return (
    outcome ?? {
      status: 'failed',
      kind,
      failure: mergeFailure(
        `${standardSeparateOutputLabel(kind)} 的转换结果缺失`,
        'OUTPUT_WRITE_FAILED',
      ),
    }
  );
}

async function settlePendingSeparateGroup(
  group: PendingSeparateExportGroup,
): Promise<'history-pending' | void> {
  let job = await mergeJobStore.get(group.jobId);
  if (job?.storageRecoveryRequired) return 'history-pending';
  const operationIsCurrent = job?.progressOperationId === group.progressOperationId;
  if (!operationIsCurrent) job = undefined;
  const outputs = Object.values(group.outputs);
  const active = outputs.some(
    (output) => output.state === 'starting' || output.state === 'downloading',
  );
  const native = outputs.filter(
    (output): output is PendingSeparateGroupOutput & { downloadId: number } =>
      output.downloadId != null,
  );
  const ids = native.map((output) => output.downloadId);
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 0) || new Set(ids).size !== ids.length)
    return 'history-pending';
  const trackKeys = ids.map(pendingSeparateExportKey);
  const stored = trackKeys.length ? await budgetedSessionStorage.get(trackKeys) : {};
  for (const output of native) {
    const receipt = stored[pendingSeparateExportKey(output.downloadId)];
    if (receipt === undefined) continue;
    if (
      !isPendingSeparateExport(receipt) ||
      receipt.jobId !== group.jobId ||
      receipt.progressOperationId !== group.progressOperationId ||
      receipt.outputKind !== output.kind ||
      (output.recordId !== undefined && receipt.recordId !== output.recordId) ||
      (output.outputSizeBytes !== undefined && receipt.outputSizeBytes !== output.outputSizeBytes)
    )
      return 'history-pending';
    output.recordId ??= receipt.recordId;
    // Older group snapshots may omit the byte count. Only the exact per-download
    // receipt checked above can supply it; a sibling's size is not a pair total.
    if (output.outputSizeBytes === undefined) output.outputSizeBytes = receipt.outputSizeBytes;
  }
  const historyIds = native.flatMap((output) => (output.recordId ? [output.recordId] : []));
  if (new Set(historyIds).size !== historyIds.length) return 'history-pending';
  const completed = outputs.filter((output) => output.state === 'complete');
  const failed = outputs.filter((output) => output.state !== 'complete');
  const pairComplete = failed.length === 0 && completed.length === 2;
  let pairBytes = 0;
  if (pairComplete) {
    if (ids.length !== 2) return 'history-pending';
    for (const output of completed) {
      const size = output.outputSizeBytes;
      if (size === undefined || !Number.isSafeInteger(size) || size <= 0 ||
          !Number.isSafeInteger(pairBytes + size)) return 'history-pending';
      pairBytes += size;
    }
    if (job?.state === 'completed' && job.outputSizeBytes !== pairBytes) return 'history-pending';
  }
  if (job?.state === 'completed' && !pairComplete) return 'history-pending';
  const groupKey = pendingSeparateExportGroupKey(group.jobId);
  // Persist the observed outcomes before committing the task or retiring any receipt.
  if (operationIsCurrent) {
    if (group.progressOperationId === undefined) await budgetedSessionStorage.set({ [groupKey]: group });
    else await budgetedSessionStorage.updatePreparedWithSnapshot(
      { writeClass: 'critical', maxBytes: estimateSessionBytes({ [groupKey]: group }) },
      () => [groupKey],
      current => {
        const stored = current[groupKey];
        if (stored !== undefined &&
          (!isPendingSeparateExportGroup(stored) || stored.progressOperationId !== group.progressOperationId))
          return;
        return { [groupKey]: group };
      },
    );
  }
  if (!active && job) {
    if (pairComplete) {
      if (job.state !== 'completed') {
        job = await commitMergeLifecycleAfterRuleRelease(job, current => {
          if (current.progressOperationId !== group.progressOperationId || current.storageRecoveryRequired) return;
          if (current.state === 'completed') return current.outputSizeBytes === pairBytes ? current : undefined;
          return transitionMergeJob(
            { ...current, state: 'verifying', publicationCommitted: true },
            'completed',
            { outputSizeBytes: pairBytes, progress: { ...current.progress, ratio: 1, message: '保存成功' } },
          );
        });
        if (!job) return 'history-pending';
        await publishMergeDock(job);
      }
    } else if (job.state !== 'failed' && job.state !== 'cancelled') {
      const completedLabels = completed.map((output) => standardSeparateOutputLabel(output.kind));
      const nativeFailure = (output: PendingSeparateGroupOutput) =>
        output.state === 'interrupted' && output.downloadId !== undefined
          ? browserDownloadInterrupted(output.nativeError)
          : undefined;
      const failedDetails = failed.map((output) =>
        `${standardSeparateOutputLabel(output.kind)}：${nativeFailure(output)?.message ?? output.error ?? '浏览器未能保存文件'}`,
      );
      const prefix =
        completedLabels.length > 0
          ? `分别下载部分完成（已保存 ${completedLabels.join('、')}）`
          : '分别下载失败';
      const representative = failed.find((output) => output.failure)?.failure ??
        failed.map(nativeFailure).find((failure) => failure !== undefined);
      const outcome = await failMergeJob(job, {
        // Preserve the failed original track's bounded structural evidence;
        // aggregating a partial export must not erase its actual stage/reason.
        ...representative,
        code: representative?.code ?? 'OUTPUT_WRITE_FAILED',
        message: `${prefix}；${failedDetails.join('；')}。`,
        retryable: failed.some((output) => output.failure?.retryable ?? true),
        canDownloadSeparately: true,
      }, {
        jobId: group.jobId,
        outputs: group.outputs,
        ...(group.progressOperationId ? { progressOperationId: group.progressOperationId } : {}),
        ...(completed.length === 1 && failed.length === 1 && completed[0] &&
          completed[0].kind !== failed[0]?.kind ? { savedSeparateOutput: completed[0] } : {}),
      });
      if (outcome.progressOperationId !== group.progressOperationId) job = undefined;
      else if (outcome.state === 'completed') return 'history-pending';
    }
  }
  let historyPending = false;
  for (const output of native) {
    const { downloadId, recordId, state, nativeError } = output;
    if (state !== 'complete' && state !== 'interrupted') continue;
    try {
      if (recordId) await settleOwnedNativeDownloadRecord(recordId, downloadId, state, nativeError);
      else
        await updateDownloadByChromeId(downloadId, {
          state,
          ...(nativeError === undefined ? {} : { error: nativeError }),
        });
    } catch {
      historyPending = true;
    }
  }
  if (active) return 'history-pending';
  if (!historyPending) {
    if (ids.length) {
      await budgetedSessionStorage.remove(trackKeys);
      await forgetAcceptedPublication(group.jobId, ids);
    }
    if (group.progressOperationId === undefined && operationIsCurrent)
      await budgetedSessionStorage.remove(groupKey);
    else await budgetedSessionStorage.removePreparedIf(
      { writeClass: 'critical', maxBytes: estimateSessionBytes({ [groupKey]: true }) },
      () => groupKey,
      current => isPendingSeparateExportGroup(current) && current.jobId === group.jobId &&
        current.progressOperationId === group.progressOperationId &&
        outputs.every(output => current.outputs[output.kind].recordId === output.recordId &&
          current.outputs[output.kind].downloadId === output.downloadId),
    );
  }
  if (job) await sendMergeOffscreenCommand({
    channel: 'foxfetch-merge-offscreen-v1',
    target: 'offscreen',
    type: 'CLEANUP',
    jobId: group.jobId,
    progressOperationId: group.progressOperationId ?? null,
  }).catch(() => undefined);
  if (historyPending) return 'history-pending';
}

async function finalizeSeparateExportUnlocked(
  downloadId: number,
  pending: PendingSeparateExport,
  state: 'complete' | 'interrupted',
  error?: string,
): Promise<'history-pending' | void> {
  const current = await mergeJobStore.get(pending.jobId);
  if (current?.storageRecoveryRequired) return;
  if (current && current.progressOperationId !== pending.progressOperationId) {
    try { await settleOwnedNativeDownloadRecord(pending.recordId, downloadId, state, error); }
    catch { return 'history-pending'; }
    await budgetedSessionStorage.remove(pendingSeparateExportKey(downloadId));
    await forgetAcceptedPublication(pending.jobId, [downloadId]);
    return;
  }
  const groupKey = pendingSeparateExportGroupKey(pending.jobId);
  const group = (await budgetedSessionStorage.get(groupKey))[groupKey];
  if (group === undefined) {
    const ref = await publicationRefFor(downloadId);
    if (
      !ref ||
      ref.downloadId !== downloadId ||
      ref.jobId !== pending.jobId ||
      ref.kind !== pending.outputKind ||
      ref.progressOperationId !== pending.progressOperationId ||
      ref.recordId !== pending.recordId ||
      ref.outputSizeBytes !== pending.outputSizeBytes
    )
      return 'history-pending';
    const outcome = await finalizeSeparatePublicationFallback(ref, state, error);
    if (outcome !== 'history-pending')
      await budgetedSessionStorage.remove(pendingSeparateExportKey(downloadId));
    return outcome;
  }
  if (!isPendingSeparateExportGroup(group) || group.jobId !== pending.jobId ||
      group.progressOperationId !== pending.progressOperationId)
    return 'history-pending';
  const output = group.outputs[pending.outputKind];
  if (
    output.downloadId !== downloadId ||
    (output.recordId !== undefined && output.recordId !== pending.recordId) ||
    (output.outputSizeBytes !== undefined && output.outputSizeBytes !== pending.outputSizeBytes)
  )
    return 'history-pending';
  if (output.state === 'downloading') {
    const terminal = { ...output, recordId: pending.recordId, state };
    delete terminal.error;
    delete terminal.nativeError;
    if (state === 'interrupted') {
      terminal.error = error ? `浏览器保存失败：${error}` : '浏览器未能保存文件';
      if (error !== undefined) terminal.nativeError = error;
    }
    group.outputs[pending.outputKind] = terminal;
  }
  return settlePendingSeparateGroup(group);
}

async function finalizeSeparatePublicationFallback(
  trigger: MergePublicationDownload & { jobId: string },
  state: 'complete' | 'interrupted',
  error?: string,
): Promise<'history-pending' | void> {
  const job = await mergeJobStore.get(trigger.jobId);
  if (job && !job.storageRecoveryRequired &&
      job.progressOperationId !== trigger.progressOperationId) {
    try { await settleOwnedNativeDownloadRecord(trigger.recordId, trigger.downloadId, state, error); }
    catch { return 'history-pending'; }
    await forgetAcceptedPublication(trigger.jobId, [trigger.downloadId]);
    return;
  }
  const refs = (job?.publicationDownloads ?? []).filter(
    (ref) => (ref.kind === 'video' || ref.kind === 'audio') &&
      ref.progressOperationId === trigger.progressOperationId,
  );
  if (!job || job.storageRecoveryRequired || refs.length === 0) return;
  const matchesOutput = (left: MergePublicationDownload, right: MergePublicationDownload) =>
    left.downloadId === right.downloadId &&
    left.kind === right.kind &&
    left.recordId === right.recordId &&
    left.outputSizeBytes === right.outputSizeBytes;
  if (
    !refs.some((ref) => matchesOutput(ref, trigger)) ||
    refs.some((ref) =>
      !Number.isSafeInteger(ref.downloadId) || ref.downloadId < 0 ||
      !Number.isSafeInteger(ref.outputSizeBytes) || ref.outputSizeBytes <= 0) ||
    new Set(refs.map((ref) => ref.downloadId)).size !== refs.length ||
    new Set(refs.map((ref) => ref.recordId)).size !== refs.length
  )
    return 'history-pending';
  const items = await Promise.all(
    refs.map(async (ref) => ({
      ref,
      item: await searchPublicationDownload(ref.downloadId),
    })),
  );
  const terminal = items.map(({ ref, item }) => ({
    ref,
    state:
      item?.state === 'complete' || item?.state === 'interrupted'
        ? item.state
        : item === undefined && ref.downloadId === trigger.downloadId
          ? state
          : undefined,
    error:
      item?.error ??
      (ref.downloadId === trigger.downloadId && (!item || item.state === state)
        ? error
        : undefined),
  }));
  if (terminal.some((entry) => entry.state === undefined)) return 'history-pending';
  const settled = terminal as Array<{
    ref: MergePublicationDownload;
    state: 'complete' | 'interrupted';
    error?: string;
  }>;
  const current = await mergeJobStore.get(trigger.jobId);
  if (!current || current.storageRecoveryRequired) return;
  if (current.progressOperationId !== trigger.progressOperationId) {
    try { await settleOwnedNativeDownloadRecord(trigger.recordId, trigger.downloadId, state, error); }
    catch { return 'history-pending'; }
    await forgetAcceptedPublication(trigger.jobId, [trigger.downloadId]);
    return;
  }
  const currentRefs = current.publicationDownloads?.filter(
    (ref) => (ref.kind === 'video' || ref.kind === 'audio') &&
      ref.progressOperationId === trigger.progressOperationId,
  );
  if (
    currentRefs?.length !== refs.length ||
    refs.some((ref) => !currentRefs.some((candidate) => matchesOutput(ref, candidate)))
  )
    return 'history-pending';
  const completePair =
    refs.length === 2 &&
    refs.some((ref) => ref.kind === 'video') &&
    refs.some((ref) => ref.kind === 'audio');
  const pairCompleted = completePair && settled.every((entry) => entry.state === 'complete');
  if (current.state === 'completed' && !pairCompleted) return 'history-pending';
  let operationIsCurrent = true;
  if (pairCompleted) {
    const outputSizeBytes = refs.reduce((sum, ref) => sum + ref.outputSizeBytes, 0);
    if (!Number.isSafeInteger(outputSizeBytes) ||
        (current.state === 'completed' && current.outputSizeBytes !== outputSizeBytes))
      return 'history-pending';
    if (current.state !== 'completed') {
      const completed = await commitMergeLifecycleAfterRuleRelease(current, latest => {
        if (latest.progressOperationId !== trigger.progressOperationId || latest.storageRecoveryRequired) return;
        if (latest.state === 'completed') return latest.outputSizeBytes === outputSizeBytes ? latest : undefined;
        return transitionMergeJob(
          { ...latest, state: 'verifying', publicationCommitted: true },
          'completed',
          { outputSizeBytes, progress: { ...latest.progress, ratio: 1, message: '保存成功' } },
        );
      });
      if (!completed) return 'history-pending';
      await publishMergeDock(completed);
    }
  } else if (current.state !== 'completed') {
    const interrupted = settled.find((entry) => entry.state === 'interrupted');
    const saved = completePair && interrupted ? settled.find(entry => entry.state === 'complete') : undefined;
    const failed = await failMergeJob(
      current,
      interrupted ? browserDownloadInterrupted(interrupted.error) : mergeFailure(
          (completePair
            ? '浏览器未能保存全部分轨文件'
            : '分轨保存记录不完整，未确认音频和视频均已保存；已保存文件将保留，请检查后重试。'),
        'OUTPUT_WRITE_FAILED',
      ),
      saved ? { ...trigger, savedSeparateOutput: saved.ref } : trigger,
    );
    if (failed.progressOperationId !== trigger.progressOperationId) operationIsCurrent = false;
    else if (failed.state === 'completed') return 'history-pending';
  }
  let historyPending = false;
  for (const { ref, state, error } of settled) {
    try {
      await settleOwnedNativeDownloadRecord(ref.recordId, ref.downloadId, state, error);
    } catch {
      // The other track can still settle. Keep the pair's accepted references
      // until both histories have settled or their rows have been cleared.
      historyPending = true;
    }
  }
  if (!historyPending)
    await forgetAcceptedPublication(
      trigger.jobId,
      refs.map((ref) => ref.downloadId),
    );
  if (operationIsCurrent) await sendMergeOffscreenCommand({
    channel: 'foxfetch-merge-offscreen-v1',
    target: 'offscreen',
    type: 'CLEANUP',
    jobId: trigger.jobId,
    progressOperationId: trigger.progressOperationId ?? null,
  }).catch(() => undefined);
  if (historyPending) return 'history-pending';
}

async function finalizeSeparateExport(
  downloadId: number,
  state: 'complete' | 'interrupted',
  error?: string,
  reasonRecordId?: string,
): Promise<'history-pending' | void> {
  const storageKey = pendingSeparateExportKey(downloadId);
  const pending = await budgetedSessionStorage
    .get(storageKey)
    .then((values) => values[storageKey] as PendingSeparateExport | undefined)
    .catch(() => undefined);
  const validPending = isPendingSeparateExport(pending) ? pending : undefined;
  const fallback = validPending ? undefined : await publicationRefFor(downloadId);
  if (!validPending && fallback?.kind !== 'video' && fallback?.kind !== 'audio') return;
  if (reasonRecordId !== undefined && reasonRecordId !== (validPending?.recordId ?? fallback?.recordId))
    error = undefined;
  const jobId = validPending?.jobId ?? fallback!.jobId;
  const kind = validPending?.outputKind ?? (fallback!.kind as StandardSeparateOutputKind);
  if (separateExportStarts.has(jobId)) {
    const deferred = deferredSeparateFinalizations.get(jobId) ?? new Map();
    // Session reads can finish out of event order. A native completion for
    // this exact download cannot be downgraded by a delayed interruption.
    const queued = deferred.get(kind);
    if (queued?.downloadId === downloadId && queued.state === 'complete' && state === 'interrupted')
      return;
    deferred.set(kind, { downloadId, state, error, reasonRecordId });
    deferredSeparateFinalizations.set(jobId, deferred);
    return;
  }
  return queueSeparateExportFinalization(jobId, () =>
    validPending
      ? finalizeSeparateExportUnlocked(downloadId, validPending, state, error)
      : finalizeSeparatePublicationFallback(fallback!, state, error),
  );
}

function queueSeparateExportFinalization(
  jobId: string,
  settle: () => Promise<'history-pending' | void>,
): Promise<'history-pending' | void> {
  const previous = separateExportFinalizers.get(jobId) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(settle)
    .finally(() => {
      if (separateExportFinalizers.get(jobId) === task) {
        separateExportFinalizers.delete(jobId);
      }
    });
  separateExportFinalizers.set(jobId, task);
  return task;
}

async function flushDeferredSeparateFinalizations(jobId: string): Promise<void> {
  const deferred = deferredSeparateFinalizations.get(jobId);
  deferredSeparateFinalizations.delete(jobId);
  if (!deferred) return;
  const results = await Promise.allSettled(
    [...deferred.values()].map((event) =>
      finalizeSeparateExport(event.downloadId, event.state, event.error, event.reasonRecordId),
    ),
  );
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      '分轨保存状态同步失败，请重试。',
    );
}

async function hasPendingSeparateExportForJob(jobId: string): Promise<boolean> {
  if (await customSaveJournal.read(jobId)) return true;
  const keys = [pendingSeparateExportGroupKey(jobId), pendingCustomExportKey(jobId)];
  const stored = await budgetedSessionStorage.get(keys);
  return isPendingSeparateExportGroup(stored[keys[0]!]) || isPendingCustomExport(stored[keys[1]!]);
}

async function startVerifiedSeparateDownloads(
  event: Extract<MergeOffscreenEvent, { type: 'SEPARATE_COMPLETED' }>,
): Promise<void> {
  for (;;) {
    if ((await mergeJobStore.get(event.jobId))?.progressOperationId !== event.progressOperationId)
      throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
    const pending = mergePublicationTasks.get(event.jobId);
    if (!pending) break;
    await pending.catch(() => undefined);
  }
  const task = startVerifiedSeparateDownloadsInternal(event);
  mergePublicationTasks.set(event.jobId, task);
  try {
    await task;
  } finally {
    if (mergePublicationTasks.get(event.jobId) === task) mergePublicationTasks.delete(event.jobId);
  }
}

async function startVerifiedSeparateDownloadsInternal(
  event: Extract<MergeOffscreenEvent, { type: 'SEPARATE_COMPLETED' }>,
): Promise<void> {
  if (separateExportStarts.has(event.jobId)) return;
  separateExportStarts.add(event.jobId);
  try {
    if (await hasPendingSeparateExportForJob(event.jobId)) return;
    let job = await mergeJobStore.get(event.jobId);
    if (job?.progressOperationId !== event.progressOperationId)
      throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
    if (
      !job ||
      !mergeJobAcceptsWork(job) ||
      mergeCancellationFences.has(job.id) ||
      !['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state)
    ) {
      if (event.progressOperationId === undefined) await sendMergeOffscreenCommand({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'offscreen',
        type: 'CLEANUP',
        jobId: event.jobId,
        progressOperationId: null,
      }).catch(() => undefined);
      return;
    }
    job = await beginVerifiedOffscreenPublication(
      job, event.progressOperationId, '视频与原音轨已验证，正在交给浏览器保存…',
    );
    if (!job) return;
    await publishMergeDock(job);
    await assertMergeTaskAcceptsWork(job.id, event);

    const group: PendingSeparateExportGroup = {
      jobId: job.id,
      ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
      outputs: {
        video: groupOutputFromOutcome(separateOutcomeByKind(event.result, 'video')),
        audio: groupOutputFromOutcome(separateOutcomeByKind(event.result, 'audio')),
      },
    };
    await budgetedSessionStorage.set({ [pendingSeparateExportGroupKey(job.id)]: group });
    const pageUrl = mergeOwnerPageUrl(job);
    const policy = await publicationSavePolicy(pageUrl, job.savePathPolicy);
    const customPending: CustomSaveRequest | undefined =
      policy.mode === 'custom'
        ? {
            version: 2,
            requestId: crypto.randomUUID(),
            receiptId: crypto.randomUUID(),
            ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
            ownerKey: await customSaveOwnerKey(job),
            jobId: job.id,
            handleId: policy.directory.handleId,
            mode: 'separate',
            outputs: {},
          }
        : undefined;

    for (const outcome of event.result.outcomes) {
      await assertMergeTaskAcceptsWork(job.id, event);
      if (outcome.status === 'failed') continue;
      const blobUrl = event.blobUrls[outcome.kind];
      const output = group.outputs[outcome.kind];
      if (!blobUrl) {
        group.outputs[outcome.kind] = {
          ...output,
          state: 'failed',
          error: `${standardSeparateOutputLabel(outcome.kind)} 的已验证临时文件不可用`,
          failure: mergeFailure('已验证临时文件不可用', 'OUTPUT_WRITE_FAILED'),
        };
        continue;
      }
      const fileName = mergeOutputName(job, outcome.extension);
      const relativeName = `${buildDownloadDirectory(pageUrl, outcome.kind)}/${fileName}`;
      const now = Date.now();
      const record: DownloadRecord = {
        id: crypto.randomUUID(),
        assetId: `local-separate-${outcome.kind}-${crypto.randomUUID()}`,
        filename: policy.mode === 'custom' ? `${policy.directory.name}/${fileName}` : relativeName,
        url: chrome.runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH),
        kind: outcome.kind,
        state: 'queued',
        createdAt: now,
        updatedAt: now,
      };
      if (customPending) {
        await upsertDownloadRecord(record);
        await assertMergeTaskAcceptsWork(job.id, event);
        customPending.outputs[outcome.kind] = {
          kind: outcome.kind,
          fileName,
          expectedSizeBytes: outcome.verification.sizeBytes,
          record,
        };
        group.outputs[outcome.kind] = {
          ...output,
          state: 'starting',
          recordId: record.id,
        };
        await budgetedSessionStorage.set({ [pendingSeparateExportGroupKey(job.id)]: group });
        continue;
      }
      let acceptedDownloadId: number | undefined;
      let publicationAttempt: MergePublicationAttempt | undefined;
      let rejectedDownload: MergeFailureDetail | undefined;
      try {
        // Isolate a registration failure to this track. Its sibling may
        // already have an accepted browser download that must be reconciled.
        try {
          await upsertDownloadRecord(record);
        } catch (error) {
          rejectedDownload = browserDownloadRejected('registration');
          throw error;
        }
        await assertMergeTaskAcceptsWork(job.id, event);
        publicationAttempt = {
          attemptId: crypto.randomUUID(),
          kind: outcome.kind,
          ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
          outputSizeBytes: outcome.verification.sizeBytes,
          recordId: record.id,
          state: 'prepared',
        };
        if (!(await preparePublicationAttempt(job.id, publicationAttempt, event.progressOperationId))) {
          rejectedDownload = browserDownloadRejected('registration');
          throw new Error(rejectedDownload.message);
        }
        await assertMergeTaskAcceptsWork(job.id, event);
        let chromeDownloadId: number;
        try {
          chromeDownloadId = await chrome.downloads.download({
            url: blobUrl,
            filename: relativeName,
            saveAs: policy.mode === 'ask',
            conflictAction: 'uniquify',
          });
        } catch (error) {
          rejectedDownload = browserDownloadRejected();
          throw error;
        }
        acceptedDownloadId = chromeDownloadId;
        const pending: PendingSeparateExport = {
          jobId: job.id,
          ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
          outputKind: outcome.kind,
          outputSizeBytes: outcome.verification.sizeBytes,
          recordId: record.id,
        };
        group.outputs[outcome.kind] = {
          ...output,
          state: 'downloading',
          recordId: record.id,
          downloadId: chromeDownloadId,
        };
        await rememberAcceptedPublication(
          job.id,
          {
            downloadId: chromeDownloadId,
            kind: outcome.kind,
            outputSizeBytes: pending.outputSizeBytes,
            recordId: record.id,
            ...(event.progressOperationId ? { progressOperationId: event.progressOperationId } : {}),
          },
          publicationAttempt.attemptId,
        );
        await Promise.all([
          budgetedSessionStorage.set({
            [pendingSeparateExportGroupKey(job.id)]: group,
            [pendingSeparateExportKey(chromeDownloadId)]: pending,
          }),
          upsertDownloadRecord({
            ...record,
            chromeDownloadId,
            state: 'downloading',
            updatedAt: Date.now(),
          }),
        ]);
        if (
          mergeCancellationFences.has(job.id) ||
          !mergeJobAcceptsWork((await mergeJobStore.get(job.id)) ?? job)
        ) {
          await stopPublishedBrowserDownloads(job.id);
          return;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (acceptedDownloadId != null) {
          // The browser accepted the file; session/history metadata is
          // reconciliation only. Keep the output downloading so onChanged or
          // recovery can settle the job instead of reporting a false failure.
          group.outputs[outcome.kind] = {
            ...group.outputs[outcome.kind],
            state: 'downloading',
            recordId: record.id,
            downloadId: acceptedDownloadId,
            error: `保存记录待同步：${message}`,
          };
          await upsertDownloadRecord({
            ...record,
            chromeDownloadId: acceptedDownloadId,
            state: 'queued',
            error: `保存记录待同步：${message}`,
            updatedAt: Date.now(),
          }).catch(() => undefined);
        } else {
          if (publicationAttempt)
            await forgetPreparedPublication(job.id, publicationAttempt.attemptId);
          const owner = await mergeJobStore.get(job.id);
          if (!owner || owner.progressOperationId !== event.progressOperationId ||
              mergeCancellationFences.has(job.id) || !mergeJobAcceptsWork(owner))
            return;
          group.outputs[outcome.kind] = {
            ...output,
            state: 'interrupted',
            recordId: record.id,
            error: rejectedDownload?.message ?? `浏览器保存启动失败：${message}`,
            ...(rejectedDownload && { failure: rejectedDownload }),
          };
          await upsertDownloadRecord({
            ...record,
            state: 'interrupted',
            error: rejectedDownload?.message ?? message,
            updatedAt: Date.now(),
          }).catch(() => undefined);
        }
      }
      await budgetedSessionStorage
        .set({ [pendingSeparateExportGroupKey(job.id)]: group })
        .catch(() => undefined);
    }

    if (customPending && Object.keys(customPending.outputs).length > 0) {
      customPending.separateGroup = { jobId: group.jobId, outputs: structuredClone(group.outputs) };
      await assertMergeTaskAcceptsWork(job.id, event);
      await customSaveJournal.prepare(customPending);
      try {
        await sendCustomSaveRequest(customPending);
      } catch {
        // Keep exact request/group ownership. A lost queue ACK is not proof
        // that the offscreen file operation did not start or commit.
      }
      return;
    }

    await settlePendingSeparateGroup(group);
    for (const output of Object.values(group.outputs)) {
      if (output.state !== 'downloading' || output.downloadId == null) continue;
      try {
        const item = await searchPublicationDownload(output.downloadId);
        if (item?.state === 'complete' || item?.state === 'interrupted') {
          await finalizeSeparateExport(output.downloadId, item.state, item.error);
        }
      } catch {
        // downloads.onChanged remains authoritative where search is unavailable.
      }
    }
  } finally {
    separateExportStarts.delete(event.jobId);
    await flushDeferredSeparateFinalizations(event.jobId);
  }
}

function filenameWithCommittedBasename(record: DownloadRecord, fileName: string): string {
  const separator = record.filename.lastIndexOf('/');
  return separator < 0 ? fileName : `${record.filename.slice(0, separator)}/${fileName}`;
}

async function settleCustomReceiptHistory(
  entry: CustomSaveEntry,
  receipt: NonNullable<CustomSaveEntry['receipt']>,
  group?: PendingSeparateExportGroup,
): Promise<void> {
  for (const output of Object.values(entry.outputs)) {
    const outcome = receipt.outcomes.find((candidate) => candidate.kind === output.kind);
    if (!outcome) throw new Error('CUSTOM_SAVE_OUTCOME_MISSING');
    await settleCustomDownloadRecord(
      output.record,
      {
        state: outcome.status === 'completed' ? 'complete' : 'interrupted',
        ...(outcome.status === 'completed'
          ? { filename: filenameWithCommittedBasename(output.record, outcome.fileName) }
          : { error: outcome.failure.message }),
      },
      receipt.receivedAt,
    );
    if (group && output.kind !== 'merge') {
      const previous = group.outputs[output.kind];
      group.outputs[output.kind] =
        outcome.status === 'completed'
          ? { ...previous, state: 'complete', outputSizeBytes: outcome.sizeBytes }
          : {
              ...previous,
              state: 'interrupted',
              error: outcome.failure.message,
              failure: outcome.failure,
            };
    }
  }
}

async function settleCustomSaveEntry(entry: CustomSaveEntry): Promise<void> {
  const receipt = entry.receipt;
  if (!receipt) throw new Error('CUSTOM_SAVE_RECEIPT_MISSING');
  const owner = {
    id: entry.jobId,
    ownerKey: entry.ownerKey,
    progressOperationId: entry.progressOperationId ?? null,
  };
  const finishReceipt = () => customSaveJournal.settle(entry.jobId, entry.requestId, entry.receiptId);
  let view = await mergeJobStore.getCustomTerminalContext(owner);
  if (view.status === 'busy') throw new CustomSaveSettlementBusyError();
  if (entry.phase === 'settled') {
    const allSaved =
      receipt.outcomes.every((outcome) => outcome.status === 'completed') &&
      (entry.mode === 'merge' || (!!entry.outputs.video && !!entry.outputs.audio));
    if (!allSaved) return;
    // A committed receipt can still clean obsolete diagnostics left on its
    // completed job. Replays without such fields never rewrite its result.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (view.status === 'missing' || view.status === 'operation-mismatch') return;
      if (view.status !== 'ready') throw new Error('CUSTOM_SAVE_OWNER_MISMATCH');
      const job = view.job;
      if (
        job.state !== 'completed' ||
        (job.failure === undefined && job.cancellationFailure === undefined)
      )
        return;
      await releaseMergeRequestContext(
        { ...job, requestRuleIds: view.context.requestRuleIds },
        true,
        true,
      );
      const result = await mergeJobStore.trySaveCustomTerminalIfRevision({
        ...owner,
        requestId: entry.requestId,
        receiptId: entry.receiptId,
        expectedRevision: job.revision ?? 0,
        updatedAt: Date.now(),
        state: 'completed',
        publicationCommitted: true,
        outputSizeBytes:
          job.outputSizeBytes ??
          Object.values(entry.outputs).reduce((sum, output) => sum + output.expectedSizeBytes, 0),
        message: '保存成功',
        context: view.context,
        requestRulesReleased: true,
      });
      if (result.status === 'busy') throw new CustomSaveSettlementBusyError();
      if (result.status === 'operation-mismatch') return;
      if (result.status === 'committed') {
        await publishMergeDock(result.job);
        return;
      }
      view = await mergeJobStore.getCustomTerminalContext(owner);
      if (view.status === 'busy') throw new CustomSaveSettlementBusyError();
    }
    throw new Error('CUSTOM_SAVE_SETTLEMENT_CONFLICT');
  }
  if (view.status === 'operation-mismatch') {
    // These rows describe the physical write already completed by the old operation.
    await settleCustomReceiptHistory(entry, receipt);
    await finishReceipt();
    return;
  }
  if (view.status !== 'ready') throw new Error('CUSTOM_SAVE_OWNER_MISMATCH');
  let group: PendingSeparateExportGroup | undefined;
  let originalGroup: unknown;
  const groupKey = pendingSeparateExportGroupKey(entry.jobId);
  if (entry.mode === 'separate') {
    const stored = (await budgetedSessionStorage.get(groupKey))[groupKey];
    originalGroup = stored;
    if (stored !== undefined && !isPendingSeparateExportGroup(stored))
      throw new Error('CUSTOM_SAVE_GROUP_MISMATCH');
    if (estimateSessionBytes(stored ?? entry.separateGroup) > 64 * 1024)
      throw new CustomSaveSettlementBusyError();
    group = structuredClone(stored ?? entry.separateGroup) as
      PendingSeparateExportGroup | undefined;
    if (!group || group.jobId !== entry.jobId) throw new Error('CUSTOM_SAVE_GROUP_MISSING');
    for (const output of Object.values(entry.outputs)) {
      if (output.kind === 'merge' || group.outputs[output.kind].recordId !== output.record.id)
        throw new Error('CUSTOM_SAVE_GROUP_OWNER_MISMATCH');
    }
  }
  await settleCustomReceiptHistory(entry, receipt, group);
  const successful = receipt.outcomes.filter((outcome) => outcome.status === 'completed');
  const allSaved = group
    ? Object.values(group.outputs).every((output) => output.state === 'complete')
    : successful.length === 1 && entry.mode === 'merge';
  const size = group
    ? Object.values(group.outputs).reduce((sum, output) => sum + (output.outputSizeBytes ?? 0), 0)
    : (entry.outputs.merge?.expectedSizeBytes ?? 0);
  const failedOutcome = receipt.outcomes.find((outcome) => outcome.status === 'failed');
  const originalFailure =
    (group ? Object.values(group.outputs).find((output) => output.failure)?.failure : undefined) ??
    (failedOutcome?.status === 'failed' ? failedOutcome.failure : undefined) ??
    mergeFailure('自定义目录文件未全部保存成功，请核对目录后重试。', 'OUTPUT_WRITE_FAILED');
  const failure: NonNullable<MergeJob['failure']> = { ...originalFailure };
  delete failure.savedSeparateTrack;
  const saved = successful.length === 1 ? successful[0] : undefined;
  if (!allSaved && group && saved?.status === 'completed' &&
      (saved.kind === 'video' || saved.kind === 'audio') &&
      Number.isSafeInteger(saved.sizeBytes) && saved.sizeBytes > 0 &&
      group.outputs[saved.kind].state === 'complete' &&
      group.outputs[saved.kind].recordId === entry.outputs[saved.kind]?.record.id) {
    failure.savedSeparateTrack = saved.kind;
  }
  let committed: MergeJob | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    view = await mergeJobStore.getCustomTerminalContext(owner);
    if (view.status === 'busy') throw new CustomSaveSettlementBusyError();
    if (view.status === 'operation-mismatch') {
      await finishReceipt();
      return;
    }
    if (view.status !== 'ready') throw new Error('CUSTOM_SAVE_OWNER_MISMATCH');
    const job = view.job;
    // Release the captured generation, never a hydrated/stale whole job. The
    // store rechecks that binding and conditionally retires only its private half.
    await releaseMergeRequestContext(
      { ...job, requestRuleIds: view.context.requestRuleIds },
      true,
      true,
    );
    const result = await mergeJobStore.trySaveCustomTerminalIfRevision({
      ...owner,
      requestId: entry.requestId,
      receiptId: entry.receiptId,
      expectedRevision: job.revision ?? 0,
      updatedAt: Date.now(),
      state: allSaved ? 'completed' : 'failed',
      publicationCommitted: successful.length > 0,
      ...(allSaved ? { outputSizeBytes: size } : { failure }),
      message: allSaved ? '保存成功' : failure.message,
      context: view.context,
      requestRulesReleased: true,
    });
    if (result.status === 'busy') throw new CustomSaveSettlementBusyError();
    if (result.status === 'operation-mismatch') {
      await finishReceipt();
      return;
    }
    if (result.status === 'committed') {
      committed = result.job;
      break;
    }
  }
  if (!committed) throw new Error('CUSTOM_SAVE_SETTLEMENT_CONFLICT');
  await publishMergeDock(committed);
  // The receipt stays durable across every preceding failure. Removing this
  // expendable session group happens only after the job and histories settled.
  if (group) {
    const resolvedGroup = group;
    await budgetedSessionStorage.updatePreparedWithSnapshot(
      { writeClass: 'critical', maxBytes: estimateSessionBytes({ [groupKey]: resolvedGroup }) },
      () => [groupKey],
      current => sameSessionSnapshot(current[groupKey], originalGroup, {
        ignoreObjectKeyOrder: true, allowUndefined: true,
      })
        ? { [groupKey]: resolvedGroup }
        : undefined,
    );
    await budgetedSessionStorage.removePreparedIf(
      { writeClass: 'critical', maxBytes: estimateSessionBytes({ [groupKey]: true }) },
      () => groupKey,
      current => sameSessionSnapshot(current, resolvedGroup, { ignoreObjectKeyOrder: true }),
    );
  }
  await finishReceipt();
}

function handleCustomDirectorySaved(
  event: Extract<MergeOffscreenEvent, { type: 'CUSTOM_SAVED' }>,
): Promise<MergeCustomSaveAcknowledgement> {
  return customSaveSettlementQueue.run(event, async (receipt) => {
    const entry = await customSaveJournal.receive(
      receipt.jobId,
      receipt.requestId,
      receipt.receiptId,
      receipt.outcomes,
    );
    await settleCustomSaveEntry(entry);
    // Never wait here for CLEANUP behind SAVE_CUSTOM's operationTail: the
    // offscreen caller retires its resources after this exact durable ACK.
    return {
      version: 2,
      jobId: receipt.jobId,
      requestId: receipt.requestId,
      receiptId: receipt.receiptId,
      settled: true,
    } as const;
  });
}

// The response continuation receives only the owned task, not the transport's
// raw message/outcomes. No async message frame waits behind the receipt lane.
function deliverCustomSaveReceiptResponse(
  task: Promise<MergeCustomSaveAcknowledgement>,
  sendResponse: (response: unknown) => void,
  workflowTicket: ReturnType<typeof backgroundWorkflowActivity.begin> = undefined,
): void {
  void task.then(
    (acknowledgement) => {
      try {
        sendResponse(success(acknowledgement));
      } finally {
        if (workflowTicket !== undefined) backgroundWorkflowActivity.end(workflowTicket);
      }
    },
    (error: unknown) => {
      try {
        sendResponse(failure(error instanceof Error ? error.message : String(error)));
      } finally {
        if (workflowTicket !== undefined) backgroundWorkflowActivity.end(workflowTicket);
      }
    },
  );
}

const mergeOffscreenFailureTasks = new Map<string, Promise<void>>();

async function handleMergeOffscreenFailure(
  event: Extract<MergeOffscreenEvent, { type: 'FAILED' }>,
): Promise<void> {
  let job = await mergeJobStore.get(event.jobId);
  // A duplicate old-worker failure must not terminate its admitted page read.
  if (job?.state === 'resolving' && mergePageFallbackTasks.has(job.id)) return;
  // START_SEPARATE failures arrive as FAILED, not CAPABILITY. Recover the
  // explicit repeat once, using the same proven page-staging path as preflight.
  // CAS prevents cancellation/another event from being overwritten at admission.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!job || job.progressOperationId !== event.progressOperationId || mergeCancellationFences.has(job.id))
      return;
    const recovery = prepareRepeatedSeparatePageRecovery(job, event.failure);
    if (!recovery) break;
    if (!(await mergeJobStore.saveIfRevision(recovery, job.revision ?? 0))) {
      job = await mergeJobStore.get(event.jobId);
      if (job?.state === 'resolving' && mergePageFallbackTasks.has(job.id)) return;
      continue;
    }
    return handleMergeCapability({
      ...event,
      type: 'CAPABILITY',
      capability: {
        status: 'unsupported',
        canMerge: false,
        canDownloadSeparately: event.failure.canDownloadSeparately,
        failure: event.failure,
      },
    });
  }
  if (
    job &&
    ['resolving', 'fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state)
  ) {
    await failMergeJob(job, event.failure, event);
  }
}

async function handleMergeOffscreenEvent(
  event: MergeOffscreenEvent,
): Promise<void | MergeCustomSaveAcknowledgement | MergeOutputReadyAcknowledgement> {
  if (event.type === 'CAPABILITY') return handleMergeCapability(event);
  if (event.type === 'PROGRESS') return handleMergeProgress(event);
  if (event.type === 'COMPLETED') return startVerifiedMergeDownload(event);
  if (event.type === 'MERGE_OUTPUT_READY') {
    await startVerifiedMergeDownload(event);
    return { type: event.type, jobId: event.jobId, blobUrl: event.blobUrl };
  }
  if (event.type === 'SEPARATE_COMPLETED') return startVerifiedSeparateDownloads(event);
  if (event.type === 'CUSTOM_SAVED') return handleCustomDirectorySaved(event);
  const failureOwner = JSON.stringify([event.jobId, event.progressOperationId]);
  const existing = mergeOffscreenFailureTasks.get(failureOwner);
  if (existing) return existing;
  const task = handleMergeOffscreenFailure(event).finally(() => {
    if (mergeOffscreenFailureTasks.get(failureOwner) === task)
      mergeOffscreenFailureTasks.delete(failureOwner);
  });
  mergeOffscreenFailureTasks.set(failureOwner, task);
  return task;
}

function requireTopFrameMergeSender(sender: chrome.runtime.MessageSender): chrome.tabs.Tab {
  if (!sender.tab?.id || (sender.frameId ?? 0) !== 0 || !sender.tab.url) {
    throw new Error('合并操作必须来自当前视频页');
  }
  return sender.tab;
}

async function authorizedMergeDockJob(
  token: string,
  scope: 'action' | 'path',
  sender: chrome.runtime.MessageSender,
  readOnly = false,
): Promise<MergeJob> {
  const tab = requireTopFrameMergeSender(sender);
  const grant = await mergeDockGrantBroker.authorize({
    token,
    scope,
    tabId: tab.id!,
    pageUrl: tab.url!,
  });
  const job = await mergeJobStore.get(grant.jobId);
  if (
    !job ||
    job.ownerTabId !== tab.id ||
    mergeOwnerPageUrl(job) !== tab.url ||
    (job.ownerMediaEpoch ?? 0) !== grant.mediaEpoch
  ) {
    throw new Error('当前视频已变化，请重新打开下载面板');
  }
  const state = await getTabState(tab.id!);
  if (!state || state.pageUrl !== tab.url || (state.mediaEpoch ?? 0) !== grant.mediaEpoch) {
    throw new Error('播放器已切换，请重新选择完整视频');
  }
  if (!readOnly) {
    // Recovery may have started during either of the ownership reads above.
    mergeDockGrantBroker.requirePublicationCheck();
    const conflict = mergeDockGrantBroker.publicationConflict(job);
    if (conflict) throw new Error(conflict);
  }
  return job;
}

async function assertMergeTaskAcceptsWork(
  jobId: string,
  output?: { progressOperationId?: string | undefined },
): Promise<MergeJob> {
  const job = await mergeJobStore.get(jobId);
  if (!job || mergeCancellationFences.has(jobId) || !mergeJobAcceptsWork(job)) {
    throw new MergeJobCancelledError();
  }
  if (output && job.progressOperationId !== output.progressOperationId)
    throw new Error('MERGE_OUTPUT_OPERATION_CHANGED');
  return job;
}

async function waitForMergeOperation(
  task: Promise<unknown> | undefined,
  timeoutMs = 4_000,
): Promise<void> {
  if (!task) return;
  await withMergeStopDeadline(
    task.catch(() => undefined),
    timeoutMs,
  );
}

async function withMergeStopDeadline<T>(task: Promise<T>, timeoutMs = 20_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = backgroundWorkflowActivity.setTimeout(
          () => reject(new Error('STOP_TIMEOUT')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) backgroundWorkflowActivity.clearTimeout(timer);
  }
}

/** Stop only this job's browser publications; complete files are never removed. */
async function stopPublishedBrowserDownloads(
  jobId: string,
  requireResolvedAttempts = false,
): Promise<void> {
  const stored = await budgetedSessionStorage.get(null);
  const job = await mergeJobStore.get(jobId);
  if ((requireResolvedAttempts && !job) || job?.storageRecoveryRequired)
    throw new Error('STOP_TIMEOUT');

  const refs = new Map<number, MergePublicationDownload>();
  const downloadByRecord = new Map<string, number>();
  const sessionIds = new Set<number>();
  const sameRecord = (
    a: MergePublicationDownload,
    b: Omit<MergePublicationDownload, 'downloadId'>,
  ) => a.kind === b.kind && a.recordId === b.recordId && a.outputSizeBytes === b.outputSizeBytes;
  const sameOutput = (a: MergePublicationDownload, b: Omit<MergePublicationDownload, 'downloadId'>) =>
    sameRecord(a, b) && a.progressOperationId === b.progressOperationId;
  const add = ({ downloadId, kind, recordId, outputSizeBytes, progressOperationId }: MergePublicationDownload) => {
    const before = refs.get(downloadId);
    // Recovery must hand the original operation back to the finalizer.
    // A legacy entry without an operation only agrees with another legacy entry.
    const ref = {
      downloadId, kind, recordId, outputSizeBytes,
      ...(progressOperationId !== undefined ? { progressOperationId } : {}),
    };
    const priorId = downloadByRecord.get(recordId);
    if (!Number.isSafeInteger(downloadId) || downloadId < 0 ||
        typeof recordId !== 'string' || !recordId ||
        !Number.isSafeInteger(outputSizeBytes) || outputSizeBytes <= 0 ||
        (priorId !== undefined && priorId !== downloadId) ||
        (before && !sameOutput(before, ref)))
      throw new Error('STOP_TIMEOUT');
    downloadByRecord.set(recordId, downloadId);
    if (!before) refs.set(downloadId, ref);
  };
  for (const [key, value] of Object.entries(stored)) {
    const merged = key.startsWith(MERGE_EXPORT_STORAGE_PREFIX);
    if (!merged && !key.startsWith(SEPARATE_EXPORT_STORAGE_PREFIX)) continue;
    if (!value || typeof value !== 'object' || (value as { jobId?: unknown }).jobId !== jobId)
      continue;
    const pending = merged
      ? isPendingMergeExport(value)
        ? value
        : undefined
      : isPendingSeparateExport(value)
        ? value
        : undefined;
    const suffix = key.slice(
      (merged ? MERGE_EXPORT_STORAGE_PREFIX : SEPARATE_EXPORT_STORAGE_PREFIX).length,
    );
    const downloadId = Number(suffix);
    if (!pending || String(downloadId) !== suffix) throw new Error('STOP_TIMEOUT');
    add({
      downloadId,
      kind: 'outputKind' in pending ? pending.outputKind : 'merge',
      recordId: pending.recordId,
      outputSizeBytes: pending.outputSizeBytes,
      ...(pending.progressOperationId !== undefined ? { progressOperationId: pending.progressOperationId } : {}),
    });
    sessionIds.add(downloadId);
  }
  for (const ref of job?.publicationDownloads ?? []) add(ref);
  for (const [id, ref] of mergePublicationFallback) {
    if (ref.jobId !== jobId) continue;
    if (id !== ref.downloadId) throw new Error('STOP_TIMEOUT');
    add(ref);
  }
  const attempts = job?.publicationAttempts ?? [];
  for (const attempt of attempts) {
    if (attempt.state === 'accepted') {
      if (attempt.downloadId == null) throw new Error('STOP_TIMEOUT');
      add({ ...attempt, downloadId: attempt.downloadId });
    }
  }

  const attemptById = new Map<number, MergePublicationAttempt>();
  let unresolvedAttempt = false;
  for (const attempt of attempts) {
    const knownId = downloadByRecord.get(attempt.recordId);
    if (knownId !== undefined && !sameOutput(refs.get(knownId)!, attempt))
      throw new Error('STOP_TIMEOUT');
    const matching = [...refs.values()].filter(
      (ref) =>
        sameRecord(ref, attempt) &&
        (attempt.state === 'prepared' || ref.downloadId === attempt.downloadId),
    );
    if (matching.length > 1) throw new Error('STOP_TIMEOUT');
    if (matching.length === 0) unresolvedAttempt = true;
    else {
      // An otherwise matching prepared record with a different operation is
      // conflicting evidence, not an unrelated unresolved sibling.
      if (!sameOutput(matching[0]!, attempt)) throw new Error('STOP_TIMEOUT');
      const id = matching[0]!.downloadId;
      if (attemptById.has(id)) throw new Error('STOP_TIMEOUT');
      attemptById.set(id, attempt);
    }
  }
  // Validate all owners before cancelling any ID. A foreign session entry
  // or fallback for the same ID cannot be used by the native finalizers.
  for (const [id, ref] of refs) {
    const local = mergePublicationFallback.get(id);
    const merge = stored[pendingMergeExportKey(id)];
    const separate = stored[pendingSeparateExportKey(id)];
    if (
      (local && (local.jobId !== jobId || !sameOutput(ref, local))) ||
      (merge !== undefined &&
        (!isPendingMergeExport(merge) || merge.jobId !== jobId || ref.kind !== 'merge')) ||
      (separate !== undefined &&
        (!isPendingSeparateExport(separate) ||
          separate.jobId !== jobId ||
          ref.kind !== separate.outputKind))
    )
      throw new Error('STOP_TIMEOUT');
  }

  const readNativeDownload = (id: number) =>
    searchPublicationDownload(id).catch(() => {
      throw new Error('STOP_TIMEOUT');
    });
  for (const [id, ref] of refs) {
    let nativeDownload = await readNativeDownload(id);
    if (nativeDownload?.state === 'in_progress') {
      await chrome.downloads.cancel(id).catch(() => undefined);
      nativeDownload = await readNativeDownload(id);
      if (nativeDownload?.state === 'in_progress') throw new Error('STOP_TIMEOUT');
    }
    const attempt = attemptById.get(id);
    if (
      !job?.publicationDownloads?.some((entry) => entry.downloadId === id) &&
      (attempt || !sessionIds.has(id))
    ) {
      // Existing terminal finalizers need the same accepted ownership that
      // ordinary recovery would reconstruct. Keep uncertain work retryable.
      await rememberAcceptedPublication(jobId, ref, attempt?.attemptId);
      const recovered = await mergeJobStore.get(jobId);
      if (
        !recovered?.publicationDownloads?.some(
          (entry) => entry.downloadId === id && sameOutput(entry, ref),
        ) ||
        recovered.storageRecoveryRequired
      )
        throw new Error('STOP_TIMEOUT');
    }
    const state = nativeDownload?.state === 'complete' ? 'complete' : 'interrupted';
    const error = nativeDownload?.state === 'interrupted' ? nativeDownload.error : undefined;
    if (ref.kind === 'merge') {
      const downloads = await finalizeMergeExport(id, state, error);
      if (downloads && downloads !== 'history-pending')
        await broadcast({ type: 'DOWNLOADS_UPDATED', downloads });
    } else await finalizeSeparateExport(id, state, error);
  }
  if (requireResolvedAttempts && unresolvedAttempt) throw new Error('STOP_TIMEOUT');
}

function cancelMergeDockJob(initial: MergeJob): Promise<MergeDockView> {
  const previous = mergeCancellationTasks.get(initial.id);
  if (previous) return previous;
  // This synchronous fence precedes every awaited storage/permission callback.
  mergeCancellationFences.add(initial.id);
  const task = cancelMergeDockJobInternal(initial).finally(() => {
    if (mergeCancellationTasks.get(initial.id) === task) mergeCancellationTasks.delete(initial.id);
  });
  mergeCancellationTasks.set(initial.id, task);
  return task;
}

/** Called only after publication/worker settlement. Never touches files or cache jobs. */
async function clearCancelledPublicationMetadata(jobId: string): Promise<void> {
  await waitForMergeOperation(separateExportFinalizers.get(jobId));
  const durableCustom = await customSaveJournal.read(jobId);
  if (durableCustom?.receipt && durableCustom.phase !== 'settled') {
    await handleCustomDirectorySaved({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'background',
      type: 'CUSTOM_SAVED',
      jobId,
      version: 2,
      requestId: durableCustom.requestId,
      receiptId: durableCustom.receiptId,
      outcomes: durableCustom.receipt.outcomes,
    });
  }
  if ((await mergeJobStore.get(jobId))?.state === 'completed') return;
  const customKey = pendingCustomExportKey(jobId);
  const groupKey = pendingSeparateExportGroupKey(jobId);
  const stored = await budgetedSessionStorage.get([customKey, groupKey]);
  const custom = stored[customKey];
  const group = stored[groupKey];
  // Native track history can outlive a successful strict cancellation. Only
  // its terminal settlement can retire the corresponding group and receipts.
  if (
    isPendingSeparateExportGroup(group) &&
    group.jobId === jobId &&
    Object.values(group.outputs).some((output) => output.downloadId != null)
  )
    return;
  const records = await getDownloadHistory();
  const interrupted = new Map<string, DownloadRecord>();
  if (isPendingCustomExport(custom) && custom.jobId === jobId) {
    for (const output of Object.values(custom.outputs)) {
      const latest = records.find((record) => record.id === output.record.id) ?? output.record;
      if (latest.state !== 'complete') interrupted.set(latest.id, latest);
    }
  }
  if (isPendingSeparateExportGroup(group) && group.jobId === jobId) {
    for (const output of Object.values(group.outputs)) {
      if (output.state === 'complete' || !output.recordId) continue;
      const latest = records.find((record) => record.id === output.recordId);
      if (latest && latest.state !== 'complete') interrupted.set(latest.id, latest);
    }
  }
  for (const record of interrupted.values()) {
    await interruptDownloadRecordUnlessComplete(record.id, 'USER_CANCELED');
  }
  // Legacy/unconfirmed custom originals are not expendable cancellation
  // metadata. Their absent receipt is not proof no external file was saved.
  if (custom !== undefined || (durableCustom && durableCustom.phase !== 'settled')) return;
  // Only the expendable group belongs to cancellation cleanup. Keep legacy
  // custom originals and durable journal entries for their exact receipt owner.
  // Defer the group removal snapshot until admission; retain it on BUSY so
  // cancellation reconciliation can retry. Earlier history/read work and all
  // other ordinary writers are not covered by this envelope.
  await budgetedSessionStorage.removePrepared(
    { writeClass: 'critical', maxBytes: estimateSessionBytes({ [groupKey]: true }) },
    () => [groupKey],
  );
}

// Chrome owns the Save As prompt. Once the outstanding call settles, honor
// the existing stop request without issuing another download or picker.
function resumeTimedOutSaveCancellation(job: MergeJob, publication: Promise<void>): void {
  if (pendingSaveCancellations.has(publication)) return;
  pendingSaveCancellations.add(publication);
  const { id, createdAt, progressOperationId, cancellationRequestedAt } = job;
  const resume = async () => {
    await mergeCancellationTasks.get(id)?.catch(() => undefined);
    const latest = await mergeJobStore.get(id);
    if (!latest || latest.id !== id || latest.createdAt !== createdAt ||
        latest.progressOperationId !== progressOperationId ||
        latest.cancellationRequestedAt == null ||
        latest.cancellationRequestedAt !== cancellationRequestedAt ||
        latest.cancellationFailure !== 'STOP_TIMEOUT' ||
        latest.state === 'completed' || latest.state === 'cancelled' ||
        latest.storageRecoveryRequired || latest.savePathPolicy?.mode !== 'ask' ||
        mergePublicationTasks.has(id) || mergeCancellationTasks.has(id)) return;
    mergeDockGrantBroker.requirePublicationCheck();
    if (mergeDockGrantBroker.publicationConflict(latest)) return;
    await cancelMergeDockJob(latest);
  };
  // The persisted cancellation remains retryable if ownership or cleanup fails.
  void publication.then(resume, resume).catch(() => undefined);
}

async function cancelMergeDockJobInternal(initial: MergeJob): Promise<MergeDockView> {
  const cancelled = await cancelMergeJobWithLifecycle(initial, {
    store: mergeJobStore,
    publish: publishMergeDock,
    release: (job) => releaseMergeRequestContext(job, true),
    stop: async (current) =>
      withMergeStopDeadline(
        (async () => {
          const pickerSessions = await mergeDirectoryPickerSessionBroker.clearJob(current.id);
          await waitForMergeOperation(mergeDirectoryPickerOpenTasks.get(current.id));
          await Promise.all(
            pickerSessions.map(async (session) => {
              if (session.popupWindowId != null)
                await chrome.windows.remove(session.popupWindowId).catch(() => undefined);
            }),
          );
          const pageLease = mergePageFallbackLeases.get(current.id);
          if (pageLease) {
            await chrome.scripting
              .executeScript({
                target: { tabId: pageLease.tabId, documentIds: [pageLease.documentId] },
                world: 'MAIN',
                func: cancelCapturedBilibiliPageRangeMainWorld,
                args: [pageLease.cancellationId],
              })
              .catch(() => undefined);
          }
          await stopPublishedBrowserDownloads(current.id);
          const publication = mergePublicationTasks.get(current.id);
          try {
            await waitForMergeOperation(publication);
          } catch (error) {
            if (publication && current.savePathPolicy?.mode === 'ask' &&
                error instanceof Error && error.message === 'STOP_TIMEOUT')
              resumeTimedOutSaveCancellation(current, publication);
            throw error;
          }
          await stopPublishedBrowserDownloads(current.id, true);
          // A lost host can leave this job's private OPFS files behind.
          // Recover the host and require exact cleanup before settling cancellation.
          await ensureMergeOffscreenDocument();
          const stopped: unknown = await chrome.runtime.sendMessage({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'offscreen',
            type: 'CANCEL',
            jobId: current.id,
          } satisfies MergeOffscreenCommand);
          requireSettledMergeCancellation(stopped);
          await waitForMergeOperation(mergePageFallbackTasks.get(current.id));
          await clearCancelledPublicationMetadata(current.id);
          mergeProgressPublishedAt.delete(current.id);
        })(),
      ),
  });
  return mergeDockView(cancelled);
}

async function captureMergeSavePath(job: MergeJob): Promise<MergeDownloadPathPolicy> {
  const policy = structuredClone(await getMergeDownloadPathPolicy(mergeOwnerPageUrl(job)));
  assertNewVideoSavePolicy(mergeOwnerPageUrl(job), policy);
  if (policy.mode !== 'custom') return policy;
  // Copy the handle reference, not any files. Replacing the remembered directory
  // must never redirect a writer already bound to this job.
  const record = await mergeDirectoryHandleStore.get(policy.directory.handleId);
  if (!record || (await verifyDirectoryPermission(record.handle)) !== 'granted')
    throw new Error('保存目录需要重新授权，请选择位置后重试；未更改保存目标。');
  const fixed = await mergeDirectoryHandleStore.save(`merge-job-${job.id}`, record.handle);
  return { mode: 'custom', directory: fixed.metadata };
}

async function startMergeExecution(job: MergeJob): Promise<MergeJob> {
  await assertMergeTaskAcceptsWork(job.id);
  if (job.state !== 'ready' || !job.plan) return job;
  let running = await ensureMergeRequestContext(job);
  running.savePathPolicy = await captureMergeSavePath(running);
  running = transitionMergeJob(running, 'fetching', {
    progressOperationId: crypto.randomUUID(),
    progress: {
      phase: 'fetching',
      ratio: 0,
      readBytes: 0,
      totalBytes: running.plan?.estimatedInputBytes ?? null,
      message: '正在启动后台合并任务…',
    },
  });
  await mergeJobStore.save(running);
  await publishMergeDock(running);
  try {
    await sendMergeOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'START',
      jobId: running.id,
      progressOperationId: running.progressOperationId,
      request: mergeRequestFromJob(running),
    });
    return running;
  } catch (error) {
    return failMergeJob(
      running,
      mergeFailure(error instanceof Error ? error.message : String(error)),
      running,
      candidate => candidate.state === 'fetching',
    );
  }
}

function prepareSeparateExportJob(job: MergeJob): MergeJob {
  let ready = job;
  if (ready.state === 'failed') {
    ready = transitionMergeJob(ready, 'queued', {
      progress: {
        phase: 'idle',
        ratio: 0,
        readBytes: 0,
        totalBytes: ready.plan?.estimatedInputBytes ?? null,
        message: '正在准备标准分轨导出…',
      },
    });
  }
  if (ready.state === 'queued' || ready.state === 'permission_required') {
    ready = transitionMergeJob(ready, 'resolving');
  }
  if (ready.state === 'resolving') {
    ready = transitionMergeJob(ready, 'ready', {
      progress: {
        phase: 'idle',
        ratio: 0,
        readBytes: 0,
        totalBytes: ready.plan?.estimatedInputBytes ?? null,
        message: '准备分别保存视频与原音轨。',
      },
    });
  }
  return ready;
}

async function startSeparateExportExecution(
  job: MergeJob,
  preserveSavePath = false,
): Promise<MergeJob> {
  await assertMergeTaskAcceptsWork(job.id);
  const failedRetry = job.state === 'failed' && isBilibiliMergeJob(job);
  let running = prepareSeparateExportJob(job);
  if (running.state !== 'ready') throw new Error('当前任务尚不能分别导出标准文件');
  running = await ensureMergeRequestContext(running);
  running.savePathPolicy = preserveSavePath
    ? await publicationSavePolicy(mergeOwnerPageUrl(running), running.savePathPolicy)
    : await captureMergeSavePath(running);
  running = transitionMergeJob(running, 'fetching', {
    progressOperationId: crypto.randomUUID(),
    progress: {
      phase: 'fetching',
      ratio: 0,
      readBytes: 0,
      totalBytes: running.plan?.estimatedInputBytes ?? null,
      message: '正在下载完整音视频轨，完成后将分别保存视频与原音轨…',
    },
  });
  await mergeJobStore.save(running);
  await publishMergeDock(running);
  try {
    await sendMergeOffscreenCommand({
      channel: 'foxfetch-merge-offscreen-v1',
      target: 'offscreen',
      type: 'START_SEPARATE',
      jobId: running.id,
      progressOperationId: running.progressOperationId,
      request: mergeRequestFromJob(running),
    }, failedRetry ? running : undefined);
    return running;
  } catch (error) {
    return failMergeJob(
      running,
      mergeFailure(error instanceof Error ? error.message : String(error)),
      running,
      candidate => candidate.state === 'fetching',
    );
  }
}

const mergeDockActionTasks = new Map<string, Promise<MergeDockView>>();

async function runMergeDockAction(
  token: string,
  action: 'merge' | 'separate' | 'cancel',
  sender: chrome.runtime.MessageSender,
  permissionRequest?: Promise<boolean>,
): Promise<MergeDockView> {
  const job = await authorizedMergeDockJob(token, 'action', sender);
  if (action === 'cancel') {
    void permissionRequest?.catch(() => undefined);
    return cancelMergeDockJob(job);
  }
  const existing = mergeDockActionTasks.get(job.id);
  if (existing) {
    void permissionRequest?.catch(() => undefined);
    return existing;
  }
  // Reserve before the first policy or lifecycle await. Every caller still
  // checks its own grant and cancellation never waits behind the action.
  const task = Promise.resolve().then(async () => {
    if (!['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state))
      assertNewVideoSavePolicy(
        mergeOwnerPageUrl(job),
        await getMergeDownloadPathPolicy(mergeOwnerPageUrl(job)),
      );
    const latest = await authorizedMergeDockJob(token, 'action', sender);
    if (latest.id !== job.id || latest.ownerTabId !== job.ownerTabId ||
        latest.ownerMediaEpoch !== job.ownerMediaEpoch || latest.createdAt !== job.createdAt)
      throw new Error('当前视频已变化，请重新打开下载面板');
    if (latest.repeatedByJobId) {
      const replacement = await mergeJobStore.get(latest.repeatedByJobId);
      if (replacement) return mergeDockView(replacement);
      throw new Error('重新下载的任务创建状态尚未确认，请重新查询，未创建重复任务。');
    }
    if (latest.state !== job.state || latest.revision !== job.revision)
      throw new Error('当前视频已变化，请重新打开下载面板');
    if (canRepeatMergeDownload(latest))
      return repeatCompletedDownload(latest, action, permissionRequest);
    await assertMergeTaskAcceptsWork(latest.id);
    return runMergeDockActionUnlocked(latest, action, permissionRequest);
  }).finally(() => {
    if (mergeDockActionTasks.get(job.id) === task) mergeDockActionTasks.delete(job.id);
  });
  mergeDockActionTasks.set(job.id, task);
  return task;
}

async function verifyRepeatDocument(job: MergeJob): Promise<void> {
  const tabId = job.ownerTabId;
  const proof = parseBilibiliJobIdentity(job.bilibiliIdentity);
  if (tabId == null || !proof || !job.ownerPageUrl)
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  // The browser may have reloaded before our navigation listeners ran.
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: () => location.href,
  }).catch(() => []);
  const frame = results[0];
  if (results.length !== 1 || frame?.frameId !== 0 ||
      frame.documentId !== proof.documentId || frame.result !== job.ownerPageUrl)
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
}

async function repeatCompletedDownload(
  completed: MergeJob,
  action: 'merge' | 'separate',
  permissionRequest?: Promise<boolean>,
): Promise<MergeDockView> {
  const tabId = completed.ownerTabId!;
  const bilibili = isBilibiliMergeJob(completed);
  const proof = bilibili ? parseBilibiliJobIdentity(completed.bilibiliIdentity) : undefined;
  const epoch = bilibili ? navigationEpoch(tabId) : undefined;
  // A same-URL reload may reset the media counter. Never let a replacement
  // adopt the new document merely because it exposes identical tracks.
  const requireSource = () => {
    if (bilibili && (!proof || navigationEpoch(tabId) !== epoch ||
        tabsNavigating.has(tabId) || currentMediaEpoch(tabId) !== completed.ownerMediaEpoch ||
        tabFrameDocuments.get(tabId)?.get(0) !== proof.documentId ||
        retiredTabDocuments.get(tabId)?.has(proof.documentId)))
      throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  };
  // Await the gesture-owned permission result before replacing any capability.
  await permissionRequest;
  requireSource();
  const tab = await chrome.tabs.get(tabId);
  requireSource();
  if (bilibili && (tab.id !== tabId || tab.url !== completed.ownerPageUrl ||
      tab.pendingUrl !== undefined || tab.status !== 'complete'))
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  let state = await synchronizeStateForRead(tab);
  requireSource();
  if (needsMediaConvergence(state)) {
    state = await scanTab(tabId, true);
    requireSource();
  }
  if (
    !state || state.tabId !== tabId ||
    state.pageUrl !== completed.ownerPageUrl ||
    (state.mediaEpoch ?? 0) !== completed.ownerMediaEpoch
  ) {
    throw new Error('当前视频已变化，请重新选择下载内容');
  }
  const { product, videoTrack, audioTrack } = selectRepeatTracks(
    completed,
    mediaDockProducts(state),
  );
  const selected = validateMediaProductDownload(state, {
    productId: product.id,
    mode: 'complete',
    videoAssetId: videoTrack.asset.id,
    audioAssetId: audioTrack.asset.id,
    videoTrackId: videoTrack.id,
    ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
  });
  if (!selected.audio || !selected.audioTrack) throw new Error('原来的音轨暂不可用，请重新选择');
  const replacementId = crypto.randomUUID();
  if (bilibili) await verifyRepeatDocument(completed);
  requireSource();
  await mergeJobStore.save(touchMergeJob({ ...completed, repeatedByJobId: replacementId }));
  requireSource();
  if (bilibili) await verifyRepeatDocument(completed);
  requireSource();
  const created = await createMergeJob(
    state,
    selected.video,
    selected.audio,
    replacementId,
    { videoTrack: selected.videoTrack, audioTrack: selected.audioTrack },
    true,
    { repeatAction: action, fileName: completed.fileName, preferredContainer: completed.preferredContainer },
  );
  requireSource();
  let fresh = await mergeJobStore.get(created.jobId);
  requireSource();
  if (!fresh || fresh.id !== created.jobId ||
      (bilibili && fresh.bilibiliIdentity?.documentId !== proof?.documentId))
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  if (fresh.repeatAction !== action || fresh.state !== 'queued' ||
      fresh.cancellationRequestedAt != null || fresh.fileName !== completed.fileName ||
      fresh.preferredContainer !== completed.preferredContainer)
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  // Keep the old completion record, but make its action capability single-use.
  await mergeJobStore.save(touchMergeJob({ ...completed, repeatedByJobId: fresh.id }));
  await mergeDockGrantBroker.clearJob(completed.id);
  requireSource();
  const separate = action === 'separate' && await hasMergeHostPermissions(fresh);
  if (bilibili) await verifyRepeatDocument(completed);
  requireSource();
  if (separate) {
    fresh = await startSeparateExportExecution(fresh);
  } else {
    await startMergePreflight(fresh.id);
    fresh = (await mergeJobStore.get(fresh.id)) ?? fresh;
  }
  requireSource();
  return mergeDockView(fresh);
}

async function runMergeDockActionUnlocked(
  initialJob: MergeJob,
  action: 'merge' | 'separate',
  permissionRequest?: Promise<boolean>,
): Promise<MergeDockView> {
  let job = initialJob;
  const rebuildingExpiredFailure =
    action === 'merge' && job.state === 'failed' && !hasRetainedMergeJobSources(job);
  // An absent synchronous request means the capability was not live in this
  // Service Worker (for example after an unusual worker restart). Never treat
  // that as implicit permission; exact existing host grants may still proceed.
  const permissionGranted = rebuildingExpiredFailure
    ? true
    : permissionRequest
      ? await permissionRequest
      : await hasMergeHostPermissions(job);
  await assertMergeTaskAcceptsWork(job.id);
  // Failed Bilibili merges must reselect the current document's original
  // tracks first. Only the replacement's preflight may request new access.
  const rebuildBilibili = action === 'merge' && job.state === 'failed' && isBilibiliMergeJob(job);
  if (!permissionGranted && !rebuildBilibili && !(await hasMergeHostPermissions(job))) {
    if (action === 'merge') {
      await startMergePreflight(job.id);
      job = (await mergeJobStore.get(job.id)) ?? job;
      return mergeDockView(job);
    }
    throw new Error('未获得媒体来源网站权限，无法下载');
  }
  if (action === 'merge') {
    if (job.state === 'failed') {
      const ownerTabId = job.ownerTabId;
      if (ownerTabId == null) throw new Error('旧任务已失效，请从当前资源重新发起下载');
      const epoch = navigationEpoch(ownerTabId);
      const documentId = tabFrameDocuments.get(ownerTabId)?.get(0);
      const tab = await chrome.tabs.get(ownerTabId);
      if (rebuildBilibili && (tab.id !== ownerTabId || tab.url !== job.ownerPageUrl ||
          tab.pendingUrl !== undefined || tab.status !== 'complete'))
        throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
      let state = await synchronizeStateForRead(tab);
      if (needsMediaConvergence(state)) state = await scanTab(ownerTabId, true);
      if (
        !state ||
        state.pageUrl !== mergeOwnerPageUrl(job) ||
        (state.mediaEpoch ?? 0) !== (job.ownerMediaEpoch ?? 0)
      ) {
        throw new Error('播放器已变化，请从当前资源重新选择完整视频');
      }
      const boundSelection = isBilibiliMergeJob(job)
        ? selectBilibiliOriginalTracks(job, mediaDockProducts(state))
        : undefined;
      const product =
        boundSelection?.product ??
        mediaDockProducts(state).find(
          (candidate) => candidate.capabilities.complete && candidate.audioTracks.length > 0,
        );
      if (!product) throw new Error('视频和音频信息尚未获取完整，请稍后重新选择视频。');
      const selection = boundSelection
        ? {
            mode: 'complete' as const,
            videoAssetId: boundSelection.videoTrack.asset.id,
            audioAssetId: boundSelection.audioTrack.asset.id,
            videoTrackId: boundSelection.videoTrack.id,
          }
        : selectProductDownload(product, 'complete');
      const { video, audio, videoTrack, audioTrack } = validateMediaProductDownload(state, {
        productId: product.id,
        mode: selection.mode,
        videoAssetId: selection.videoAssetId,
        ...(selection.audioAssetId ? { audioAssetId: selection.audioAssetId } : {}),
        ...(selection.videoTrackId ? { videoTrackId: selection.videoTrackId } : {}),
        ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
      });
      if (!audio || !audioTrack) throw new Error('当前完整视频不再需要合并，请刷新下载列表');
      const checkRetry = async () => {
        if (isBilibiliMergeJob(job)) await verifyRepeatDispatch(job);
        const current = await assertMergeTaskAcceptsWork(job.id);
        if (current.state !== 'failed' || current.revision !== job.revision ||
            current.createdAt !== job.createdAt || current.ownerMediaEpoch !== job.ownerMediaEpoch ||
            navigationEpoch(ownerTabId) !== epoch || tabsNavigating.has(ownerTabId) ||
            tabFrameDocuments.get(ownerTabId)?.get(0) !== documentId ||
            (documentId && retiredTabDocuments.get(ownerTabId)?.has(documentId)) ||
            (isBilibiliMergeJob(job) && (!documentId || job.bilibiliIdentity?.documentId !== documentId ||
              current.bilibiliIdentity?.documentId !== documentId ||
              currentMediaEpoch(ownerTabId) !== job.ownerMediaEpoch)))
          throw new Error('当前视频已变化，请重新打开下载面板');
      };
      await checkRetry();
      // Retire the old grant before creating a new task. A failed write must
      // not leave two actionable jobs for the same click.
      await mergeDockGrantBroker.clearJob(job.id);
      await checkRetry();
      const replacement = await createMergeJob(state, video, audio, undefined, {
        videoTrack,
        audioTrack,
      });
      const fresh = await mergeJobStore.get(replacement.jobId);
      if (!fresh) throw new Error('重新下载的任务创建状态尚未确认，请重新查询，未创建重复任务。');
      job = fresh;
    } else if (job.state === 'permission_required') {
      await startMergePreflight(job.id);
      job = (await mergeJobStore.get(job.id)) ?? job;
    } else if (job.state === 'ready') {
      job = await startMergeExecution(job);
    } else {
      throw new Error('当前合并任务尚不能开始');
    }
    return mergeDockView(job);
  }

  const canDownloadSeparately =
    !['queued', 'resolving', 'fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(
      job.state,
    ) &&
    job.state !== 'completed' &&
    job.state !== 'cancelled' &&
    job.state !== 'blocked_drm' &&
    (job.failure?.canDownloadSeparately ?? true);
  if (!canDownloadSeparately) throw new Error('当前任务尚不能分别下载');
  if (!hasRetainedMergeJobSources(job)) {
    throw new Error('临时媒体地址已过期，请从当前视频重新选择下载内容');
  }

  if (job.state === 'failed' && isBilibiliMergeJob(job)) await verifyRepeatDispatch(job);
  job = await startSeparateExportExecution(job);
  return mergeDockView(job);
}

async function updateMergeDockPathMode(
  token: string,
  mode: Exclude<MergeDockPathChoice, 'custom'>,
  sender: chrome.runtime.MessageSender,
): Promise<MergeDockView> {
  const job = await authorizedMergeDockJob(token, 'path', sender);
  assertMergePathMutable(job);
  const pageUrl = mergeOwnerPageUrl(job);
  const platform = downloadPlatformDirectory(pageUrl);
  return mergeDirectoryPolicyQueue.run(platform, async () => {
    const validate = async () => {
      assertMergePathMutable(await authorizedMergeDockJob(token, 'path', sender));
      if (mode === 'remembered') {
        await resolveRememberedMergeDirectory(pageUrl, mergeDirectoryHandleStore);
      }
    };
    await validate();
    const policy: MergeDownloadPathPolicy =
      mode === 'remembered'
        ? {
            mode: 'custom',
            directory: await resolveRememberedMergeDirectory(pageUrl, mergeDirectoryHandleStore),
          }
        : { mode };
    if (platform === 'youtube' || platform === 'bilibili') {
      // Two-option preferences are a single atomic storage write: no handle
      // promotion or compensating write can restore a stale custom preference.
      assertNewVideoSavePolicy(pageUrl, policy);
      await validate();
      await saveMergeDownloadPathPolicy(pageUrl, policy);
      return publishCommittedMergeDirectory(job);
    }
    await commitMergeDirectoryPolicy({
      store: mergeDirectoryHandleStore,
      handleId: `merge-${platform}`,
      policy,
      readPolicy: () => getMergeDownloadPathPolicy(pageUrl),
      writePolicy: (value) => saveMergeDownloadPathPolicy(pageUrl, value),
      validate,
    });
    return publishCommittedMergeDirectory(job);
  });
}

async function publishCommittedMergeDirectory(job: MergeJob): Promise<MergeDockView> {
  try {
    const updated = touchMergeJob((await mergeJobStore.get(job.id)) ?? job);
    await mergeJobStore.save(updated);
    const published = await publishMergeDock(updated);
    if (!published) throw new Error('下载来源页面已关闭或发生变化');
    return published;
  } catch (error) {
    // The policy transaction has completed. A view/storage notification error
    // must not imply that the old directory is still selected.
    throw new Error('保存位置已保存，但界面刷新失败；请重新打开下载面板确认，无需重复授权。', {
      cause: error,
    });
  }
}

function assertMergePathMutable(job: MergeJob): void {
  if (
    !mergeJobAcceptsWork(job) ||
    mergeCancellationFences.has(job.id) ||
    mergeDockActionTasks.has(job.id) ||
    ['queued', 'resolving', 'fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(
      job.state,
    )
  ) {
    throw new Error('任务正在处理，请等待当前操作结束后更改保存位置。');
  }
}

function mergeDirectoryPickerPopupIdentity(sender: chrome.runtime.MessageSender): {
  popupTabId: number;
  popupWindowId: number;
} {
  const pickerUrl = chrome.runtime.getURL('directory-picker.html');
  const senderIsPicker = sender.url === pickerUrl || sender.url?.startsWith(`${pickerUrl}?`);
  const popupTabId = sender.tab?.id;
  const popupWindowId = sender.tab?.windowId;
  if (
    sender.id !== chrome.runtime.id ||
    (sender.frameId ?? 0) !== 0 ||
    !senderIsPicker ||
    popupTabId == null ||
    popupWindowId == null
  ) {
    throw new Error('保存位置只能由 FoxFetch 目录选择窗口修改');
  }
  return { popupTabId, popupWindowId };
}

async function closeMergeDirectoryPickerWindows(windowIds: number[]): Promise<void> {
  await Promise.all(
    windowIds.map((windowId) => chrome.windows.remove(windowId).catch(() => undefined)),
  );
}

async function clearMergeDirectoryPickersForSourceTab(sourceTabId: number): Promise<void> {
  const windowIds = await mergeDirectoryPickerSessionBroker.clearSourceTab(sourceTabId);
  await closeMergeDirectoryPickerWindows(windowIds);
}

const mergeDirectoryPickerOpenTasks = new Map<string, Promise<MergeDirectoryPickerOpened>>();

async function openMergeDirectoryPicker(
  token: string,
  sender: chrome.runtime.MessageSender,
): Promise<MergeDirectoryPickerOpened> {
  const job = await authorizedMergeDockJob(token, 'path', sender);
  assertNewVideoSavePolicy(mergeOwnerPageUrl(job), { mode: 'custom' });
  assertMergePathMutable(job);
  const sourceTabId = job.ownerTabId;
  if (sourceTabId == null) throw new Error('保存位置请求缺少来源标签页');
  const existing = mergeDirectoryPickerOpenTasks.get(job.id);
  if (existing) {
    await existing;
    return { reused: true };
  }
  const owner = {
    jobId: job.id,
    sourceTabId,
    sourcePageUrl: mergeOwnerPageUrl(job),
    mediaEpoch: job.ownerMediaEpoch ?? 0,
  };
  const task = openBoundMergeDirectoryPicker(owner, {
    broker: mergeDirectoryPickerSessionBroker,
    assertCurrent: async () => {
      const current = await authorizedMergeDockJob(token, 'path', sender);
      if (current.id !== job.id) throw new MergeJobCancelledError();
      assertMergePathMutable(current);
    },
    closeWindows: closeMergeDirectoryPickerWindows,
    createPopup: async () => {
      // The only window opened before binding is a harmless blank placeholder.
      const popup = await chrome.windows.create({
        type: 'popup',
        url: 'about:blank',
        focused: true,
        width: 480,
        height: 440,
      });
      if (popup?.id == null) throw new Error('浏览器没有创建目录选择窗口');
      try {
        const popupTabId =
          popup.tabs?.[0]?.id ?? (await chrome.tabs.query({ windowId: popup.id }))[0]?.id;
        if (popupTabId == null) throw new Error('浏览器没有返回目录选择标签页');
        return { popupWindowId: popup.id, popupTabId };
      } catch (error) {
        await closeMergeDirectoryPickerWindows([popup.id]);
        throw error;
      }
    },
    inspectPopup: async (popup) => {
      await chrome.windows.get(popup.popupWindowId);
      await chrome.tabs.get(popup.popupTabId);
    },
    focusPopup: async (popup) => {
      await chrome.windows.update(popup.popupWindowId, { focused: true });
    },
    navigatePopup: async (popup, session) => {
      const pickerUrl = new URL(chrome.runtime.getURL('directory-picker.html'));
      pickerUrl.searchParams.set('session', session.id);
      await chrome.tabs.update(popup.popupTabId, { url: pickerUrl.href, active: true });
    },
  }).finally(() => {
    if (mergeDirectoryPickerOpenTasks.get(job.id) === task)
      mergeDirectoryPickerOpenTasks.delete(job.id);
  });
  mergeDirectoryPickerOpenTasks.set(job.id, task);
  return task;
}

async function authorizedMergeDirectoryPickerJob(
  sessionId: string,
  sender: chrome.runtime.MessageSender,
  claim = false,
): Promise<{ job: MergeJob; popup: { popupTabId: number; popupWindowId: number } }> {
  const popup = mergeDirectoryPickerPopupIdentity(sender);
  const session = claim
    ? await mergeDirectoryPickerSessionBroker.claim(sessionId, popup)
    : await mergeDirectoryPickerSessionBroker.authorize(sessionId, popup);
  try {
    const [job, sourceTab, state] = await Promise.all([
      mergeJobStore.get(session.jobId),
      chrome.tabs.get(session.sourceTabId).catch(() => undefined),
      getTabState(session.sourceTabId),
    ]);
    if (
      !job ||
      sourceTab?.url !== session.sourcePageUrl ||
      job.ownerTabId !== session.sourceTabId ||
      mergeOwnerPageUrl(job) !== session.sourcePageUrl ||
      (job.ownerMediaEpoch ?? 0) !== session.mediaEpoch ||
      state?.pageUrl !== session.sourcePageUrl ||
      (state.mediaEpoch ?? 0) !== session.mediaEpoch
    ) {
      throw new Error('当前视频已变化，请重新打开保存位置');
    }
    return { job, popup };
  } catch (error) {
    if (claim) await mergeDirectoryPickerSessionBroker.releaseClaim(sessionId);
    throw error;
  }
}

async function mergeDirectoryPickerContext(
  sessionId: string,
  sender: chrome.runtime.MessageSender,
): Promise<MergeDirectoryPickerContext> {
  const { job } = await authorizedMergeDirectoryPickerJob(sessionId, sender);
  const pageUrl = mergeOwnerPageUrl(job);
  const policy = await getMergeDownloadPathPolicy(pageUrl);
  return {
    platform: downloadPlatformDirectory(pageUrl),
    defaultPath: displayDownloadDirectory(pageUrl, 'video'),
    ...(policy.mode === 'custom' ? { current: policy.directory } : {}),
  };
}

async function setMergeDirectoryTarget(
  sessionId: string,
  mode: 'automatic' | 'custom',
  sender: chrome.runtime.MessageSender,
  directory?: MergeDockDirectorySelection,
): Promise<MergeDockView> {
  const { job, popup } = await authorizedMergeDirectoryPickerJob(sessionId, sender, true);
  try {
    const pageUrl = mergeOwnerPageUrl(job);
    assertNewVideoSavePolicy(pageUrl, { mode });
    const platform = downloadPlatformDirectory(pageUrl);
    return await mergeDirectoryPolicyQueue.run(platform, async () => {
      const validate = async () => {
        const latest = await authorizedMergeDirectoryPickerJob(sessionId, sender);
        assertMergePathMutable(latest.job);
      };
      await validate();
      const pendingHandleId = `pending-${sessionId}`;
      const incoming =
        mode === 'custom' ? await mergeDirectoryHandleStore.get(pendingHandleId) : undefined;
      if (mode === 'custom') {
        if (!directory || directory.handleId !== pendingHandleId) {
          throw new Error('自定义保存位置与当前平台不匹配');
        }
        if (
          !incoming ||
          incoming.metadata.name !== directory.name ||
          incoming.metadata.selectedAt !== directory.selectedAt
        ) {
          throw new Error('自定义保存位置未由当前目录选择窗口确认');
        }
      }
      if (platform === 'youtube' || platform === 'bilibili') {
        await validate();
        const result = await settingsOrder.commitPolicy(platform, 'automatic', async () => {
          await validate();
          await mergeDirectoryPickerSessionBroker.commitClaim(sessionId, popup);
        });
        if (result.status !== 'saved') throw new Error('保存位置回执尚待恢复，请重新打开检查');
        return publishCommittedMergeDirectory(job);
      }
      await commitMergeDirectoryPolicy({
        store: mergeDirectoryHandleStore,
        handleId: `merge-${platform}`,
        ...(incoming ? { incoming } : {}),
        policy: incoming ? { mode: 'custom', directory: incoming.metadata } : { mode: 'automatic' },
        readPolicy: () => getMergeDownloadPathPolicy(pageUrl),
        writePolicy: (value) => saveMergeDownloadPathPolicy(pageUrl, value),
        validate: async () => {
          await validate();
          if (incoming && (await verifyDirectoryPermission(incoming.handle)) !== 'granted') {
            throw new Error('所选目录的写入权限已失效，原保存位置未更改。');
          }
        },
        finalize: () => mergeDirectoryPickerSessionBroker.commitClaim(sessionId, popup),
      });
      if (incoming)
        await mergeDirectoryHandleStore
          .removeStaged(pendingHandleId, { includeLegacyPending: true })
          .catch(() => undefined);
      return publishCommittedMergeDirectory(job);
    });
  } catch (error) {
    await mergeDirectoryPickerSessionBroker.releaseClaim(sessionId);
    throw error;
  }
}

async function cancelMergeDirectoryPicker(
  sessionId: string,
  sender: chrome.runtime.MessageSender,
): Promise<void> {
  const popup = mergeDirectoryPickerPopupIdentity(sender);
  await mergeDirectoryPickerSessionBroker.authorize(sessionId, popup);
  await mergeDirectoryPickerSessionBroker.consume(sessionId);
}

function isPendingMergeExport(value: unknown): value is PendingMergeExport {
  if (!value || typeof value !== 'object') return false;
  const pending = value as Partial<PendingMergeExport>;
  return (
    typeof pending.jobId === 'string' &&
    typeof pending.blobUrl === 'string' &&
    typeof pending.outputSizeBytes === 'number' &&
    typeof pending.recordId === 'string' &&
    (pending.progressOperationId === undefined || isMergeProgressOperationId(pending.progressOperationId))
  );
}

function isPendingCustomExportOutput(
  value: unknown,
  kind: CustomDirectoryOutputKind,
): value is PendingCustomExportOutput {
  if (!value || typeof value !== 'object') return false;
  const output = value as Partial<PendingCustomExportOutput>;
  const record = output.record as Partial<DownloadRecord> | undefined;
  return (
    output.kind === kind &&
    typeof output.fileName === 'string' &&
    output.fileName.length > 0 &&
    typeof output.expectedSizeBytes === 'number' &&
    output.expectedSizeBytes > 0 &&
    typeof record?.id === 'string' &&
    typeof record.assetId === 'string' &&
    typeof record.filename === 'string' &&
    typeof record.url === 'string'
  );
}

function isPendingCustomExport(value: unknown): value is PendingCustomExport {
  if (!value || typeof value !== 'object') return false;
  const pending = value as Partial<PendingCustomExport>;
  if (
    typeof pending.jobId !== 'string' ||
    typeof pending.handleId !== 'string' ||
    (pending.mode !== 'merge' && pending.mode !== 'separate') ||
    !pending.outputs ||
    typeof pending.outputs !== 'object'
  ) {
    return false;
  }
  if (pending.mode === 'merge') {
    return isPendingCustomExportOutput(pending.outputs.merge, 'merge');
  }
  return (
    isPendingCustomExportOutput(pending.outputs.video, 'video') ||
    isPendingCustomExportOutput(pending.outputs.audio, 'audio')
  );
}

function isPendingSeparateExport(value: unknown): value is PendingSeparateExport {
  if (!value || typeof value !== 'object') return false;
  const pending = value as Partial<PendingSeparateExport>;
  return (
    typeof pending.jobId === 'string' &&
    (pending.outputKind === 'video' || pending.outputKind === 'audio') &&
    typeof pending.outputSizeBytes === 'number' &&
    pending.outputSizeBytes > 0 &&
    typeof pending.recordId === 'string' &&
    (pending.progressOperationId === undefined || isMergeProgressOperationId(pending.progressOperationId))
  );
}

function isPendingSeparateExportGroup(value: unknown): value is PendingSeparateExportGroup {
  if (!value || typeof value !== 'object') return false;
  const group = value as Partial<PendingSeparateExportGroup>;
  if (
    typeof group.jobId !== 'string' ||
    (group.progressOperationId !== undefined && !isMergeProgressOperationId(group.progressOperationId)) ||
    !group.outputs ||
    typeof group.outputs !== 'object' ||
    Object.keys(group.outputs).length !== 2
  ) {
    return false;
  }
  return (['video', 'audio'] as const).every((kind) => {
    const output = group.outputs?.[kind] as PendingSeparateGroupOutput | undefined;
    return (
      output?.kind === kind &&
      ['failed', 'starting', 'downloading', 'complete', 'interrupted'].includes(output.state)
    );
  });
}

async function recoverPendingCustomExports(): Promise<Set<string>> {
  const activeJobIds = new Set<string>();
  // Durable results win before cancellation fences and before STATUS. No Blob,
  // offscreen lifetime or second external file write is needed for settlement.
  for (const entry of await customSaveJournal.list()) {
    if (entry.phase === 'settled') continue;
    activeJobIds.add(entry.jobId);
    if (entry.receipt) {
      await handleCustomDirectorySaved({
        channel: 'foxfetch-merge-offscreen-v1',
        target: 'background',
        type: 'CUSTOM_SAVED',
        jobId: entry.jobId,
        version: 2,
        requestId: entry.requestId,
        receiptId: entry.receiptId,
        outcomes: entry.receipt.outcomes,
      });
      activeJobIds.delete(entry.jobId);
      continue;
    }
    const owner = await mergeJobStore.get(entry.jobId);
    if (
      !owner ||
      owner.storageRecoveryRequired ||
      (await customSaveOwnerKey(owner)) !== entry.ownerKey
    )
      continue;
    if (
      entry.phase === 'prepared' &&
      (entry.progressOperationId !== owner.progressOperationId ||
        owner.cancellationRequestedAt != null || mergeCancellationFences.has(owner.id))
    )
      continue;
    const status = await getMergeOffscreenStatus(entry.jobId);
    // This job remains in activeJobIds even if its host cannot be verified.
    if (!status) continue;
    if (status.state !== 'idle') {
      if (entry.phase === 'writing') {
        // Replay only an already admitted request. begin() never grants writing
        // again for this phase; a surviving host may hold an unsent receipt.
        await chrome.runtime
          .sendMessage({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'offscreen',
            type: 'SAVE_CUSTOM',
            jobId: entry.jobId,
            version: 2,
            requestId: entry.requestId,
            receiptId: entry.receiptId,
            handleId: entry.handleId,
            fileNames: Object.fromEntries(
              Object.values(entry.outputs).map((output) => [output.kind, output.fileName]),
            ),
          } satisfies MergeOffscreenCommand)
          .catch(() => undefined);
      } else if (
        (entry.mode === 'merge' && status.state === 'completed') ||
        (entry.mode === 'separate' && status.state === 'separate-completed')
      ) {
        if (status.progressOperationId === entry.progressOperationId)
          await sendCustomSaveRequest(entry).catch(() => undefined);
      }
      continue;
    }
    if (!['completed', 'failed', 'cancelled', 'blocked_drm'].includes(owner.state))
      await failMergeJob(
        owner,
        mergeFailure(
          '自定义目录保存状态无法核验。请先检查目录，再重新选择；不会自动重复写入或删除已保存文件。',
          'OUTPUT_WRITE_FAILED',
        ),
      );
  }
  const stored = await budgetedSessionStorage.get(null);
  for (const [storageKey, value] of Object.entries(stored)) {
    if (!storageKey.startsWith(CUSTOM_EXPORT_STORAGE_PREFIX)) continue;
    // Keep v1/unknown originals; even a valid v1 lacks a unique request witness.
    if (!isPendingCustomExport(value) || storageKey !== pendingCustomExportKey(value.jobId))
      continue;
    activeJobIds.add(value.jobId);
    const owner = await mergeJobStore.get(value.jobId);
    if (
      owner &&
      !owner.storageRecoveryRequired &&
      !['completed', 'failed', 'cancelled', 'blocked_drm'].includes(owner.state)
    )
      await failMergeJob(
        owner,
        mergeFailure(
          '旧自定义目录保存记录无法核验。请先检查目录，再重新选择；未删除原记录或已保存文件。',
          'OUTPUT_WRITE_FAILED',
        ),
      );
  }
  return activeJobIds;
}

async function recoverPendingMergeExports(
  snapshot?: Record<string, unknown>,
  conflicts?: ReadonlySet<string>,
  settled?: Set<number>,
): Promise<Set<string>> {
  const activeJobIds = new Set<string>();
  const stored = snapshot ?? await budgetedSessionStorage.get(null);
  for (const [storageKey, value] of Object.entries(stored)) {
    if (!storageKey.startsWith(MERGE_EXPORT_STORAGE_PREFIX) || !isPendingMergeExport(value)) {
      continue;
    }
    if (conflicts?.has(value.jobId)) continue;
    const owner = await mergeJobStore.get(value.jobId);
    if (owner?.storageRecoveryRequired) {
      activeJobIds.add(value.jobId);
      continue;
    }
    const suffix = storageKey.slice(MERGE_EXPORT_STORAGE_PREFIX.length);
    const operationIsCurrent = owner?.progressOperationId === value.progressOperationId;
    const downloadId = Number(suffix);
    if (!Number.isSafeInteger(downloadId) || downloadId < 0 || String(downloadId) !== suffix) {
      if (operationIsCurrent) activeJobIds.add(value.jobId);
      continue;
    }
    try {
      const item = await searchPublicationDownload(downloadId);
      if (item?.state === 'in_progress') {
        if (operationIsCurrent) activeJobIds.add(value.jobId);
        continue;
      }
      const outcome =
        item?.state === 'complete' || item?.state === 'interrupted'
          ? await finalizeMergeExport(downloadId, item.state, item.error)
          : await finalizeMergeExport(downloadId, 'interrupted', '下载任务已不存在');
      if (outcome === 'history-pending') {
        if (operationIsCurrent) activeJobIds.add(value.jobId);
      } else settled?.add(downloadId);
    } catch {
      // Query or settlement failure leaves this job's recovery ownership intact.
      if (operationIsCurrent) activeJobIds.add(value.jobId);
    }
  }
  return activeJobIds;
}

async function recoverPendingSeparateGroup(
  storageKey: string,
  jobId: string,
): Promise<'history-pending' | void> {
  if (separateExportStarts.has(jobId)) return 'history-pending';
  const customKey = pendingCustomExportKey(jobId);
  const stored = await budgetedSessionStorage.get([storageKey, customKey]);
  const group = stored[storageKey];
  if (group === undefined) return;
  if (!isPendingSeparateExportGroup(group) || group.jobId !== jobId) return 'history-pending';
  const job = await mergeJobStore.get(jobId);
  if (job?.storageRecoveryRequired) return 'history-pending';
  const custom = stored[customKey];
  if (
    (isPendingCustomExport(custom) && custom.mode === 'separate') ||
    (await customSaveJournal.read(jobId))
  )
    return 'history-pending';

  // Chrome can have accepted a track before the group write committed.
  for (const output of Object.values(group.outputs)) {
    if (output.state !== 'starting') continue;
    const accepted = (job?.publicationDownloads ?? []).filter(
      ref => ref.kind === output.kind && ref.progressOperationId === group.progressOperationId,
    );
    const [ref] = accepted;
    if (ref) {
      if (
        accepted.length !== 1 ||
        ref.outputSizeBytes !== output.outputSizeBytes ||
        (output.recordId !== undefined && ref.recordId !== output.recordId) ||
        (output.downloadId !== undefined && ref.downloadId !== output.downloadId)
      )
        return 'history-pending';
      group.outputs[output.kind] = {
        ...output,
        state: 'downloading',
        downloadId: ref.downloadId,
        recordId: ref.recordId,
      };
    } else if (
      output.downloadId != null ||
      job?.publicationAttempts?.some(attempt => attempt.kind === output.kind &&
        attempt.progressOperationId === group.progressOperationId)
    )
      return 'history-pending';
  }

  // Collect both native outcomes before persisting either one.
  const nativeItems = new Map<number, chrome.downloads.DownloadItem | undefined>();
  for (const output of Object.values(group.outputs)) {
    if (output.state !== 'downloading') continue;
    if (output.downloadId == null || nativeItems.has(output.downloadId)) return 'history-pending';
    nativeItems.set(output.downloadId, await searchPublicationDownload(output.downloadId));
  }
  if (separateExportStarts.has(jobId)) return 'history-pending';
  for (const output of Object.values(group.outputs)) {
    if (output.state === 'starting') {
      group.outputs[output.kind] = {
        ...output,
        state: 'interrupted',
        error: '浏览器在开始保存前已重启，请重新保存该文件。',
      };
    } else if (output.state === 'downloading' && output.downloadId != null) {
      const item = nativeItems.get(output.downloadId);
      if (item?.state === 'in_progress') continue;
      const terminal: PendingSeparateGroupOutput = {
        ...output,
        state: item?.state === 'complete' ? 'complete' : 'interrupted',
      };
      delete terminal.error;
      delete terminal.nativeError;
      if (terminal.state === 'interrupted') {
        terminal.error = item?.error ? `浏览器保存失败：${item.error}` : '下载任务已不存在';
        if (item?.error !== undefined) terminal.nativeError = item.error;
      }
      group.outputs[output.kind] = terminal;
    }
  }
  return settlePendingSeparateGroup(group);
}

async function recoverPendingSeparateExports(
  snapshot?: Record<string, unknown>,
  conflicts?: ReadonlySet<string>,
): Promise<Set<string>> {
  const activeJobIds = new Set<string>();
  const stored = snapshot ?? await budgetedSessionStorage.get(null);
  const knownGroups = new Set<string>();
  for (const [storageKey, value] of Object.entries(stored)) {
    if (!storageKey.startsWith(SEPARATE_EXPORT_GROUP_STORAGE_PREFIX)) continue;
    if (!isPendingSeparateExportGroup(value)) {
      if (value && typeof value === 'object' && 'jobId' in value && typeof value.jobId === 'string')
        activeJobIds.add(value.jobId);
      continue;
    }
    const { jobId } = value;
    if (conflicts?.has(jobId)) continue;
    knownGroups.add(jobId);
    if (storageKey !== pendingSeparateExportGroupKey(jobId)) {
      activeJobIds.add(jobId);
      continue;
    }
    try {
      const outcome = await queueSeparateExportFinalization(jobId, () =>
        recoverPendingSeparateGroup(storageKey, jobId),
      );
      if (outcome === 'history-pending') activeJobIds.add(jobId);
    } catch {
      activeJobIds.add(jobId);
    }
  }

  for (const [storageKey, value] of Object.entries(stored)) {
    if (
      !storageKey.startsWith(SEPARATE_EXPORT_STORAGE_PREFIX) ||
      !isPendingSeparateExport(value) ||
      conflicts?.has(value.jobId) ||
      knownGroups.has(value.jobId)
    )
      continue;
    const groupKey = pendingSeparateExportGroupKey(value.jobId);
    try {
      await queueSeparateExportFinalization(value.jobId, async () => {
        if (separateExportStarts.has(value.jobId)) return;
        const fresh = await budgetedSessionStorage.get([storageKey, groupKey]);
        const job = await mergeJobStore.get(value.jobId);
        const downloadId = Number(storageKey.slice(SEPARATE_EXPORT_STORAGE_PREFIX.length));
        if (
          fresh[groupKey] !== undefined ||
          !sameSessionSnapshot(fresh[storageKey], value, { ignoreObjectKeyOrder: true }) ||
          storageKey !== pendingSeparateExportKey(downloadId) ||
          !Number.isSafeInteger(downloadId) ||
          downloadId < 0 ||
          job?.storageRecoveryRequired ||
          job?.publicationDownloads?.some((ref) => ref.downloadId === downloadId)
        )
          return;
        await budgetedSessionStorage.remove(storageKey);
      });
    } catch {
      activeJobIds.add(value.jobId);
    }
  }
  return activeJobIds;
}


/** Reconcile browser downloads whose session/history metadata write was lost
 * after Chrome accepted the file. The local MergeJob journal is bounded to two
 * refs and contains only ids/sizes, so worker restart does not republish media. */
async function recoverJournaledPublications(
  scope: 'journal' | 'restart' | 'after-cancel' = 'journal',
  onConflicts?: (jobs: readonly MergeJob[], conflicts: ReadonlySet<string>) => void,
): Promise<Set<string>> {
  const activeJobIds = new Set<string>();
  const jobs = await mergeJobStore.list();
  const stored = scope === 'journal' ? undefined : await budgetedSessionStorage.get(null);
  // A session row and its journal ref may agree. Two different owners of
  // one browser ID (or two different IDs for one record) cannot both win.
  type Witness = 'journal' | 'attempt' | 'session' | 'group' | 'memory';
  const byDownload = new Map<number, {
    jobId: string;
    ref: MergePublicationDownload;
    sources: Set<Witness>;
  }>();
  const byRecord = new Map<string, { jobId: string; downloadId: number }>();
  const uncertainIds = new Set<number>();
  const settled = new Set<number>();
  const claim = (jobId: string, ref: MergePublicationDownload, source: Witness) => {
    const previous = byDownload.get(ref.downloadId);
    const record = byRecord.get(ref.recordId);
    if (record && (record.jobId !== jobId || record.downloadId !== ref.downloadId)) {
      activeJobIds.add(record.jobId);
      activeJobIds.add(jobId);
    }
    if (!record) byRecord.set(ref.recordId, { jobId, downloadId: ref.downloadId });
    if (!previous) {
      byDownload.set(ref.downloadId, { jobId, ref, sources: new Set([source]) });
    } else if (previous.jobId !== jobId || previous.sources.has(source) ||
        previous.ref.kind !== ref.kind || previous.ref.recordId !== ref.recordId ||
        previous.ref.outputSizeBytes !== ref.outputSizeBytes ||
        previous.ref.progressOperationId !== ref.progressOperationId) {
      activeJobIds.add(previous.jobId);
      activeJobIds.add(jobId);
    } else previous.sources.add(source);
  };
  for (const job of jobs) {
    for (const ref of job.publicationDownloads ?? []) claim(job.id, ref, 'journal');
    for (const attempt of job.publicationAttempts ?? []) {
      if (attempt.state === 'accepted' && attempt.downloadId != null)
        claim(job.id, { ...attempt, downloadId: attempt.downloadId }, 'attempt');
    }
  }
  if (stored) {
    for (const [id, ref] of mergePublicationFallback) {
      if (ref.downloadId !== id) {
        uncertainIds.add(id);
        activeJobIds.add(ref.jobId);
      } else claim(ref.jobId, ref, 'memory');
    }
    for (const [key, value] of Object.entries(stored)) {
      if (key.startsWith(SEPARATE_EXPORT_GROUP_STORAGE_PREFIX)) {
        const owner = key.slice(SEPARATE_EXPORT_GROUP_STORAGE_PREFIX.length);
        if (!isPendingSeparateExportGroup(value) || value.jobId !== owner) {
          activeJobIds.add(owner);
          if (value && typeof value === 'object' && 'jobId' in value && typeof value.jobId === 'string')
            activeJobIds.add(value.jobId);
          continue;
        }
        for (const output of Object.values(value.outputs)) {
          const { downloadId, recordId, outputSizeBytes } = output;
          if (downloadId == null) continue;
          if (!Number.isSafeInteger(downloadId) || downloadId < 0 ||
              typeof recordId !== 'string' || !recordId || !outputSizeBytes ||
              !Number.isSafeInteger(outputSizeBytes) || outputSizeBytes < 0) {
            activeJobIds.add(owner);
            uncertainIds.add(downloadId);
            continue;
          }
          claim(owner, {
            downloadId, recordId, outputSizeBytes, kind: output.kind,
            ...(value.progressOperationId && { progressOperationId: value.progressOperationId }),
          }, 'group');
        }
        continue;
      }
      const merged = key.startsWith(MERGE_EXPORT_STORAGE_PREFIX);
      if (!merged && !key.startsWith(SEPARATE_EXPORT_STORAGE_PREFIX)) continue;
      const suffix = key.slice((merged ? MERGE_EXPORT_STORAGE_PREFIX : SEPARATE_EXPORT_STORAGE_PREFIX).length);
      const downloadId = Number(suffix);
      const pending = merged ? (isPendingMergeExport(value) ? value : undefined)
        : (isPendingSeparateExport(value) ? value : undefined);
      if (!pending || !Number.isSafeInteger(downloadId) || downloadId < 0 ||
          String(downloadId) !== suffix || !pending.recordId ||
          !Number.isSafeInteger(pending.outputSizeBytes) || pending.outputSizeBytes <= 0) {
        uncertainIds.add(downloadId);
        if (value && typeof value === 'object' && 'jobId' in value && typeof value.jobId === 'string')
          activeJobIds.add(value.jobId);
        continue;
      }
      claim(pending.jobId, {
        downloadId, recordId: pending.recordId, outputSizeBytes: pending.outputSizeBytes,
        kind: 'outputKind' in pending ? pending.outputKind : 'merge',
        ...(pending.progressOperationId && { progressOperationId: pending.progressOperationId }),
      }, 'session');
    }
    for (const id of uncertainIds) {
      const owner = byDownload.get(id);
      if (owner) activeJobIds.add(owner.jobId);
    }
    // Only ambiguous ownership warrants the notice. Ordinary active
    // downloads and transient query failures join this set later.
    if (scope === 'restart') {
      let attempted = false;
      for (const job of jobs) {
        if (activeJobIds.has(job.id) || job.storageRecoveryRequired ||
            job.cancellationRequestedAt == null || job.state === 'completed' || job.state === 'cancelled')
          continue;
        attempted = true;
        await cancelMergeDockJob(job).catch(() => undefined);
      }
      // Cancellation can settle a browser publication and remove its session
      // entries. Discard both snapshots and never dispatch cancellation twice.
      if (attempted) return recoverJournaledPublications('after-cancel', onConflicts);
    }
    onConflicts?.(jobs, activeJobIds);
    const [merged, separate] = await Promise.all([
      backgroundWorkflowActivity.task(() => recoverPendingMergeExports(stored, activeJobIds, settled)),
      backgroundWorkflowActivity.task(() => recoverPendingSeparateExports(stored, activeJobIds)),
    ]);
    for (const id of merged) activeJobIds.add(id);
    for (const id of separate) activeJobIds.add(id);
  }
  for (const job of jobs) {
    if (job.storageRecoveryRequired || activeJobIds.has(job.id)) continue;
    // list() returns a snapshot. Converting an accepted attempt does not mutate
    // it, and the best-effort journal write can fail. Reconcile known browser
    // IDs in this pass instead of waiting for a future worker restart.
    const publications = new Map(
      (job.publicationDownloads ?? [])
        .filter(ref => !settled.has(ref.downloadId))
        .map((ref) => [ref.downloadId, ref]),
    );
    for (const attempt of job.publicationAttempts ?? []) {
      if (attempt.state === 'prepared' || attempt.downloadId == null) {
        if (attempt.progressOperationId !== job.progressOperationId) continue;
        if (['completed', 'failed', 'cancelled', 'blocked_drm'].includes(job.state)) {
          await forgetPreparedPublication(job.id, attempt.attemptId);
          continue;
        }
        // The list snapshot may predate Chrome accepting the output. Check
        // the exact pending attempt before releasing rules and again under
        // the store queue. Never write the list snapshot back to storage.
        const stillPrepared = (current: MergeJob) => {
          if (
            current.progressOperationId !== attempt.progressOperationId ||
            !mergeJobAcceptsWork(current) ||
            mergeCancellationFences.has(job.id) ||
            mergePublicationTasks.has(job.id) ||
            !canTransitionMergeJob(current.state, 'failed')
          ) return false;
          const matches = current.publicationAttempts?.filter(
            entry => entry.attemptId === attempt.attemptId,
          );
          const pending = matches?.[0];
          if (
            matches?.length !== 1 || !pending || pending.state !== 'prepared' ||
            pending.downloadId != null || attempt.state !== 'prepared' || attempt.downloadId != null ||
            pending.progressOperationId !== attempt.progressOperationId ||
            pending.recordId !== attempt.recordId || pending.kind !== attempt.kind ||
            pending.outputSizeBytes !== attempt.outputSizeBytes
          ) return false;
          if (current.publicationDownloads?.some(ref => ref.recordId === attempt.recordId))
            return false;
          for (const ref of mergePublicationFallback.values()) {
            if (ref.jobId === job.id && ref.recordId === attempt.recordId) return false;
          }
          return true;
        };
        // Also fence the later offscreen recovery pass if this observation
        // lost ownership or storage was temporarily unavailable.
        try {
          const current = await mergeJobStore.get(job.id);
          if (!current || !stillPrepared(current)) {
            activeJobIds.add(job.id);
            continue;
          }
          const failure = mergeFailure(
            '浏览器保存任务在后台中断，无法安全核对文件归属；请从当前视频重新选择媒体后重试。',
            'OUTPUT_WRITE_FAILED',
          );
          const failed = await commitMergeLifecycleAfterRuleRelease(current, latest => {
            if (!stillPrepared(latest)) return;
            const next = transitionMergeJob(latest, 'failed', {
              failure,
              progress: { ...latest.progress, message: failure.message },
            });
            next.sourceRecoveryRequired = 'unverified';
            next.publicationPending = false;
            const remaining = latest.publicationAttempts!.filter(
              entry => entry.attemptId !== attempt.attemptId,
            );
            if (remaining.length) next.publicationAttempts = remaining;
            else delete next.publicationAttempts;
            return next;
          });
          if (failed) await publishMergeDock(failed).catch(() => undefined);
          else activeJobIds.add(job.id);
        } catch {
          // Keep other jobs recoverable. An uncertain write cannot be
          // followed by an unconditional failure of the current operation.
          activeJobIds.add(job.id);
        }
        continue;
      }
      const ref: MergePublicationDownload = {
        downloadId: attempt.downloadId,
        kind: attempt.kind,
        outputSizeBytes: attempt.outputSizeBytes,
        recordId: attempt.recordId,
        ...(attempt.progressOperationId ? { progressOperationId: attempt.progressOperationId } : {}),
      };
      if (await rememberAcceptedPublication(job.id, ref, attempt.attemptId, true) === 'deferred') {
        activeJobIds.add(job.id);
        publications.delete(ref.downloadId);
        continue;
      }
      if (!publications.has(ref.downloadId)) publications.set(ref.downloadId, ref);
    }
    for (const ref of publications.values()) {
      let item: chrome.downloads.DownloadItem | undefined;
      try {
        item = await searchPublicationDownload(ref.downloadId);
      } catch {
        // Keep recovery's offscreen reconciliation away from uncertain native
        // publications; a later explicit recovery can query Chrome again.
        if (ref.progressOperationId === job.progressOperationId) activeJobIds.add(job.id);
        continue;
      }
      if (!item || item.state === 'in_progress') {
        if (ref.progressOperationId === job.progressOperationId) activeJobIds.add(job.id);
        continue;
      }
      if (item?.state !== 'complete' && item?.state !== 'interrupted') continue;
      try {
        const outcome =
          ref.kind === 'merge'
            ? await finalizeMergeExport(ref.downloadId, item.state, item.error)
            : await finalizeSeparateExport(ref.downloadId, item.state, item.error);
        if (outcome === 'history-pending' && ref.progressOperationId === job.progressOperationId)
          activeJobIds.add(job.id);
      } catch {
        if (ref.progressOperationId === job.progressOperationId) activeJobIds.add(job.id);
      }
    }
  }
  return activeJobIds;
}

let mergeRecovery: Promise<void> | null = null;

async function recoverMergeJobs(): ReturnType<typeof recoverMergeJobsWorkflowBody> {
  return backgroundWorkflowActivity.task(() => recoverMergeJobsWorkflowBody());
}

async function recoverMergeJobsWorkflowBody(): Promise<void> {
  if (mergeRecovery) return mergeRecovery;
  mergeDockGrantBroker.beginPublicationCheck(() => {
    // A failed storage read leaves the fence in place. A later explicit
    // gesture can retry the read, never replay the original operation.
    if (!mergeRecovery) void recoverMergeJobs().catch(() => undefined);
  });
  mergeRecovery = (async () => {
    const customExportingJobIds = await recoverPendingCustomExports();
    let conflicted = new Set<string>();
    const publications = await backgroundWorkflowActivity.task(() =>
      recoverJournaledPublications('restart', (jobs, conflicts) => {
        conflicted = new Set(conflicts);
        mergeDockGrantBroker.replacePublicationConflicts(jobs, conflicts);
      }),
    );
    const exportingJobIds = new Set([...customExportingJobIds, ...publications]);
    const jobs = await mergeJobStore.list();
    for (let job of jobs) {
      if (job.storageRecoveryRequired || (conflicted.has(job.id) && mergeDockGrantBroker.publicationConflict(job))) {
        await publishMergeDock(job).catch(() => undefined);
        continue;
      }
      if (job.cancellationRequestedAt != null) continue;
      if (exportingJobIds.has(job.id)) continue;

      // Interrupted install/task persistence is not authority to resume work.
      const reservations = await ownedMediaRequestContexts(job.id, 'merge');
      const terminal = ['completed', 'failed', 'cancelled', 'blocked_drm'].includes(job.state);
      if (terminal) {
        job = { ...job, requestRuleIds: [...(job.requestRuleIds ?? []), ...reservations] };
      } else {
        try {
          if (!job.requestRuleIds?.length && reservations.length)
            throw new Error('媒体请求规则的任务保存曾中断，请从当前页面重新选择媒体后重试。');
          await verifyMediaRequestContexts(job.requestRuleIds ?? [], job.id, 'merge');
        } catch (error) {
          await failMergeJob(
            job,
            mergeFailure(
              error instanceof Error
                ? error.message
                : '媒体请求规则归属无法验证，请重新选择媒体后重试。',
              'SOURCE_UNREADABLE',
            ),
          );
          continue;
        }
      }

      if (
        !hasRetainedMergeJobSources(job) &&
        !['completed', 'failed', 'cancelled', 'blocked_drm'].includes(job.state)
      ) {
        if (isBilibiliMergeJob(job)) {
          // No new work from an unverified old task, including an offscreen
          // operation surviving a background-worker restart. This only cleans
          // extension-owned temporary work, never accepted/saved downloads.
          await sendMergeOffscreenCommand({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'offscreen',
            type: 'CLEANUP',
            jobId: job.id,
          }).catch(() => undefined);
        }
        if (job.requestRuleIds?.length) job = await releaseMergeRequestContext(job);
        await failMergeJob(
          job,
          mergeFailure(
            job.sourceRecoveryRequired === 'unverified'
              ? '任务来源记录无法验证，请从当前视频重新选择媒体后重试。'
              : '临时媒体地址已过期，请从当前视频重新点击合并下载。',
            'SOURCE_UNREADABLE',
          ),
        );
        continue;
      }

      if (job.state === 'resolving') {
        const status = await getMergeOffscreenStatus(job.id);
        if (!status || status.state === 'preflighting' || status.state === 'queued') continue;
        if (job.requestRuleIds?.length) job = await releaseMergeRequestContext(job);
        await failMergeJob(job, mergeFailure('后台检查曾中断，请重试。'));
        continue;
      }

      if (['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state)) {
        const status = await getMergeOffscreenStatus(job.id);
        if (!status || status.state === 'running' || status.state === 'queued') continue;
        if (status.state === 'completed') {
          if (status.progressOperationId !== job.progressOperationId) continue;
          await startVerifiedMergeDownload({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'background',
            type: 'COMPLETED',
            jobId: job.id,
            progressOperationId: status.progressOperationId,
            result: status.result,
            blobUrl: status.blobUrl,
          });
          continue;
        }
        if (status.state === 'separate-completed') {
          if (status.progressOperationId !== job.progressOperationId) continue;
          await startVerifiedSeparateDownloads({
            channel: 'foxfetch-merge-offscreen-v1',
            target: 'background',
            type: 'SEPARATE_COMPLETED',
            jobId: job.id,
            progressOperationId: status.progressOperationId,
            result: status.result,
            blobUrls: status.blobUrls,
          });
          continue;
        }
        if (job.requestRuleIds?.length) job = await releaseMergeRequestContext(job);
        await sendMergeOffscreenCommand({
          channel: 'foxfetch-merge-offscreen-v1',
          target: 'offscreen',
          type: 'CLEANUP',
          jobId: job.id,
        }).catch(() => undefined);
        await failMergeJob(job, mergeFailure('浏览器后台曾中断该任务，请重新点击合并下载。'));
        continue;
      }

      if (job.requestRuleIds?.length) job = await releaseMergeRequestContext(job);
      if (job.state === 'queued' || job.state === 'permission_required') {
        void startMergePreflight(job.id);
      } else {
        await publishMergeDock(job);
      }
    }
  })().finally(() => {
    mergeRecovery = null;
  });
  return mergeRecovery;
}

const mediaAccessIntentStore = new PendingMediaAccessIntentStore();

async function executeMediaAccessIntent(
  intentId: string,
  action: MediaAccessIntentAction,
): Promise<MediaAccessIntentResult> {
  const tab = await chrome.tabs.get(action.tabId);
  if (!tab.id) throw new Error('合并来源标签页已关闭');
  const state = await synchronizeStateForRead(tab);
  assertMediaAccessIntentContext(state, tab.url ?? '', action);

  if (action.kind === 'media-product-merge') {
    const { video, audio, videoTrack, audioTrack } = validateMediaProductDownload(state, {
      productId: action.productId,
      mode: 'complete',
      videoAssetId: action.videoAssetId,
      audioAssetId: action.audioAssetId,
      ...(action.videoTrackId ? { videoTrackId: action.videoTrackId } : {}),
      ...(action.qualityId ? { qualityId: action.qualityId } : {}),
      ...(action.expectedMedia ? { expectedMedia: action.expectedMedia } : {}),
    });
    if (!audio || !audioTrack) {
      throw new Error('当前完整视频不再需要合并，资源列表正在自动更新');
    }
    const job = await createMergeJob(state, video, audio, intentId, { videoTrack, audioTrack });
    return { mode: 'merge', jobId: job.jobId };
  }

  const video = state.assets.find(
    (asset) => asset.id === action.videoAssetId && asset.kind === 'video',
  );
  const audio = state.assets.find(
    (asset) => asset.id === action.audioAssetId && asset.kind === 'audio',
  );
  if (!video || !audio) throw new Error('所选音视频轨已变化，请重新选择');
  const job = await createMergeJob(
    state,
    video,
    audio,
    intentId,
    exactMergeTracksForAssets(state, video, audio),
  );
  return { mode: 'merge', jobId: job.jobId };
}

const mediaAccessIntentBroker = new MediaAccessIntentBroker(
  mediaAccessIntentStore,
  hasFullMediaAccess,
  executeMediaAccessIntent,
);

function commitMediaAccessIntent(intentId: string): Promise<MediaAccessIntentResult> {
  return mediaAccessIntentBroker.commit(intentId);
}

async function resumePendingMediaAccessIntents(): ReturnType<
  typeof resumePendingMediaAccessIntentsWorkflowBody
> {
  return backgroundWorkflowActivity.task(() => resumePendingMediaAccessIntentsWorkflowBody());
}

async function resumePendingMediaAccessIntentsWorkflowBody(): Promise<void> {
  await mediaAccessIntentBroker.resumePending();
}

type StoredPermissionMediaIntent = PermissionGatedMediaIntent & { sourceDocumentId?: string };

async function readPermissionSourceDocument(tabId: number, pageUrl: string, expectedDocumentId?: string): Promise<string> {
  const results = await chrome.scripting.executeScript<[], string>({
    target: { tabId, frameIds: [0] }, world: 'ISOLATED', func: () => location.href,
  }).catch(() => []);
  const result = results[0];
  const documentId = result?.documentId;
  if (results.length !== 1 || result?.frameId !== 0 || result.result !== pageUrl ||
      typeof documentId !== 'string' || documentId.length === 0 || documentId.length > 512 ||
      (expectedDocumentId !== undefined && documentId !== expectedDocumentId))
    throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  return documentId;
}

interface ValidatedPermissionMediaIntent {
  state: TabMediaState;
  assets: MediaAsset[];
  permissions: chrome.permissions.Permissions;
  sourceDocumentId?: string;
  admission?: ReturnType<typeof captureDirectDownloadAdmission>;
}

async function validatePermissionMediaIntent(
  intent: PermissionGatedMediaIntent,
  expectedDocumentId?: string,
): Promise<ValidatedPermissionMediaIntent> {
  const action = intent.action;
  if (
    !intent.id ||
    !action ||
    !['download-assets', 'download-media-product', 'capture-source'].includes(action.kind) ||
    !Number.isInteger(action.tabId) ||
    action.tabId < 0 ||
    !Number.isFinite(intent.createdAt)
  ) {
    throw new Error('无效的媒体权限待办');
  }
  const tab = await chrome.tabs.get(action.tabId);
  if (!tab.id) throw new Error('来源标签页已关闭');
  let sourceDocumentId: string | undefined;
  if (action.kind !== 'capture-source') {
    if (tab.id !== action.tabId || !tab.url || tab.status === 'loading' || tab.pendingUrl !== undefined)
      throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
    sourceDocumentId = await readPermissionSourceDocument(tab.id, tab.url, expectedDocumentId);
  }
  const state = await synchronizeStateForRead(tab);
  assertPermissionMediaContext(state, tab.url ?? '', action);

  let assets: MediaAsset[];
  if (action.kind === 'download-media-product') {
    const { video, audio } = validateMediaProductDownload(state, {
      productId: action.productId,
      mode: action.mode,
      videoAssetId: action.videoAssetId,
      ...(action.audioAssetId ? { audioAssetId: action.audioAssetId } : {}),
      ...(action.videoTrackId ? { videoTrackId: action.videoTrackId } : {}),
      ...(action.qualityId ? { qualityId: action.qualityId } : {}),
      ...(action.expectedMedia ? { expectedMedia: action.expectedMedia } : {}),
    });
    if (action.mode === 'complete' && audio) {
      throw new Error('当前完整视频需要合并，请重新选择完整视频下载');
    }
    const selected = action.mode === 'audio-only' ? audio : video;
    if (!selected) throw new Error('当前成品缺少所选轨道');
    assets = [selected];
  } else {
    assets = validatePermissionActionAssets(state, action);
  }
  if (
    assets.some(
      (asset) =>
        asset.pageUrl !== state.pageUrl ||
        (action.kind !== 'capture-source' && !asset.downloadable),
    )
  ) {
    throw new Error('所选媒体已变化，请刷新列表后重试');
  }

  const permissions = requiredPermissionBundle(action, assets);
  assertPermissionIntentBundle(intent, permissions);
  if (sourceDocumentId) {
    const registered = tabFrameDocuments.get(action.tabId)?.get(0);
    if ((registered !== undefined && registered !== sourceDocumentId) ||
        retiredTabDocuments.get(action.tabId)?.has(sourceDocumentId))
      throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
    return { state, assets, permissions, sourceDocumentId,
      admission: captureDirectDownloadAdmission(action.tabId, state, sourceDocumentId) };
  }
  return { state, assets, permissions };
}

const permissionMediaIntentStore = new PendingPermissionIntentStore<
  StoredPermissionMediaIntent,
  PermissionGatedMediaIntentResult
>();
const permissionDownloadAttemptStore = new PermissionDownloadAttemptStore();

function startPermissionIntentDownloads(
  intentId: string,
  tabId: number,
  state: TabMediaState,
  assets: readonly MediaAsset[],
  admission: ReturnType<typeof captureDirectDownloadAdmission>,
): Promise<DownloadRecord[]> {
  // Recovery can finish verifying IDs after navigation. Only new work needs
  // current page admission, and it must use the owner captured at validation.
  const { owner } = admission;
  return runIdempotentPermissionDownloads(intentId, assets, {
    store: permissionDownloadAttemptStore,
    bindDispatchTime: admission.bindDispatchTime,
    history: getDownloadHistory,
    verifyNativeDownload: async (record) => {
      const id = record.chromeDownloadId;
      if (id === undefined || !sameDownloadActivityOwner(record.owner, owner))
        throw new PermissionDownloadRecoveryUncertainError();
      const before = readNativeDownloadHistorySource();
      if (!before.settled || !before.extensionId)
        throw new PermissionDownloadRecoveryUncertainError();
      const search = before.downloads.search;
      const matches = await before.downloads.search({ id });
      // Inline image bytes are omitted from the history row.
      const url = record.url || assets.find((asset) => asset.id === record.assetId)?.url || '';
      const native = inspectExactNativeDownload(matches, {
        id,
        extensionId: before.extensionId,
        url,
      });
      const after = readNativeDownloadHistorySource();
      if (
        native === undefined ||
        !after.settled ||
        after.owner !== before.owner ||
        after.epoch !== before.epoch ||
        after.extensionId !== before.extensionId ||
        after.downloads !== before.downloads ||
        after.downloads.search !== search
      )
        throw new PermissionDownloadRecoveryUncertainError();
      return native !== 'absent';
    },
    execute: (missing) => startAssetDownloads(tabId, state, missing, admission),
  });
}

async function executePermissionMediaIntent(
  intentId: string,
  action: PermissionGatedMediaAction,
  intent: StoredPermissionMediaIntent,
): Promise<PermissionGatedMediaIntentResult> {
  const documentId = intent.sourceDocumentId;
  if (action.kind !== 'capture-source' &&
      (typeof documentId !== 'string' || documentId.length === 0 || documentId.length > 512))
    throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  const { state, assets, admission } = await validatePermissionMediaIntent(intent, documentId);
  if (action.kind === 'capture-source') {
    return {
      kind: 'capture-source',
      result: await startSourceCapture(action.tabId, action.blobAssetId, action, intentId),
    };
  }
  if (!admission) throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  const downloads = await startPermissionIntentDownloads(intentId, action.tabId, state, assets, admission);
  if (action.kind === 'download-media-product') {
    return { kind: 'download-media-product', result: { mode: 'download', downloads } };
  }
  return { kind: action.kind, downloads };
}

const permissionMediaIntentBroker = new PermissionIntentBroker<
  StoredPermissionMediaIntent,
  PermissionGatedMediaIntentResult
>(permissionMediaIntentStore, hasPermissionIntentAccess, executePermissionMediaIntent);

function commitPermissionMediaIntent(intentId: string): Promise<PermissionGatedMediaIntentResult> {
  return permissionMediaIntentBroker.commit(intentId);
}

async function resumePendingPermissionMediaIntents(): ReturnType<
  typeof resumePendingPermissionMediaIntentsWorkflowBody
> {
  return backgroundWorkflowActivity.task(() => resumePendingPermissionMediaIntentsWorkflowBody());
}

async function resumePendingPermissionMediaIntentsWorkflowBody(): Promise<void> {
  await permissionMediaIntentBroker.resumePending();
}

const PERMISSION_VISIBILITY_DELAYS_MS = [0, 40, 120, 300] as const;

async function permissionBundleVisible(
  permissions: chrome.permissions.Permissions,
): Promise<boolean> {
  for (const delay of PERMISSION_VISIBILITY_DELAYS_MS) {
    if (delay > 0)
      await new Promise<void>((resolve) => backgroundWorkflowActivity.setTimeout(resolve, delay));
    if (await chrome.permissions.contains(permissions).catch(() => false)) return true;
  }
  return false;
}

async function permissionRequestSettled(
  request: Promise<boolean> | undefined,
  required: chrome.permissions.Permissions,
): Promise<boolean> {
  const requested = request ? await request.catch(() => false) : false;
  if (!requested && !(await chrome.permissions.contains(required).catch(() => false))) return false;
  return permissionBundleVisible(required);
}

/** Resume jobs that were already created before Chrome finished adding host access. */
async function resumePermissionRequiredMergeJobs(): ReturnType<
  typeof resumePermissionRequiredMergeJobsWorkflowBody
> {
  return backgroundWorkflowActivity.task(() => resumePermissionRequiredMergeJobsWorkflowBody());
}

async function resumePermissionRequiredMergeJobsWorkflowBody(): Promise<void> {
  const jobs = (await mergeJobStore.list()).filter((job) => job.state === 'permission_required');
  await Promise.allSettled(
    jobs.map(async (job) => {
      if (await hasMergeHostPermissions(job)) await startMergePreflight(job.id);
    }),
  );
}

async function resumePermissionContinuations(): ReturnType<
  typeof resumePermissionContinuationsWorkflowBody
> {
  return backgroundWorkflowActivity.task(() => resumePermissionContinuationsWorkflowBody());
}

async function resumePermissionContinuationsWorkflowBody(): Promise<void> {
  // Chrome may publish a compound permissions request in more than one event,
  // and contains() can briefly lag the first onAdded callback. Pending brokers
  // are idempotent, so bounded retries safely cover both cases.
  for (const delay of PERMISSION_VISIBILITY_DELAYS_MS) {
    if (delay > 0)
      await new Promise<void>((resolve) => backgroundWorkflowActivity.setTimeout(resolve, delay));
    await Promise.allSettled([
      resumePendingMediaAccessIntents(),
      resumePendingPermissionMediaIntents(),
      resumePermissionRequiredMergeJobs(),
    ]);
  }
}

/** Rescan before pushing so newly granted host access is reflected immediately. */
async function refreshMediaDocksAfterPermissionAdded(): ReturnType<
  typeof refreshMediaDocksAfterPermissionAddedWorkflowBody
> {
  return backgroundWorkflowActivity.task(() => refreshMediaDocksAfterPermissionAddedWorkflowBody());
}

async function refreshMediaDocksAfterPermissionAddedWorkflowBody(): Promise<void> {
  const tabs = await chrome.tabs.query({});
  await Promise.allSettled(tabs.map((tab) => refreshMediaDockTab(tab)));
}

async function refreshMediaDockTab(tab: chrome.tabs.Tab, expectedEpoch?: number): Promise<boolean> {
  if (tab.id == null || !tab.url || !canInject(tab.url)) return false;
  const tabId = tab.id;
  const matches = (state?: TabMediaState | null) =>
    state?.pageUrl === tab.url && (expectedEpoch === undefined || (state?.mediaEpoch ?? 0) === expectedEpoch);
  if (!matches(await getTabState(tabId))) return false;
  const state = await scanTab(tabId).catch(() => getTabState(tabId));
  if (!state || !matches(state)) return false;
  mediaDockLastPushedRevision.delete(tabId);
  // A failed UI delivery is not a permission or download decision.
  await pushMediaDockSnapshot(tabId, state, true).catch(() => undefined);
  return true;
}

// A successful contains() can mean access was already granted. Only onAdded
// owns the global refresh. Never wait for unrelated tabs on a download click.
async function refreshDownloadSource(
  tabId: number,
  source: TabMediaState,
  documentId: string,
): Promise<boolean> {
  return backgroundWorkflowActivity.task(async () => {
    const epoch = source.mediaEpoch ?? 0;
    const tab = await chrome.tabs.get(tabId);
    if (tab.id !== tabId || tab.url !== source.pageUrl) return false;
    await readPermissionSourceDocument(tabId, source.pageUrl, documentId);
    if (!(await refreshMediaDockTab(tab, epoch))) return false;
    const latest = await getTabState(tabId);
    if (!latest || latest.pageUrl !== source.pageUrl || (latest.mediaEpoch ?? 0) !== epoch)
      return false;
    await readPermissionSourceDocument(tabId, source.pageUrl, documentId);
    return true;
  }).catch(() => false);
}

async function requireCaptureSession(
  tabId: number,
  captureId: string,
): Promise<BlobCaptureSession> {
  const session = await readCaptureSessionForTab(tabId);
  if (!session || session.id !== captureId)
    throw new Error('查找下载地址的任务已失效，请重新开始。');
  if (session.recoveryRequired) throw new CaptureRecoveryRequiredError();
  return session;
}

async function startSourceCapture(
  tabId: number,
  blobAssetId: string,
  expected?: Extract<PermissionGatedMediaAction, { kind: 'capture-source' }>,
  captureId: string = crypto.randomUUID(),
): Promise<SourceCaptureStarted> {
  invalidateAgentStateCommit(tabId);
  const tab = await chrome.tabs.get(tabId);
  const state = await synchronizeStateForRead(tab);
  if (!state || state.pageUrl !== (tab.url ?? '')) {
    throw new Error('当前媒体已变化，列表正在自动更新，请稍后再试');
  }
  if (expected) assertPermissionMediaContext(state, tab.url ?? '', expected);
  const sourceAsset = state.assets.find((asset) => asset.id === blobAssetId);
  if (!state || !sourceAsset || (sourceAsset.kind !== 'video' && sourceAsset.kind !== 'audio')) {
    throw new Error('当前媒体已变化，列表正在自动更新，请稍后再试');
  }
  const mediaElement = state.mediaElements.find(
    (element) =>
      element.frameId === sourceAsset.frameId &&
      element.kind === sourceAsset.kind &&
      (!element.sourceUrl || element.sourceUrl === sourceAsset.url),
  );
  const currentDocumentId = currentNetworkDocumentId(tabId, sourceAsset.frameId);
  const sourceNavigationEpoch = navigationEpoch(tabId);
  const failedHttpUrl = /^https?:\/\//iu.test(sourceAsset.url) ? sourceAsset.url : undefined;
  const cachedPair = selectCachedNetworkTrackPair(
    state,
    sourceAsset.frameId,
    failedHttpUrl ? new Set([failedHttpUrl]) : undefined,
  );
  if (!cachedPair) {
    const hasPermission = await chrome.permissions.contains({
      permissions: ['webRequest'],
      origins: ['http://*/*', 'https://*/*'],
    });
    if (!hasPermission) throw new Error('需要完整检测权限才能解析媒体的真实来源');
  }
  let ownerClaim: CaptureObservationOwnerClaim | undefined;
  let replacedOwner: BlobCaptureSessionOwner | undefined;
  let session: BlobCaptureSession;
  try {
    session = await mutateCaptureSessions((registry) => {
      if (
        navigationEpoch(tabId) !== sourceNavigationEpoch ||
        currentNetworkDocumentId(tabId, sourceAsset.frameId) !== currentDocumentId ||
        (state.mediaEpoch != null && currentMediaEpoch(tabId) !== state.mediaEpoch)
      ) {
        throw new StaleTabOperationError();
      }
      const existing = registry.getOwner(captureId);
      if (existing) {
        if (
          existing.binding.tabId !== tabId ||
          existing.binding.blobAssetId !== sourceAsset.id ||
          existing.binding.frameId !== sourceAsset.frameId
        ) {
          throw new Error('真实源捕获待办与当前媒体不一致');
        }
        if (
          existing.state !== 'resolved' &&
          existing.state !== 'failed' &&
          existing.state !== 'cancelled'
        )
          captureObservationAdmission.register(existing);
        return registry.get(captureId)!;
      }
      ownerClaim = captureObservationAdmission.claim({
        id: captureId,
        state: 'waiting_for_playback',
        documentId: currentDocumentId,
        binding: {
          tabId,
          frameId: sourceAsset.frameId,
          blobAssetId: sourceAsset.id,
          ...(mediaElement ? { elementId: mediaElement.elementId } : {}),
        },
      });
      replacedOwner = registry.getOwnerForTab(tabId);
      registry.removeForTab(tabId);
      let created = registry.create({
        id: captureId,
        tabId,
        blobAssetId: sourceAsset.id,
        frameId: sourceAsset.frameId,
        ...(mediaElement ? { elementId: mediaElement.elementId } : {}),
        initialState: 'waiting_for_playback',
        documentId: currentDocumentId,
        candidateOrigins: [state.pageUrl, sourceAsset.pageUrl, sourceAsset.url],
      });
      if (cachedPair) {
        created = registry.transition(created.id, 'capturing');
        created = registry.transition(created.id, 'analyzing');
        return registry.transition(created.id, 'resolved', {
          resolvedAssetIds: [cachedPair.video.id, cachedPair.audio.id],
        });
      }
      return registry.transition(created.id, 'capturing');
    });
    if (
      navigationEpoch(tabId) !== sourceNavigationEpoch ||
      currentNetworkDocumentId(tabId, sourceAsset.frameId) !== currentDocumentId
    ) {
      captureObservationRouting.retire(session);
      throw new StaleTabOperationError();
    }
    if (ownerClaim && !ownerClaim.commit()) throw new StaleTabOperationError();
    if (replacedOwner) captureObservationRouting.retire(replacedOwner);
  } finally {
    ownerClaim?.release();
  }
  clearCaptureAnalysisTimer(tabId);
  invalidateAgentStateCommit(tabId);
  captureObservationGenerations.set(tabId, 0);
  captureReloadTabs.delete(tabId);
  const capture = await publishCaptureSession(session);
  if (session.state === 'resolved') {
    clearCaptureTimeout(tabId);
    captureObservationRouting.retire(session);
  } else scheduleCaptureTimeout(tabId, session.id);
  return { capture };
}

async function reloadSourceCapture(
  tabId: number,
  captureId: string,
): Promise<SourceCaptureStarted> {
  const token = cacheControlNavigationToken(tabId);
  const epoch = navigationEpoch(tabId);
  let marker: CaptureReload | undefined;
  const check = () => {
    assertCacheControlNavigationToken(tabId, token);
    if (navigationEpoch(tabId) !== epoch || tabsNavigating.has(tabId) ||
        captureReloadTabs.get(tabId) !== marker) throw new StaleTabOperationError();
  };
  try {
    check();
    const initial = await requireCaptureSession(tabId, captureId);
    const tab = await chrome.tabs.get(tabId);
    check();
    if (tab.id !== tabId || !tab.url || tab.status !== 'complete' || tab.pendingUrl !== undefined)
      throw new StaleTabOperationError();
    const owner: CaptureReload = { captureId, url: tab.url, phase: 'preparing' };
    const session = await mutateCaptureSessions((registry) => {
      check();
      const current = registry.get(captureId);
      if (!current || !sameCaptureObservationOwner(current, initial))
        throw new StaleTabOperationError();
      if (current.state === 'resolved' || current.state === 'failed' || current.state === 'cancelled')
        throw new Error('当前捕获任务已经结束，请重新解析');
      marker = owner;
      captureReloadTabs.set(tabId, owner);
      clearCaptureAnalysisTimer(tabId, captureId);
      bumpCaptureObservationGeneration(tabId);
      return registry.transition(captureId, 'waiting_for_playback');
    });
    check();
    const capture = await publishCaptureSession(session);
    check();
    const latest = await chrome.tabs.get(tabId);
    check();
    const live = peekCaptureSessionOwnerForTab(tabId);
    if (latest.id !== tabId || latest.status !== 'complete' || latest.pendingUrl !== undefined ||
        latest.url !== owner.url || !live || live.state !== 'waiting_for_playback' ||
        !sameCaptureObservationOwner(live, session)) throw new StaleTabOperationError();
    scheduleCaptureTimeout(tabId, captureId);
    owner.phase = 'dispatch';
    await chrome.tabs.reload(tabId, { bypassCache: true });
    return { capture };
  } catch (error) {
    if (marker && captureReloadTabs.get(tabId) === marker) captureReloadTabs.delete(tabId);
    throw error;
  } finally {
    releaseCacheControlNavigationToken(tabId, token);
  }
}

async function cancelSourceCapture(tabId: number, captureId: string): Promise<void> {
  await requireCaptureSession(tabId, captureId);
  clearCaptureAnalysisTimer(tabId, captureId);
  clearCaptureTimeout(tabId, captureId);
  bumpCaptureObservationGeneration(tabId);
  captureReloadTabs.delete(tabId);
  await mutateCaptureSessions((registry) => {
    const current = registry.get(captureId);
    if (!current || current.binding.tabId !== tabId) return;
    if (
      current.state !== 'resolved' &&
      current.state !== 'failed' &&
      current.state !== 'cancelled'
    ) {
      registry.transition(captureId, 'cancelled');
    }
    registry.remove(captureId);
  });
  // Keep exact overload/retry ownership if the native cancellation write fails.
  // Durable removal retires the owner index first; neither a timeout nor an
  // uncommitted removal proves that the previous capture is gone.
  captureObservationRouting.retire(captureId);
  await clearCaptureView(tabId, captureId);
}

async function analyzeCaptureSession(
  tabId: Parameters<typeof analyzeCaptureSessionWorkflowBody>[0],
  captureId: Parameters<typeof analyzeCaptureSessionWorkflowBody>[1],
  allowSingleTrack: Parameters<typeof analyzeCaptureSessionWorkflowBody>[2],
  expectedGeneration?: Parameters<typeof analyzeCaptureSessionWorkflowBody>[3],
): ReturnType<typeof analyzeCaptureSessionWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    analyzeCaptureSessionWorkflowBody(tabId, captureId, allowSingleTrack, expectedGeneration),
  );
}

async function analyzeCaptureSessionWorkflowBody(
  tabId: number,
  captureId: string,
  allowSingleTrack: boolean,
  expectedGeneration?: number,
): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  const state = await getTabState(tabId);
  const context = {
    pageUrl: state?.pageUrl || tab?.url || '',
    pageTitle: state?.pageTitle || tab?.title || '当前页面',
  };
  const outcome = await mutateCaptureSessions((registry) => {
    let current = registry.get(captureId);
    if (!current || current.binding.tabId !== tabId) return { type: 'terminal' as const };
    if (
      current.state === 'resolved' ||
      current.state === 'failed' ||
      current.state === 'cancelled'
    ) {
      return { type: 'terminal' as const };
    }
    if (captureObservationAdmission.isOverloaded(current)) return { type: 'overloaded' as const };
    if (current.state !== 'capturing' && current.state !== 'analyzing') {
      return { type: 'pending' as const, session: current };
    }
    if (
      expectedGeneration != null &&
      captureObservationGenerations.get(tabId) !== expectedGeneration
    ) {
      return { type: 'stale' as const };
    }
    if (allowSingleTrack && Date.now() - current.updatedAt < CAPTURE_QUIET_WINDOW_MS) {
      return { type: 'stale' as const };
    }
    const bindingAssetId = current.binding.blobAssetId;
    const boundKind = state?.assets.find((asset) => asset.id === bindingAssetId)?.kind;
    const resolution = resolveCaptureSessionMedia(
      current,
      {
        ...context,
        ...(boundKind === 'video' || boundKind === 'audio' ? { expectedKind: boundKind } : {}),
      },
      allowSingleTrack,
    );
    if (resolution.assets.length === 0) {
      return { type: 'pending' as const, session: current };
    }
    if (current.state === 'capturing') current = registry.transition(captureId, 'analyzing');
    if (current.state !== 'analyzing') return { type: 'pending' as const, session: current };
    const resolved = registry.transition(captureId, 'resolved', {
      resolvedAssetIds: resolution.assets.map((asset) => asset.id),
    });
    return { type: 'resolved' as const, session: resolved, resolution };
  });

  if (outcome.type === 'terminal') {
    clearCaptureTimeout(tabId, captureId);
    return true;
  }
  if (outcome.type === 'stale' || outcome.type === 'overloaded') return false;
  if (outcome.type === 'pending') {
    await publishCaptureSession(outcome.session);
    return false;
  }

  clearCaptureAnalysisTimer(tabId, captureId);
  clearCaptureTimeout(tabId, captureId);
  await publishCaptureSession(outcome.session, outcome.resolution.assets);
  return true;
}

function scheduleCaptureAnalysis(tabId: number, captureId: string, generation: number): void {
  clearCaptureAnalysisTimer(tabId);
  const timer = backgroundWorkflowActivity.setTimeout(() => {
    const scheduled = captureAnalysisTimers.get(tabId);
    if (!scheduled || scheduled.timer !== timer || scheduled.captureId !== captureId) return;
    captureAnalysisTimers.delete(tabId);
    if (captureObservationGenerations.get(tabId) !== generation) return;
    void analyzeCaptureSession(tabId, captureId, true, generation).catch(() => undefined);
  }, CAPTURE_QUIET_WINDOW_MS);
  captureAnalysisTimers.set(tabId, { captureId, generation, timer });
}

function observationKind(
  observation: NetworkMediaObservation,
): NonNullable<BlobCaptureSession['observations'][number]['kind']> {
  const mime = observation.mime?.toLowerCase() ?? '';
  if (mime.includes('mpegurl') || mime.includes('dash+xml')) return 'manifest';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (/\.m4s(?:$|[?#])/iu.test(observation.url)) return 'segment';
  return 'request';
}

/** Synchronous admission precedes every capture store read and payload projection.
 * Epoch hydration has already restored the lightweight durable owner index.
 */
function boundedCaptureNetworkObservation(
  tabId: number,
  observation: NetworkMediaObservation,
  context: Readonly<NetworkRequestContext> | undefined,
): Promise<void> {
  const ownsRequest = () =>
    context != null &&
    Number.isInteger(context.mediaEpoch) &&
    context.mediaEpoch >= 0 &&
    currentMediaEpoch(tabId) === context.mediaEpoch &&
    context.frameId === observation.frameId &&
    (!context.documentId ||
      !observation.documentId ||
      context.documentId === observation.documentId);
  if (!ownsRequest()) return Promise.resolve();
  const owner = peekCaptureSessionOwnerForTab(tabId);
  if (
    !owner ||
    owner.binding.frameId !== observation.frameId ||
    owner.state === 'permission_required' ||
    owner.state === 'reload_required' ||
    owner.state === 'resolved' ||
    owner.state === 'failed' ||
    owner.state === 'cancelled'
  )
    return Promise.resolve();
  if (captureReloadTabs.has(tabId) && !tabsNavigating.has(tabId)) return Promise.resolve();
  const expectedEpoch = navigationEpoch(tabId);
  const observedDocumentId = currentNetworkDocumentId(
    tabId,
    observation.frameId,
    observation.documentId ?? context?.documentId,
  );
  const syntheticDocumentId = `tab-${tabId}:epoch-${expectedEpoch}:frame-${observation.frameId}`;
  const documentId =
    !tabsNavigating.has(tabId) && owner.documentId === syntheticDocumentId
      ? owner.documentId
      : observedDocumentId;
  // A new owner can become durable before its outer adoption promise resumes.
  // Register only this actual durable projection, not an uncommitted claim.
  captureObservationAdmission.register(owner);
  const inputBytes =
    captureObservationInputBytes(observation) +
    256 +
    2 * ((context?.documentId?.length ?? 0) + (context?.routeKey?.length ?? 0));
  return captureObservationRouting.run(
    owner,
    documentId,
    inputBytes,
    createCaptureObservationFence(
      tabId,
      observation.frameId,
      context!.mediaEpoch,
      expectedEpoch,
      observedDocumentId,
    ),
    () => captureNetworkObservation(tabId, observation, context, owner, documentId),
  );
}

async function captureNetworkObservation(
  tabId: number,
  observation: NetworkMediaObservation,
  context: Readonly<NetworkRequestContext> | undefined,
  admittedOwner?: BlobCaptureSessionOwner,
  admittedDocumentId?: string,
): Promise<void> {
  const ownsRequestGeneration = () =>
    context != null &&
    Number.isInteger(context.mediaEpoch) &&
    context.mediaEpoch >= 0 &&
    currentMediaEpoch(tabId) === context.mediaEpoch &&
    context.frameId === observation.frameId &&
    (!context.documentId ||
      !observation.documentId ||
      context.documentId === observation.documentId);
  // Unknown request-start ownership may still follow asset quarantine, but
  // must not be rebound to whichever source capture exists at response time.
  if (!ownsRequestGeneration()) return;
  const plausible =
    observation.trackProbePending === true ||
    observation.redirect != null ||
    resolveNetworkMediaCandidates([observation]).length > 0;
  if (!plausible) return;
  if (captureReloadTabs.has(tabId) && !tabsNavigating.has(tabId)) return;
  const expectedNavigationEpoch = navigationEpoch(tabId);

  const session = await readCaptureSessionOwnerForTab(tabId);
  if (!ownsRequestGeneration()) return;
  if (!session || session.state === 'reload_required' || session.state === 'permission_required') {
    return;
  }
  if (session.state === 'resolved' || session.state === 'failed' || session.state === 'cancelled') {
    return;
  }
  if (observation.frameId !== session.binding.frameId) return;
  const observedDocumentId = currentNetworkDocumentId(
    tabId,
    observation.frameId,
    observation.documentId ?? context?.documentId,
  );
  const currentSyntheticDocumentId = `tab-${tabId}:epoch-${navigationEpoch(tabId)}:frame-${observation.frameId}`;
  const documentId =
    admittedDocumentId ??
    (!tabsNavigating.has(tabId) && session.documentId === currentSyntheticDocumentId
      ? session.documentId
      : observedDocumentId);
  if (
    admittedOwner &&
    (session.id !== admittedOwner.id ||
      session.binding.tabId !== admittedOwner.binding.tabId ||
      session.binding.frameId !== admittedOwner.binding.frameId ||
      session.binding.blobAssetId !== admittedOwner.binding.blobAssetId ||
      session.binding.elementId !== admittedOwner.binding.elementId ||
      (session.documentId !== admittedOwner.documentId && session.documentId !== documentId))
  )
    return;

  let adoption: ReturnType<typeof captureObservationRouting.beginAdoption> | undefined;
  let adoptionTarget: BlobCaptureSessionOwner | undefined;
  let result: { sessionId: string; generation: number } | undefined;
  let acceptedOwner: BlobCaptureSessionOwner | undefined;
  let observationPersisted = false;
  try {
    result = await mutateCaptureSessions((registry) => {
      if (!ownsRequestGeneration() || navigationEpoch(tabId) !== expectedNavigationEpoch)
        return undefined;
      let current = registry.getOwner(session.id);
      if (
        !current ||
        current.binding.tabId !== tabId ||
        (admittedOwner &&
          (current.binding.frameId !== admittedOwner.binding.frameId ||
            current.binding.blobAssetId !== admittedOwner.binding.blobAssetId ||
            current.binding.elementId !== admittedOwner.binding.elementId ||
            (current.documentId !== admittedOwner.documentId &&
              current.documentId !== documentId) ||
            captureObservationAdmission.isOverloaded(admittedOwner) ||
            captureObservationAdmission.isOverloaded(current)))
      )
        return undefined;
      if (current.documentId !== documentId) {
        if (current.state !== 'waiting_for_playback' && !tabsNavigating.has(tabId))
          return undefined;
        if (admittedOwner) {
          adoptionTarget = { ...current, documentId };
          try {
            adoption = captureObservationRouting.beginAdoption(
              current,
              adoptionTarget,
              createCaptureObservationFence(
                tabId,
                observation.frameId,
                context!.mediaEpoch,
                expectedNavigationEpoch,
                observedDocumentId,
              ),
            );
          } catch (error) {
            if (!(error instanceof CaptureObservationOverloadError)) throw error;
            captureObservationAdmission.markOverloaded(current);
            return undefined;
          }
        }
        const adopted = registry.adoptDocument(current.id, documentId);
        if (!adopted.accepted) return undefined;
        current = registry.transition(current.id, 'capturing');
      } else if (current.state === 'waiting_for_playback') {
        current = registry.transition(current.id, 'capturing');
      }
      if (current.state !== 'capturing' && current.state !== 'analyzing') return undefined;

      const rangeKey = observation.range
        ? `${observation.range.start}-${observation.range.end}/${observation.range.total ?? '*'}`
        : '';
      const origin = normalizeBlobCaptureOrigin(observation.initiator ?? observation.url);
      const observationId = stableId(
        `${observation.requestId}:${observation.url}:${observation.status}:${rangeKey}:${observation.redirect?.toUrl ?? ''}`,
      );
      const previousObservedAt = registry.getObservationObservedAt(current.id, observationId);
      const recorded = registry.recordObservationMetadata(current.id, {
        id: observationId,
        tabId,
        frameId: observation.frameId,
        documentId,
        url: observation.url,
        // Keep admission time for document-bound validation, but preserve the
        // browser event separately so late probe results cannot refresh its identity.
        observedAt: previousObservedAt ?? Date.now(),
        networkObservedAt: observation.time,
        ...(observation.trackProbePending == null
          ? {}
          : { trackProbePending: observation.trackProbePending }),
        requestId: observation.requestId,
        ...(observation.method ? { method: observation.method.trim().toUpperCase() } : {}),
        ...(origin ? { origin } : {}),
        ...(observation.initiator ? { initiator: observation.initiator } : {}),
        ...(observation.mime ? { mime: observation.mime } : {}),
        ...(observation.sniffedKind ? { sniffedKind: observation.sniffedKind } : {}),
        kind: observationKind(observation),
        resourceType: observation.resourceType,
        status: observation.status,
        ...(observation.size == null ? {} : { size: observation.size }),
        ...(observation.range ? { range: observation.range } : {}),
        ...(observation.redirect ? { redirect: observation.redirect } : {}),
        ...(observation.requestHeaders
          ? { requestHeaders: { ...observation.requestHeaders } }
          : {}),
      });
      if (recorded.accepted) acceptedOwner = registry.getOwner(current.id);
      return recorded.accepted
        ? { sessionId: recorded.sessionId, generation: bumpCaptureObservationGeneration(tabId) }
        : undefined;
    });
    observationPersisted = true;
    if (adoption) {
      const durable = peekCaptureSessionOwnerForTab(tabId);
      if (
        !adoptionTarget ||
        !durable ||
        !sameCaptureObservationOwner(durable, adoptionTarget) ||
        !adoption.commit()
      )
        return;
    }
  } catch (error) {
    const durable = peekCaptureSessionOwnerForTab(tabId);
    if (
      !observationPersisted &&
      adoption &&
      adoptionTarget &&
      durable &&
      sameCaptureObservationOwner(durable, adoptionTarget)
    ) {
      // The body can be acknowledged before the admission lease release fails.
      // Transfer recorded losses without treating the acknowledged input as lost.
      adoption.commit();
    } else if (
      !observationPersisted &&
      acceptedOwner &&
      admittedOwner &&
      createCaptureObservationFence(
        tabId,
        observation.frameId,
        context!.mediaEpoch,
        expectedNavigationEpoch,
        observedDocumentId,
      )()
    ) {
      // An unacknowledged adoption still belongs to its last durable owner.
      // Never turn a proposed document into proof of native commitment, or
      // attribute an old/stale input to an unrelated durable replacement.
      const failureOwner =
        durable && sameCaptureObservationOwner(durable, acceptedOwner)
          ? durable
          : adoption && durable && sameCaptureObservationOwner(durable, admittedOwner)
            ? durable
            : undefined;
      if (failureOwner) {
        let cause: CaptureObservationFailureCause = 'persistence';
        try {
          if (isSessionWriteBusyError(error)) cause = 'overload';
        } catch {
          // An arbitrary native rejection can have a throwing conversion.
          // Cause classification must never replace its original identity.
        }
        captureObservationAdmission.markIncomplete(failureOwner, cause);
      }
    }
    // Preserve the actual rejected native/admission result. The lightweight
    // notification runs only after this registry mutation settled; do not
    // await a reentrant mutation or replay the lost observation.
    throw error;
  } finally {
    // No timeout, cancellation notification or observer failure releases this
    // ownership reservation before the actual store operation has settled.
    adoption?.abort();
  }
  if (!result) return;
  if (!ownsRequestGeneration() || navigationEpoch(tabId) !== expectedNavigationEpoch) return;
  if (admittedOwner) {
    const current = peekCaptureSessionOwnerForTab(tabId);
    if (!current || captureObservationAdmission.isOverloaded(current)) return;
  }
  if (await analyzeCaptureSession(tabId, result.sessionId, false)) return;
  if (!ownsRequestGeneration() || captureObservationGenerations.get(tabId) !== result.generation)
    return;
  scheduleCaptureAnalysis(tabId, result.sessionId, result.generation);
}

async function activateCaptureAfterNavigation(tabId: number, expectedCaptureId?: string): Promise<void> {
  const expectedEpoch = navigationEpoch(tabId);
  const session = await readCaptureSessionForTab(tabId);
  if (
    !session ||
    session.recoveryRequired ||
    session.state !== 'waiting_for_playback' ||
    captureReloadTabs.has(tabId) ||
    (expectedCaptureId !== undefined && session.id !== expectedCaptureId) ||
    navigationEpoch(tabId) !== expectedEpoch
  )
    return;
  const documentId = tabFrameDocuments.get(tabId)?.get(session.binding.frameId);
  if (!documentId) {
    await publishCaptureSession(session);
    return;
  }
  const ownsDocument = createCaptureObservationFence(
    tabId,
    session.binding.frameId,
    undefined,
    expectedEpoch,
    documentId,
  );
  captureObservationAdmission.register(session);
  let adoption: ReturnType<typeof captureObservationRouting.beginAdoption> | undefined;
  let target: BlobCaptureSessionOwner | undefined;
  let capturing: BlobCaptureSession | undefined;
  let adoptionCommitted = true;
  try {
    capturing = await mutateCaptureSessions((registry) => {
      const current = registry.getOwner(session.id);
      if (
        !current ||
        captureReloadTabs.has(tabId) ||
        !ownsDocument() ||
        !sameCaptureObservationOwner(current, session) ||
        captureObservationAdmission.isOverloaded(current)
      )
        return undefined;
      if (current.state !== 'waiting_for_playback') return registry.get(current.id);
      if (current.documentId !== documentId) {
        target = { ...current, documentId };
        try {
          adoption = captureObservationRouting.beginAdoption(current, target, ownsDocument);
        } catch (error) {
          if (!(error instanceof CaptureObservationOverloadError)) throw error;
          captureObservationAdmission.markOverloaded(current);
          return undefined;
        }
      }
      const adopted = registry.adoptDocument(current.id, documentId);
      if (!adopted.accepted) return undefined;
      return registry.transition(current.id, 'capturing');
    });
  } finally {
    if (adoption) {
      // Even a rejected operation can have acknowledged the exact new body.
      const durable = peekCaptureSessionOwnerForTab(tabId);
      adoptionCommitted = Boolean(
        target && durable && sameCaptureObservationOwner(target, durable) && adoption.commit(),
      );
      adoption.abort();
    }
  }
  if (adoptionCommitted && capturing) await publishCaptureSession(capturing);
}

async function downloadResolvedSource(
  tabId: number,
  captureId: string,
): Promise<ResolvedSourceDownload> {
  const session = await requireCaptureSession(tabId, captureId);
  if (session.state !== 'resolved') throw new Error('真实媒体源尚未解析完成');
  const state = await getTabState(tabId);
  if (!state) throw new Error('媒体列表已失效，请重新解析');
  const resolvedAssets = session.resolvedAssetIds
    .map((id) => state.assets.find((asset) => asset.id === id))
    .filter((asset): asset is MediaAsset => Boolean(asset));
  const video = resolvedAssets.find((asset) => asset.kind === 'video');
  const audio = resolvedAssets.find((asset) => asset.kind === 'audio');
  if (video && audio) {
    if (!matchesCurrentBilibiliPart(video, state) || !matchesCurrentBilibiliPart(audio, state))
      throw new Error('所选媒体已变化，请刷新列表后重试');
    const job = await createMergeJob(
      state,
      video,
      audio,
      undefined,
      exactMergeTracksForAssets(state, video, audio),
    );
    return { mode: 'merge', jobId: job.jobId };
  }
  const direct = resolvedAssets[0];
  if (!direct) throw new Error('解析结果已过期，请重新解析');
  if (!matchesCurrentBilibiliPart(direct, state))
    throw new Error('所选媒体已变化，请刷新列表后重试');
  const admission = state.providerIdentity?.startsWith('bilibili:') || direct.representation?.provider === 'bilibili'
    ? captureDirectDownloadAdmission(tabId, state)
    : undefined;
  const records = admission
    ? await startAssetDownloads(tabId, state, [direct], admission)
    : await startBatchDownloads([direct], state.pageTitle, await getSettings());
  // The admitted path already handled cache fallback and activity publication.
  const cacheStartedAssetIds = admission ? new Set<string>() : await armMseCacheFallbacks(tabId, records);
  if (!admission) await broadcast({ type: 'DOWNLOADS_UPDATED', downloads: await getDownloadHistory() });
  const interrupted = records.find((record) => record.state === 'interrupted');
  if (interrupted) {
    if (cacheStartedAssetIds.has(interrupted.assetId)) {
      throw new Error(
        `常规下载失败，已切换到网页缓存捕获；回到视频页从头播放${interrupted.error ? `（${interrupted.error}）` : ''}`,
      );
    }
    if (direct.frameId !== 0) {
      throw new Error(
        `常规下载失败；媒体位于嵌套播放器，请在视频原始页面打开后使用缓存下载${interrupted.error ? `（${interrupted.error}）` : ''}`,
      );
    }
    throw new Error(`常规下载失败${interrupted.error ? `（${interrupted.error}）` : ''}`);
  }
  return {
    mode: 'download',
    downloadCount: records.filter((record) => record.state !== 'interrupted').length,
  };
}

async function reconcileCaptureForTab(
  tabId: number,
  readTab: () => Promise<Awaited<ReturnType<typeof getTabStateWithCatalogOwner>> | undefined> =
    async () => ({ state: await getTabState(tabId) }),
  readInitial = readTab,
): Promise<TabMediaState | undefined> {
  const initial = await readInitial();
  if (!initial) return undefined;
  const latestState = async () => (await readTab())?.state;
  let state = initial.state;
  let session = await readCaptureSessionForTab(tabId);
  if (!session) {
    if (state?.sourceCapture) {
      await clearCaptureView(tabId, state.sourceCapture);
      state = await latestState();
    }
    return pruneQuietNetworkAssetsForRead(state);
  }
  if (session.recoveryRequired) {
    const expected = state ? sourceCaptureView(session, state) : undefined;
    if (!expected || !sameSessionSnapshot(state?.sourceCapture, expected))
      await publishCaptureSession(session);
    return pruneQuietNetworkAssetsForRead(await latestState());
  }
  // A failed native terminal write is not an acknowledged overload notice.
  // Explicit UI reconciliation retries only that exact bounded owner notice,
  // never a rejected observation or an ordinary download/file write.
  if (captureObservationAdmission.isOverloaded(session)) {
    await captureObservationAdmission.retryFailure(session);
    session = await readCaptureSessionForTab(tabId);
    if (!session) return pruneQuietNetworkAssetsForRead(await latestState());
  }
  if (
    session.state !== 'resolved' &&
    session.state !== 'failed' &&
    session.state !== 'cancelled' &&
    Date.now() - session.createdAt >= CAPTURE_TIMEOUT_MS
  ) {
    await failCaptureOnTimeout(tabId, session.id);
    session = await readCaptureSessionForTab(tabId);
    if (!session) return pruneQuietNetworkAssetsForRead(await latestState());
  }
  if (
    session.state === 'capturing' &&
    session.observations.length > 0 &&
    Date.now() - session.updatedAt >= CAPTURE_QUIET_WINDOW_MS
  ) {
    await analyzeCaptureSession(tabId, session.id, true);
    return pruneQuietNetworkAssetsForRead(await latestState());
  }
  const expectedCapture = state ? sourceCaptureView(session, state) : undefined;
  const currentCapture = state?.sourceCapture;
  if (
    !currentCapture ||
    !expectedCapture ||
    currentCapture.id !== expectedCapture.id ||
    currentCapture.status !== expectedCapture.status ||
    currentCapture.updatedAt !== expectedCapture.updatedAt ||
    currentCapture.observationCount !== expectedCapture.observationCount ||
    currentCapture.candidateCount !== expectedCapture.candidateCount ||
    currentCapture.directAssetId !== expectedCapture.directAssetId ||
    currentCapture.videoAssetId !== expectedCapture.videoAssetId ||
    currentCapture.audioAssetId !== expectedCapture.audioAssetId ||
    currentCapture.message !== expectedCapture.message ||
    currentCapture.error !== expectedCapture.error
  ) {
    await publishCaptureSession(session);
    state = await latestState();
  }
  return pruneQuietNetworkAssetsForRead(state);
}

async function pruneQuietNetworkAssetsForRead(
  state: TabMediaState | undefined,
): Promise<TabMediaState | undefined> {
  if (!state) return undefined;
  // A read without any deletion obligation must remain a non-mutating fast
  // path, including returning an in-progress scan snapshot. Only cleanup needs
  // the tab transaction; queuing every read would wait for unrelated scans.
  const now = Date.now();
  const protectedAssetIds = captureProtectedAssetIds(state.sourceCapture);
  if (
    !state.assets.some(
      (asset) =>
        isExpiredNetworkAsset(asset, now) &&
        asset.detectedBy.every((source) => source === 'network') &&
        !protectedAssetIds.has(asset.id),
    )
  )
    return state;
  const tabId = state.tabId;
  const expectedEpoch = navigationEpoch(tabId);
  const ownsNavigation = () =>
    !tabsNavigating.has(tabId) && navigationEpoch(tabId) === expectedEpoch;
  let publication: Promise<unknown> | undefined;
  const committed = await serializeTabStateMutation(tabId, async () => {
    // The caller's read may predate another scan/capture/route mutation. Never
    // write that snapshot back; filter the latest value under its tab queue.
    const current = await getTabState(tabId);
    if (!current || !ownsNavigation()) return current;
    const protectedAssetIds = captureProtectedAssetIds(current.sourceCapture);
    const now = Date.now();
    // A read has no authoritative frame snapshot: preserve mixed-source and
    // capture-protected entries, even when their network evidence has expired.
    const assets = current.assets.filter(
      (asset) =>
        !isExpiredNetworkAsset(asset, now) ||
        asset.detectedBy.some((source) => source !== 'network') ||
        protectedAssetIds.has(asset.id),
    );
    if (assets.length === current.assets.length) return current;
    const saved = await setOwnedTabState({ ...current, assets }, () => {
      if (!ownsNavigation()) throw new StaleTabOperationError();
    });
    // Publish only the actual reclaim-adjusted commit. Start dispatch while
    // owned, but do not hold the tab queue waiting for external acknowledgements.
    if (ownsNavigation()) {
      publication = Promise.all([
        updateBadge(tabId, saved),
        broadcast({ type: 'TAB_STATE_UPDATED', state: saved }),
      ]);
    }
    return saved;
  });
  await publication;
  return ownsNavigation() ? committed : getTabState(tabId);
}

async function synchronizeStateForRead(tab: chrome.tabs.Tab): Promise<TabMediaState | undefined> {
  if (!tab.id) return undefined;
  const tabId = tab.id;
  const restoreEpoch = navigationEpoch(tabId);
  const navigationGate = tabNavigationGates.get(tabId);
  // A hydrated request-start epoch must never outrun cold capture ownership.
  // Restore once without retaining any incoming network request payload.
  await initializeCaptureSessionOwners();
  if (navigationEpoch(tabId) !== restoreEpoch || tabNavigationGates.get(tabId) !== navigationGate)
    return undefined;
  const pageUrl = tab.url ?? '';
  await consumePendingAgentPageChange(tabId).catch(() => false);
  if (tabNavigationGates.get(tabId) !== navigationGate) return undefined;
  if (tabsNavigating.has(tabId)) {
    if (!pageUrl || tab.status !== 'complete' || tab.pendingUrl !== undefined) return undefined;
    const epoch = navigationEpoch(tabId);
    const route = tabRouteGenerations.get(tabId);
    const fresh = await chrome.tabs.get(tabId).catch(() => undefined);
    if (fresh?.id !== tabId || fresh.url !== pageUrl || fresh.status !== 'complete' ||
        fresh.pendingUrl !== undefined || navigationEpoch(tabId) !== epoch ||
        tabNavigationGates.get(tabId) !== navigationGate || tabRouteGenerations.get(tabId) !== route)
      return undefined;
    clearTabNavigationGate(tabId);
  }
  const readEpoch = navigationEpoch(tabId);
  const readDocument = tabFrameDocuments.get(tabId)?.get(0);
  const gateCurrent = () => tabNavigationGates.get(tabId) === navigationGate && !tabsNavigating.has(tabId);
  const ownsRead = () => gateCurrent() && navigationEpoch(tabId) === readEpoch &&
    tabFrameDocuments.get(tabId)?.get(0) === readDocument &&
    (!readDocument || !retiredTabDocuments.get(tabId)?.has(readDocument));
  const readForDocument = async (previous?: Awaited<ReturnType<typeof getTabStateWithCatalogOwner>>) => {
    const observed = previous
      ? await getTabStateWithCatalogOwner(tabId, previous)
      : await getTabStateWithCatalogOwner(tabId);
    if (!gateCurrent()) return;
    if (observed.owner && (!ownsRead() || observed.owner.documentId !== readDocument)) return;
    return observed;
  };
  if (tab.pendingUrl !== undefined || !ownsRead()) return undefined;
  const initial = await readForDocument();
  if (!initial || !ownsRead() || tab.pendingUrl !== undefined) return undefined;
  const current = initial.state;
  const reconcile = async (previous?: typeof initial) => {
    const state = await reconcileCaptureForTab(tabId, readForDocument,
      previous && (() => readForDocument(previous)));
    return !gateCurrent() || (initial.owner && !ownsRead()) ? undefined : state;
  };
  if (current?.pageUrl === pageUrl) {
    ensureRouteGeneration(tabId, pageUrl, readDocument);
    if (initial.owner && current.mediaEpoch != null && currentMediaEpoch(tabId) === UNKNOWN_MEDIA_EPOCH &&
        ownsRead() && !tabsNavigating.has(tabId))
      tabMediaEpochs.set(tabId, current.mediaEpoch);
    return reconcile(initial.owner ? initial : undefined);
  }
  if (!canInject(pageUrl)) return current;

  const routeKey = current && siteMediaRouteKey(pageUrl);
  if (current && siteMediaRouteKey(current.pageUrl) === routeKey) {
    const epoch = navigationEpoch(tabId);
    const mediaEpoch = currentMediaEpoch(tabId);
    const documentId = tabFrameDocuments.get(tabId)?.get(0);
    const previousRoute = tabRouteGenerations.get(tabId);
    const ownsDocument = () =>
      gateCurrent() && navigationEpoch(tabId) === epoch &&
      currentMediaEpoch(tabId) === mediaEpoch &&
      tabFrameDocuments.get(tabId)?.get(0) === documentId &&
      (!documentId || !retiredTabDocuments.get(tabId)?.has(documentId));
    const ownsRebase = () => ownsDocument() && tabRouteGenerations.get(tabId) === previousRoute;
    const rebased = await serializeTabStateMutation(tabId, async () => {
      if (
        !ownsRebase() ||
        (previousRoute &&
          (previousRoute.epoch !== epoch ||
            previousRoute.routeKey !== routeKey ||
            (previousRoute.documentId && previousRoute.documentId !== documentId)))
      )
        return;
      const latestRead = await readForDocument();
      const latest = latestRead?.state;
      if (!latest || latest.pageUrl === pageUrl || siteMediaRouteKey(latest.pageUrl) !== routeKey)
        return;
      const native = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!ownsRebase() || native?.id !== tabId || native.url !== pageUrl || native.pendingUrl !== undefined) return;

      const next = rebaseSameMediaRouteState(
        latest,
        pageUrl,
        native.title || latest.pageTitle || '当前页面',
      );
      const assertOwner = () => {
        if (!ownsRebase()) throw new StaleTabOperationError();
      };
      const saved = latestRead?.owner
        ? await setOwnedCatalogTabState(next, { ...latestRead.owner, pageUrl }, assertOwner)
        : await setOwnedTabState(next, assertOwner);
      if (!ownsRebase()) return;
      // Chrome may change the URL before its onUpdated event reaches the Worker.
      const after = await chrome.tabs.get(tabId).catch(() => undefined);
      if (!ownsRebase() || after?.id !== tabId || after.url !== pageUrl || after.pendingUrl !== undefined) return;
      ensureRouteGeneration(tabId, latest.pageUrl, documentId);
      beginRouteGeneration(tabId, pageUrl, 'read', { ...(documentId ? { documentId } : {}) });
      return { state: saved, route: tabRouteGenerations.get(tabId) };
    }).catch((error: unknown) => {
      if (error instanceof StaleTabOperationError) return undefined;
      throw error;
    });
    const canPublish = () => ownsDocument() && tabRouteGenerations.get(tabId) === rebased?.route;
    if (rebased && canPublish()) {
      await rememberMainWorldAssets(
        tabId,
        rebased.state,
        rebased.state.assets.filter((asset) => asset.detectedBy.includes('manifest')),
        documentId,
      );
      if (canPublish()) await updateBadge(tabId, rebased.state);
      if (canPublish()) await broadcast({ type: 'TAB_STATE_UPDATED', state: rebased.state });
      if (canPublish()) scheduleMediaDockSnapshot(tabId);
    }
    return reconcile();
  }

  if (current) {
    ensureRouteGeneration(tabId, current.pageUrl, tabFrameDocuments.get(tabId)?.get(0));
  }
  const documentId = tabFrameDocuments.get(tabId)?.get(0);
  const routeClaim = beginRouteGeneration(tabId, pageUrl, 'read', {
    ...(documentId ? { documentId } : {}),
  });
  const routeEpoch = routeClaim.epoch;

  if (routeClaim.advanced) {
    clearCaptureAnalysisTimer(tabId);
    clearCaptureTimeout(tabId);
    bumpCaptureObservationGeneration(tabId);
    retireCaptureObservationForTab(tabId);
    await removeCaptureSessionsForTab(tabId).catch(() => undefined);
    await clearMseDownloadFallbacksForTab(tabId).catch(() => undefined);
  }
  if (routeEpoch !== navigationEpoch(tabId)) return getTabState(tabId);
  const transitioning = await serializeTabStateMutation(tabId, async () => {
    if (routeEpoch !== navigationEpoch(tabId)) return undefined;
    const latestTab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!latestTab?.url || latestTab.url !== pageUrl) return undefined;
    const latest = await getTabState(tabId);
    const next = createRouteTransitionState(
      tabId,
      pageUrl,
      latestTab.title || tab.title || '当前页面',
      latest,
    );
    await setTabState(next);
    return next;
  });
  if (!transitioning || routeEpoch !== navigationEpoch(tabId)) return getTabState(tabId);
  await updateBadge(tabId, transitioning);
  await broadcast({ type: 'TAB_STATE_UPDATED', state: transitioning });

  // GET_TAB_STATE may be the first event seen after the MV3 worker wakes on an
  // already-completed SPA route. Never return the previous video's data and do
  // not require the popup user to press a retry button.
  if (!tabsNavigating.has(tabId)) {
    void scanTab(tabId).catch(() => undefined);
  }
  return transitioning;
}

async function extractValidatedMainWorldManifest(
  tabId: number,
  pageUrl: string,
  pageTitle: string,
  retainCompleteBilibiliRead = false,
): Promise<
  | (DocumentBoundMainWorldManifest & {
      certificate?: AgentMainCertificateObservation['main'];
      exactEmpty?: true;
      completeAssetCoverage?: true;
    })
  | undefined
> {
  // YouTube now uses its own bounded inspector, not the legacy URL-to-download path.
  if (isYouTubePage(pageUrl)) return undefined;
  if (retainCompleteBilibiliRead && isBilibiliVideoPage(pageUrl)) {
    try {
      const results = await chrome.scripting.executeScript<[], unknown>({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        files: ['bilibili-main-consumed-proof.js'],
      });
      const documentId = results[0]?.documentId;
      if (documentId) {
        const pair = readBilibiliMainEvidenceForScan(results, documentId, pageUrl);
        const manifest =
          pair && validateMainWorldMediaManifest(pair.manifest, { pageUrl, pageTitle, frameId: 0 });
        const raw = pair?.manifest;
        const candidateCount =
          raw && typeof raw === 'object' && 'candidates' in raw && Array.isArray(raw.candidates)
            ? raw.candidates.length
            : 0;
        if (pair && manifest?.provider === 'bilibili')
          return {
            documentId,
            manifest,
            certificate: pair.certificate,
            ...(pair.exactEmpty && manifest.assets.length === 0 && { exactEmpty: true as const }),
            ...(manifest.assets.length > 0 &&
              manifest.assets.length === candidateCount && {
                completeAssetCoverage: true as const,
              }),
          };
      }
    } catch {
      // Incomplete evidence falls back to the original ordinary extraction.
    }
  }
  try {
    const results = await chrome.scripting.executeScript<[], MainWorldMediaManifestSnapshot>({
      target: { tabId, frameIds: [0] },
      world: 'MAIN',
      func: extractMainWorldMediaManifest,
    });
    const topResult = results.find((result) => result.frameId === 0);
    if (!topResult?.documentId) return undefined;
    const validated = validateMainWorldMediaManifest(topResult.result, {
      pageUrl,
      pageTitle,
      frameId: 0,
    });
    return validated ? { manifest: validated, documentId: topResult.documentId } : undefined;
  } catch {
    // MAIN-world APIs are optional and can disappear during SPA navigation.
    // The isolated Agent and network observer remain authoritative fallbacks.
    return undefined;
  }
}

const youtubeContextObservations = new YouTubeContextObservationPool();

async function readYouTubeInspection(
  tabId: number,
  pageUrl: string,
): Promise<{ view: YouTubeInspection; documentId?: string } | undefined> {
  const inspectionEpoch = navigationEpoch(tabId);
  if (!isYouTubePage(pageUrl)) return undefined;
  if ((await getSettings()).youtubeEnabled === false)
    return {
      view: {
        version: 1,
        pageType: 'other',
        status: 'disabled',
        transports: [],
        candidates: [],
        completeDownloadVerified: false,
      },
    };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const results = await Promise.race([
      chrome.scripting.executeScript<[], YouTubeInspection>({
        target: { tabId, frameIds: [0] },
        world: 'MAIN',
        func: extractYouTubeInspection,
      }),
      new Promise<never>((_, reject) => {
        timer = backgroundWorkflowActivity.setTimeout(
          () => reject(new Error('YouTube inspection timed out')),
          3000,
        );
      }),
    ]);
    const result = results.find((item) => item.frameId === 0);
    const view = validateYouTubeInspection(result?.result, pageUrl);
    if (
      view?.videoId &&
      result?.documentId &&
      (await chrome.permissions.contains(YOUTUBE_SOURCE_PERMISSIONS)) &&
      navigationEpoch(tabId) === inspectionEpoch
    ) {
      try {
        youtubeContextObservations.warm({ tabId, documentId: result.documentId, pageUrl });
      } catch {
        // Optional early observation must not break metadata inspection.
      }
    }
    return view && result?.documentId ? { view, documentId: result.documentId } : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer) backgroundWorkflowActivity.clearTimeout(timer);
  }
}

async function assertYouTubeTaskPage(owner: YouTubeTaskOwner): Promise<void> {
  if (
    currentMediaEpoch(owner.tabId) !== owner.mediaEpoch ||
    !(await isTabRouteCommitCurrent(
      owner.tabId,
      owner.navigationEpoch,
      owner.pageUrl,
      owner.documentId,
    )) ||
    (await getSettings()).youtubeEnabled === false
  )
    throw new Error('PAGE_IDENTITY_CHANGED');
}

// Independent YouTube task channel. Existing Bilibili actions and eager reads are untouched.
const youtubeSelectionPreferences = new YouTubeSelectionPreferences({
  read: async () =>
    (await budgetedSessionStorage.get('youtubeSelectionDraftsV1')).youtubeSelectionDraftsV1,
  write: async (value) => {
    await saveOwnedYouTubeSelectionDrafts(value);
  },
});
const youtubeTaskJournal = new YouTubeTaskJournal({
  read: async () => (await chrome.storage.local.get('youtubeTaskJournalV1')).youtubeTaskJournalV1,
  write: async (value) => {
    await chrome.storage.local.set({ youtubeTaskJournalV1: value });
  },
});
const youtubeDirectoryGrants = new YouTubeDirectoryGrants();
const youtubeDirectoryPickers = new YouTubeDirectoryPickers({
  grants: youtubeDirectoryGrants,
  assertCurrent: assertYouTubeTaskPage,
  open: async (nonce) => {
    const popup = await chrome.windows.create({
      url: `${chrome.runtime.getURL('youtube-directory-picker.html')}?nonce=${encodeURIComponent(nonce)}`,
      type: 'popup',
      width: 540,
      height: 400,
    });
    const tabId = popup?.tabs?.[0]?.id;
    if (popup?.id === undefined || tabId === undefined) {
      if (popup?.id !== undefined) await chrome.windows.remove(popup.id).catch(() => undefined);
      throw new Error('DIRECTORY_PICKER_OPEN_FAILED');
    }
    return { tabId, windowId: popup.id };
  },
  close: async (windowId) => {
    await chrome.windows.remove(windowId);
  },
});
const youtubeBackgroundTasks = new YouTubeBackgroundTasks({
  trackDetachedTask: (operation) => backgroundWorkflowActivity.run(operation),
  authorizeDirectory: async (request, signal) => {
    if (request.saveLocation !== 'custom' || !request.directoryTarget)
      throw new Error('DIRECTORY_TARGET_UNAVAILABLE');
    const { assertYouTubeDirectoryAccess } = await import('../modules/youtube/directory-output');
    await assertYouTubeDirectoryAccess(request.directoryTarget, {
      signal,
      assertCurrent: () => assertYouTubeTaskPage(request.owner),
    });
  },
  checkpoint: async (record) => {
    await youtubeTaskJournal.access(record);
  },
  extensionOrigin: chrome.runtime.getURL('').replace(/\/$/u, ''),
  alternatives: async (request, signal) => {
    await assertYouTubeTaskPage(request.owner);
    signal.throwIfAborted();
    const inspection = await readYouTubeInspection(request.owner.tabId, request.owner.pageUrl);
    await assertYouTubeTaskPage(request.owner);
    if (!inspection || inspection.documentId !== request.owner.documentId)
      throw new Error('PAGE_IDENTITY_CHANGED');
    const selected = createYouTubeSelectionPlan(inspection.view, request.selection);
    if (!selected.ok || !request.selection.preference) return [];
    const anchor = selected.plan;
    return automaticYouTubePlans(
      inspection.view,
      resolutionKey(anchor.video),
      request.selection.preference,
    ).filter(
      (p) =>
        p.video.dynamicRange === anchor.video.dynamicRange &&
        p.audio?.language === anchor.audio?.language &&
        p.audio?.audioTrackId === anchor.audio?.audioTrackId &&
        p.audio?.audioTrackName === anchor.audio?.audioTrackName,
    );
  },
  plan: async (request, signal) => {
    await assertYouTubeTaskPage(request.owner);
    signal.throwIfAborted();
    const inspection = await readYouTubeInspection(request.owner.tabId, request.owner.pageUrl);
    signal.throwIfAborted();
    await assertYouTubeTaskPage(request.owner);
    if (!inspection || inspection.documentId !== request.owner.documentId)
      throw new Error('PAGE_IDENTITY_CHANGED');
    const result = createYouTubeSelectionPlan(inspection.view, request.selection);
    if (!result.ok) throw new Error('SELECTION_INVALID');
    // Source access is an explicit permission; never request all sites implicitly.
    if (!(await chrome.permissions.contains(YOUTUBE_SOURCE_PERMISSIONS)))
      throw new Error('SOURCE_PERMISSION_REQUIRED');
    return result.plan;
  },
  session: async (plan, owner, signal) => {
    // The resolver can stop waiting on cancellation before Chrome settles.
    const assertCurrent = () => backgroundWorkflowActivity.task(() => assertYouTubeTaskPage(owner));
    if (plan.video.composition === 'muxed')
      return resolveYouTubeDirectSession(plan, owner, {
        signal,
        assertCurrent,
        execute: (injection) =>
          backgroundWorkflowActivity.task(() => chrome.scripting.executeScript(injection)),
      });
    signal.throwIfAborted();
    const observation =
      youtubeContextObservations.take(owner) ?? observeYouTubeSetupRequests(owner);
    signal.addEventListener('abort', observation.close, { once: true });
    try {
      const session = await resolveYouTubePageSession(plan, owner, {
        signal,
        assertCurrent,
        execute: (injection) =>
          backgroundWorkflowActivity.task(() => chrome.scripting.executeScript(injection)),
      });
      return await waitForYouTubeRequestContext(session, owner, {
        signal,
        assertCurrent,
        listen: observation.listen,
      });
    } finally {
      signal.removeEventListener('abort', observation.close);
      observation.close();
    }
  },
  command: async (command) => {
    if (command.type === 'START') await ensureMergeOffscreenDocument();
    else if (!(await mergeOffscreenDocumentExists()))
      throw new Error('EXECUTION_STATUS_UNAVAILABLE');
    const response = (await chrome.runtime.sendMessage({
      channel: 'foxfetch-youtube-execution-v1',
      target: 'offscreen',
      ...command,
    })) as { ok?: boolean; status?: YouTubeExecutionStatus | null } | undefined;
    if (!response?.ok) throw new Error('EXECUTION_COMMAND_FAILED');
    return response.status ?? null;
  },
  download: (options) => chrome.downloads.download(options),
  search: async (id) => (await chrome.downloads.search({ id }))[0],
  findDownloads: async (url) =>
    (await chrome.downloads.search({ url, limit: 10 })).map((item) => ({
      id: item.id,
      url: item.url,
      ...(item.byExtensionId ? { byExtensionId: item.byExtensionId } : {}),
    })),
  cancelDownload: (id) => chrome.downloads.cancel(id),
});

let youtubeTasksRestored: Promise<void> | undefined;
async function ensureYouTubeTasksRestored(): Promise<void> {
  if (!youtubeTasksRestored) {
    const restoring = backgroundWorkflowActivity.run(() =>
      youtubeTaskJournal
        .access()
        .catch((error: unknown) => {
          // No ownership has been applied yet. Let a later explicit request retry
          // the read; do not retry automatically or reset after restore/refresh.
          if (youtubeTasksRestored === restoring) youtubeTasksRestored = undefined;
          throw error;
        })
        .then((records) => {
          youtubeBackgroundTasks.restore(records);
        }),
    );
    youtubeTasksRestored = restoring;
  }
  await youtubeTasksRestored;
  await youtubeBackgroundTasks.refreshRecovered();
}

const youtubePermissionContinuation = new YouTubePermissionContinuation({
  storage: {
    get: (keys) => budgetedSessionStorage.get(keys ?? null),
    set: (items) => budgetedSessionStorage.set(items),
    remove: (keys) => budgetedSessionStorage.remove(keys),
  },
  assertCurrent: assertYouTubeTaskPage,
  hasAccess: () => chrome.permissions.contains(YOUTUBE_SOURCE_PERMISSIONS),
  start: async (request) => {
    await ensureYouTubeTasksRestored();
    return youtubeBackgroundTasks.start(request);
  },
});
const youtubeDockPermissionCapabilities = new YouTubeDockPermissionCapabilities();

function mergeMainWorldAssetsIntoSnapshots(
  snapshots: Array<AgentSnapshot & { frameId: number; documentId?: string }>,
  mainWorldAssets: readonly MediaAsset[],
): Array<AgentSnapshot & { frameId: number; documentId?: string }> {
  if (mainWorldAssets.length === 0) return snapshots;
  return snapshots.map((snapshot) => {
    if (snapshot.frameId !== 0) return snapshot;
    return {
      ...snapshot,
      assets: mergeValidatedMainWorldAssets(snapshot.assets, mainWorldAssets),
    };
  });
}

const tabScanFlights = new Map<number, GenerationAwareTaskQueue<TabMediaState>>();
// Keep only the ordering stamp after settlement, never the completed scan body.
const tabScanAdmissions = new WeakMap<
  GenerationAwareTaskQueue<TabMediaState>,
  { issuedThrough: bigint; manualThrough: bigint }
>();
type PendingTabScan = {
  id: string;
  scanId: number;
  pageUrl: string;
  navigationEpoch: number;
  mediaEpoch?: number | undefined;
  documentId?: string | undefined;
};
const tabScanPendingWrites = new WeakMap<GenerationAwareTaskQueue<TabMediaState>, PendingTabScan>();
// Coverage belongs to the exact successful return value, never a cached or
// reloaded state. The queue keeps the current admission alive independently.
const completedTopScanCoverage = new WeakMap<TabMediaState, {
  documentId: string;
  mediaEpoch: number;
  navigationEpoch: number;
  scanId: number;
  discoveryStartedThrough: bigint;
  route: RouteGenerationMarker;
  admission: WeakRef<object>;
  pendingScan?: { id: string; mediaEpoch: number | undefined };
  historyManifest?: HistoryManifestScanCommit;
}>();

function observeActiveReadyDiscovery(tabId: number, pageUrl: string, documentId: string) {
  if (!isBilibiliVideoPage(pageUrl) || tabsNavigating.has(tabId) ||
      tabFrameDocuments.get(tabId)?.get(0) !== documentId || retiredTabDocuments.get(tabId)?.has(documentId))
    return;
  const epoch = navigationEpoch(tabId);
  const mediaEpoch = currentMediaEpoch(tabId);
  const route = tabRouteGenerations.get(tabId);
  const queue = tabScanFlights.get(tabId);
  if (mediaEpoch === UNKNOWN_MEDIA_EPOCH || route?.epoch !== epoch || route.pageUrl !== pageUrl ||
      route.documentId !== documentId || !queue) return;
  const admission = tabScanAdmissions.get(queue);
  const active = queue.activeFlight(tabScanGeneration(epoch, mediaEpoch, documentId));
  if (!admission || !active) return;
  let completed: WeakRef<TabMediaState> | undefined;
  // A cleared queue does not settle its operation. Observe its successful
  // return without ever making READY wait for a detached scan.
  void active.then((state) => { completed = new WeakRef(state); }, () => undefined);
  return (before: RouteGenerationMarker | undefined, registered: RouteGenerationMarker | undefined) => {
    const state = completed?.deref();
    const coverage = state && completedTopScanCoverage.get(state);
    if (state?.status === 'ready' && state.tabId === tabId && state.pageUrl === pageUrl &&
        state.mediaEpoch === mediaEpoch && coverage?.route === before &&
        coverage?.documentId === documentId && coverage.navigationEpoch === epoch &&
        coverage.mediaEpoch === mediaEpoch && coverage.admission.deref() === admission &&
        tabScanFlights.get(tabId) === queue && tabScanAdmissions.get(queue) === admission &&
        !queue.hasActiveFlight() && tabScanIds.get(tabId) === coverage.scanId &&
        tabRouteGenerations.get(tabId) === registered &&
        (before === registered || sameSessionSnapshot(before, registered)) &&
        navigationEpoch(tabId) === epoch && currentMediaEpoch(tabId) === mediaEpoch &&
        tabFrameDocuments.get(tabId)?.get(0) === documentId && !retiredTabDocuments.get(tabId)?.has(documentId) &&
        !tabsNavigating.has(tabId)) return state;
  };
}

let tabScanRequestOrder = 0n;
const tabScanPreparations = new WeakMap<
  GenerationAwareTaskQueue<TabMediaState>,
  { generation: string; pageUrl: string | undefined; attempt: TabScanAttempt }
>();
const tabScanIds = new Map<number, number>();
interface PairedStateWake {
  timer: ReturnType<typeof setTimeout>;
  fired?: boolean;
  promisedRetry?: () => boolean;
  promisedGeneration?: number;
  receiptCurrent?: () => boolean;
  ordinaryScan?: { id: number; documentId: string; current: () => boolean };
}
const scanPairingRecoveryTimers = new Map<number, PairedStateWake>();

function schedulePairedStateWake(
  tabId: number,
  documentId: string,
  deadline: number,
  request: Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' | 'AGENT_RETRY_PAIRED_STATE' }>,
  current: () => boolean,
  prepare?: (tab: chrome.tabs.Tab, ownsWake: () => boolean) => Promise<Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' }>['scanCommit']>,
  promiseRetry = false,
  receiptOnly = false,
  promisedGeneration?: number,
  scanId?: number,
): boolean {
  const delay = Math.max(0, deadline - Date.now() + 1);
  if (!Number.isFinite(delay) || delay > 751) return false;
  const previous = scanPairingRecoveryTimers.get(tabId);
  // A scan's own wake requires its exact scan ID until delivery. A newer
  // scan permanently retires that ID within this tab lifetime. A transient
  // route mismatch or an untagged ordinary wake is not sufficient.
  const replacesRetiredScan = () => {
    const old = previous?.ordinaryScan;
    return !!old && old.documentId === documentId && scanId !== undefined &&
      Number.isSafeInteger(old.id) && old.id > 0 && Number.isSafeInteger(scanId) &&
      scanId > old.id && !old.current() && tabScanIds.get(tabId) === scanId;
  };
  // A temporary navigation mismatch is not proof of retirement. Only a
  // strictly newer, never-reused source ticket can supersede a promised retry.
  try {
    if (receiptOnly) {
      if (request.type !== 'AGENT_RECOVER_SCAN_STATE' || !prepare) return false;
      if (previous?.promisedRetry) {
        const prior = previous.promisedGeneration;
        const live = agentStateCommitRuntime.sourceGeneration(tabId);
        if (prior === undefined || live === undefined || !Number.isSafeInteger(prior) ||
            !Number.isSafeInteger(live) || live <= prior || previous.promisedRetry()) return false;
      } else if (previous && (previous.receiptCurrent ? previous.receiptCurrent() : !replacesRetiredScan()))
        return false;
      if (!current()) return false;
    } else if (request.type === 'AGENT_RECOVER_SCAN_STATE' && previous?.promisedRetry?.()) return false;
    if (scanPairingRecoveryTimers.get(tabId) !== previous) return false;
  } catch {
    return false;
  }
  const invoke = (pending: PairedStateWake, mayRearm: boolean) => {
    if (scanPairingRecoveryTimers.get(tabId) !== pending || pending.fired) return;
    pending.fired = true;
    const ownsWake = () => scanPairingRecoveryTimers.get(tabId) === pending && current() &&
      scanPairingRecoveryTimers.get(tabId) === pending;
    void backgroundWorkflowActivity.task(async () => {
      if (!ownsWake()) return;
      // Timers and the wall-clock pairing deadline can land on the same tick.
      // Keep the original deadline and ownership, with at most one residual wait.
      const remaining = deadline - Date.now() + 1;
      if (!Number.isFinite(remaining)) return;
      if (remaining > 0) {
        if (!mayRearm || remaining > delay) return;
        let next: PairedStateWake | undefined;
        const handle = backgroundWorkflowActivity.setTimeout(() => {
          if (next) invoke(next, false);
        }, remaining);
        try {
          if (!ownsWake()) return;
          next = { ...pending, timer: handle, fired: false };
          scanPairingRecoveryTimers.set(tabId, next);
        } finally {
          if (scanPairingRecoveryTimers.get(tabId)?.timer !== handle)
            backgroundWorkflowActivity.clearTimeout(handle);
        }
        return;
      }
      const exactTab = (tab: chrome.tabs.Tab) => tab.id === tabId && tab.url === request.pageUrl &&
        tab.active === false && tab.status === 'complete' && tab.pendingUrl === undefined;
      const live = await chrome.tabs.get(tabId);
      if (ownsWake() && Date.now() > deadline && exactTab(live)) {
        let scanCommit: Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' }>['scanCommit'];
        if (prepare && request.type === 'AGENT_RECOVER_SCAN_STATE') {
          const startedAt = performance.now();
          try { scanCommit = await prepare(live, ownsWake); } catch { /* Keep the normal wake. */ }
          if (receiptOnly) {
            const spent = performance.now() - startedAt;
            if (!scanCommit || !Number.isFinite(spent) || spent < 0 || spent >= SCAN_RECOVERY_RECEIPT_MS) return;
          }
          if (!ownsWake() || !exactTab(await chrome.tabs.get(tabId))) return;
          const elapsed = performance.now() - startedAt;
          if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= SCAN_RECOVERY_RECEIPT_MS) scanCommit = undefined;
        }
        if ((!receiptOnly || scanCommit) && ownsWake() && Date.now() > deadline)
          await chrome.tabs.sendMessage(tabId, scanCommit && request.type === 'AGENT_RECOVER_SCAN_STATE'
            ? { ...request, scanCommit } : request, { documentId });
      }
    }).finally(() => {
      if (scanPairingRecoveryTimers.get(tabId) === pending) scanPairingRecoveryTimers.delete(tabId);
    }).catch(() => undefined);
  };
  let timer: ReturnType<typeof setTimeout>;
  try {
    timer = backgroundWorkflowActivity.setTimeout(() => invoke(pending, true), delay);
  } catch (error) {
    if (receiptOnly) return false;
    throw error;
  }
  const pending: PairedStateWake = {
    timer,
    ...(!receiptOnly && request.type === 'AGENT_RECOVER_SCAN_STATE' && scanId !== undefined &&
      { ordinaryScan: { id: scanId, documentId, current } }),
    ...(receiptOnly && { receiptCurrent: current }),
    ...(promiseRetry && request.type === 'AGENT_RETRY_PAIRED_STATE' && {
      promisedRetry: current,
      ...(promisedGeneration !== undefined && { promisedGeneration }),
    }),
  };
  let valid = true;
  if (receiptOnly) {
    try { valid = current() && (!previous?.ordinaryScan || replacesRetiredScan()); }
    catch { valid = false; }
  }
  const registered = scanPairingRecoveryTimers.get(tabId);
  if (!valid || registered !== previous) {
    if (registered?.timer !== timer) backgroundWorkflowActivity.clearTimeout(timer);
    return false;
  }
  scanPairingRecoveryTimers.set(tabId, pending);
  if (previous && !previous.fired && previous.timer !== timer)
    backgroundWorkflowActivity.clearTimeout(previous.timer);
  return true;
}
const TAB_SCAN_TIMEOUT_MS = 4_000;
const SCAN_RECOVERY_RECEIPT_MS = 40;

async function prepareScanRecoveryReceipt(
  sender: chrome.runtime.MessageSender,
  snapshot: AgentSnapshot,
  state: TabMediaState,
  documentId: string,
  tabTitle: string | undefined,
  mutationTicket: object,
  networkDrain: Promise<boolean>,
  ownsScan: () => boolean,
  startedAt = performance.now(),
): Promise<Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' }>['scanCommit']> {
  const { tabId, pageUrl, mediaEpoch } = state;
  const publication = readAgentStateCommitPublication(snapshot.scanStateRecoveryPublication);
  if (!publication || mediaEpoch === undefined || snapshot.mediaEpoch !== mediaEpoch ||
      snapshot.pageUrl !== pageUrl || sender.tab?.id !== tabId || sender.documentId !== documentId ||
      sender.id !== chrome.runtime.id || sender.url !== pageUrl || sender.frameId !== 0 ||
      sender.documentLifecycle !== 'active') return;

  const lifetime = new AbortController();
  const current = () => {
    const now = performance.now();
    return !lifetime.signal.aborted && now >= startedAt && now - startedAt < SCAN_RECOVERY_RECEIPT_MS &&
      ownsScan() && mergeDockRestoredDocuments.get(tabId) === documentId;
  };
  let deadline: ReturnType<typeof backgroundWorkflowActivity.setTimeout> | undefined;
  const work = async () => {
    if (!current() || !(await networkDrain) || !current()) return;
    const generation = currentAgentStateCommitMutationGeneration(tabId, mutationTicket);
    if (generation === undefined) return;
    const mainWatch = watchConsumedMainWorldAssets(tabId);
    const networkWatch = watchStoredNetworkContinuity(tabId, lifetime.signal);
    const releaseMainWatch = () => mainWatch?.release();
    try {
      lifetime.signal.addEventListener('abort', releaseMainWatch, { once: true });
      const live = () => current() && mainWatch?.current() === true &&
        networkWatch?.state() === 'unchanged' &&
        currentAgentStateCommitMutationGeneration(tabId, mutationTicket) === generation;
      if (!live()) return;
      const owner = { tabId, pageUrl, documentId, mediaEpoch };
      const eventActiveMedia = activeMediaForRoute(pageUrl, mediaEpoch, snapshot.activeMedia);
      if (state.activeMedia && eventActiveMedia && !sameActiveMediaIdentity(state.activeMedia, eventActiveMedia, true))
        return;
      const matches = (mainAssets: readonly MediaAsset[]) => sameAgentCatalogProjection(state,
        projectAgentFrameState({ tabId, pageUrl, tabTitle, frameId: 0,
          event: snapshot, current: state, eventActiveMedia, mediaEpochAdvanced: false,
          mainAssets, now: Date.now() }));
      const main = await readConsumedMainWorldAssets(owner);
      if (!live() || !main || !matches(main.assets) || !live()) return;
      const coordinator = ensureAgentStateCommitCoordinator();
      const scope = { signal: lifetime.signal, current: live };
      const candidate = await serializeTabStateReceiptRead(tabId, async () => live()
        ? coordinator.capture(sender, publication, state, generation, undefined, scope)
        : undefined);
      if (!candidate) return;
      // Finish owns a separate FIFO read. It also retires an expired candidate.
      const reply = await coordinator.finish(sender, candidate, publication, scope);
      if (reply.status !== 'committed' || !live()) return;
      const confirmedMain = await readConsumedMainWorldAssets(owner);
      if (live() && confirmedMain?.revision === main.revision && matches(confirmedMain.assets) && live())
        return reply;
    } finally {
      lifetime.signal.removeEventListener('abort', releaseMainWatch);
      releaseMainWatch();
      networkWatch?.release();
    }
  };
  try {
    if (!current()) return;
    const expired = new Promise<undefined>((resolve) => {
      deadline = backgroundWorkflowActivity.setTimeout(() => {
        lifetime.abort();
        resolve(undefined);
      }, Math.max(0, SCAN_RECOVERY_RECEIPT_MS - (performance.now() - startedAt)));
    });
    return await Promise.race([expired, work()]);
  } catch {
    return undefined;
  } finally {
    lifetime.abort();
    if (deadline !== undefined) backgroundWorkflowActivity.clearTimeout(deadline);
  }
}

type PendingScanRecoveryReceipt = {
  sender: chrome.runtime.MessageSender;
  snapshot: WeakRef<AgentSnapshot>;
  state: WeakRef<TabMediaState>;
  mutationTicket: object;
  networkDrain: Promise<boolean>;
};

async function prepareScanRecoveryAfterPairing(
  pending: PendingScanRecoveryReceipt,
  tab: chrome.tabs.Tab,
  documentId: string,
  epoch: number,
  pairingDeadline: number,
  current: () => boolean,
  rebind: (at: number) => boolean,
): Promise<Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' }>['scanCommit']> {
  const startedAt = performance.now();
  const bounded = () => {
    const elapsed = performance.now() - startedAt;
    return elapsed >= 0 && elapsed < SCAN_RECOVERY_RECEIPT_MS && current();
  };
  if (Date.now() <= pairingDeadline || !bounded()) return;
  const snapshot = pending.snapshot.deref();
  const state = pending.state.deref();
  const publication = readAgentStateCommitPublication(snapshot?.scanStateRecoveryPublication);
  if (!snapshot || !state || !publication || state.tabId !== tab.id || state.pageUrl !== tab.url ||
      state.mediaEpoch !== snapshot.mediaEpoch || state.pageUrl !== snapshot.pageUrl) return;
  const generation = currentAgentStateCommitMutationGeneration(state.tabId, pending.mutationTicket);
  const watch = generation !== undefined && watchTabCatalogContinuity(state.tabId);
  if (!watch || generation === undefined) return;
  try {
    // Revalidate the actual persisted write and live native top document
    // before retiring the already expired pairing. No new state is written.
    const live = () => bounded() && watch.current();
    const confirmed = await ensureAgentStateCommitCoordinator().confirmDocumentWrite(state, publication,
      { documentId, generation, epoch }, live, () => chrome.tabs.get(state.tabId),
      SCAN_RECOVERY_RECEIPT_MS - (performance.now() - startedAt));
    const confirmedAt = Date.now();
    if (!confirmed || !live() || confirmedAt <= pairingDeadline || !rebind(confirmedAt) || !live()) return;
    return await prepareScanRecoveryReceipt(pending.sender, snapshot, state, documentId, tab.title,
      pending.mutationTicket, pending.networkDrain, live, startedAt);
  } finally {
    watch.release();
  }
}

function readTabLocalWorkerSources(tabId: number) {
  const routeSettled =
    !tabsNavigating.has(tabId) &&
    !tabNavigationGateTimers.has(tabId) &&
    !pendingAgentPageChanges.has(tabId);
  const scans = tabScanFlights.get(tabId);
  const dockSettled = !mediaDockPushTimers.has(tabId);
  return [
    {
      owner: tabRouteGenerations,
      epoch: tabRouteGenerations.get(tabId) ?? null,
      settled: routeSettled,
    },
    { owner: tabNavigationEpochs, epoch: navigationEpoch(tabId), settled: routeSettled },
    // Scan queue flight and scan generation are separate from the actual work
    // ticket, which remains alive even if the flight times out or is cleared.
    { owner: tabScanFlights, epoch: scans ?? null, settled: !scans?.hasActiveFlight() },
    { owner: tabScanIds, epoch: tabScanIds.get(tabId) ?? null, settled: true },
    // A new request can precede its ACK, so retain both the acknowledged
    // publication and the current request sequence in the same witness.
    {
      owner: mediaDockLastPushedRevision,
      epoch: mediaDockLastPushedRevision.get(tabId) ?? null,
      settled: dockSettled,
    },
    {
      owner: mediaDockRequestSequences,
      epoch: mediaDockRequestSequences.get(tabId) ?? null,
      settled: dockSettled,
    },
  ];
}

/**
 * Coalesce same-generation automatic scans. Explicit refreshes start fresh;
 * native agent injection is separately serialized and admission-bounded.
 */
async function scanTab(
  tabId?: Parameters<typeof scanTabWorkflowBody>[0],
  force: Parameters<typeof scanTabWorkflowBody>[1] = undefined,
  onTopFrameScanned?: Parameters<typeof scanTabWorkflowBody>[2],
  manifestRecipient?: DockHistoryRecipient,
  onHistoryManifestScanCommit?: TabScanAttempt['onHistoryManifestScanCommit'],
  mainPredecessor?: HistoryManifestMainPredecessor,
  readmittedHandoff?: ReadmittedScanHandoff,
  readyOrigin?: PassiveReadyOrigin,
): ReturnType<typeof scanTabWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    scanTabWorkflowBody(tabId, force, onTopFrameScanned, manifestRecipient, onHistoryManifestScanCommit,
      mainPredecessor, readmittedHandoff, readyOrigin),
  );
}

type TabScanDocumentScope = { documentId: string; pageUrl: string; mediaEpoch: number };
type PassiveReadyOrigin = TabScanDocumentScope & { nonce: string; route: RouteGenerationMarker };

type HistoryManifestMainPredecessor = TabScanDocumentScope & {
  timeOrigin: number;
  witness: ConsumedMainSourceWitness;
  current(): boolean;
};

type ReadmittedScanHandoff = {
  documentId: string;
  handoff: ScanStateHandoff;
  admissionTab?: chrome.tabs.Tab;
  current(): boolean;
};

type PreLoadingMainComparison = 'current' | 'changed' | 'unavailable';

function comparePreLoadingMainSource(
  stored: Parameters<MainWorldSnapshotPredecessor['observe']>[0],
  fresh: Awaited<ReturnType<typeof extractValidatedMainWorldManifest>>,
  prior: Pick<HistoryManifestMainPredecessor, 'documentId' | 'pageUrl' | 'timeOrigin'>,
): PreLoadingMainComparison {
  const certificate = fresh?.certificate;
  const assets = fresh?.manifest.assets ?? [];
  const provider = mainWorldProviderIdentity(fresh?.manifest);
  if (!stored?.certificate?.complete || stored.certificate.timeOrigin !== prior.timeOrigin ||
      stored.certificate.pageUrl !== prior.pageUrl ||
      !certificate?.complete || certificate.timeOrigin !== prior.timeOrigin ||
      certificate.pageUrl !== prior.pageUrl || fresh?.documentId !== prior.documentId ||
      !provider || !((fresh.completeAssetCoverage === true && assets.length > 0) ||
        (fresh.exactEmpty === true && assets.length === 0))) return 'unavailable';
  const withoutDiscoveryTime = (asset: MediaAsset) => ({ ...asset, discoveredAt: 0 });
  return stored.providerIdentity === provider &&
    sameSessionSnapshot(stored.certificate, certificate) &&
    sameSessionSnapshot(stored.assets.map(withoutDiscoveryTime), assets.map(withoutDiscoveryTime),
      { ignoreObjectKeyOrder: true }) ? 'current' : 'changed';
}

// A READY belongs to this injection only when the independently returned
// top snapshot names the same publication. Never cache a sender across scans.
function createPassiveReadyBinding(
  tabId: number, documentId: string, pageUrl: string, mediaEpoch: number, current: () => boolean,
) {
  const nonce = crypto.randomUUID();
  type Proof = NonNullable<Extract<AgentEvent, { type: 'AGENT_READY' }>['passiveProof']>;
  let accepted: { sender: chrome.runtime.MessageSender; recoveryId: string; publication: Proof['publication'] } | undefined;
  let seen = false;
  return {
    nonce,
    retire() {
      seen = true;
      accepted = undefined;
    },
    register(sender: chrome.runtime.MessageSender, proof: Proof) {
      if (proof.nonce !== nonce) return;
      if (seen) {
        accepted = undefined;
        return;
      }
      seen = true;
      const publication = readAgentStateCommitPublication(proof.publication);
      if (!publication || !validAgentCommitNonce(proof.recoveryId) ||
          sender.id !== chrome.runtime.id || !Object.is(sender.frameId, 0) ||
          sender.documentId !== documentId || sender.documentLifecycle !== 'active' ||
          sender.url !== pageUrl || sender.tab?.id !== tabId || sender.tab.url !== pageUrl ||
          sender.tab.pendingUrl !== undefined || sender.tab.status !== 'complete' ||
          sender.tab.active !== false || !current()) return;
      accepted = { sender, recoveryId: proof.recoveryId, publication };
    },
    senderFor(snapshot: AgentSnapshot) {
      if (!accepted || snapshot.pageUrl !== pageUrl || snapshot.mediaEpoch !== mediaEpoch ||
          snapshot.scanStateRecoveryId !== accepted.recoveryId) return;
      const publication = readAgentStateCommitPublication(snapshot.scanStateRecoveryPublication);
      if (publication?.publicationId === accepted.publication.publicationId &&
          publication.agentOwner === accepted.publication.agentOwner && current()) return accepted.sender;
    },
  };
}

type TabScanAttempt = {
  expired: boolean;
  automaticCompletion?: true;
  current: () => boolean;
  initialScope?: TabScanDocumentScope;
  manifestDetectorRead?: DockManifestReadAdmission;
  passiveSettlement?: MediaSettlementRetry;
  runningSettlementScan?: () => boolean;
  passiveReady?: ReturnType<typeof createPassiveReadyBinding>;
  completionReady?: ReturnType<typeof createPassiveReadyBinding>;
  completionCurrent?: () => boolean;
  readyOrigin?: PassiveReadyOrigin;
  pairingRecovery?: { recipient: DockHistoryRecipient; current: () => boolean };
  notePendingWrite: (witness: PendingTabScan) => () => void;
  pendingWritten?: true;
  scanId?: number;
  scanAdmission?: object;
  discoveryStartedThrough?: bigint;
  adoptedScope?: TabScanDocumentScope;
  // Undefined until native discovery returns. Null closes late adoption.
  coldDiscoveryScope?: TabScanDocumentScope | null;
  joinedObservers?: true;
  onTopFrameScanned?: ((documentId: string) => void) | undefined;
  onHistoryManifestScanCommit?: ((observation: HistoryManifestScanCommit) => void) | undefined;
  mainPredecessor?: HistoryManifestMainPredecessor | undefined;
  readmittedHandoff?: ReadmittedScanHandoff | undefined;
};

async function scanTabWorkflowBody(
  tabId?: number,
  force = false,
  onTopFrameScanned?: TabScanAttempt['onTopFrameScanned'],
  manifestRecipient?: DockHistoryRecipient,
  onHistoryManifestScanCommit?: TabScanAttempt['onHistoryManifestScanCommit'],
  mainPredecessor?: HistoryManifestMainPredecessor,
  readmittedHandoff?: ReadmittedScanHandoff,
  readyOrigin?: PassiveReadyOrigin,
): Promise<TabMediaState> {
  const requestOrder = ++tabScanRequestOrder;
  const initiating = tabId !== undefined && !force && !onTopFrameScanned && !manifestRecipient &&
    !onHistoryManifestScanCommit && !mainPredecessor && !readmittedHandoff && !readyOrigin
    ? mediaSettlementRetries.get(tabId) : undefined;
  const runningIndex = initiating?.startingScan ? initiating.nextDelayIndex : undefined;
  if (initiating?.startingScan) delete initiating.startingScan;
  const requestedScope = tabId === undefined ? undefined : {
    navigation: navigationEpoch(tabId),
    media: currentMediaEpoch(tabId),
    documentId: tabFrameDocuments.get(tabId)?.get(0),
    dockRead: force && manifestRecipient &&
      mediaDockManifestReads.get(tabId) === manifestRecipient ? manifestRecipient : undefined,
  };
  const confirmedTab = !force ? readmittedHandoff?.admissionTab : undefined;
  const reusedTab =
    readmittedHandoff && tabId !== undefined && confirmedTab?.id === tabId &&
    confirmedTab.url === readmittedHandoff.handoff.pageUrl && confirmedTab.active === false &&
    confirmedTab.status === 'complete' && confirmedTab.pendingUrl === undefined &&
    !tabsNavigating.has(tabId) &&
    tabFrameDocuments.get(tabId)?.get(0) === readmittedHandoff.documentId &&
    !retiredTabDocuments.get(tabId)?.has(readmittedHandoff.documentId) &&
    readmittedHandoff.current()
      ? confirmedTab
      : undefined;
  // The scan still performs a fresh guarded native read before using its inputs.
  const tab = reusedTab ?? await resolveTab(tabId);
  if (!tab.id) throw new Error('标签页缺少 ID');
  if (force && manifestRecipient && isBilibiliVideoPage(manifestRecipient.pageUrl) &&
      tab.url !== manifestRecipient.pageUrl) throw new StaleTabOperationError();
  const resolvedTabId = tab.id;
  const expectedEpoch = requestedScope?.navigation ?? navigationEpoch(resolvedTabId);
  const ownsRequestedScope = () =>
    navigationEpoch(resolvedTabId) === expectedEpoch &&
    (!requestedScope || (
      resolvedTabId === tabId &&
      // A newer Dock read can supersede this one without changing the document.
      (!requestedScope.dockRead ||
        mediaDockManifestReads.get(resolvedTabId) === requestedScope.dockRead) &&
      // Cold discovery has no owned media yet. Its persisted catalog read
      // separately checks the document before adopting that media epoch.
      (requestedScope.media === UNKNOWN_MEDIA_EPOCH || (
        currentMediaEpoch(resolvedTabId) === requestedScope.media &&
        (requestedScope.documentId === undefined ||
          tabFrameDocuments.get(resolvedTabId)?.get(0) === requestedScope.documentId)
      ))
    ));
  if (!ownsRequestedScope()) throw new StaleTabOperationError();
  await initializeCaptureSessionOwners();
  if (!ownsRequestedScope() ||
      (reusedTab && readmittedHandoff?.current() !== true))
    throw new StaleTabOperationError();
  let expectedMediaEpoch = currentMediaEpoch(resolvedTabId);
  if (expectedMediaEpoch === UNKNOWN_MEDIA_EPOCH && tab.url && tab.pendingUrl === undefined) {
    const pageUrl = tab.url;
    const documentId = tabFrameDocuments.get(resolvedTabId)?.get(0);
    const ownsDocument = () =>
      !tabsNavigating.has(resolvedTabId) &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === documentId &&
      !!documentId && !retiredTabDocuments.get(resolvedTabId)?.has(documentId);
    if (documentId && ownsDocument()) {
      // A persisted epoch belongs to an exact catalog owner. A live epoch
      // established during the read takes precedence over that catalog.
      const persisted = await getTabState(resolvedTabId, { documentId, pageUrl });
      expectedMediaEpoch = currentMediaEpoch(resolvedTabId);
      if (expectedMediaEpoch === UNKNOWN_MEDIA_EPOCH && ownsDocument() && persisted?.pageUrl === pageUrl)
        expectedMediaEpoch = persisted.mediaEpoch ?? UNKNOWN_MEDIA_EPOCH;
    }
  }
  if (!ownsRequestedScope()) throw new StaleTabOperationError();
  let queue = tabScanFlights.get(resolvedTabId);
  const latest = queue && tabScanAdmissions.get(queue);
  if (!queue) {
    queue = new GenerationAwareTaskQueue<TabMediaState>({
      timeoutMs: TAB_SCAN_TIMEOUT_MS,
      forceStartsFresh: true,
    });
    tabScanFlights.set(resolvedTabId, queue);
  }
  const expectedDocumentId = tabFrameDocuments.get(resolvedTabId)?.get(0);
  const flightGeneration = tabScanGeneration(expectedEpoch, expectedMediaEpoch, expectedDocumentId);
  const ownedQueue = queue;
  const preparation = tabScanPreparations.get(ownedQueue);
  const hasObservers = onTopFrameScanned !== undefined || onHistoryManifestScanCommit !== undefined;
  const replaceReadmittedHandoff = (owner: TabScanAttempt) => {
    const previous = owner.readmittedHandoff;
    if (previous && readmittedHandoff && expectedDocumentId === readmittedHandoff.documentId &&
        previous.documentId === readmittedHandoff.documentId && tab.url === readmittedHandoff.handoff.pageUrl &&
        tab.active === false && tab.status === 'complete' && tab.pendingUrl === undefined &&
        !previous.current() && readmittedHandoff.current() &&
        sameSessionSnapshot(previous.handoff, readmittedHandoff.handoff)) {
      // Same evidence, renewed by the now-owning completion before discovery.
      owner.readmittedHandoff = readmittedHandoff;
    }
  };
  const preserveSharedScanWork = (owner: TabScanAttempt) => {
    if (owner.adoptedScope && force && manifestRecipient && !owner.pairingRecovery) {
      owner.pairingRecovery = {
        recipient: manifestRecipient,
        current: () => tabScanFlights.get(resolvedTabId) === ownedQueue &&
          tabScanAdmissions.get(ownedQueue) === latest,
      };
    }
    if (!hasObservers || owner.joinedObservers) return;
    owner.joinedObservers = true;
    if (mainPredecessor && !owner.mainPredecessor) owner.mainPredecessor = mainPredecessor;
    if (onTopFrameScanned) {
      const original = owner.onTopFrameScanned;
      owner.onTopFrameScanned = (documentId) => {
        original?.(documentId);
        try {
          onTopFrameScanned(documentId);
        } catch {
          // A joined observation cannot fail the owning scan.
        }
      };
    }
    if (onHistoryManifestScanCommit) {
      const original = owner.onHistoryManifestScanCommit;
      owner.onHistoryManifestScanCommit = (observation) => {
        original?.(observation);
        try {
          onHistoryManifestScanCommit(observation);
        } catch {
          // The original scan already owns the committed result.
        }
      };
    }
  };
  const coldGeneration = tabScanGeneration(expectedEpoch, UNKNOWN_MEDIA_EPOCH, expectedDocumentId);
  const pendingWrite = tabScanPendingWrites.get(ownedQueue);
  const coldResult = preparation?.attempt.coldDiscoveryScope;
  const joinColdDiscovery = !force && (coldResult === undefined || (coldResult !== null &&
    coldResult.documentId === expectedDocumentId &&
    coldResult.pageUrl === tab.url &&
    coldResult.mediaEpoch === expectedMediaEpoch
  ));
  if (
    expectedDocumentId && tab.url && tab.active === false && tab.status === 'complete' &&
    tab.pendingUrl === undefined && isBilibiliVideoPage(tab.url) &&
    (!force || (manifestRecipient?.documentId === expectedDocumentId && manifestRecipient.pageUrl === tab.url)) &&
    expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    currentMediaEpoch(resolvedTabId) === expectedMediaEpoch &&
    !tabsNavigating.has(resolvedTabId) &&
    !retiredTabDocuments.get(resolvedTabId)?.has(expectedDocumentId) &&
    preparation?.generation === coldGeneration && preparation.pageUrl === tab.url &&
    preparation.attempt.pendingWritten === true &&
    pendingWrite && pendingWrite.scanId === preparation.attempt.scanId &&
    pendingWrite.navigationEpoch === expectedEpoch && pendingWrite.documentId === expectedDocumentId &&
    pendingWrite.pageUrl === tab.url &&
    (pendingWrite.mediaEpoch === undefined || pendingWrite.mediaEpoch === expectedMediaEpoch) &&
    !preparation.attempt.expired && preparation.attempt.current() &&
    (preparation.attempt.discoveryStartedThrough === undefined || joinColdDiscovery)
  ) {
    const pending = ownedQueue.activeFlight(coldGeneration);
    if (pending && ownedQueue.promoteGeneration(pending, coldGeneration, flightGeneration)) {
      // Bind the existing exact document to the now-live media epoch while
      // keeping its admission. An in-flight result must still prove this scope.
      const scope = { documentId: expectedDocumentId, pageUrl: tab.url, mediaEpoch: expectedMediaEpoch };
      preparation.generation = flightGeneration;
      preparation.attempt.adoptedScope = scope;
      if (preparation.attempt.discoveryStartedThrough === undefined) {
        replaceReadmittedHandoff(preparation.attempt);
        preserveSharedScanWork(preparation.attempt);
      }
      return pending.then((state) => {
        if (
          state.status !== 'ready' || state.pageUrl !== scope.pageUrl || state.mediaEpoch !== scope.mediaEpoch ||
          tabScanIds.get(resolvedTabId) !== preparation.attempt.scanId ||
          navigationEpoch(resolvedTabId) !== expectedEpoch || currentMediaEpoch(resolvedTabId) !== scope.mediaEpoch ||
          tabFrameDocuments.get(resolvedTabId)?.get(0) !== scope.documentId ||
          tabsNavigating.has(resolvedTabId) || retiredTabDocuments.get(resolvedTabId)?.has(scope.documentId)
        )
          throw new StaleTabOperationError();
        return state;
      }, () => { throw new StaleTabOperationError(); });
    }
  }
  const manual = force && !manifestRecipient;
  const admission = {
    issuedThrough:
      latest && latest.issuedThrough > requestOrder ? latest.issuedThrough : requestOrder,
    manualThrough: manual ? requestOrder : (latest?.manualThrough ?? 0n),
  };
  const ownsAdmission = () =>
    tabScanFlights.get(resolvedTabId) === ownedQueue &&
    tabScanAdmissions.get(ownedQueue) === admission;
  const passiveSettlement = !force && !hasObservers && !manifestRecipient && !mainPredecessor &&
    !readmittedHandoff && tab.active === false && tab.status === 'complete' &&
    tab.pendingUrl === undefined && tab.url && isBilibiliVideoPage(tab.url)
      ? mediaSettlementRetries.get(resolvedTabId) : undefined;
  const attempt: TabScanAttempt = {
    expired: false,
    ...(!force && onTopFrameScanned && !onHistoryManifestScanCommit &&
      !mainPredecessor && !readmittedHandoff && !manifestRecipient && !readyOrigin &&
      tab.active === false && tab.status === 'complete' && tab.pendingUrl === undefined &&
      { automaticCompletion: true as const, completionCurrent: ownsAdmission }),
    scanAdmission: admission,
    ...(passiveSettlement && { passiveSettlement }),
    ...(passiveSettlement && passiveSettlement === initiating && runningIndex !== undefined &&
      Number.isSafeInteger(runningIndex) && runningIndex > 0 &&
      runningIndex < MEDIA_SETTLEMENT_RETRY_DELAYS_MS.length && {
        runningSettlementScan: () => mediaSettlementRetries.get(resolvedTabId) === initiating &&
          initiating.running && initiating.timer === undefined && initiating.nextDelayIndex === runningIndex,
      }),
    ...(passiveSettlement && readyOrigin && { readyOrigin }),
    ...(expectedDocumentId && tab.url && expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
      currentMediaEpoch(resolvedTabId) === expectedMediaEpoch && {
      initialScope: { documentId: expectedDocumentId, pageUrl: tab.url, mediaEpoch: expectedMediaEpoch },
    }),
    onTopFrameScanned,
    onHistoryManifestScanCommit,
    mainPredecessor,
    ...(force && manifestRecipient && {
      pairingRecovery: { recipient: manifestRecipient, current: ownsAdmission },
    }),
    current: () => ownsAdmission() && ownedQueue.activeFlight() === flight,
    notePendingWrite: (witness) => {
      const previous = tabScanPendingWrites.get(ownedQueue);
      tabScanPendingWrites.set(ownedQueue, witness);
      return () => {
        if (tabScanPendingWrites.get(ownedQueue) !== witness) return;
        if (previous) tabScanPendingWrites.set(ownedQueue, previous);
        else tabScanPendingWrites.delete(ownedQueue);
      };
    },
  };
  const active = ownedQueue.activeFlight(flightGeneration);
  const dockRead = manifestRecipient && mediaDockManifestReads.get(resolvedTabId);
  const dockDiscovery = dockRead === manifestRecipient ? dockRead?.discovery : undefined;
  const discoveryOrder = dockDiscovery &&
    dockDiscovery.route === tabRouteGenerations.get(resolvedTabId) &&
    dockDiscovery.route.epoch === expectedEpoch &&
    dockDiscovery.mediaEpoch === expectedMediaEpoch &&
    dockDiscovery.mediaEpoch === currentMediaEpoch(resolvedTabId)
      ? dockDiscovery.order : requestOrder;
  const joinManifestScan =
    force &&
    manifestRecipient &&
    manifestRecipient.documentId === expectedDocumentId &&
    tab.url === manifestRecipient.pageUrl &&
    tab.active === false &&
    tab.status === 'complete' &&
    tab.pendingUrl === undefined &&
    isBilibiliVideoPage(tab.url) &&
    expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    navigationEpoch(resolvedTabId) === expectedEpoch &&
    !tabsNavigating.has(resolvedTabId) &&
    !retiredTabDocuments.get(resolvedTabId)?.has(manifestRecipient.documentId) &&
    preparation?.generation === flightGeneration &&
    preparation.pageUrl === tab.url &&
    !preparation.attempt.expired &&
    (!preparation.attempt.adoptedScope ||
      (preparation.attempt.discoveryStartedThrough === undefined &&
        (!hasObservers || !preparation.attempt.joinedObservers))) &&
    (preparation.attempt.discoveryStartedThrough === undefined ||
      discoveryOrder <= preparation.attempt.discoveryStartedThrough) &&
    active !== undefined;
  const willJoin = active !== undefined && (!force || joinManifestScan);
  // A later automatic scan does not cancel an explicit user refresh. A late
  // automatic caller may still join an exact flight without taking ownership.
  if (
    !willJoin &&
    latest &&
    (manual ? latest.manualThrough : latest.issuedThrough) > requestOrder
  ) {
    throw new StaleTabOperationError();
  }
  if (
    willJoin && preparation &&
    !preparation.attempt.expired && preparation.attempt.current() &&
    preparation.attempt.discoveryStartedThrough === undefined
  ) {
    replaceReadmittedHandoff(preparation.attempt);
    // A completion joining a warm scan still needs its exact native top
    // result. A media epoch recovered from storage alone cannot bind it.
    const warmObservers = hasObservers && expectedDocumentId && tab.url &&
      tab.active === false && tab.status === 'complete' && tab.pendingUrl === undefined &&
      isBilibiliVideoPage(tab.url) && !tabsNavigating.has(resolvedTabId) &&
      !retiredTabDocuments.get(resolvedTabId)?.has(expectedDocumentId) &&
      expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
      currentMediaEpoch(resolvedTabId) === expectedMediaEpoch &&
      preparation.generation === flightGeneration && preparation.pageUrl === tab.url;
    if (preparation.attempt.adoptedScope || warmObservers) preserveSharedScanWork(preparation.attempt);
  }
  if (expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH) {
    tabMediaEpochs.set(resolvedTabId, expectedMediaEpoch);
  }
  // An automatic manifest refresh can share an exact flight only if the
  // request was issued before that flight began observing native resources.
  const retireReady = () => {
    attempt.passiveReady?.retire();
    delete attempt.passiveReady;
    attempt.completionReady?.retire();
    delete attempt.completionReady;
  };
  const flight = ownedQueue.run(flightGeneration, force && !joinManifestScan, async () => {
    attempt.readmittedHandoff = readmittedHandoff;
    // A request joining an older flight cannot confer its own Detector permission.
    if (force && dockRead && dockRead === manifestRecipient && dockRead.manifestDetectorNonce &&
        mediaDockManifestReads.get(resolvedTabId) === dockRead)
      attempt.manifestDetectorRead = dockRead;
    const preparing = { generation: flightGeneration, pageUrl: tab.url, attempt };
    tabScanPreparations.set(ownedQueue, preparing);
    try {
      const state = await performTabScan(resolvedTabId, expectedEpoch, expectedMediaEpoch, attempt);
      if (ownsAdmission()) tabScanPendingWrites.delete(ownedQueue);
      return state;
    } finally {
      retireReady();
      if (tabScanPreparations.get(ownedQueue) === preparing) tabScanPreparations.delete(ownedQueue);
    }
  });
  if (flight !== active) tabScanAdmissions.set(ownedQueue, admission);
  return flight.catch(async (error: unknown) => {
    // A timed-out flight can reject while its native operation is still pending.
    // Clear just this attempt, even when another flight already owns the queue.
    retireReady();
    // This request joined someone else's attempt. The Dock's bounded stale
    // retry must have a chance to start its own scan if that attempt fails.
    if (joinManifestScan) throw new StaleTabOperationError();
    const timedOut = error instanceof GenerationTaskTimeoutError;
    if (!timedOut && attempt.pendingWritten) throw error;
    if (!ownsAdmission()) {
      if (timedOut) throw new StaleTabOperationError();
      throw error;
    }
    attempt.expired = true;
    if (attempt.scanId === undefined && !tabScanPendingWrites.has(ownedQueue)) {
      if (timedOut) throw new StaleTabOperationError();
      throw error;
    }
    if (navigationEpoch(resolvedTabId) !== expectedEpoch || tabsNavigating.has(resolvedTabId)) {
      throw new StaleTabOperationError();
    }
    const adopted = attempt.adoptedScope;
    const ownsAdoptedScope = () =>
      !adopted ||
      (currentMediaEpoch(resolvedTabId) === adopted.mediaEpoch &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) === adopted.documentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(adopted.documentId));
    const recovered = await serializeTabStateMutation(resolvedTabId, async () => {
      // A native write may be durable before its acknowledgement returns.
      // Pick the witness after the earlier storage work has settled.
      const pendingWrite = tabScanPendingWrites.get(ownedQueue);
      const scanId = attempt.scanId ?? pendingWrite?.scanId;
      if (!pendingWrite || scanId === undefined) throw error;
      const ownsPendingWrite = (owningScanId = scanId) =>
        ownsAdmission() &&
        ownsAdoptedScope() &&
        tabScanPendingWrites.get(ownedQueue) === pendingWrite &&
        tabScanIds.get(resolvedTabId) === owningScanId &&
        navigationEpoch(resolvedTabId) === expectedEpoch &&
        pendingWrite.navigationEpoch === expectedEpoch &&
        pendingWrite.pageUrl === tab.url &&
        pendingWrite.documentId === tabFrameDocuments.get(resolvedTabId)?.get(0) &&
        (!adopted ||
          (pendingWrite.documentId === adopted.documentId &&
            pendingWrite.pageUrl === adopted.pageUrl &&
            (pendingWrite.mediaEpoch === undefined || pendingWrite.mediaEpoch === adopted.mediaEpoch))) &&
        !tabsNavigating.has(resolvedTabId);
      if (!ownsPendingWrite()) throw new StaleTabOperationError();
      await assertTabOperationCurrent(
        resolvedTabId,
        expectedEpoch,
        pendingWrite.pageUrl,
        adopted?.mediaEpoch ?? expectedMediaEpoch,
        undefined,
        true,
      );
      if (!ownsPendingWrite()) throw new StaleTabOperationError();
      const current = await getTabState(resolvedTabId);
      if (!ownsPendingWrite()) throw new StaleTabOperationError();
      if (
        !current ||
        current.status !== 'scanning' ||
        current.scanPendingId !== pendingWrite.id ||
        current.pageUrl !== pendingWrite.pageUrl ||
        current.mediaEpoch !== pendingWrite.mediaEpoch
      ) {
        throw error;
      }
      // Retain usable cached resources, but never label this as a fresh scan.
      tabScanIds.set(resolvedTabId, scanId + 1);
      const next: TabMediaState = {
        ...current,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      };
      delete next.scanPendingId;
      if (adopted) {
        await setOwnedTabState(next, () => {
          if (!ownsPendingWrite(scanId + 1)) throw new StaleTabOperationError();
        });
      } else await setTabState(next);
      if (tabScanPendingWrites.get(ownedQueue) === pendingWrite)
        tabScanPendingWrites.delete(ownedQueue);
      return { state: next, scanId, documentId: pendingWrite.documentId };
    });
    const ownsRecovery = () =>
      ownsAdmission() &&
      ownsAdoptedScope() &&
      tabScanIds.get(resolvedTabId) === recovered.scanId + 1 &&
      navigationEpoch(resolvedTabId) === expectedEpoch &&
      !tabsNavigating.has(resolvedTabId) &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === recovered.documentId;
    if (!ownsRecovery()) throw new StaleTabOperationError();
    await updateBadge(resolvedTabId, recovered.state);
    if (!ownsRecovery()) throw new StaleTabOperationError();
    await broadcast({ type: 'TAB_STATE_UPDATED', state: recovered.state }, ownsRecovery);
    if (!ownsRecovery()) throw new StaleTabOperationError();
    reconcileMediaSettlementRetry(resolvedTabId, recovered.state);
    scheduleMediaDockSnapshot(resolvedTabId);
    if (!timedOut) throw error;
    return recovered.state;
  });
}

async function performTabScan(
  tabId: Parameters<typeof performTabScanWorkflowBody>[0],
  expectedEpoch: Parameters<typeof performTabScanWorkflowBody>[1],
  expectedMediaEpoch: Parameters<typeof performTabScanWorkflowBody>[2],
  attempt: Parameters<typeof performTabScanWorkflowBody>[3],
): ReturnType<typeof performTabScanWorkflowBody> {
  return backgroundWorkflowActivity.task(() =>
    performTabScanWorkflowBody(tabId, expectedEpoch, expectedMediaEpoch, attempt),
  );
}

async function performTabScanWorkflowBody(
  tabId: number,
  expectedEpoch: number,
  expectedMediaEpoch: number,
  attempt: TabScanAttempt,
): Promise<TabMediaState> {
  const initialScope = attempt.initialScope;
  const ownsPreparation = () =>
    !attempt.expired && attempt.current() &&
    // Discovery may prove a replacement itself. Until it starts, a different
    // document or media epoch belongs to a different request.
    (!initialScope || attempt.discoveryStartedThrough !== undefined || (
      tabFrameDocuments.get(tabId)?.get(0) === initialScope.documentId &&
      !retiredTabDocuments.get(tabId)?.has(initialScope.documentId) &&
      currentMediaEpoch(tabId) === initialScope.mediaEpoch
    ));
  const assertCurrentPreparation = () => {
    if (!ownsPreparation()) throw new StaleTabOperationError();
  };
  assertCurrentPreparation();
  // Establish the scan URL from the first guarded native read.
  const tab = await assertTabOperationCurrent(
    tabId,
    expectedEpoch,
    initialScope?.pageUrl ?? null,
    expectedMediaEpoch,
    undefined,
    'bilibili',
  );
  assertCurrentPreparation();
  if (!tab.id) throw new Error('标签页缺少 ID');
  if (tab.id !== tabId) throw new StaleTabOperationError();
  if (!canInject(tab.url)) {
    throw new Error('当前页面受浏览器保护，扩展无法扫描');
  }
  const resolvedTabId = tab.id;
  const initialTopDocumentId = tabFrameDocuments.get(resolvedTabId)?.get(0);
  let commitExpectedMediaEpoch = expectedMediaEpoch;
  const expectedUrl = tab.url ?? '';
  const isBilibiliScan = isBilibiliVideoPage(expectedUrl);
  // A held same-address reload can still expose the old URL and document.
  // Use the existing native reads to keep scan work off that retiring page.
  const assertScanTabCurrent = async (exact?: { documentId: string; confirmedAt?: number }) => {
    assertCurrentPreparation();
    const current = await assertTabOperationCurrent(
      resolvedTabId,
      expectedEpoch,
      expectedUrl,
      attempt.adoptedScope?.mediaEpoch ?? commitExpectedMediaEpoch,
      exact,
      isBilibiliScan,
    );
    assertCurrentPreparation();
    const adopted = attempt.adoptedScope;
    if (adopted &&
        (tabFrameDocuments.get(resolvedTabId)?.get(0) !== adopted.documentId ||
          retiredTabDocuments.get(resolvedTabId)?.has(adopted.documentId)))
      throw new StaleTabOperationError();
    return current;
  };
  if (isYouTubePage(expectedUrl) && (await getSettings()).youtubeEnabled === false) {
    assertCurrentPreparation();
    return serializeTabStateMutation(resolvedTabId, async () => {
      await assertScanTabCurrent();
      const disabled: TabMediaState = {
        tabId: resolvedTabId,
        pageUrl: expectedUrl,
        pageTitle: tab.title ?? 'YouTube',
        scannedAt: Date.now(),
        status: 'ready',
        assets: [],
        mediaElements: [],
        youtube: {
          version: 1,
          pageType: 'other',
          status: 'disabled',
          transports: [],
          candidates: [],
          completeDownloadVerified: false,
        },
      };
      const saved = await setTabState(disabled);
      assertCurrentPreparation();
      return saved;
    });
  }
  assertCurrentPreparation();
  const scanId = (tabScanIds.get(resolvedTabId) ?? 0) + 1;
  attempt.scanId = scanId;
  tabScanIds.set(resolvedTabId, scanId);
  const ownsCurrentScan = () =>
    ownsPreparation() &&
    tabScanIds.get(resolvedTabId) === scanId &&
    navigationEpoch(resolvedTabId) === expectedEpoch &&
    !tabsNavigating.has(resolvedTabId) &&
    (!attempt.adoptedScope ||
      (currentMediaEpoch(resolvedTabId) === attempt.adoptedScope.mediaEpoch &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) === attempt.adoptedScope.documentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(attempt.adoptedScope.documentId)));
  const assertCurrentScan = () => {
    if (!ownsCurrentScan()) throw new StaleTabOperationError();
  };

  const scanning = await serializeTabStateMutation(resolvedTabId, async () => {
    assertCurrentScan();
    await assertScanTabCurrent();
    const current = await getTabState(resolvedTabId);
    assertCurrentScan();
    const currentRouteState =
      current && siteMediaRouteKey(current.pageUrl) === siteMediaRouteKey(expectedUrl)
        ? rebaseSameMediaRouteState(
            current,
            expectedUrl,
            tab.title ?? current.pageTitle ?? '当前页面',
          )
        : undefined;
    const scanPendingId = crypto.randomUUID();
    const next: TabMediaState = {
      tabId: resolvedTabId,
      pageUrl: expectedUrl,
      pageTitle: tab.title ?? '当前页面',
      scannedAt: Date.now(),
      status: 'scanning',
      scanPendingId,
      assets: currentRouteState?.assets ?? [],
      mediaElements: currentRouteState?.mediaElements ?? [],
      ...(currentRouteState?.youtube && currentRouteState.mediaEpoch === expectedMediaEpoch
        ? { youtube: currentRouteState.youtube }
        : {}),
      ...(currentRouteState?.mediaEpoch != null
        ? { mediaEpoch: currentRouteState.mediaEpoch }
        : {}),
      ...(currentRouteState?.activeMedia ? { activeMedia: currentRouteState.activeMedia } : {}),
      ...(currentRouteState?.providerIdentity
        ? { providerIdentity: currentRouteState.providerIdentity }
        : {}),
      ...(current?.sourceCapture ? { sourceCapture: current.sourceCapture } : {}),
    };
    const documentId = initialTopDocumentId;
    const pendingWrite = {
      id: scanPendingId,
      scanId,
      pageUrl: next.pageUrl,
      navigationEpoch: expectedEpoch,
      mediaEpoch: next.mediaEpoch,
      documentId,
    };
    const forgetPendingWrite = attempt.notePendingWrite(pendingWrite);
    const saved = documentId
      ? setOwnedCatalogTabState(
          next,
          {
            tabId: resolvedTabId,
            documentId,
            pageUrl: next.pageUrl,
            mediaEpoch: next.mediaEpoch ?? 0,
          },
          () => {
            if (
              !ownsCurrentScan() ||
              navigationEpoch(resolvedTabId) !== expectedEpoch ||
              tabsNavigating.has(resolvedTabId) ||
              (expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
                currentMediaEpoch(resolvedTabId) !== expectedMediaEpoch) ||
              retiredTabDocuments.get(resolvedTabId)?.has(documentId) ||
              tabFrameDocuments.get(resolvedTabId)?.get(0) !== documentId
            )
              throw new StaleTabOperationError();
          },
        )
      : setTabState(next);
    try {
      const recorded = await saved;
      if (recorded.scanPendingId === scanPendingId) attempt.pendingWritten = true;
      else forgetPendingWrite();
      return recorded;
    } catch (error) {
      // An accepted native write can outlive its owner's final check. Keep
      // the older witness unless storage actually contains this new write.
      try {
        const recorded = await getTabState(resolvedTabId);
        if (recorded?.scanPendingId !== scanPendingId) forgetPendingWrite();
      } catch {
        // A read failure leaves the draft for a later exact storage check.
      }
      throw error;
    }
  });
  assertCurrentScan();
  if (navigationEpoch(resolvedTabId) === expectedEpoch) {
    await broadcast({ type: 'TAB_STATE_UPDATED', state: scanning }, ownsCurrentScan);
  }

  try {
    assertCurrentScan();
    // Install the page-world MSE hook before reactivating the isolated agent.
    // Failure is non-fatal: ordinary scanning and downloads remain available.
    const mountedHooks =
      isBilibiliScan &&
      initialTopDocumentId !== undefined &&
      (await hasMountedBilibiliScanHooks(resolvedTabId, expectedUrl, initialTopDocumentId)) &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === initialTopDocumentId;
    assertCurrentScan();
    if (!mountedHooks) {
      if (!isYouTubePage(expectedUrl)) await installMseCaptureHook(resolvedTabId, undefined, ownsCurrentScan);
      assertCurrentScan();
      if (isBilibiliScan) await ensureBilibiliManifestHook(resolvedTabId, expectedUrl, ownsCurrentScan);
    }
    assertCurrentScan();
    if (attempt.adoptedScope) {
      commitExpectedMediaEpoch = attempt.adoptedScope.mediaEpoch;
      await assertScanTabCurrent();
    }
    attempt.discoveryStartedThrough = tabScanRequestOrder;
    const observeTiming = isBilibiliScan && attempt.onTopFrameScanned && attempt.onHistoryManifestScanCommit;
    const networkBeforeScan = observeTiming
      ? readHistoryManifestNetworkScope() ?? readHistoryManifestNetworkScope('absent')
      : undefined;
    let networkPermission: (() => boolean) | undefined;
    if (networkBeforeScan) {
      void observeHistoryManifestNetworkPermission(ownsCurrentScan, networkBeforeScan.mode).then((permission) => {
        networkPermission = permission;
      });
    }
    const active = scanning.activeMedia;
    const documentKey =
      isBilibiliScan && tab.active === false && initialTopDocumentId !== undefined &&
      active?.kind === 'video' && active.frameId === 0 && active.mediaEpoch === scanning.mediaEpoch
        ? scanning.mediaElements.find((media) => media.frameId === 0 &&
            media.elementId === active.elementId &&
            media.lifecycleGeneration === active.lifecycleGeneration)?.documentKey
        : undefined;
    const scanStateHandoff: ScanStateHandoff | undefined = validAgentCommitNonce(documentKey) && scanning.mediaEpoch != null
      ? { documentKey, pageUrl: expectedUrl, mediaEpoch: scanning.mediaEpoch,
          ...(attempt.automaticCompletion && isBilibiliScan && !attempt.adoptedScope &&
            !attempt.joinedObservers && !attempt.manifestDetectorRead && !attempt.readmittedHandoff &&
            attempt.initialScope && attempt.initialScope.documentId === initialTopDocumentId &&
            attempt.initialScope.pageUrl === expectedUrl && attempt.initialScope.mediaEpoch === scanning.mediaEpoch &&
            { completionDetectorOnly: true as const }),
          ...(attempt.passiveSettlement && !attempt.adoptedScope && !attempt.joinedObservers &&
            !attempt.onTopFrameScanned && !attempt.onHistoryManifestScanCommit &&
            attempt.initialScope && attempt.initialScope.documentId === initialTopDocumentId &&
            attempt.initialScope.pageUrl === expectedUrl && attempt.initialScope.mediaEpoch === scanning.mediaEpoch &&
            mediaSettlementRetries.get(resolvedTabId) === attempt.passiveSettlement &&
            (attempt.passiveSettlement.running || attempt.passiveSettlement.timer !== undefined) &&
            { passiveSettlement: true as const }) }
      : undefined;
    const retry = attempt.passiveSettlement;
    if (scanStateHandoff?.completionDetectorOnly && initialTopDocumentId && !observeTiming &&
        !retry && attempt.completionCurrent && !mediaDockManifestReads.has(resolvedTabId)) {
      const current = () => ownsCurrentScan() && !attempt.joinedObservers && !attempt.adoptedScope &&
        !attempt.manifestDetectorRead && !mediaDockManifestReads.has(resolvedTabId) &&
        currentMediaEpoch(resolvedTabId) === scanStateHandoff.mediaEpoch &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) === initialTopDocumentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(initialTopDocumentId);
      if (current()) {
        try {
          const binding = createPassiveReadyBinding(resolvedTabId, initialTopDocumentId, expectedUrl,
            scanStateHandoff.mediaEpoch, current);
          attempt.completionReady = binding;
          scanStateHandoff.completionReadyNonce = binding.nonce;
        } catch { /* Keep the ordinary timer and the local detector comparison. */ }
      }
    }
    if (scanStateHandoff?.passiveSettlement && !attempt.readyOrigin && initialTopDocumentId && retry &&
        (attempt.runningSettlementScan?.() ?? (!retry.running && retry.timer != null)) &&
        !mediaDockManifestReads.has(resolvedTabId)) {
      const { key, timer, nextDelayIndex } = retry;
      const current = () => ownsCurrentScan() && !attempt.adoptedScope && !attempt.joinedObservers &&
        !attempt.manifestDetectorRead && !mediaDockManifestReads.has(resolvedTabId) &&
        mediaSettlementRetries.get(resolvedTabId) === retry && (attempt.runningSettlementScan?.() ?? !retry.running) &&
        retry.key === key && retry.timer === timer && retry.nextDelayIndex === nextDelayIndex &&
        currentMediaEpoch(resolvedTabId) === scanStateHandoff.mediaEpoch &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) === initialTopDocumentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(initialTopDocumentId);
      if (current()) {
        try {
          const binding = createPassiveReadyBinding(resolvedTabId, initialTopDocumentId, expectedUrl,
            scanStateHandoff.mediaEpoch, current);
          attempt.passiveReady = binding;
          scanStateHandoff.passiveReadyNonce = binding.nonce;
        } catch {
          // The ordinary recovery path does not require this challenge.
        }
      }
    }
    const manifestRead = attempt.manifestDetectorRead;
    const manifestDetectorNonce = manifestRead?.manifestDetectorNonce;
    const ownsManifestDetector = () => {
      const route = tabRouteGenerations.get(resolvedTabId);
      return ownsCurrentScan() && !attempt.adoptedScope && !!manifestRead &&
        mediaDockManifestReads.get(resolvedTabId) === manifestRead &&
        manifestRead.documentId === initialTopDocumentId && manifestRead.pageUrl === expectedUrl &&
        route?.documentId === manifestRead.documentId && route.pageUrl === expectedUrl &&
        route.epoch === expectedEpoch && tabFrameDocuments.get(resolvedTabId)?.get(0) === manifestRead.documentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(manifestRead.documentId) &&
        scanStateHandoff?.mediaEpoch === expectedMediaEpoch && currentMediaEpoch(resolvedTabId) === expectedMediaEpoch;
    };
    const prepareManifestHandoff = scanStateHandoff && manifestDetectorNonce && !observeTiming &&
      tab.status === 'complete' && tab.pendingUrl === undefined && ownsManifestDetector()
      ? async () => {
          if (!ownsManifestDetector()) return () => scanStateHandoff;
          // The queued native read narrows only this optional Detector proof.
          // The ordinary handoff and full Worker scan keep their existing guards.
          const beforeRead = tabRouteGenerations.get(resolvedTabId);
          const current = await chrome.tabs.get(resolvedTabId).catch(() => undefined);
          if (current?.id !== resolvedTabId || current.url !== expectedUrl || current.active !== false ||
              current.status !== 'complete' || current.pendingUrl !== undefined)
            return () => scanStateHandoff;
          return () => {
            if (!ownsManifestDetector()) return scanStateHandoff;
            const route = tabRouteGenerations.get(resolvedTabId);
            if (manifestRead?.discoveryOnly && !manifestRead.discovery && route === beforeRead &&
                route?.awaitingAgent === true && expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
                attempt.pendingWritten && attempt.scanId === scanId && !tabNavigationGateTimers.has(resolvedTabId) &&
                !tabsNavigating.has(resolvedTabId) && !Object.hasOwn(route, 'awaitingTabsUntil') &&
                !Object.hasOwn(route, 'awaitingTrailingTabsUntil') && !Object.hasOwn(route, 'provisionalDocumentId')) {
              const deadline = route.awaitingAgentUntil;
              const now = Date.now();
              const sender = mediaDockRecoverySenders.get(manifestRead);
              if (deadline !== undefined && Number.isSafeInteger(deadline) && Number.isSafeInteger(now) &&
                  now >= 0 && now < deadline && deadline - now <= 750 &&
                  sender && sender.id === chrome.runtime.id && sender.documentLifecycle === 'active' &&
                  sender.documentId === initialTopDocumentId && Object.is(sender.frameId, 0) &&
                  sender.url === expectedUrl && sender.tab?.id === resolvedTabId &&
                  sender.tab.url === expectedUrl && sender.tab.active === false &&
                  sender.tab.status === 'complete' && sender.tab.pendingUrl === undefined) {
                manifestRead.pendingDraft = {
                  route, observedAt: now, deadline, mediaEpoch: expectedMediaEpoch, scanId,
                  nonce: manifestDetectorNonce, sender: new WeakRef(sender),
                };
              }
            }
            // A paired route may still need READY to settle registration.
            // Confer this permission only for the exact settled top document.
            const readyRegistered = route?.awaitingAgent === false &&
              !Object.hasOwn(route, 'awaitingAgentUntil') && !Object.hasOwn(route, 'awaitingTabsUntil') &&
              !Object.hasOwn(route, 'awaitingTrailingTabsUntil') && !Object.hasOwn(route, 'provisionalDocumentId') &&
              !tabNavigationGateTimers.has(resolvedTabId) && !tabsNavigating.has(resolvedTabId);
            return { ...scanStateHandoff, manifestDetectorNonce,
              ...(readyRegistered ? { manifestReadyRegistered: true as const } : {}),
            };
          };
        }
      : undefined;
    const readmitted = attempt.readmittedHandoff;
    const prepareReadmittedHandoff = !scanStateHandoff && readmitted &&
      isBilibiliScan && tab.active === false && readmitted.documentId === initialTopDocumentId &&
      readmitted.handoff.pageUrl === expectedUrl ? async () => {
        const current = () => ownsCurrentScan() && readmitted.current();
        if (!current()) return;
        const exact: { documentId: string; confirmedAt?: number } = { documentId: readmitted.documentId };
        const nativeTab = await assertScanTabCurrent(exact);
        if (exact.confirmedAt === undefined || nativeTab.active !== false || !current()) return;
        return () => current() ? readmitted.handoff : undefined;
      } : undefined;
    // A late READY may itself have started this new scan. Perform discovery
    // normally, but let the exact initiating Agent consume its own registration.
    const origin = attempt.readyOrigin;
    const prepareRegisteredHandoff = origin && scanStateHandoff?.passiveSettlement &&
      origin.documentId === initialTopDocumentId && origin.pageUrl === expectedUrl &&
      origin.mediaEpoch === scanStateHandoff.mediaEpoch ? async () => {
        const live = await chrome.tabs.get(resolvedTabId).catch(() => undefined);
        return () => {
          const route = tabRouteGenerations.get(resolvedTabId);
          if (live?.id !== resolvedTabId || live.url !== expectedUrl || live.active !== false ||
              live.status !== 'complete' || live.pendingUrl !== undefined || !ownsCurrentScan() ||
              attempt.adoptedScope || attempt.joinedObservers || !route || route !== origin.route ||
              route.documentId !== origin.documentId || route.pageUrl !== expectedUrl || route.epoch !== expectedEpoch ||
              route.awaitingAgent !== false || Object.hasOwn(route, 'awaitingAgentUntil') ||
              Object.hasOwn(route, 'awaitingTabsUntil') || Object.hasOwn(route, 'awaitingTrailingTabsUntil') ||
              Object.hasOwn(route, 'provisionalDocumentId') || tabNavigationGateTimers.has(resolvedTabId) ||
              tabsNavigating.has(resolvedTabId) || currentMediaEpoch(resolvedTabId) !== origin.mediaEpoch ||
              tabFrameDocuments.get(resolvedTabId)?.get(0) !== origin.documentId ||
              retiredTabDocuments.get(resolvedTabId)?.has(origin.documentId)) return scanStateHandoff;
          return { ...scanStateHandoff, registeredPassiveNonce: origin.nonce };
        };
      } : undefined;
    const prepareScanHandoff = prepareManifestHandoff ?? prepareReadmittedHandoff ?? prepareRegisteredHandoff;
    const assertAgentDispatchCurrent = () => {
      assertCurrentScan();
      const mediaEpoch = attempt.adoptedScope?.mediaEpoch ?? commitExpectedMediaEpoch;
      if (mediaEpoch !== UNKNOWN_MEDIA_EPOCH && (
        currentMediaEpoch(resolvedTabId) !== mediaEpoch ||
        (initialTopDocumentId !== undefined && (
          tabFrameDocuments.get(resolvedTabId)?.get(0) !== initialTopDocumentId ||
          retiredTabDocuments.get(resolvedTabId)?.has(initialTopDocumentId)
        ))
      )) throw new StaleTabOperationError();
    };
    const [results, initialMainWorldManifest, youtubeInspection, pageRequests] = await Promise.all([
      scanDocumentMediaAgents(
        resolvedTabId, { allFrames: true }, undefined, observeTiming ? true : undefined,
        prepareScanHandoff ? undefined : scanStateHandoff, prepareScanHandoff, assertAgentDispatchCurrent,
      ),
      extractValidatedMainWorldManifest(
        resolvedTabId,
        expectedUrl,
        tab.title ?? '当前页面',
        tab.active === false,
      ),
      readYouTubeInspection(resolvedTabId, expectedUrl),
      observeTiming && initialTopDocumentId
        ? beginHistoryManifestPageRequests(resolvedTabId, initialTopDocumentId) : undefined,
    ]);
    assertCurrentScan();
    const agentSnapshots = results
      .filter(
        (
          result,
        ): result is chrome.scripting.InjectionResult<AgentSnapshot> & { result: AgentSnapshot } =>
          Boolean(result.result),
      )
      .map((result) => ({
        ...result.result,
        frameId: result.frameId,
        documentId: result.documentId,
      }));
    const topSnapshot = agentSnapshots.find((snapshot) => snapshot.frameId === 0);
    if (expectedMediaEpoch === UNKNOWN_MEDIA_EPOCH && !attempt.adoptedScope) {
      attempt.coldDiscoveryScope = topSnapshot?.documentId && topSnapshot.pageUrl === expectedUrl
        ? { documentId: topSnapshot.documentId, pageUrl: expectedUrl, mediaEpoch: topSnapshot.mediaEpoch }
        : null;
    }
    const observedAdoption = attempt.adoptedScope;
    if (observedAdoption && (topSnapshot?.documentId !== observedAdoption.documentId ||
        topSnapshot.pageUrl !== observedAdoption.pageUrl || topSnapshot.mediaEpoch !== observedAdoption.mediaEpoch))
      throw new StaleTabOperationError();
    if (topSnapshot?.documentId && topSnapshot.pageUrl === expectedUrl) {
      attempt.onTopFrameScanned?.(topSnapshot.documentId);
    }
    const mainWorldManifest = selectDocumentBoundMainWorldManifest(
      initialMainWorldManifest,
      topSnapshot?.documentId,
    );
    if (initialMainWorldManifest && !mainWorldManifest) throw new StaleTabOperationError();
    const mainWorldAssets = mainWorldManifest?.assets ?? [];
    const providerIdentity = mainWorldProviderIdentity(mainWorldManifest);
    const prior = attempt.mainPredecessor;
    let priorMain: PreLoadingMainComparison | undefined;
    const predecessor: MainWorldSnapshotPredecessor | undefined =
      prior && topSnapshot?.documentId === prior.documentId && topSnapshot.pageUrl === prior.pageUrl &&
      expectedUrl === prior.pageUrl && topSnapshot.mediaEpoch === prior.mediaEpoch && prior.current()
        ? {
            witness: prior.witness,
            observe(stored) {
              priorMain = comparePreLoadingMainSource(stored, initialMainWorldManifest, prior);
            },
          }
        : undefined;
    let snapshotEstimate: MainWorldSnapshotEstimate | undefined;
    const persistedMainWorldAssets = topSnapshot
      ? await mainWorldAssetsFor(
          resolvedTabId,
          expectedUrl,
          topSnapshot.mediaEpoch,
          topSnapshot.documentId,
          providerIdentity,
          mainWorldAssets.length > 0 || initialMainWorldManifest?.exactEmpty
            ? (estimate) => { snapshotEstimate = estimate; }
            : undefined,
          predecessor,
        )
      : [];
    const rawTopSnapshot = topSnapshot;
    if (prior && priorMain && prior.current() && ownsCurrentScan())
      runtimePerformance.count(priorMain === 'current' ? 'agent.historyManifestPreLoadingMainCurrent'
        : priorMain === 'changed' ? 'agent.historyManifestPreLoadingMainChanged'
        : 'agent.historyManifestPreLoadingMainUnavailable');

    if (agentSnapshots.length === 0) throw new Error('网页脚本未返回媒体信息');
    // Enqueue itself invalidates the current receipt, even if the callback rejects.
    assertCurrentScan();
    let manifestCommit: HistoryManifestScanCommit | undefined;
    let scanMutationTicket: object | undefined;
    let state = await serializeTabStateMutation(resolvedTabId, async (mutationTicket) => {
      scanMutationTicket = mutationTicket;
      assertCurrentScan();
      await assertScanTabCurrent();
      assertCurrentScan();
      const topSnapshot = rawTopSnapshot;
      if (
        topSnapshot &&
        siteMediaRouteKey(topSnapshot.pageUrl) !== siteMediaRouteKey(expectedUrl)
      ) {
        throw new StaleTabOperationError();
      }
      for (const snapshot of agentSnapshots) {
        if (
          !registerInjectedFrameDocument(
            resolvedTabId,
            snapshot.frameId,
            snapshot.documentId,
            snapshot.pageUrl,
          )
        ) {
          throw new StaleTabOperationError();
        }
      }
      if (
        initialMainWorldManifest &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) !== initialMainWorldManifest.documentId
      )
        throw new StaleTabOperationError();
      if (
        topSnapshot?.documentId &&
        initialTopDocumentId &&
        topSnapshot.documentId !== initialTopDocumentId
      ) {
        // executeScript has proved that the provisional route now belongs to a
        // different current document. admitFrameDocument intentionally keeps
        // the already allocated route generation but clears the old media
        // epoch; from this point the scan must bind to the new snapshot rather
        // than invalidating itself against the previous player's epoch.
        commitExpectedMediaEpoch = UNKNOWN_MEDIA_EPOCH;
      }
      assertCurrentScan();
      let pairedCertificate = initialMainWorldManifest?.certificate;
      let acceptedMainWorldAssets = mainWorldAssets;
      let acceptedProviderIdentity = providerIdentity;
      let mainChangedBeforeCommit = false;
      let replacedMainSources: ReadonlyMap<string, MediaAsset> | undefined;
      if (
        initialMainWorldManifest?.completeAssetCoverage &&
        pairedCertificate?.pageUrl === expectedUrl &&
        rawTopSnapshot?.documentId &&
        rawTopSnapshot.pageUrl === expectedUrl &&
        providerIdentity &&
        persistedMainWorldAssets.length > 0
      ) {
        const freshUrls = new Set(mainWorldAssets.map((asset) => asset.url));
        if (persistedMainWorldAssets.some((asset) => !freshUrls.has(asset.url))) {
          const previousMain = await readConsumedMainWorldAssets({
            tabId: resolvedTabId,
            pageUrl: rawTopSnapshot.pageUrl,
            documentId: rawTopSnapshot.documentId,
            mediaEpoch: rawTopSnapshot.mediaEpoch,
          });
          assertCurrentScan();
          if (
            previousMain?.providerIdentity === providerIdentity &&
            previousMain.certificate?.timeOrigin === pairedCertificate.timeOrigin
          ) {
            replacedMainSources = replacedMainWorldSources(
              previousMain.assets,
              mainWorldAssets,
              rawTopSnapshot.assets,
            );
            if (replacedMainSources.size > 0) {
              const confirmation = await extractValidatedMainWorldManifest(
                resolvedTabId,
                expectedUrl,
                tab.title ?? '当前页面',
                true,
              );
              assertCurrentScan();
              await assertScanTabCurrent();
              assertCurrentScan();
              if (confirmation && confirmation.documentId !== rawTopSnapshot.documentId) {
                throw new StaleTabOperationError();
              }
              if (
                !confirmation?.completeAssetCoverage ||
                !sameSessionSnapshot(pairedCertificate, confirmation.certificate) ||
                confirmation.manifest.assets.length !== mainWorldAssets.length ||
                confirmation.manifest.assets.some(
                  (asset, index) => asset.url !== mainWorldAssets[index]?.url,
                )
              ) {
                // The isolated snapshot can still settle. Do not publish or
                // save a MAIN observation that changed before reconciliation.
                replacedMainSources = undefined;
                pairedCertificate = undefined;
                acceptedMainWorldAssets = [];
                acceptedProviderIdentity = undefined;
                mainChangedBeforeCommit = true;
              }
            }
          }
        }
      }
      const effectiveMainWorldAssets = mergeValidatedMainWorldAssets(
        persistedMainWorldAssets,
        acceptedMainWorldAssets,
      );
      const snapshots = mergeMainWorldAssetsIntoSnapshots(agentSnapshots, effectiveMainWorldAssets);
      // Keep this intermediate state private inside the tab queue. Provider,
      // inspection and artwork binding below produce the one committed result.
      let previousState: TabMediaState | undefined;
      const merged = await mergeAgentSnapshots(
        resolvedTabId,
        snapshots,
        {
          pageUrl: expectedUrl,
          pageTitle: tab.title ?? '当前页面',
        },
        async (next, previous) => {
          previousState = previous;
          return next;
        },
        replacedMainSources,
      );
      assertCurrentScan();
      await assertScanTabCurrent();
      assertCurrentScan();
      const previousProviderIdentity = previousState?.providerIdentity;
      const effectiveProviderIdentity =
        acceptedProviderIdentity ??
        (previousProviderIdentity &&
        topSnapshot?.documentId != null &&
        topSnapshot.documentId === initialTopDocumentId &&
        previousState?.mediaEpoch === topSnapshot.mediaEpoch &&
        sameActiveMediaIdentity(previousState.activeMedia, topSnapshot.activeMedia) &&
        providerIdentityMatchesPage(expectedUrl, previousProviderIdentity)
          ? previousProviderIdentity
          : undefined);
      const boundState: TabMediaState = {
        ...merged,
        ...(effectiveProviderIdentity ? { providerIdentity: effectiveProviderIdentity } : {}),
      };
      if (expectedMediaEpoch === UNKNOWN_MEDIA_EPOCH) attempt.coldDiscoveryScope = null;
      const adopted = attempt.adoptedScope;
      if (adopted && (boundState.pageUrl !== adopted.pageUrl || boundState.mediaEpoch !== adopted.mediaEpoch))
        throw new StaleTabOperationError();
      if (
        youtubeInspection &&
        (!youtubeInspection.documentId || youtubeInspection.documentId === topSnapshot?.documentId)
      )
        boundState.youtube = youtubeInspection.view;
      else delete boundState.youtube;
      if (!effectiveProviderIdentity) delete boundState.providerIdentity;
      delete boundState.artwork;
      const boundArtwork = validateBoundMediaArtwork(topSnapshot?.artwork, boundState);
      if (boundArtwork) boundState.artwork = boundArtwork;
      const documentId = topSnapshot?.documentId;
      const assertScanOwner = () => {
        if (
          !documentId ||
          !ownsCurrentScan() ||
          navigationEpoch(resolvedTabId) !== expectedEpoch ||
          tabsNavigating.has(resolvedTabId) ||
          (commitExpectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
            currentMediaEpoch(resolvedTabId) !== commitExpectedMediaEpoch) ||
          retiredTabDocuments.get(resolvedTabId)?.has(documentId) ||
          tabFrameDocuments.get(resolvedTabId)?.get(0) !== documentId
        )
          throw new StaleTabOperationError();
      };
      const savedState = documentId
        ? await setOwnedCatalogTabState(
            boundState,
            {
              tabId: resolvedTabId,
              documentId,
              pageUrl: boundState.pageUrl,
              mediaEpoch: boundState.mediaEpoch ?? 0,
            },
            assertScanOwner,
          )
        : await setTabState(boundState);
      assertCurrentScan();
      await assertScanTabCurrent();
      assertCurrentScan();
      if (
        documentId &&
        providerIdentity &&
        pairedCertificate &&
        initialMainWorldManifest?.exactEmpty &&
        effectiveMainWorldAssets.length === 0
      ) {
        await saveEmptyMainWorldSource(
          {
            tabId: resolvedTabId,
            documentId,
            pageUrl: savedState.pageUrl,
            mediaEpoch: savedState.mediaEpoch ?? 0,
          },
          providerIdentity,
          pairedCertificate,
          assertScanOwner,
          snapshotEstimate,
        );
      } else if (!mainChangedBeforeCommit) {
        retireEmptyMainWorldSource(resolvedTabId);
        await rememberMainWorldAssets(
          resolvedTabId,
          savedState,
          acceptedMainWorldAssets.length ? acceptedMainWorldAssets : effectiveMainWorldAssets,
          documentId,
          effectiveProviderIdentity,
          acceptedMainWorldAssets.length ? assertScanOwner : undefined,
          acceptedMainWorldAssets.length ? pairedCertificate : undefined,
          snapshotEstimate,
        );
      }
      assertCurrentScan();
      await assertScanTabCurrent();
      assertCurrentScan();
      if (attempt.onHistoryManifestScanCommit && documentId && initialMainWorldManifest?.documentId === documentId &&
          topSnapshot?.pageUrl === expectedUrl && savedState.pageUrl === expectedUrl &&
          savedState.mediaEpoch !== undefined && savedState.mediaEpoch === topSnapshot.mediaEpoch &&
          providerIdentity && pairedCertificate?.complete === true && !mainChangedBeforeCommit) {
        const empty = initialMainWorldManifest.exactEmpty === true && effectiveMainWorldAssets.length === 0;
        if (empty || (initialMainWorldManifest.completeAssetCoverage && acceptedMainWorldAssets.length > 0)) {
          const frames = historyManifestFrames(results);
          const observations = observeTiming && frames ? results.map(({ frameId, documentId, result }) => ({ frameId, documentId,
              result: result?.observedFrameTiming
                ? { complete: true as const, pageUrl: result.pageUrl, ...result.observedFrameTiming }
                : { complete: false as const },
            })) : undefined;
          const observedTiming = observations && frames
            ? historyManifestFrameTiming(observations, frames) : undefined;
          const frameTiming =
            observedTiming?.[0]?.[1] === pairedCertificate.timeOrigin ? observedTiming : undefined;
          const scanIds = frameTiming && results.flatMap(({ frameId, result }) => {
            const id = result?.observedFrameTiming?.scanId;
            return validAgentCommitNonce(id) ? [[frameId, id] as [number, string]] : [];
          });
          const completeScanIds = scanIds && scanIds.length === frames?.length &&
            new Set(scanIds.map(([, id]) => id)).size === scanIds.length ? scanIds : undefined;
          const framePlaybackObserved = completeScanIds &&
            results.every(({ result }) => result?.observedFrameTiming?.playbackObserved === true);
          const frameTree = frameTiming && observations && frames
            ? historyManifestFrameTree(observations, frames) : undefined;
          const frameOwnerCoverage = observations && historyManifestFrameOwners(observations, frameTree);
          manifestCommit = { documentId, pageUrl: savedState.pageUrl, mediaEpoch: savedState.mediaEpoch,
            providerIdentity, certificate: pairedCertificate, empty, ...(frames && { frames }),
            ...(frameTiming && { frameTiming }),
            ...(frameTree && { frameTree }),
            ...(frameOwnerCoverage !== undefined && { frameOwnerCoverage }),
            ...(completeScanIds && { frameScanIds: completeScanIds }),
            ...(framePlaybackObserved && { framePlaybackObserved: true as const }),
            ...(pageRequests && initialTopDocumentId === documentId && pageRequests.observation.pageUrl === expectedUrl &&
              pageRequests.observation.timeOrigin === pairedCertificate.timeOrigin && { pageRequests }) };
        }
      }
      if (manifestCommit && attempt.manifestDetectorRead && rawTopSnapshot?.scanStateRecoveryId &&
          savedState.mediaEpoch === rawTopSnapshot.mediaEpoch) {
        try {
          // Observe the projection using the scan's inputs. It does not grant
          // receipt authority or establish that a later MAIN source is unchanged.
          const eventActiveMedia = activeMediaForRoute(expectedUrl, rawTopSnapshot.mediaEpoch, rawTopSnapshot.activeMedia);
          const mediaMatches = !savedState.activeMedia || !eventActiveMedia ||
            sameActiveMediaIdentity(savedState.activeMedia, eventActiveMedia, true);
          const same = mediaMatches && sameAgentCatalogProjection(savedState, projectAgentFrameState({
            tabId: resolvedTabId, pageUrl: expectedUrl, tabTitle: tab.title, frameId: 0,
            event: rawTopSnapshot, current: savedState, eventActiveMedia, mediaEpochAdvanced: false,
            mainAssets: acceptedMainWorldAssets.length ? acceptedMainWorldAssets : effectiveMainWorldAssets,
            now: Date.now(),
          }));
          runtimePerformance.count(same ? 'agent.scanRecoveryProjectionEquivalent' : 'agent.scanRecoveryProjectionChanged');
        } catch {
          // Missing diagnostic evidence leaves ordinary recovery available.
        }
      }
      return savedState;
    });
    assertCurrentScan();
    const adopted = attempt.adoptedScope;
    const exact: { documentId: string; confirmedAt?: number } | undefined =
      topSnapshot?.documentId &&
      topSnapshot.pageUrl === expectedUrl &&
      state.pageUrl === expectedUrl
        ? { documentId: topSnapshot.documentId }
        : undefined;
    const routeBeforeRead = tabRouteGenerations.get(resolvedTabId);
    const confirmedTab = await assertScanTabCurrent(exact);
    assertCurrentScan();
    // Only the same route marker may use the exact native confirmation to retire an expired pair.
    const confirmedAt =
      exact &&
      tabRouteGenerations.get(resolvedTabId) === routeBeforeRead &&
      navigationEpoch(resolvedTabId) === expectedEpoch &&
      !tabsNavigating.has(resolvedTabId) &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === exact.documentId &&
      !retiredTabDocuments.get(resolvedTabId)?.has(exact.documentId)
        ? exact.confirmedAt
        : undefined;
    if (
      !bindCurrentRouteGenerationCommit(
        resolvedTabId,
        state.pageUrl,
        expectedEpoch,
        topSnapshot?.documentId,
        confirmedAt,
      )
    ) {
      throw new StaleTabOperationError();
    }
    // Keep the marker this scan committed, before awaited delivery can replace it.
    const coverageRoute = tabRouteGenerations.get(resolvedTabId);
    if (state.mediaEpoch != null) tabMediaEpochs.set(resolvedTabId, state.mediaEpoch);
    // Initial SSR __playinfo__ can be valid without any playurl-ready event.
    // Send only the independently admitted public identity to this exact Agent
    // document, then revalidate its metadata reply against the newest owner.
    const artworkIdentity =
      topSnapshot && !state.artwork
        ? createMediaArtworkIdentity(
            topSnapshot,
            state,
            topSnapshot.documentId,
            tabFrameDocuments.get(resolvedTabId)?.get(0),
          )
        : undefined;
    if (artworkIdentity) {
      let artworkDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const response = await Promise.race([
          backgroundWorkflowActivity.task(() =>
            chrome.tabs.sendMessage(
              resolvedTabId,
              {
                type: 'AGENT_BIND_ARTWORK_IDENTITY',
                binding: artworkIdentity,
              } satisfies AgentRequest,
              { documentId: topSnapshot!.documentId! },
            ),
          ) as Promise<ApiResponse<AgentSnapshot> | undefined>,
          new Promise<undefined>((resolve) => {
            artworkDeadline = backgroundWorkflowActivity.setTimeout(
              () => resolve(undefined),
              1_500,
            );
          }),
        ]);
        if (response?.ok && response.data) {
          assertCurrentScan();
          // This scan's artwork update gets its own FIFO ticket. Only the
          // uninterrupted scan can carry its proof forward to that ticket.
          const advanceScanTicket =
            currentAgentStateCommitMutationGeneration(resolvedTabId, scanMutationTicket) !== undefined;
          let artworkMutationTicket: object | undefined;
          state = await serializeTabStateMutation(resolvedTabId, async (ticket) => {
            artworkMutationTicket = ticket;
            if (
              !ownsCurrentScan() ||
              tabFrameDocuments.get(resolvedTabId)?.get(0) !== topSnapshot!.documentId
            )
              throw new StaleTabOperationError();
            await assertScanTabCurrent();
            const current = await getTabState(resolvedTabId);
            if (!current) throw new StaleTabOperationError();
            if (
              !ownsCurrentScan() ||
              (adopted && (current.pageUrl !== adopted.pageUrl || current.mediaEpoch !== adopted.mediaEpoch)) ||
              tabFrameDocuments.get(resolvedTabId)?.get(0) !== topSnapshot!.documentId
            )
              throw new StaleTabOperationError();
            const artwork = validateMediaArtworkIdentityReply(
              response.data,
              artworkIdentity,
              current,
            );
            if (!artwork) return current;
            const next: TabMediaState = { ...current, artwork };
            if (adopted) await setOwnedTabState(next, assertCurrentScan);
            else await setTabState(next);
            return next;
          });
          if (advanceScanTicket) scanMutationTicket = artworkMutationTicket;
        }
      } catch (error) {
        if (error instanceof StaleTabOperationError) throw error;
        // Optional artwork must not turn a successful media scan into failure.
      } finally {
        if (artworkDeadline) backgroundWorkflowActivity.clearTimeout(artworkDeadline);
      }
    }
    assertCurrentScan();
    await updateBadge(resolvedTabId, state);
    assertCurrentScan();
    await assertScanTabCurrent();
    await broadcast({ type: 'TAB_STATE_UPDATED', state }, ownsCurrentScan);
    assertCurrentScan();
    const networkDrain = drainPendingNetworkAssets(resolvedTabId, state).then(
      () => true,
      () => { runtimePerformance.count('pending.failure'); return false; },
    );
    scheduleMediaDockSnapshot(resolvedTabId);
    reconcileMediaSettlementRetry(resolvedTabId, state);
    if (resourceCenterPresence.has(resolvedTabId)) {
      await setMediaDockSuppressed(resolvedTabId, true);
    }
    if (manifestCommit && confirmedAt !== undefined && ownsCurrentScan() && state.status === 'ready' &&
        state.pageUrl === manifestCommit.pageUrl && state.mediaEpoch === manifestCommit.mediaEpoch &&
        navigationEpoch(resolvedTabId) === expectedEpoch && !tabsNavigating.has(resolvedTabId) &&
        tabFrameDocuments.get(resolvedTabId)?.get(0) === manifestCommit.documentId &&
        !retiredTabDocuments.get(resolvedTabId)?.has(manifestCommit.documentId)) {
      const network = networkBeforeScan && readHistoryManifestNetworkScope(networkBeforeScan.mode);
      if (network && networkBeforeScan && networkPermission?.() &&
          sameSettledHistoryManifestNetwork(networkBeforeScan, network))
        manifestCommit.network = { ...network, permissionCurrent: networkPermission };
      manifestCommit.networkDrain = networkDrain;
      attempt.onHistoryManifestScanCommit?.(manifestCommit);
    }
    const recoveryId = topSnapshot?.scanStateRecoveryId;
    const recoveryDocument = topSnapshot?.documentId;
    const recoveryRoute = tabRouteGenerations.get(resolvedTabId);
    if (
      isBilibiliScan &&
      typeof recoveryId === 'string' &&
      validAgentCommitNonce(recoveryId) &&
      recoveryDocument &&
      confirmedAt !== undefined &&
      state.status === 'ready' &&
      state.pageUrl === expectedUrl &&
      topSnapshot.pageUrl === expectedUrl &&
      state.mediaEpoch != null &&
      state.mediaEpoch === topSnapshot.mediaEpoch &&
      state.mediaEpoch === currentMediaEpoch(resolvedTabId) &&
      ownsCurrentScan() &&
      recoveryRoute?.documentId === recoveryDocument &&
      recoveryRoute.pageUrl === expectedUrl &&
      recoveryRoute.epoch === expectedEpoch &&
      !Object.hasOwn(recoveryRoute, 'provisionalDocumentId') &&
      !Object.hasOwn(recoveryRoute, 'awaitingTabsUntil') &&
      !Object.hasOwn(recoveryRoute, 'awaitingTrailingTabsUntil') &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === recoveryDocument &&
      !retiredTabDocuments.get(resolvedTabId)?.has(recoveryDocument)
    ) {
      // The scan's write and final ownership checks precede this nudge. Never
      // reinject to deliver it: the exact document can use its own fallback.
      const request = { type: 'AGENT_RECOVER_SCAN_STATE', recoveryId,
        pageUrl: state.pageUrl, mediaEpoch: topSnapshot.mediaEpoch } satisfies AgentRequest;
      const completion = !attempt.joinedObservers && !attempt.adoptedScope &&
        !attempt.manifestDetectorRead && !attempt.passiveReady ? attempt.completionReady : undefined;
      const completionSender = completion?.senderFor(topSnapshot);
      if (recoveryRoute.awaitingAgent === false && !Object.hasOwn(recoveryRoute, 'awaitingAgentUntil')) {
        const admission = attempt.manifestDetectorRead;
        const passive = !admission ? attempt.passiveReady : undefined;
        const sender = admission
          ? topSnapshot.scanStateRecoveryPublication && mediaDockRecoverySenders.get(admission)
          : passive?.senderFor(topSnapshot) ?? completionSender;
        const ownsRecovery = () => ownsCurrentScan() &&
          mediaDockManifestReads.get(resolvedTabId) === admission &&
          tabRouteGenerations.get(resolvedTabId) === recoveryRoute &&
          currentMediaEpoch(resolvedTabId) === request.mediaEpoch &&
          !tabsNavigating.has(resolvedTabId) &&
          tabFrameDocuments.get(resolvedTabId)?.get(0) === recoveryDocument &&
          !retiredTabDocuments.get(resolvedTabId)?.has(recoveryDocument);
        const settlementCurrent = sender && scanMutationTicket &&
          confirmedTab.active === false && confirmedTab.status === 'complete' && ownsRecovery()
          ? scanRecoverySettlementScope(resolvedTabId, assessStateSettlement(resolvedTabId, state),
              passive ? attempt.runningSettlementScan : undefined)
          : undefined;
        const ownsReceipt = () => settlementCurrent?.() === true && ownsRecovery() &&
          (!completion || (attempt.completionReady === completion && completion.senderFor(topSnapshot) === sender)) &&
          (!passive || (attempt.passiveReady === passive && passive.senderFor(topSnapshot) === sender));
        const scanCommit = sender && scanMutationTicket && settlementCurrent
          ? await prepareScanRecoveryReceipt(sender, topSnapshot, state, recoveryDocument, confirmedTab.title,
              scanMutationTicket, networkDrain, ownsReceipt)
          : undefined;
        void backgroundWorkflowActivity.task(async () => {
          const offer = scanCommit && ownsReceipt() &&
            currentAgentStateCommitMutationGeneration(resolvedTabId, scanMutationTicket) === scanCommit.receipt.sourceGeneration;
          if (completion && topSnapshot.scanStateRecoveryPublication && !offer) return;
          await chrome.tabs.sendMessage(resolvedTabId, offer ? { ...request, scanCommit } : request,
            { documentId: recoveryDocument });
        }).catch(() => undefined);
      } else {
        const pairing = attempt.pairingRecovery ?? (completionSender && attempt.completionCurrent
          ? { recipient: { documentId: recoveryDocument, pageUrl: expectedUrl }, current: attempt.completionCurrent }
          : undefined);
        const deadline = recoveryRoute.awaitingAgentUntil;
        if (
          pairing?.recipient.documentId === recoveryDocument &&
          pairing.recipient.pageUrl === expectedUrl &&
          recoveryRoute.awaitingAgent === true &&
          deadline !== undefined &&
          Number.isSafeInteger(deadline)
        ) {
          let generation = agentStateCommitRuntime.sourceGeneration(resolvedTabId);
          if (generation !== undefined) {
            let route = recoveryRoute;
            const current = () =>
              pairing.current() &&
              !attempt.expired &&
              tabScanIds.get(resolvedTabId) === scanId &&
              navigationEpoch(resolvedTabId) === expectedEpoch &&
              currentMediaEpoch(resolvedTabId) === request.mediaEpoch &&
              !tabsNavigating.has(resolvedTabId) &&
              tabRouteGenerations.get(resolvedTabId) === route &&
              tabFrameDocuments.get(resolvedTabId)?.get(0) === recoveryDocument &&
              !retiredTabDocuments.get(resolvedTabId)?.has(recoveryDocument) &&
              generation !== undefined &&
              agentStateCommitRuntime.sourceGeneration(resolvedTabId) === generation;
            const admission = attempt.manifestDetectorRead;
            const sender = topSnapshot.scanStateRecoveryPublication && admission &&
              mediaDockManifestReads.get(resolvedTabId) === admission ? mediaDockRecoverySenders.get(admission) : completionSender;
            const pending = sender && scanMutationTicket && confirmedTab.active === false &&
              confirmedTab.status === 'complete' && current() && assessStateSettlement(resolvedTabId, state).status === 'complete'
              ? { sender, snapshot: new WeakRef<AgentSnapshot>(topSnapshot), state: new WeakRef(state),
                  mutationTicket: scanMutationTicket, networkDrain }
              : undefined;
            const prepare = pending ? (live: chrome.tabs.Tab, ownsWake: () => boolean) => prepareScanRecoveryAfterPairing(
              pending, live, recoveryDocument, expectedEpoch, deadline, ownsWake, (at) => {
                if (!ownsWake() || !bindCurrentRouteGenerationCommit(resolvedTabId, request.pageUrl,
                    expectedEpoch, recoveryDocument, at)) return false;
                route = tabRouteGenerations.get(resolvedTabId) ?? route;
                generation = agentStateCommitRuntime.sourceGeneration(resolvedTabId);
                return current() && route.awaitingAgent === false && !Object.hasOwn(route, 'awaitingAgentUntil');
              },
            ) : undefined;
            if (completionSender) {
              if (prepare) schedulePairedStateWake(resolvedTabId, recoveryDocument, deadline,
                request, current, prepare, false, true, undefined, scanId);
            } else schedulePairedStateWake(resolvedTabId, recoveryDocument, deadline,
              request, current, prepare, false, false, undefined, scanId);
          }
        }
      }
    }
    if (adopted) assertCurrentScan();
    if (
      isBilibiliScan &&
      tab.active === false &&
      confirmedTab.active === false &&
      confirmedTab.status === 'complete' &&
      attempt.scanAdmission &&
      attempt.discoveryStartedThrough !== undefined &&
      confirmedAt !== undefined &&
      topSnapshot?.documentId &&
      topSnapshot.pageUrl === expectedUrl &&
      state.status === 'ready' &&
      state.tabId === resolvedTabId &&
      state.pageUrl === expectedUrl &&
      state.mediaEpoch != null &&
      state.mediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
      state.mediaEpoch === topSnapshot.mediaEpoch &&
      state.mediaEpoch === currentMediaEpoch(resolvedTabId) &&
      ownsCurrentScan() &&
      coverageRoute?.documentId === topSnapshot.documentId &&
      coverageRoute.pageUrl === expectedUrl &&
      coverageRoute.epoch === expectedEpoch &&
      coverageRoute === tabRouteGenerations.get(resolvedTabId) &&
      tabFrameDocuments.get(resolvedTabId)?.get(0) === topSnapshot.documentId &&
      !retiredTabDocuments.get(resolvedTabId)?.has(topSnapshot.documentId)
    ) {
      const pendingScan = attempt.pendingWritten && initialTopDocumentId === topSnapshot.documentId &&
        scanning.status === 'scanning' && scanning.tabId === resolvedTabId && scanning.pageUrl === expectedUrl &&
        scanning.scanPendingId && (scanning.mediaEpoch === undefined || scanning.mediaEpoch === state.mediaEpoch)
        ? { id: scanning.scanPendingId, mediaEpoch: scanning.mediaEpoch }
        : undefined;
      completedTopScanCoverage.set(state, {
        documentId: topSnapshot.documentId,
        mediaEpoch: state.mediaEpoch,
        navigationEpoch: expectedEpoch,
        scanId,
        discoveryStartedThrough: attempt.discoveryStartedThrough,
        route: coverageRoute,
        admission: new WeakRef(attempt.scanAdmission),
        ...(pendingScan && { pendingScan }),
        ...(manifestCommit && { historyManifest: manifestCommit }),
      });
      if (!adopted) recordSettledDockDiscovery(resolvedTabId, state, attempt.discoveryStartedThrough);
    }
    return state;
  } catch (error) {
    if (error instanceof StaleTabOperationError) throw error;
    assertCurrentScan();
    let failed: TabMediaState;
    try {
      failed = await serializeTabStateMutation(resolvedTabId, async () => {
        assertCurrentScan();
        await assertScanTabCurrent();
        const quotaFailure = !!scanning.scanPendingId && isSessionQuotaError(error);
        // Capture publication can preserve the pending ID but replace the split
        // catalog with a legacy record. Use the format actually read under FIFO.
        const observed = quotaFailure
          ? await getTabStateWithCatalogOwner(resolvedTabId)
          : { state: await getTabState(resolvedTabId), owner: undefined };
        const current = observed.state;
        assertCurrentScan();
        const adopted = attempt.adoptedScope;
        if (adopted &&
            (!current || current.pageUrl !== adopted.pageUrl ||
              (current.mediaEpoch !== adopted.mediaEpoch &&
                (current.mediaEpoch !== undefined || !scanning.scanPendingId ||
                  current.scanPendingId !== scanning.scanPendingId))))
          throw new StaleTabOperationError();
        if (
          quotaFailure && (
            current?.status !== 'scanning' || current.scanPendingId !== scanning.scanPendingId ||
            current.pageUrl !== expectedUrl
          )
        ) throw error;
        const assertFailureOwner = () => {
          assertCurrentScan();
          if (quotaFailure && initialTopDocumentId && (
            tabFrameDocuments.get(resolvedTabId)?.get(0) !== initialTopDocumentId ||
            retiredTabDocuments.get(resolvedTabId)?.has(initialTopDocumentId) ||
            (expectedMediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
              currentMediaEpoch(resolvedTabId) !== expectedMediaEpoch)
          )) throw new StaleTabOperationError();
        };
        // A legacy rewrite would copy all retained assets into the head, which
        // may exceed the very quota that rejected the new catalog.
        if (quotaFailure && current && observed.owner) {
          if (!initialTopDocumentId || observed.owner.documentId !== initialTopDocumentId)
            throw new StaleTabOperationError();
          const saved = await settleCatalogScanQuotaError(current, initialTopDocumentId, assertFailureOwner);
          await assertScanTabCurrent();
          assertCurrentScan();
          return saved;
        }
        const next: TabMediaState = {
          ...(current?.pageUrl === expectedUrl ? current : scanning),
          scannedAt: Date.now(),
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        };
        delete next.scanPendingId;
        if (adopted || (quotaFailure && initialTopDocumentId))
          await setOwnedTabState(next, assertFailureOwner);
        else await setTabState(next);
        assertCurrentScan();
        await assertScanTabCurrent();
        assertCurrentScan();
        return next;
      });
    } catch (commitError) {
      if (commitError instanceof StaleTabOperationError) throw commitError;
      throw error;
    }
    await assertScanTabCurrent();
    await updateBadge(resolvedTabId, failed);
    await assertScanTabCurrent();
    await broadcast({ type: 'TAB_STATE_UPDATED', state: failed }, ownsCurrentScan);
    throw error;
  }
}

async function scanCompletedBilibiliTab(
  tabId: number, pageUrl: string, ownsCompletion: () => boolean, completedTab?: chrome.tabs.Tab,
): Promise<void> {
  const completionOrder = ++tabScanRequestOrder;
  const epoch = navigationEpoch(tabId);
  const observationRun = runtimePerformance.observationRun();
  const observePendingManifest = observationRun !== undefined;
  const readCompletedTab = async () => chrome.tabs.get(tabId).catch(() => undefined);
  const matchesCompletedTab = (tab: chrome.tabs.Tab | undefined): tab is chrome.tabs.Tab => tab?.id === tabId &&
    tab.url === pageUrl && tab.status === 'complete' && tab.active === false;
  const pendingNavigation = (tab: chrome.tabs.Tab | undefined) =>
    tab?.pendingUrl !== undefined || tab?.status === 'loading';
  const earlyLoading = observePendingManifest ? undefined : sameAddressLoadingDocuments.get(tabId);
  const earlyRoute = earlyLoading && tabRouteGenerations.get(tabId);
  const ownsEarlyLoading = () => earlyLoading !== undefined && earlyLoading.epoch === epoch &&
    earlyLoading.pageUrl === pageUrl && earlyLoading.mediaEpoch !== UNKNOWN_MEDIA_EPOCH &&
    !earlyLoading.readmitted && sameAddressLoadingDocuments.get(tabId) === earlyLoading &&
    earlyRoute?.documentId === earlyLoading.documentId && tabRouteGenerations.get(tabId) === earlyRoute &&
    !tabsNavigating.has(tabId) && !tabFrameDocuments.get(tabId)?.get(0) &&
    retiredTabDocuments.get(tabId)?.has(earlyLoading.documentId) === true;
  let earlyMount: Awaited<ReturnType<typeof ensureDocumentMediaAgentMounted>>;
  let earlyTab: chrome.tabs.Tab | undefined;
  let probedEarlyLoading = false;
  if (earlyLoading && ownsEarlyLoading()) {
    // Both callers pass their latest native read without an intervening await.
    // It admits only the exact mount; read Chrome again before readmission.
    const nativeTab = matchesCompletedTab(completedTab) && !pendingNavigation(completedTab)
      ? completedTab : await readCompletedTab();
    if (navigationEpoch(tabId) !== epoch || !ownsCompletion()) return;
    if (pendingNavigation(nativeTab)) return;
    if (matchesCompletedTab(nativeTab) && ownsEarlyLoading()) {
      // For a known retired top, get the mount and optional handoff in one
      // probe. A missing/replaced Agent still needs the ordinary mount path.
      probedEarlyLoading = true;
      const confirmed = await ensureDocumentMediaAgentMounted(tabId, 0, pageUrl, false, earlyLoading.documentId, true)
        .catch(() => undefined);
      if (navigationEpoch(tabId) !== epoch || !ownsCompletion()) return;
      if (confirmed?.documentId === earlyLoading.documentId && !confirmed.installed && ownsEarlyLoading()) {
        earlyMount = confirmed;
        earlyTab = nativeTab;
      }
    }
  }
  const mounted = earlyMount ?? await ensureDocumentMediaAgentMounted(tabId, 0, pageUrl, observePendingManifest);
  if (navigationEpoch(tabId) !== epoch || !ownsCompletion()) return;
  const loadingDocument = sameAddressLoadingDocuments.get(tabId);
  const previousReadmission = loadingDocument?.readmitted;
  let retainedReadmission: typeof previousReadmission;
  const releaseLoadingDocument = () => {
    if (loadingDocument && sameAddressLoadingDocuments.get(tabId) === loadingDocument &&
        loadingDocument.readmitted === (retainedReadmission ?? previousReadmission))
      sameAddressLoadingDocuments.delete(tabId);
  };
  let readmittedMediaEpoch: number | undefined;
  let readmittedHandoff: ReadmittedScanHandoff | undefined;
  let mainBeforeLoading: ConsumedMainSourceWitness | undefined;
  if (loadingDocument && (!probedEarlyLoading || loadingDocument !== earlyLoading || earlyMount) &&
      loadingDocument.epoch === epoch && loadingDocument.pageUrl === pageUrl &&
      mounted && !mounted.installed && mounted.documentId === loadingDocument.documentId) {
    const route = tabRouteGenerations.get(tabId);
    const sameLoadingScope = () => {
      if (sameAddressLoadingDocuments.get(tabId) !== loadingDocument ||
          loadingDocument.readmitted !== previousReadmission || tabRouteGenerations.get(tabId) !== route ||
          tabsNavigating.has(tabId)) return false;
      const documentId = tabFrameDocuments.get(tabId)?.get(0);
      const retired = retiredTabDocuments.get(tabId)?.has(mounted.documentId) === true;
      if (!previousReadmission) return !documentId && retired;
      const mediaEpoch = currentMediaEpoch(tabId);
      return route === previousReadmission.route && documentId === mounted.documentId && !retired &&
        !previousReadmission.ownsCompletion() &&
        (mediaEpoch === UNKNOWN_MEDIA_EPOCH || mediaEpoch === previousReadmission.handoff.mediaEpoch);
    };
    if (route?.documentId === mounted.documentId && sameLoadingScope()) {
      const exactMount = earlyMount === mounted && ownsEarlyLoading();
      const nativeTab = exactMount ? earlyTab : await readCompletedTab();
      if (!ownsCompletion() || navigationEpoch(tabId) !== epoch) return;
      if (pendingNavigation(nativeTab)) {
        if (previousReadmission) releaseLoadingDocument();
        return;
      }
      if (matchesCompletedTab(nativeTab) && sameLoadingScope()) {
        // Re-probe even after a prior completion registered the top. A live
        // same-address document can still be replaced before Chrome reports it.
        const confirmed = exactMount ? mounted : await ensureDocumentMediaAgentMounted(tabId, 0, pageUrl, false, mounted.documentId, true)
          .catch(() => undefined);
        if (!ownsCompletion() || navigationEpoch(tabId) !== epoch) return;
        if (confirmed?.documentId === mounted.documentId && !confirmed.installed && sameLoadingScope()) {
          const currentTab = await readCompletedTab();
          if (!ownsCompletion() || navigationEpoch(tabId) !== epoch) return;
          if (pendingNavigation(currentTab)) {
            if (previousReadmission) releaseLoadingDocument();
            return;
          }
          if (matchesCompletedTab(currentTab) && sameLoadingScope() &&
              (previousReadmission || registerInjectedFrameDocument(tabId, 0, mounted.documentId, pageUrl))) {
            if (!previousReadmission) {
              readmittedMediaEpoch = loadingDocument.mediaEpoch;
              mainBeforeLoading = loadingDocument.mainBeforeLoading;
              runtimePerformance.count('agent.historyManifestTopReadmitted');
            }
            const handoff = confirmed.readmittedScanHandoff;
            const readmittedRoute = tabRouteGenerations.get(tabId);
            if (handoff?.readmitted && handoff.pageUrl === pageUrl &&
                loadingDocument.mediaEpoch !== UNKNOWN_MEDIA_EPOCH && handoff.mediaEpoch === loadingDocument.mediaEpoch &&
                readmittedRoute?.documentId === mounted.documentId &&
                (!previousReadmission || sameSessionSnapshot(previousReadmission.handoff, handoff))) {
              readmittedMediaEpoch = loadingDocument.mediaEpoch;
              mainBeforeLoading = loadingDocument.mainBeforeLoading;
              const claim = { route: readmittedRoute, handoff, ownsCompletion };
              loadingDocument.readmitted = retainedReadmission = claim;
              readmittedHandoff = {
                documentId: mounted.documentId,
                handoff,
                admissionTab: currentTab,
                current: () => {
                  const liveMediaEpoch = currentMediaEpoch(tabId);
                  return ownsCompletion() && navigationEpoch(tabId) === epoch &&
                    sameAddressLoadingDocuments.get(tabId) === loadingDocument && loadingDocument.readmitted === claim &&
                    tabRouteGenerations.get(tabId) === readmittedRoute && !tabsNavigating.has(tabId) &&
                    tabFrameDocuments.get(tabId)?.get(0) === mounted.documentId &&
                    !retiredTabDocuments.get(tabId)?.has(mounted.documentId) &&
                    (liveMediaEpoch === UNKNOWN_MEDIA_EPOCH || liveMediaEpoch === handoff.mediaEpoch);
                },
              };
            }
          }
        }
      }
    }
  }
  if (!retainedReadmission && !previousReadmission?.ownsCompletion()) releaseLoadingDocument();
  if (!mounted || mounted.installed) {
    if (!mounted) {
      await ensureMediaAgent(tabId, 0);
      if (navigationEpoch(tabId) !== epoch || !ownsCompletion()) return;
    }
    await scanTab(tabId).catch(() => undefined);
    return;
  }
  let pendingCompletion: HistoryManifestCompletion | undefined;
  if (observationRun && runtimePerformance.observationRun() === observationRun &&
      tabFrameDocuments.get(tabId)?.get(0) === mounted.documentId &&
      !retiredTabDocuments.get(tabId)?.has(mounted.documentId) && !tabsNavigating.has(tabId)) {
    runtimePerformance.count('agent.historyManifestCompletionProbe');
    forgetHistoryManifestCompletion(tabId);
    const pending = mounted.pendingHistoryManifest;
    const liveMediaEpoch = currentMediaEpoch(tabId);
    if (pending && pending.mediaEpoch === (liveMediaEpoch === UNKNOWN_MEDIA_EPOCH ? readmittedMediaEpoch : liveMediaEpoch)) {
      runtimePerformance.count('agent.historyManifestPendingAtCompletion');
      if (observedManifestCompletions.size >= 64) {
        const oldest = observedManifestCompletions.keys().next().value;
        if (oldest !== undefined) forgetHistoryManifestCompletion(oldest);
      }
      pendingCompletion = { run: observationRun, observedAt: performance.now(),
        epoch, mediaEpoch: pending.mediaEpoch, documentId: mounted.documentId, pageUrl,
        nonce: pending.nonce, timeOrigin: pending.timeOrigin };
      observedManifestCompletions.set(tabId, pendingCompletion);
    }
  }

  let scannedTopDocument: string | undefined;
  const onTopScanned = (documentId: string) => {
    scannedTopDocument = documentId;
  };
  const pending = pendingCompletion;
  const predecessor: HistoryManifestMainPredecessor | undefined =
    pending && mainBeforeLoading && readmittedMediaEpoch === pending.mediaEpoch ? {
      documentId: pending.documentId,
      pageUrl: pending.pageUrl,
      mediaEpoch: pending.mediaEpoch,
      timeOrigin: pending.timeOrigin,
      witness: mainBeforeLoading,
      current: () => ownsCompletion() && observedManifestCompletions.get(tabId) === pending &&
        historyManifestCompletionCurrent(tabId, pending, true),
    } : undefined;
  const readmittedArgument: [ReadmittedScanHandoff?] = readmittedHandoff ? [readmittedHandoff] : [];
  const ordinaryScanArguments: [undefined?, undefined?, undefined?, ReadmittedScanHandoff?] =
    readmittedHandoff ? [undefined, undefined, undefined, readmittedHandoff] : [];
  const scan = pending
    ? scanTab(tabId, false, onTopScanned, undefined, (observation) => {
        const current = () => observedManifestCompletions.get(tabId) === pending &&
          !pending.dockClaim?.sealed && pending.dockClaim?.ownsRead?.() !== false &&
          historyManifestCompletionCurrent(tabId, pending);
        if (pending.completionScan || !ownsCompletion() || !current() ||
            !historyManifestScanMatchesCompletion(pending, observation)) return;
        pending.completionScan = observation;
        runtimePerformance.count('agent.historyManifestCompletionScanCommitted');
        if (!observation.networkDrain) return;
        const signal = AbortSignal.timeout(80);
        let continuity: ReturnType<typeof watchStoredNetworkContinuity>;
        // The ordinary drain holds the same pending-storage lane. Observe its
        // settled result without delaying the scan or racing the active drain.
        void observation.networkDrain.then((settled) => {
          if (!settled || signal.aborted || !current()) return;
          const remaining = 2_000 - (performance.now() - pending.observedAt);
          if (remaining > 0)
            continuity = watchStoredNetworkContinuity(tabId, AbortSignal.timeout(Math.floor(remaining)));
          return readStoredNetworkEvidence({ tabId, documentId: pending.documentId,
            pageUrl: pending.pageUrl, mediaEpoch: pending.mediaEpoch }, signal, current);
        })
          .then((evidence) => {
            if (!evidence || !current()) return;
            pending.storedNetwork = evidence;
            if (continuity?.state() === 'unchanged') {
              pending.storedNetworkContinuity = continuity;
              continuity = undefined;
            }
            runtimePerformance.count('agent.historyManifestStoredNetworkBaseline');
          })
          .catch(() => undefined)
          .finally(() => continuity?.release());
      }, predecessor, ...readmittedArgument)
    : scanTab(tabId, false, onTopScanned, ...ordinaryScanArguments);
  const scanned = await scan.catch(() => undefined).finally(() => {
    if (retainedReadmission && ownsCompletion()) releaseLoadingDocument();
  });
  const completedCoverage = pending?.completionScan && scanned && completedTopScanCoverage.get(scanned);
  const completedRoute = completedCoverage?.route;
  if (pending?.completionScan && scanned && ownsCompletion() &&
      observedManifestCompletions.get(tabId) === pending && historyManifestCompletionCurrent(tabId, pending) &&
      completedCoverage?.historyManifest === pending.completionScan &&
      completedRoute && completedRoute === tabRouteGenerations.get(tabId) &&
      completedRoute.pageUrl === pending.pageUrl && completedRoute.documentId === pending.documentId &&
      completedRoute.epoch === pending.epoch && !Object.hasOwn(completedRoute, 'provisionalDocumentId')) {
    // A paired route can still prove catalog equality. Retain its pairing
    // flags and deadlines exactly, without changing scan or recovery policy.
    pending.completedResult = { state: new WeakRef(scanned), route: completedRoute };
    runtimePerformance.count('agent.historyManifestCompletedResultBound');
  }
  if (scannedTopDocument === mounted.documentId || navigationEpoch(tabId) !== epoch || !ownsCompletion()) return;
  const currentTab = await chrome.tabs.get(tabId).catch(() => undefined);
  const currentDocument = tabFrameDocuments.get(tabId)?.get(0);
  if (
    currentTab?.url !== pageUrl ||
    currentTab.pendingUrl !== undefined ||
    currentTab.status === 'loading' ||
    !ownsCompletion() ||
    navigationEpoch(tabId) !== epoch ||
    tabsNavigating.has(tabId) ||
    retiredTabDocuments.get(tabId)?.has(mounted.documentId) ||
    (currentDocument && currentDocument !== mounted.documentId)
  ) {
    return;
  }
  // A completion may join after native discovery opens, so its observer is
  // absent even though this exact completed flight covered the mounted top.
  const coverage = scanned && (completedCoverage ?? completedTopScanCoverage.get(scanned));
  const scanQueue = tabScanFlights.get(tabId);
  const admission = scanQueue && tabScanAdmissions.get(scanQueue);
  if (
    coverage &&
    scanned.status === 'ready' &&
    scanned.tabId === tabId &&
    scanned.pageUrl === pageUrl &&
    currentTab.id === tabId &&
    currentTab.active === false &&
    currentTab.status === 'complete' &&
    currentDocument === mounted.documentId &&
    coverage.documentId === mounted.documentId &&
    coverage.navigationEpoch === epoch &&
    coverage.mediaEpoch === scanned.mediaEpoch &&
    coverage.mediaEpoch === currentMediaEpoch(tabId) &&
    coverage.route === tabRouteGenerations.get(tabId) &&
    coverage.discoveryStartedThrough >= completionOrder &&
    coverage.scanId === tabScanIds.get(tabId) &&
    admission &&
    admission === coverage.admission.deref()
  ) {
    return;
  }
  await scanDocumentMediaAgents(tabId, { documentIds: [mounted.documentId] }, pageUrl).catch(
    () => undefined,
  );
}

async function handleAgentPageChanged(
  tabId: number,
  frameId: number,
  event: Extract<AgentEvent, { type: 'AGENT_PAGE_CHANGED' }>,
  documentId?: string,
  documentLifecycle?: AgentDocumentLifecycle,
  pending?: PendingAgentPageChange,
): Promise<true | undefined> {
  if (frameId !== 0) return;
  const previousPending = pendingAgentPageChanges.get(tabId);
  const restoreEpoch = navigationEpoch(tabId);
  const eventRouteKey = siteMediaRouteKey(event.pageUrl);
  const ownsPreflight = () => {
    const current = pendingAgentPageChanges.get(tabId);
    if (pending && (current !== pending || pending.expiresAt <= Date.now())) return false;
    if (!pending && current && current !== previousPending) return false;
    const epoch = navigationEpoch(tabId);
    if (epoch === restoreEpoch) return true;
    const marker = tabRouteGenerations.get(tabId);
    return (
      !!documentId &&
      tabFrameDocuments.get(tabId)?.get(frameId) === documentId &&
      marker?.epoch === epoch &&
      marker.documentId === documentId &&
      marker.routeKey === eventRouteKey &&
      marker.awaitingAgent &&
      marker.awaitingAgentUntil != null &&
      marker.awaitingAgentUntil >= Date.now()
    );
  };
  await initializeCaptureSessionOwners();
  if (navigationEpoch(tabId) !== restoreEpoch || !ownsPreflight()) return;
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  // The old document can still send an event while a same-address reload is pending.
  if (!tab?.url || tab.pendingUrl !== undefined || !ownsPreflight()) return;
  if (siteMediaRouteKey(tab.url) !== eventRouteKey) {
    // The in-page Agent observes history.pushState synchronously, while
    // chrome.tabs can expose the corresponding URL a task (or several tasks)
    // later. Do not throw away this one-shot route edge; hold only a same-origin
    // identity-only event for a short period and commit it once tabs catches up.
    if (!pending && canInject(event.pageUrl) && sameHttpOrigin(tab.url, event.pageUrl)) {
      queuePendingAgentPageChange(tabId, event, documentId, documentLifecycle);
    }
    return;
  }
  // Persisted state only seeds the route after a cold start. A live marker
  // already owns this claim; the mutation still reads the current catalog.
  const hadRoute = tabRouteGenerations.has(tabId);
  const currentBeforeClaim = hadRoute ? undefined : await getTabState(tabId);
  if (!ownsPreflight()) return;
  const claimTab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (
    !claimTab?.url ||
    claimTab.pendingUrl !== undefined ||
    siteMediaRouteKey(claimTab.url) !== eventRouteKey ||
    (hadRoute && !tabRouteGenerations.has(tabId)) ||
    !ownsPreflight()
  ) return;
  const committedPageUrl = claimTab.url;
  if (!rememberFrameDocument(tabId, frameId, documentId, documentLifecycle)) {
    if (pending) clearPendingAgentPageChange(tabId);
    return;
  }
  clearPendingAgentPageChange(tabId);
  // Only an already registered active document can prove a same-document SPA
  // transition. Retired ids are terminal and can never re-admit themselves.
  clearTabNavigationGate(tabId);
  if (!tabRouteGenerations.has(tabId) && currentBeforeClaim) {
    ensureRouteGeneration(tabId, currentBeforeClaim.pageUrl, documentId);
  }
  // A matching tabs.onUpdated claim already owns this route generation. The
  // Agent completes that claim instead of invalidating the same transition a
  // second time.
  const routeClaim = beginRouteGeneration(tabId, committedPageUrl, 'agent', {
    ...(documentId ? { documentId } : {}),
  });
  const pageChangeEpoch = routeClaim.epoch;

  if (routeClaim.advanced) {
    youtubeContextObservations.clear(tabId);
    clearMediaSettlementRetry(tabId);
    clearMainWorldAssets(tabId);
    clearCaptureAnalysisTimer(tabId);
    clearCaptureTimeout(tabId);
    bumpCaptureObservationGeneration(tabId);
    captureReloadTabs.delete(tabId);
    await mediaDockGrantBroker.clearTab(tabId).catch(() => undefined);
    await clearMergeDirectoryPickersForSourceTab(tabId).catch(() => undefined);
    mediaDockLastPushedRevision.delete(tabId);
    retireCaptureObservationForTab(tabId);
    await removeCaptureSessionsForTab(tabId).catch(() => undefined);
    await clearMseDownloadFallbacksForTab(tabId).catch(() => undefined);
  }
  if (pageChangeEpoch !== navigationEpoch(tabId) || tabsNavigating.has(tabId)) return true;
  const state = await serializeTabStateMutation(tabId, async () => {
    if (pageChangeEpoch !== navigationEpoch(tabId) || tabsNavigating.has(tabId)) return undefined;
    const current = await getTabState(tabId);
    const latestTab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (
      !latestTab?.url ||
      latestTab.pendingUrl !== undefined ||
      pageChangeEpoch !== navigationEpoch(tabId) ||
      tabsNavigating.has(tabId) ||
      siteMediaRouteKey(latestTab.url) !== siteMediaRouteKey(committedPageUrl)
    ) {
      return undefined;
    }
    const sameReadyGeneration =
      !routeClaim.advanced &&
      current?.status === 'ready' &&
      siteMediaRouteKey(current.pageUrl) === siteMediaRouteKey(committedPageUrl);
    const next = sameReadyGeneration
      ? rebaseSameMediaRouteState(
          current,
          latestTab.url,
          event.pageTitle || latestTab.title || '当前页面',
        )
      : createRouteTransitionState(
          tabId,
          latestTab.url,
          event.pageTitle || latestTab.title || '当前页面',
          current,
        );
    next.mediaEpoch = event.mediaEpoch;
    const activeMedia = activeMediaForRoute(latestTab.url, event.mediaEpoch, event.activeMedia);
    if (activeMedia) next.activeMedia = activeMedia;
    const observedFrameDocument = tabFrameDocuments.get(tabId)?.get(frameId);
    const committed = await setOwnedTabState(next, () => {
      if (
        pageChangeEpoch !== navigationEpoch(tabId) ||
        tabsNavigating.has(tabId) ||
        tabFrameDocuments.get(tabId)?.get(frameId) !== observedFrameDocument ||
        (documentId &&
          (retiredTabDocuments.get(tabId)?.has(documentId) || observedFrameDocument !== documentId))
      )
        throw new StaleTabOperationError();
    });
    if (!(await isTabRouteCommitCurrent(tabId, pageChangeEpoch, committedPageUrl, documentId))) {
      return undefined;
    }
    if (!bindCurrentRouteGenerationCommit(tabId, committed.pageUrl, pageChangeEpoch, documentId)) {
      return undefined;
    }
    tabMediaEpochs.set(tabId, event.mediaEpoch);
    return committed;
  });
  if (
    !state ||
    !(await isTabRouteCommitCurrent(tabId, pageChangeEpoch, committedPageUrl, documentId))
  ) {
    return true;
  }
  await updateBadge(tabId, state);
  if (!(await isTabRouteCommitCurrent(tabId, pageChangeEpoch, committedPageUrl, documentId))) {
    return true;
  }
  await broadcast({ type: 'TAB_STATE_UPDATED', state });
  if (!(await isTabRouteCommitCurrent(tabId, pageChangeEpoch, committedPageUrl, documentId))) {
    return true;
  }
  await pushMediaDockSnapshot(tabId, state, true).catch(() => undefined);
  // Do not wait for the user to open the resource panel. The new generation
  // begins converging as soon as the in-page Agent confirms the SPA route.
  void scanTab(tabId).catch(() => undefined);
  return true;
}

// Retain only the identity of the newest committed Agent notification per tab.
// Badge and extension delivery can outlive the serialized storage write.
const agentStateBroadcastOwners = new Map<number, object>();

/** Project a frame offer against the exact prior catalog and resolved MAIN source.
 * Native route and persistence ownership are checked by the caller. */
function projectAgentFrameState({
  tabId, pageUrl, tabTitle, frameId, event, current, eventActiveMedia, mediaEpochAdvanced, mainAssets, now,
}: {
  tabId: number;
  pageUrl: string;
  tabTitle: string | undefined;
  frameId: number;
  event: Pick<AgentSnapshot, 'pageTitle' | 'mediaEpoch' | 'assets' | 'mediaElements' | 'artwork'>;
  current: TabMediaState | undefined;
  eventActiveMedia: TabMediaState['activeMedia'];
  mediaEpochAdvanced: boolean;
  mainAssets: readonly MediaAsset[];
  now: number;
}): TabMediaState {
  // AGENT_STATE is a frame-local snapshot. Reconcile it instead of retaining
  // stale DOM/manifest/performance entries forever; WebRequest observations
  // remain independently owned and are therefore preserved.
  const currentSnapshotAssetIds = new Set(event.assets.map((asset) => asset.id));
  const protectedAssetIds = captureProtectedAssetIds(current?.sourceCapture);
  const retainedAssets = (current?.assets ?? []).filter((asset) => {
    if (asset.frameId !== frameId) return true;
    // A BVID/CID-validated MAIN manifest is owned by the route/document, not
    // by noisy player lifecycle epochs. Keep it while the same SPA route is
    // current; the route transition path clears it for the next video.
    if (
      asset.detectedBy.includes('manifest') &&
      (!mediaEpochAdvanced || isBilibiliVideoPage(pageUrl))
    ) {
      return true;
    }
    if (mediaEpochAdvanced && !currentSnapshotAssetIds.has(asset.id)) return false;
    if (!asset.detectedBy.includes('network')) return false;
    return (
      currentSnapshotAssetIds.has(asset.id) ||
      protectedAssetIds.has(asset.id) ||
      !isExpiredNetworkAsset(asset, now)
    );
  });
  const assetMap = new Map(retainedAssets.map((asset) => [asset.id, asset]));
  for (const asset of event.assets) {
    const normalized = { ...asset, frameId };
    const previous = assetMap.get(normalized.id);
    assetMap.set(normalized.id, previous ? mergeMediaAssets(previous, normalized) : normalized);
  }
  for (const asset of mainAssets) {
    const previous = assetMap.get(asset.id);
    assetMap.set(asset.id, previous ? mergeMediaAssets(previous, asset) : asset);
  }
  const otherElements = (current?.mediaElements ?? []).filter(
    (element) => element.frameId !== frameId,
  );
  const state: TabMediaState = {
    tabId,
    pageUrl,
    pageTitle:
      frameId === 0
        ? event.pageTitle || tabTitle || current?.pageTitle || '当前页面'
        : current?.pageTitle || tabTitle || '当前页面',
    scannedAt: now,
    status: 'ready',
    assets: [...assetMap.values()]
      .sort((a, b) => b.discoveredAt - a.discoveredAt)
      .slice(0, MAX_ASSETS_PER_TAB),
    mediaElements: [
      ...event.mediaElements.map((element) => ({ ...element, frameId })),
      ...otherElements,
    ].sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.visibleArea - a.visibleArea),
    ...(frameId === 0
      ? {
          mediaEpoch: event.mediaEpoch,
          ...(eventActiveMedia ? { activeMedia: eventActiveMedia } : {}),
        }
      : {
          ...(current?.mediaEpoch == null ? {} : { mediaEpoch: current.mediaEpoch }),
          ...(current?.activeMedia ? { activeMedia: current.activeMedia } : {}),
        }),
    ...(current?.sourceCapture ? { sourceCapture: current.sourceCapture } : {}),
    ...(current?.providerIdentity &&
      providerIdentityMatchesPage(pageUrl, current.providerIdentity)
      ? { providerIdentity: current.providerIdentity }
      : {}),
  };
  if (current?.youtube && current.pageUrl === pageUrl && current.mediaEpoch === state.mediaEpoch)
    state.youtube = current.youtube;
  const boundArtwork = validateBoundMediaArtwork(
    frameId === 0 ? event.artwork : current?.artwork,
    state,
  );
  if (boundArtwork) state.artwork = boundArtwork;
  return state;
}

async function mergeAgentEvent(
  tabId: number,
  frameId: number,
  event: Extract<AgentEvent, { type: 'AGENT_STATE' }>,
  documentId?: string,
  documentLifecycle?: AgentDocumentLifecycle,
  captureCommitCandidate?: (
    state: TabMediaState,
    mutationTicket: object | undefined,
  ) => Promise<void>,
): Promise<TabMediaState | undefined> {
  // Local opt-in stage counts, not per-tab payload retention or dedup proof.
  runtimePerformance.count('agent.stateReceived');
  const eventEpoch = navigationEpoch(tabId);
  await initializeCaptureSessionOwners();
  if (eventEpoch !== navigationEpoch(tabId)) return undefined;
  const broadcastOwner = {};
  const ownsBroadcast = () =>
    agentStateBroadcastOwners.get(tabId) === broadcastOwner &&
    navigationEpoch(tabId) === eventEpoch &&
    !tabsNavigating.has(tabId) &&
    (!documentId ||
      (tabFrameDocuments.get(tabId)?.get(frameId) === documentId &&
        !retiredTabDocuments.get(tabId)?.has(documentId)));
  let committedMediaEpochAdvance = false;
  const commit = serializeTabStateMutation(tabId, async (mutationTicket) => {
    if (eventEpoch !== navigationEpoch(tabId)) return undefined;
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (
      !tab?.url ||
      // During a same-URL reload Chrome can still expose the old active document
      // before onUpdated retires it. Ordinary History can also report loading.
      tab.pendingUrl !== undefined ||
      eventEpoch !== navigationEpoch(tabId) ||
      (frameId === 0 && siteMediaRouteKey(event.pageUrl) !== siteMediaRouteKey(tab.url)) ||
      !rememberFrameDocument(tabId, frameId, documentId, documentLifecycle)
    ) {
      return undefined;
    }
    if (frameId === 0) clearTabNavigationGate(tabId);
    if (tabsNavigating.has(tabId)) return undefined;
    // A child document can change without advancing the top navigation.
    // Never take a replacement's identity from the far side of the storage read.
    const observedFrameDocument = tabFrameDocuments.get(tabId)?.get(frameId);
    const observedMediaEpoch = currentMediaEpoch(tabId);
    const ownsLegacyFrame = () =>
      eventEpoch === navigationEpoch(tabId) &&
      !tabsNavigating.has(tabId) &&
      currentMediaEpoch(tabId) === observedMediaEpoch &&
      tabFrameDocuments.get(tabId)?.get(frameId) === observedFrameDocument &&
      (!documentId || !retiredTabDocuments.get(tabId)?.has(documentId));
    const current = await getTabState(tabId);
    if ((frameId !== 0 || !documentId) && !ownsLegacyFrame()) return undefined;
    if (current?.pageUrl && siteMediaRouteKey(current.pageUrl) !== siteMediaRouteKey(tab.url)) {
      return undefined;
    }
    if (frameId === 0 && current?.mediaEpoch != null && event.mediaEpoch < current.mediaEpoch) {
      return undefined;
    }
    const eventActiveMedia = activeMediaForRoute(tab.url, event.mediaEpoch, event.activeMedia);
    if (
      frameId === 0 &&
      current?.mediaEpoch === event.mediaEpoch &&
      current.activeMedia &&
      eventActiveMedia &&
      !sameActiveMediaIdentity(current.activeMedia, eventActiveMedia, true)
    ) {
      return undefined;
    }
    const mediaEpochAdvanced =
      frameId === 0 && current?.mediaEpoch != null && event.mediaEpoch > current.mediaEpoch;
    const now = Date.now();
    let mainAssets: readonly MediaAsset[] = [];
    if (frameId === 0) {
      mainAssets = await mainWorldAssetsFor(tabId, tab.url, event.mediaEpoch, documentId);
      if (!(await isTabRouteCommitCurrent(tabId, eventEpoch, event.pageUrl, documentId))) {
        return undefined;
      }
    }
    const state = projectAgentFrameState({
      tabId, pageUrl: tab.url, tabTitle: tab.title, frameId, event, current, eventActiveMedia,
      mediaEpochAdvanced, mainAssets, now,
    });
    let reusedState = false;
    const reuseUnchanged =
      captureCommitCandidate &&
      frameId === 0 &&
      documentLifecycle === 'active' &&
      tab.active === false &&
      tab.status === 'complete' &&
      event.pageUrl === tab.url &&
      isBilibiliVideoPage(tab.url);
    const savedState =
      frameId === 0 && documentId
        ? await setOwnedCatalogTabState(
            state,
            {
              tabId,
              documentId,
              pageUrl: state.pageUrl,
              mediaEpoch: state.mediaEpoch ?? 0,
            },
            () => {
              if (
                eventEpoch !== navigationEpoch(tabId) ||
                tabsNavigating.has(tabId) ||
                retiredTabDocuments.get(tabId)?.has(documentId) ||
                tabFrameDocuments.get(tabId)?.get(0) !== documentId
              )
                throw new Error('Agent catalog document is no longer current');
            },
            undefined,
            reuseUnchanged
              ? () => {
                  reusedState = true;
                }
              : undefined,
          )
        : await setOwnedTabState(state, () => {
            // This newly constructed source is private to the tab mutation queue.
            // Keep the legacy format, not a borrowed top-frame catalog identity.
            // Admission/lock waits must not resurrect a replaced frame or route.
            if (!ownsLegacyFrame())
              throw new Error('Agent legacy document is no longer current');
          });
    agentStateBroadcastOwners.set(tabId, broadcastOwner);
    runtimePerformance.count(reusedState ? 'agent.stateReused' : 'agent.stateStored');
    if (!reusedState && runtimePerformance.isEnabled()) {
      const classification = classifyStateExceptScanTime(current, savedState);
      runtimePerformance.count(
        classification === 'equivalent'
          ? 'agent.stateEquivalentStored'
          : classification === 'changed'
            ? 'agent.stateChangedStored'
            : 'agent.stateUnclassifiedStored',
      );
      const groups = [
        {
          name: 'agent.assetsChangedStored' as const,
          before: { value: current?.assets },
          after: { value: savedState.assets },
        },
        {
          name: 'agent.mediaChangedStored' as const,
          before: { value: current?.mediaElements },
          after: { value: savedState.mediaElements },
        },
        {
          name: 'agent.otherChangedStored' as const,
          before: current ? { ...current, assets: undefined, mediaElements: undefined } : undefined,
          after: { ...savedState, assets: undefined, mediaElements: undefined },
        },
      ];
      for (const group of groups) {
        const result = classifyStateExceptScanTime(group.before, group.after);
        if (result === 'changed') runtimePerformance.count(group.name);
        if (result === 'unclassified')
          runtimePerformance.count('agent.stateGroupUnclassifiedStored');
      }
    }
    if (frameId === 0) {
      const exact: { confirmedAt?: number } | undefined =
        captureCommitCandidate && documentLifecycle === 'active' && event.pageUrl === state.pageUrl
          ? {}
          : undefined;
      if (!(await isTabRouteCommitCurrent(tabId, eventEpoch, event.pageUrl, documentId, exact))) {
        return undefined;
      }
      const confirmedAt =
        exact &&
        documentId &&
        navigationEpoch(tabId) === eventEpoch &&
        !tabsNavigating.has(tabId) &&
        !retiredTabDocuments.get(tabId)?.has(documentId) &&
        tabFrameDocuments.get(tabId)?.get(0) === documentId
          ? exact.confirmedAt
          : undefined;
      if (
        !bindCurrentRouteGenerationCommit(tabId, state.pageUrl, eventEpoch, documentId, confirmedAt)
      ) {
        return undefined;
      }
      tabMediaEpochs.set(tabId, event.mediaEpoch);
      committedMediaEpochAdvance = mediaEpochAdvanced;
    }
    if (captureCommitCandidate) {
      // Optional proof must use the real budgeted stored result, not proposed
      // state. Its failure never changes the legacy business commit result.
      await captureCommitCandidate(savedState, mutationTicket).catch(() => undefined);
    }
    return savedState;
  });
  try {
    const committed = await commit;
    if (!committed) return undefined;
    if (
      frameId === 0 &&
      !(await isTabRouteCommitCurrent(tabId, eventEpoch, event.pageUrl, documentId))
    ) {
      return undefined;
    }
    const updatesBadge = ownsBroadcast();
    if (updatesBadge) await updateBadge(tabId, committed);
    // A superseded publication which did not await a badge update has no
    // new boundary here. The independent network drain checks native navigation
    // on replay. Keep the fresh check before dispatching new media discovery.
    if (
      frameId === 0 &&
      (updatesBadge || committedMediaEpochAdvance) &&
      !(await isTabRouteCommitCurrent(tabId, eventEpoch, event.pageUrl, documentId))
    ) {
      return undefined;
    }
    if (ownsBroadcast()) {
      // Presence detection also awaits native code. Recheck at dispatch.
      runtimePerformance.count('agent.stateBroadcast');
      await broadcast({ type: 'TAB_STATE_UPDATED', state: committed }, ownsBroadcast);
    }
    if (frameId === 0) {
      void drainPendingNetworkAssets(tabId, committed).catch(() =>
        runtimePerformance.count('pending.failure'),
      );
      if (committedMediaEpochAdvance) {
        // A new player generation must never join a scan that started for the previous one.
        void scanTab(tabId).catch(() => undefined);
      }
    }
    // Interest in the latest display state is separate from this commit's
    // convergence work and optional receipt finalization in the caller.
    return ownsBroadcast() ? committed : undefined;
  } finally {
    if (agentStateBroadcastOwners.get(tabId) === broadcastOwner) {
      agentStateBroadcastOwners.delete(tabId);
    }
  }
}

async function mergeNetworkAsset(
  tabId: number,
  asset: import('../shared/types').MediaAsset,
  context: NetworkRequestContext,
): Promise<void> {
  await tryMergeNetworkAsset(tabId, asset, context, true);
}

async function tryMergeNetworkAsset(
  tabId: number,
  asset: MediaAsset,
  context: NetworkRequestContext,
  quarantineOnRace: boolean,
  replayExpiresAt?: number,
): Promise<boolean> {
  const replayExpired = () => replayExpiresAt != null && replayExpiresAt <= Date.now();
  if (replayExpired()) return false;
  if (context.mediaEpoch === UNKNOWN_MEDIA_EPOCH) {
    if (quarantineOnRace) await quarantineNetworkAsset(tabId, asset, context);
    return false;
  }
  const eventEpoch = navigationEpoch(tabId);
  let shouldQuarantine = false;
  let committedPageUrl = '';
  const state = await serializeTabStateMutation(tabId, async () => {
    if (replayExpired()) return;
    if (eventEpoch !== navigationEpoch(tabId) || tabsNavigating.has(tabId)) {
      shouldQuarantine = true;
      return;
    }
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    const current = await getTabState(tabId);
    if (
      !tab?.url ||
      tab.pendingUrl !== undefined ||
      eventEpoch !== navigationEpoch(tabId) ||
      tabsNavigating.has(tabId) ||
      (current?.pageUrl && siteMediaRouteKey(current.pageUrl) !== siteMediaRouteKey(tab.url)) ||
      !context.routeKey ||
      context.routeKey !== siteMediaRouteKey(tab.url) ||
      !rememberFrameDocument(tabId, context.frameId, context.documentId)
    ) {
      shouldQuarantine = true;
      return;
    }
    if ((context.mediaEpoch ?? 0) !== (current?.mediaEpoch ?? 0)) {
      shouldQuarantine = true;
      return;
    }
    let ownedAsset = asset;
    if (
      (asset.kind === 'video' || asset.kind === 'audio') &&
      bilibiliMediaResourceFamily(asset.url)
    ) {
      const enriched = enrichBilibiliNetworkAsset(
        asset as MediaAsset & { kind: 'video' | 'audio' },
        current?.assets ?? [],
        tab.url,
        current?.providerIdentity,
      );
      if (!enriched) {
        // A recommendation may prefetch DASH tracks while the old route is
        // still current. Referer/mediaEpoch cannot prove ownership in that
        // window, so wait for a current BVID/CID manifest with the same exact
        // resource family before admitting the track.
        shouldQuarantine = true;
        return;
      }
      ownedAsset = enriched;
    }
    const now = Date.now();
    const protectedAssetIds = captureProtectedAssetIds(current?.sourceCapture);
    // Without a simultaneous agent snapshot, mixed-source assets may still be
    // represented by the live DOM/performance/manifest. Prune only expired
    // network-only entries here; the next frame snapshot can reconcile mixed ones.
    const retainedAssets = (current?.assets ?? []).filter(
      (item) =>
        !isExpiredNetworkAsset(item, now) ||
        item.detectedBy.some((source) => source !== 'network') ||
        protectedAssetIds.has(item.id),
    );
    const assetMap = new Map(retainedAssets.map((item) => [item.id, item]));
    const previous = assetMap.get(ownedAsset.id);
    const contextualAsset = {
      ...ownedAsset,
      pageUrl: current?.pageUrl || tab?.url || ownedAsset.pageUrl,
      pageTitle: current?.pageTitle || tab?.title || ownedAsset.pageTitle,
      lastObservedAt: now,
    };
    assetMap.set(
      ownedAsset.id,
      previous ? mergeMediaAssets(previous, contextualAsset) : contextualAsset,
    );
    const state: TabMediaState = {
      tabId,
      pageUrl: current?.pageUrl || tab?.url || ownedAsset.pageUrl,
      pageTitle: current?.pageTitle || tab?.title || ownedAsset.pageTitle || '当前页面',
      scannedAt: now,
      status: 'ready',
      assets: [...assetMap.values()]
        .sort((a, b) => b.discoveredAt - a.discoveredAt)
        .slice(0, MAX_ASSETS_PER_TAB),
      mediaElements: current?.mediaElements ?? [],
      ...(current?.mediaEpoch == null ? {} : { mediaEpoch: current.mediaEpoch }),
      ...(current?.activeMedia ? { activeMedia: current.activeMedia } : {}),
      ...(current?.providerIdentity ? { providerIdentity: current.providerIdentity } : {}),
      ...(current?.sourceCapture ? { sourceCapture: current.sourceCapture } : {}),
    };
    committedPageUrl = state.pageUrl;
    if (!(await isNetworkAssetCommitCurrent(tabId, eventEpoch, committedPageUrl, context))) {
      shouldQuarantine = true;
      return;
    }
    // TTL is an admission deadline, not permission to cancel a native write
    // already accepted while current. Recheck after asynchronous ownership
    // validation; a replay must not gain fresh lastObservedAt after queue delay.
    if (replayExpired()) return;
    // Only an explicitly known top document may own a split catalog. An iframe
    // request or an unbound document must not borrow the top frame's identity.
    const documentId =
      context.frameId === 0 &&
      context.documentId &&
      tabFrameDocuments.get(tabId)?.get(0) === context.documentId &&
      !retiredTabDocuments.get(tabId)?.has(context.documentId)
        ? context.documentId
        : undefined;
    const observedFrameDocument = tabFrameDocuments.get(tabId)?.get(context.frameId);
    const admissionExpired = new Error('Network replay admission expired');
    const assertAdmission = () => {
      if (replayExpired()) throw admissionExpired;
    };
    let savedState: TabMediaState;
    try {
      savedState = documentId
        ? await setOwnedCatalogTabState(
            state,
            {
              tabId,
              documentId,
              pageUrl: state.pageUrl,
              mediaEpoch: state.mediaEpoch ?? 0,
            },
            () => {
              if (
                eventEpoch !== navigationEpoch(tabId) ||
                tabsNavigating.has(tabId) ||
                currentMediaEpoch(tabId) !== (state.mediaEpoch ?? 0) ||
                retiredTabDocuments.get(tabId)?.has(documentId) ||
                tabFrameDocuments.get(tabId)?.get(0) !== documentId
              )
                throw new Error('Network catalog document is no longer current');
            },
            assertAdmission,
          )
        : await setOwnedTabState(
            state,
            () => {
              if (
                eventEpoch !== navigationEpoch(tabId) ||
                tabsNavigating.has(tabId) ||
                currentMediaEpoch(tabId) !== (state.mediaEpoch ?? 0) ||
                tabFrameDocuments.get(tabId)?.get(context.frameId) !== observedFrameDocument ||
                (context.documentId && retiredTabDocuments.get(tabId)?.has(context.documentId))
              )
                throw new Error('Network legacy document is no longer current');
            },
            assertAdmission,
          );
    } catch (error) {
      // Only our pre-native admission deadline means "not merged". Keep BUSY,
      // quota and owner failures observable and never renew expired evidence.
      if (error === admissionExpired) return;
      throw error;
    }
    if (!(await isNetworkAssetCommitCurrent(tabId, eventEpoch, committedPageUrl, context))) {
      shouldQuarantine = true;
      return;
    }
    return savedState;
  });
  if (!state && shouldQuarantine && quarantineOnRace) {
    await quarantineNetworkAsset(tabId, asset, context);
  }
  if (!state) return false;
  if (!(await isNetworkAssetCommitCurrent(tabId, eventEpoch, committedPageUrl, context))) {
    if (quarantineOnRace) await quarantineNetworkAsset(tabId, asset, context);
    return false;
  }
  await updateBadge(tabId, state);
  if (!(await isNetworkAssetCommitCurrent(tabId, eventEpoch, committedPageUrl, context))) {
    return false;
  }
  await broadcast({ type: 'TAB_STATE_UPDATED', state });
  if (!(await isNetworkAssetCommitCurrent(tabId, eventEpoch, committedPageUrl, context))) {
    return false;
  }
  scheduleMediaDockSnapshot(tabId);
  reconcileMediaSettlementRetry(tabId, state);
  return true;
}

async function sendPlaybackCommand(
  tabId: number,
  command: PlaybackCommand,
  frameId?: number,
  elementId?: string,
  expectedView?: Extract<UiRequest, { type: 'PLAYBACK_COMMAND' }>['expectedView'],
): Promise<PlaybackCommandResult> {
  const expectedEpoch = navigationEpoch(tabId);
  const ownsNavigation = () =>
    !tabsNavigating.has(tabId) && navigationEpoch(tabId) === expectedEpoch;
  if (!ownsNavigation()) return { applied: false };
  const state = await getTabState(tabId);
  if (!ownsNavigation()) return { applied: false };
  const preferred = elementId
    ? state?.mediaElements.find(
        (element) =>
          element.elementId === elementId && (frameId == null || element.frameId === frameId),
      )
    : frameId == null
      ? state?.mediaElements[0]
      : state?.mediaElements.find((element) => element.frameId === frameId);
  const targetFrameId = frameId ?? preferred?.frameId ?? 0;
  const controllerOnly =
    command.action === 'showController' || command.action === 'toggleController';
  const bindTarget = (target: MediaElementInfo | undefined) =>
    target &&
    typeof target.documentKey === 'string' &&
    target.documentKey.length > 0 &&
    Number.isSafeInteger(target.lifecycleGeneration) &&
    target.lifecycleGeneration >= 0
      ? {
          elementId: target.elementId,
          lifecycleGeneration: target.lifecycleGeneration,
          documentKey: target.documentKey,
        }
      : undefined;
  const expectedTarget = controllerOnly ? undefined : bindTarget(preferred);
  if (!controllerOnly && !expectedTarget) return { applied: false };
  if (
    expectedView &&
    (state?.pageUrl !== expectedView.pageUrl ||
      (state?.mediaEpoch ?? 0) !== expectedView.mediaEpoch ||
      preferred?.frameId !== expectedView.frameId ||
      preferred?.elementId !== expectedView.elementId ||
      preferred?.lifecycleGeneration !== expectedView.lifecycleGeneration ||
      preferred?.documentKey !== expectedView.documentKey)
  )
    return { applied: false };

  try {
    const response = (await chrome.tabs.sendMessage(
      tabId,
      {
        type: 'AGENT_PLAYBACK_COMMAND',
        elementId: elementId ?? preferred?.elementId,
        command,
        ...(expectedTarget ? { expectedTarget } : {}),
      },
      { frameId: targetFrameId },
    )) as ApiResponse<PlaybackCommandResult> | undefined;
    if (response?.ok) return ownsNavigation() ? response.data : { applied: false };
  } catch {
    if (!ownsNavigation()) return { applied: false };
    await scanTab(tabId);
    if (!ownsNavigation()) return { applied: false };
    const refreshed = await getTabState(tabId);
    if (!ownsNavigation()) return { applied: false };
    // An explicit selection is intent, not a hint to control a different player.
    const target = elementId
      ? refreshed?.mediaElements.find(
          (element) =>
            element.elementId === elementId && (frameId == null || element.frameId === frameId),
        )
      : frameId == null
        ? refreshed?.mediaElements[0]
        : refreshed?.mediaElements.find((element) => element.frameId === frameId);
    if (!target) return { applied: false };
    const retryTarget = controllerOnly ? undefined : bindTarget(target);
    if (!controllerOnly && !retryTarget) return { applied: false };
    if (
      expectedTarget &&
      retryTarget &&
      (retryTarget.elementId !== expectedTarget.elementId ||
        retryTarget.lifecycleGeneration !== expectedTarget.lifecycleGeneration ||
        retryTarget.documentKey !== expectedTarget.documentKey)
    )
      return { applied: false };
    const response = (await chrome.tabs.sendMessage(
      tabId,
      {
        type: 'AGENT_PLAYBACK_COMMAND',
        elementId: target.elementId,
        command,
        ...(retryTarget ? { expectedTarget: retryTarget } : {}),
      },
      { frameId: target.frameId },
    )) as ApiResponse<PlaybackCommandResult> | undefined;
    if (response?.ok) return ownsNavigation() ? response.data : { applied: false };
  }
  return { applied: false };
}

function requireTopFrameMediaDockSender(sender: chrome.runtime.MessageSender): chrome.tabs.Tab {
  if (!sender.tab?.id || (sender.frameId ?? 0) !== 0) {
    throw new Error('常规下载请求必须来自当前视频页');
  }
  return sender.tab;
}

async function downloadMediaDockProduct(
  token: string,
  mode: MediaDockProductDownloadMode,
  sender: chrome.runtime.MessageSender,
  permissionRequest?: Promise<boolean>,
  qualityToken?: string,
): Promise<MediaProductDownloadResult> {
  const tab = requireTopFrameMediaDockSender(sender);
  const tabId = tab.id!;
  if (!sender.documentId || (sender.documentLifecycle != null && sender.documentLifecycle !== 'active'))
    throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  const currentTab = await chrome.tabs.get(tabId);
  const state = await synchronizeStateForRead(currentTab);
  if (!state || !currentTab.url || state.pageUrl !== currentTab.url) {
    throw new Error('当前媒体正在自动更新，请刷新常规下载列表');
  }
  const products = mediaDockProducts(state);
  const grant = await mediaDockGrantBroker.consume(qualityToken ?? token, {
    tabId,
    pageUrl: state.pageUrl,
    mediaEpoch: state.mediaEpoch ?? 0,
    mediaIdentity: mediaDockIdentity(state),
    snapshotRevision: mediaDockRevision(state, products),
    mode,
  });
  const product = products.find((candidate) => candidate.id === grant.productId);
  if (!product) throw new Error('当前成品视频已变化，请刷新常规下载列表');
  const selection = selectProductDownload(product, mode, grant.qualityId);
  const { video, audio, videoTrack, audioTrack } = validateMediaProductDownload(state, {
    productId: product.id,
    mode: selection.mode,
    videoAssetId: selection.videoAssetId,
    ...(selection.audioAssetId ? { audioAssetId: selection.audioAssetId } : {}),
    ...(selection.videoTrackId ? { videoTrackId: selection.videoTrackId } : {}),
    ...(selection.qualityId ? { qualityId: selection.qualityId } : {}),
    ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
  });

  if (selection.mode === 'complete' && audio) {
    // Publish a cancellable identity before any permission/initialization wait.
    // The page never receives a private job id as an action capability.
    const created = await createMergeJob(
      state,
      video,
      audio,
      undefined,
      audioTrack ? { videoTrack, audioTrack } : undefined,
      true,
    );
    let pending = await assertMergeTaskAcceptsWork(created.jobId);
    pending = transitionMergeJob(transitionMergeJob(pending, 'resolving'), 'permission_required');
    await mergeJobStore.save(pending);
    await publishMergeDock(pending);
    const granted = await permissionRequestSettled(
      permissionRequest,
      FULL_MEDIA_ACCESS_PERMISSIONS,
    );
    await assertMergeTaskAcceptsWork(created.jobId);
    if (!granted) return { mode: 'merge', jobId: created.jobId };
    if (!(await refreshDownloadSource(tabId, state, sender.documentId))) {
      await cancelMergeDockJob(pending);
      throw new Error('播放器已变化，请重新选择当前视频。');
    }
    await assertMergeTaskAcceptsWork(created.jobId);
    await startMergePreflight(created.jobId);
    return { mode: 'merge', jobId: created.jobId };
  }

  const selected = selection.mode === 'audio-only' ? audio : video;
  if (!selected) throw new Error('当前成品缺少所选轨道');
  const action: Extract<PermissionGatedMediaAction, { kind: 'download-media-product' }> = {
    kind: 'download-media-product',
    tabId,
    productId: product.id,
    mode: selection.mode,
    videoAssetId: video.id,
    ...(audio ? { audioAssetId: audio.id } : {}),
    ...(selection.videoTrackId ? { videoTrackId: selection.videoTrackId } : {}),
    ...(selection.qualityId ? { qualityId: selection.qualityId } : {}),
    expectedPageUrl: state.pageUrl,
    expectedMediaEpoch: state.mediaEpoch ?? 0,
    ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
  };
  const required = narrowMediaPermissions([selected]);
  const sourceDocumentId = await readPermissionSourceDocument(tabId, state.pageUrl, sender.documentId);
  const intent: StoredPermissionMediaIntent = { ...createPermissionIntent(action, required), sourceDocumentId };
  await permissionMediaIntentStore.stage(intent);
  const granted = await permissionRequestSettled(permissionRequest, required);
  if (!granted) {
    await permissionMediaIntentStore.cancel(intent.id).catch(() => undefined);
    throw new Error('未获得所选媒体来源权限，无法开始下载');
  }
  if (!(await refreshDownloadSource(tabId, state, sourceDocumentId))) {
    await permissionMediaIntentStore.cancel(intent.id).catch(() => undefined);
    throw new StaleTabOperationError(DIRECT_DOWNLOAD_ADMISSION_EXPIRED);
  }
  const result = await commitPermissionMediaIntent(intent.id);
  if (result.kind !== 'download-media-product') {
    throw new Error('下载任务类型不匹配，请重新点击下载');
  }
  return result.result;
}

async function handleUiRequest(
  message: UiRequest,
  sender?: chrome.runtime.MessageSender,
  mergePermissionRequest?: Promise<boolean>,
  mediaDownloadPermissionRequest?: Promise<boolean>,
  youtubeDockPermissionRequest?: { owner: YouTubeTaskOwner; permission: Promise<boolean> },
): Promise<ApiResponse<unknown>> {
  if (sender?.url?.startsWith(chrome.runtime.getURL('settings-float.html'))) {
    if (!(await verifySettingsFrame(sender))) throw new Error('设置会话已失效，请重新打开设置。');
    // This request asks only for the verification just completed. Do not read
    // the same persistent record again; other requests and release transactions
    // still perform their own verification, with no cross-request cache.
    if (message.type === 'VERIFY_SETTINGS_FRAME') return success(true);
  }
  switch (message.type) {
    case 'GET_INLINE_IMAGE_PREVIEW': {
      const senderPage = sender?.url?.split(/[?#]/)[0];
      if (
        sender?.id !== chrome.runtime.id ||
        !['popup.html', 'sidepanel.html'].some((page) => senderPage === chrome.runtime.getURL(page))
      ) {
        throw new Error('预览请求来源无效。');
      }
      const expectedEpoch = navigationEpoch(message.tabId);
      const assertPreviewGeneration = () => {
        if (navigationEpoch(message.tabId) !== expectedEpoch || tabsNavigating.has(message.tabId)) {
          throw new Error('页面已变化，请重新扫描。');
        }
      };
      assertPreviewGeneration();
      const state = await getTabState(message.tabId);
      assertPreviewGeneration();
      const asset = state?.assets.find(
        (item) => item.id === message.assetId && item.inlineImage?.token === message.token,
      );
      if (!state || !asset) throw new Error('图片引用已失效。');
      const preview = await loadInlineImage(message.tabId, state.pageUrl, asset, true);
      assertPreviewGeneration();
      const current = await getTabState(message.tabId);
      assertPreviewGeneration();
      if (
        current?.pageUrl !== state.pageUrl ||
        !current.assets.some(
          (item) =>
            item.id === asset.id &&
            item.frameId === asset.frameId &&
            item.inlineImage?.token === message.token &&
            item.inlineImage?.pageUrl === asset.inlineImage?.pageUrl,
        )
      ) {
        throw new Error('图片引用已失效。');
      }
      return success(preview);
    }
    case 'VERIFY_SETTINGS_FRAME':
      return success(!!sender && (await verifySettingsFrame(sender)));
    case 'RELEASE_SETTINGS_FRAME':
      if (sender) await releaseSettingsFrame(sender);
      return success(null);
    case 'ISSUE_SETTINGS_FRAME': {
      const path = sender?.url?.split(/[?#]/)[0];
      if (
        sender?.id !== chrome.runtime.id ||
        !['popup.html', 'sidepanel.html', 'options.html'].some(
          (p) => path === chrome.runtime.getURL(p),
        )
      )
        throw new Error('设置入口无效。');
      return success(await issueSettingsFrame(sender.tab?.id));
    }
    case 'VERIFY_YOUTUBE_DIRECTORY_PICKER':
    case 'CONFIRM_YOUTUBE_DIRECTORY_PICKER':
    case 'CANCEL_YOUTUBE_DIRECTORY_PICKER': {
      if (
        !sender ||
        sender.id !== chrome.runtime.id ||
        sender.frameId !== 0 ||
        !sender.documentId ||
        sender.tab?.id === undefined ||
        sender.tab.windowId === undefined ||
        typeof message.nonce !== 'string' ||
        sender.url !==
          `${chrome.runtime.getURL('youtube-directory-picker.html')}?nonce=${encodeURIComponent(message.nonce)}`
      )
        throw new Error('目录选择请求无效，请从当前视频重新打开。');
      const identity = {
        tabId: sender.tab.id,
        windowId: sender.tab.windowId,
        documentId: sender.documentId,
      };
      if (message.type === 'CONFIRM_YOUTUBE_DIRECTORY_PICKER') {
        assertNewVideoSavePolicy('https://www.youtube.com/', { mode: 'custom' });
        const target = await youtubeDirectoryPickers.confirm(message.nonce, identity);
        await mergeDirectoryPolicyQueue.run('youtube', () =>
          saveMergeDownloadPathPolicy('https://www.youtube.com/', {
            mode: 'custom',
            directory: target,
          }),
        );
        return success(target);
      }
      const context = await youtubeDirectoryPickers.ready(message.nonce, identity);
      if (message.type === 'CANCEL_YOUTUBE_DIRECTORY_PICKER') {
        await youtubeDirectoryPickers.close(message.nonce);
        return success(null);
      }
      return success(context);
    }
    case 'OPEN_YOUTUBE_DIRECTORY_PICKER':
    case 'GET_YOUTUBE_DIRECTORY_TARGET':
    case 'GET_YOUTUBE_SELECTION':
    case 'SET_YOUTUBE_SELECTION':
    case 'START_YOUTUBE_DOWNLOAD':
    case 'STAGE_YOUTUBE_DOWNLOAD_PERMISSION':
    case 'COMMIT_YOUTUBE_DOWNLOAD_PERMISSION':
    case 'CANCEL_YOUTUBE_DOWNLOAD_PERMISSION':
    case 'GET_YOUTUBE_DOWNLOAD':
    case 'RECHECK_YOUTUBE_DOWNLOAD':
    case 'GET_CURRENT_YOUTUBE_DOWNLOAD':
    case 'GET_YOUTUBE_PERMISSION_CAPABILITY':
    case 'RETRY_YOUTUBE_SAVE':
    case 'DISCARD_YOUTUBE_SAVE':
    case 'OPEN_YOUTUBE_PERMISSIONS':
    case 'CANCEL_YOUTUBE_DOWNLOAD': {
      if (!sender || sender.id !== chrome.runtime.id)
        throw new Error('下载请求必须来自当前视频页。');
      let tabId: number;
      let documentId: string;
      let pageUrl: string;
      const extensionUi = [
        chrome.runtime.getURL('popup.html'),
        chrome.runtime.getURL('sidepanel.html'),
      ].includes(sender.url ?? '');
      if (
        [
          'STAGE_YOUTUBE_DOWNLOAD_PERMISSION',
          'COMMIT_YOUTUBE_DOWNLOAD_PERMISSION',
          'CANCEL_YOUTUBE_DOWNLOAD_PERMISSION',
        ].includes(message.type) &&
        !extensionUi
      )
        throw new Error('请在扩展弹窗或侧边栏中确认本次授权。');
      if (!extensionUi && sender.tab) {
        if (
          sender.frameId !== 0 ||
          !sender.documentId ||
          !Number.isSafeInteger(sender.tab.id) ||
          (message.tabId !== undefined && message.tabId !== sender.tab.id)
        )
          throw new Error('下载请求必须来自当前视频页。');
        tabId = sender.tab.id!;
        // A content script can survive a YouTube history navigation. Resolve
        // the live URL, but never let a retired document act for the new one.
        const frames = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: () => location.href,
        });
        const frame = frames.find((result) => result.frameId === 0);
        if (frame?.documentId !== sender.documentId || typeof frame.result !== 'string')
          throw new Error('PAGE_IDENTITY_CHANGED');
        documentId = frame.documentId;
        pageUrl = frame.result;
      } else {
        if (!extensionUi || !Number.isSafeInteger(message.tabId) || message.tabId! < 0)
          throw new Error('下载请求必须来自当前视频页。');
        tabId = message.tabId!;
        // Bind extension UI requests to the document actually present in its
        // selected tab; never accept a document or page URL supplied by the UI.
        const frames = await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          func: () => location.href,
        });
        const frame = frames.find((result) => result.frameId === 0);
        if (!frame?.documentId || typeof frame.result !== 'string')
          throw new Error('视频页面已切换，请重新打开下载面板。');
        documentId = frame.documentId;
        pageUrl = frame.result;
      }
      const route = URL.canParse(pageUrl) ? new URL(pageUrl) : undefined;
      if (
        !route ||
        route.protocol !== 'https:' ||
        !['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(route.hostname) ||
        route.pathname !== '/watch'
      )
        throw new Error('下载请求必须来自 YouTube 视频页。');
      const owner: YouTubeTaskOwner = {
        tabId,
        documentId,
        pageUrl,
        navigationEpoch: navigationEpoch(tabId),
        mediaEpoch: currentMediaEpoch(tabId),
      };
      if (message.type === 'OPEN_YOUTUBE_PERMISSIONS') {
        await assertYouTubeTaskPage(owner);
        const result = await openSettingsPage('permissions', tabId, (target, token, section) =>
          sendAgentRequest(target, 0, {
            type: 'AGENT_OPEN_SETTINGS',
            token,
            ...(section ? { section } : {}),
          }),
        );
        if (!result.opened) throw new Error('无法打开网页设置，请从插件设置中管理授权。');
        return success(result);
      }
      if (message.type === 'GET_YOUTUBE_PERMISSION_CAPABILITY') {
        if (extensionUi) throw new Error('此授权入口仅供视频页面使用。');
        assertYouTubeTaskOwnerReady(owner);
        await assertYouTubeTaskPage(owner);
        return success(youtubeDockPermissionCapabilities.issue(owner));
      }
      if (message.type === 'GET_CURRENT_YOUTUBE_DOWNLOAD') {
        await ensureYouTubeTasksRestored();
        return success(youtubeBackgroundTasks.current(owner, route.searchParams.get('v') ?? ''));
      }
      if (
        message.type === 'OPEN_YOUTUBE_DIRECTORY_PICKER' ||
        message.type === 'GET_YOUTUBE_DIRECTORY_TARGET'
      ) {
        assertNewVideoSavePolicy('https://www.youtube.com/', { mode: 'custom' });
        if (
          message.videoId !== route.searchParams.get('v') ||
          !/^[\w-]{11}$/u.test(message.videoId) ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
            message.jobId,
          )
        )
          throw new Error('目录选择请求无效。');
        await assertYouTubeTaskPage(owner);
        if (owner.mediaEpoch < 0 || owner.navigationEpoch < 0)
          throw new Error('视频信息尚未恢复，请重新加载视频页面后再选择保存目录。');
        if (message.type === 'GET_YOUTUBE_DIRECTORY_TARGET') {
          const directoryOwner = {
            ...owner,
            jobId: message.jobId,
            videoId: message.videoId,
          };
          const confirmed = youtubeDirectoryGrants.confirmed(directoryOwner);
          if (
            !confirmed &&
            message.nonce !== undefined &&
            (typeof message.nonce !== 'string' ||
              !youtubeDirectoryPickers.waiting(message.nonce, directoryOwner))
          )
            throw new Error('目录选择已结束，请重新选择。');
          return success(confirmed);
        }
        await ensureYouTubeTasksRestored();
        if (youtubeBackgroundTasks.status(message.jobId, owner))
          throw new Error('下载任务已开始，不能更改保存目录。');
        return success({
          nonce: await youtubeDirectoryPickers.open({
            ...owner,
            jobId: message.jobId,
            videoId: message.videoId,
          }),
        });
      }
      if (message.type === 'GET_YOUTUBE_SELECTION' || message.type === 'SET_YOUTUBE_SELECTION') {
        await assertYouTubeTaskPage(owner);
        if (message.videoId !== route.searchParams.get('v'))
          throw new Error('PAGE_IDENTITY_CHANGED');
        return success(
          await youtubeSelectionPreferences.access(
            tabId,
            message.videoId,
            message.type === 'SET_YOUTUBE_SELECTION' ? message.draft : undefined,
          ),
        );
      }
      if (
        typeof message.jobId !== 'string' ||
        !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(message.jobId)
      )
        throw new Error('下载任务编号无效。');
      await ensureYouTubeTasksRestored();
      if (message.type === 'COMMIT_YOUTUBE_DOWNLOAD_PERMISSION')
        return success(await youtubePermissionContinuation.commit(message.jobId, owner));
      if (message.type === 'CANCEL_YOUTUBE_DOWNLOAD_PERMISSION') {
        await youtubePermissionContinuation.cancel(message.jobId, owner);
        return success(null);
      }
      if (message.type === 'GET_YOUTUBE_DOWNLOAD')
        return success(youtubeBackgroundTasks.status(message.jobId, owner));
      if (message.type === 'RECHECK_YOUTUBE_DOWNLOAD')
        return success(await youtubeBackgroundTasks.recheck(message.jobId, owner));
      if (message.type === 'RETRY_YOUTUBE_SAVE')
        return success(youtubeBackgroundTasks.retry(message.jobId, owner));
      if (message.type === 'DISCARD_YOUTUBE_SAVE')
        return success(await youtubeBackgroundTasks.discard(message.jobId, owner));
      if (message.type === 'CANCEL_YOUTUBE_DOWNLOAD')
        return success(await youtubeBackgroundTasks.cancelAndRecord(message.jobId, owner));
      const selection = message.selection;
      if (
        message.saveLocation !== undefined &&
        !['browser-default', 'ask', 'custom'].includes(message.saveLocation)
      )
        throw new Error('保存位置选择无效。');
      if (
        !selection ||
        typeof selection !== 'object' ||
        typeof selection.videoId !== 'string' ||
        selection.videoId !== route.searchParams.get('v') ||
        !/^[\w-]{11}$/u.test(selection.videoId) ||
        typeof selection.videoTrackId !== 'string' ||
        (selection.preference !== undefined &&
          !['compatibility', 'quality', 'size'].includes(selection.preference)) ||
        selection.videoTrackId.length > 1024 ||
        (selection.audioTrackId !== undefined &&
          (typeof selection.audioTrackId !== 'string' || selection.audioTrackId.length > 1024)) ||
        !['auto', 'mp4', 'webm'].includes(selection.container) ||
        !['merge', 'separate'].includes(selection.mode ?? 'merge')
      )
        throw new Error('视频或音轨选择无效，请重新选择。');
      if (message.saveLocation !== 'custom' && message.directorySessionId !== undefined)
        throw new Error('保存位置选择无效。');
      let directoryTarget: { handleId: string } | undefined;
      if (message.saveLocation === 'custom') {
        assertNewVideoSavePolicy('https://www.youtube.com/', { mode: 'custom' });
        if (typeof message.directorySessionId !== 'string')
          throw new Error('请先选择本次下载的保存目录。');
        await assertYouTubeTaskPage(owner);
        const target = youtubeDirectoryGrants.target(message.directorySessionId, {
          ...owner,
          jobId: message.jobId,
          videoId: selection.videoId,
        });
        directoryTarget = { handleId: target.handleId };
      }
      const request = {
        jobId: message.jobId,
        owner,
        saveLocation: message.saveLocation ?? 'browser-default',
        ...(directoryTarget ? { directoryTarget } : {}),
        selection: {
          videoId: selection.videoId,
          ...(selection.preference ? { preference: selection.preference } : {}),
          videoTrackId: selection.videoTrackId,
          ...(selection.audioTrackId ? { audioTrackId: selection.audioTrackId } : {}),
          container: selection.container,
          mode: selection.mode ?? 'merge',
        },
      };
      if (message.type === 'START_YOUTUBE_DOWNLOAD' && message.permissionToken !== undefined) {
        if (
          !extensionUi &&
          !youtubeDockPermissionRequest &&
          (await chrome.permissions.contains(YOUTUBE_SOURCE_PERMISSIONS))
        ) {
          await assertYouTubeTaskPage(owner);
          return success(youtubeBackgroundTasks.start(request));
        }
        if (extensionUi || !youtubeDockPermissionRequest)
          throw new Error('本次授权入口已失效，请重新打开面板后重试。');
        if (
          Object.entries(youtubeDockPermissionRequest.owner).some(
            ([key, value]) => owner[key as keyof YouTubeTaskOwner] !== value,
          )
        )
          throw new Error('PAGE_IDENTITY_CHANGED');
        const id = await youtubePermissionContinuation.stage(request);
        if (!(await youtubeDockPermissionRequest.permission)) {
          await youtubePermissionContinuation.cancel(id, owner);
          throw new Error('未允许访问 YouTube 视频来源，下载未开始。');
        }
        return success(await youtubePermissionContinuation.commit(id, owner));
      }
      if (message.type === 'STAGE_YOUTUBE_DOWNLOAD_PERMISSION') {
        const id = await youtubePermissionContinuation.stage(request);
        // A permission event can precede durable staging if the popup closes.
        // Rechecking after staging covers that ordering without changing the job ID.
        await youtubePermissionContinuation.resumePending();
        return success(id);
      }
      return success(youtubeBackgroundTasks.start(request));
    }
    case 'GET_ACTIVE_TAB': {
      const tab = await getActiveTab();
      return success<ActiveTabInfo>({
        tabId: tab.id!,
        title: tab.title ?? '当前页面',
        url: tab.url ?? '',
      });
    }
    case 'SCAN_TAB': {
      const state = await scanTab(message.tabId, true);
      if (message.showController) {
        await sendPlaybackCommand(state.tabId, { action: 'showController' }, 0);
      }
      return success(state);
    }
    case 'GET_TAB_STATE': {
      const tab = await resolveTab(message.tabId);
      const state = await synchronizeStateForRead(tab);
      return success(
        state ?? {
          tabId: tab.id!,
          pageUrl: tab.url ?? '',
          pageTitle: tab.title ?? '当前页面',
          scannedAt: 0,
          status: 'idle',
          assets: [],
          mediaElements: [],
        },
      );
    }
    case 'DOWNLOAD_ASSETS': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      const state = await synchronizeStateForRead(tab);
      if (!state || state.pageUrl !== (tab.url ?? '')) {
        throw new Error('当前媒体正在自动更新，请稍后再试');
      }
      const action = {
        kind: 'download-assets' as const,
        tabId: tab.id,
        assetIds: message.assetIds,
        expectedPageUrl: message.expectedPageUrl ?? '',
        expectedMediaEpoch: message.expectedMediaEpoch as number,
        ...(message.expectedMedia ? { expectedMedia: message.expectedMedia } : {}),
      };
      assertDirectMediaDownloadContext(state, tab.url ?? '', action);
      const selected = validatePermissionActionAssets(state, action);
      const admission = captureDirectDownloadAdmission(tab.id, state);
      await assertDirectMediaAssetPermissions(selected);
      return success(await startAssetDownloads(tab.id, state, selected, admission));
    }
    case 'DOWNLOAD_MEDIA_PRODUCT': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      const state = await synchronizeStateForRead(tab);
      if (!state || state.pageUrl !== (tab.url ?? '')) {
        throw new Error('当前媒体正在自动更新，请稍后再试');
      }
      assertDirectMediaDownloadContext(state, tab.url ?? '', {
        kind: 'download-media-product',
        tabId: tab.id,
        productId: message.productId,
        mode: message.mode,
        videoAssetId: message.videoAssetId,
        ...(message.audioAssetId ? { audioAssetId: message.audioAssetId } : {}),
        ...(message.videoTrackId ? { videoTrackId: message.videoTrackId } : {}),
        ...(message.qualityId ? { qualityId: message.qualityId } : {}),
        expectedPageUrl: message.expectedPageUrl ?? '',
        expectedMediaEpoch: message.expectedMediaEpoch as number,
        ...(message.expectedMedia ? { expectedMedia: message.expectedMedia } : {}),
      });

      const { video, audio } = validateMediaProductDownload(state, {
        productId: message.productId,
        mode: message.mode,
        videoAssetId: message.videoAssetId,
        ...(message.audioAssetId ? { audioAssetId: message.audioAssetId } : {}),
        ...(message.videoTrackId ? { videoTrackId: message.videoTrackId } : {}),
        ...(message.qualityId ? { qualityId: message.qualityId } : {}),
        ...(message.expectedMedia ? { expectedMedia: message.expectedMedia } : {}),
      });

      let result: MediaProductDownloadResult;
      if (message.mode === 'complete') {
        if (audio) {
          throw new Error('完整视频合并必须通过权限确认后启动，请重新点击下载');
        } else {
          const admission = captureDirectDownloadAdmission(tab.id, state);
          await assertDirectMediaAssetPermissions([video]);
          const downloads = await startAssetDownloads(tab.id, state, [video], admission);
          result = { mode: 'download', downloads };
        }
      } else {
        const selected = message.mode === 'audio-only' ? audio : video;
        if (!selected) throw new Error('尚未识别到可下载的独立音轨');
        const admission = captureDirectDownloadAdmission(tab.id, state);
        await assertDirectMediaAssetPermissions([selected]);
        const downloads = await startAssetDownloads(tab.id, state, [selected], admission);
        result = { mode: 'download', downloads };
      }
      return success(result);
    }
    case 'STAGE_MEDIA_ACCESS_INTENT': {
      await mediaAccessIntentStore.stage(message.intent);
      if (await hasFullMediaAccess()) {
        void commitMediaAccessIntent(message.intent.id).catch(() => undefined);
      }
      return success<MediaAccessIntentStaged>({ intentId: message.intent.id });
    }
    case 'COMMIT_MEDIA_ACCESS_INTENT': {
      return success(await commitMediaAccessIntent(message.intentId));
    }
    case 'CANCEL_MEDIA_ACCESS_INTENT': {
      await mediaAccessIntentStore.cancel(message.intentId);
      return success(null);
    }
    case 'STAGE_PERMISSION_MEDIA_INTENT': {
      const { permissions, sourceDocumentId } = await validatePermissionMediaIntent(message.intent);
      const { id, action, createdAt } = message.intent;
      const canonicalIntent: StoredPermissionMediaIntent = { id, action, createdAt, permissions,
        ...(sourceDocumentId && { sourceDocumentId }) };
      await permissionMediaIntentStore.stage(canonicalIntent);
      if (await hasPermissionIntentAccess(canonicalIntent)) {
        void commitPermissionMediaIntent(canonicalIntent.id).catch(() => undefined);
      }
      return success<PermissionGatedMediaIntentStaged>({ intentId: canonicalIntent.id });
    }
    case 'COMMIT_PERMISSION_MEDIA_INTENT': {
      return success(await commitPermissionMediaIntent(message.intentId));
    }
    case 'CANCEL_PERMISSION_MEDIA_INTENT': {
      await permissionMediaIntentStore.cancel(message.intentId);
      return success(null);
    }
    case 'AGENT_HISTORY_DISCOVERY': {
      if (!sender || sender.id !== chrome.runtime.id || sender.frameId !== 0 ||
          sender.documentLifecycle !== 'active' || !sender.documentId || !sender.url ||
          sender.tab?.active !== false || sender.tab.url !== sender.url ||
          !isBilibiliVideoPage(sender.url) || !validAgentCommitNonce(message.nonce) ||
          !Number.isSafeInteger(message.mediaEpoch) || message.mediaEpoch < 0) return success(null);
      const tab = requireTopFrameMediaDockSender(sender);
      const discovery: { pageUrl: string; mediaEpoch: number; completed?: true } = {
        pageUrl: sender.url, mediaEpoch: message.mediaEpoch,
      };
      await convergedMediaDockSnapshot(tab.id!, true,
        { documentId: sender.documentId, pageUrl: sender.url }, true, message.nonce, sender, discovery);
      return success(discovery.completed ? message.nonce : null);
    }
    case 'GET_MEDIA_DOCK_RESOURCES': {
      if (!sender) throw new Error('常规下载请求缺少页面上下文');
      const tab = requireTopFrameMediaDockSender(sender);
      const historyRecipient =
        sender.id === chrome.runtime.id &&
        sender.frameId === 0 &&
        sender.documentLifecycle === 'active' &&
        sender.documentId &&
        sender.url
          ? { documentId: sender.documentId, pageUrl: sender.url }
          : undefined;
      // Chrome may retain the original sender URL after replaceState. Only ordinary
      // reads can follow the same document. The live tab and stored URL must still match exactly.
      if (historyRecipient && message.readPageUrl !== undefined &&
          message.readPageUrl !== historyRecipient.pageUrl) {
        if (message.manifestRefresh !== undefined || message.historyManifestNonce !== undefined ||
            typeof message.readPageUrl !== 'string' || tab.pendingUrl !== undefined ||
            tabFrameDocuments.get(tab.id!)?.get(0) !== historyRecipient.documentId ||
            retiredTabDocuments.get(tab.id!)?.has(historyRecipient.documentId) ||
            tabsNavigating.has(tab.id!) ||
            !sameBilibiliDockVideo(historyRecipient.pageUrl, message.readPageUrl, tab.url)) {
          return success(pendingMediaDockSnapshot(tab.id!, historyRecipient.pageUrl));
        }
        historyRecipient.pageUrl = message.readPageUrl;
      }
      return success(
        await convergedMediaDockSnapshot(
          tab.id!,
          message.force === true,
          historyRecipient,
          message.manifestRefresh === true ? true : undefined,
          message.historyManifestNonce,
          historyRecipient ? sender : undefined,
        ),
      );
    }
    case 'DOWNLOAD_MEDIA_DOCK_PRODUCT': {
      if (!sender) throw new Error('常规下载请求缺少页面上下文');
      return success(
        await downloadMediaDockProduct(
          message.token,
          message.mode,
          sender,
          mediaDownloadPermissionRequest,
          message.qualityToken,
        ),
      );
    }
    case 'RUN_MERGE_DOCK_ACTION': {
      if (!sender) throw new Error('合并下载请求缺少页面上下文');
      if (
        typeof message.token !== 'string' ||
        (message.action !== 'merge' && message.action !== 'separate' && message.action !== 'cancel')
      ) {
        throw new Error('无效的合并下载操作');
      }
      try {
        return success(
          await runMergeDockAction(message.token, message.action, sender, mergePermissionRequest),
        );
      } finally {
        if (mergePermissionRequest) mergeDockGrantBroker.releasePermissionClaim(message.token);
      }
    }
    case 'SET_MERGE_DOCK_PATH_MODE': {
      if (!sender) throw new Error('保存位置请求缺少页面上下文');
      if (
        typeof message.token !== 'string' ||
        (message.mode !== 'automatic' && message.mode !== 'ask' && message.mode !== 'remembered')
      ) {
        throw new Error('无效的保存位置策略');
      }
      return success(await updateMergeDockPathMode(message.token, message.mode, sender));
    }
    case 'OPEN_MERGE_DIRECTORY_PICKER': {
      if (!sender || typeof message.token !== 'string') {
        throw new Error('无效的保存位置窗口请求');
      }
      return success(await openMergeDirectoryPicker(message.token, sender));
    }
    case 'VERIFY_MERGE_DIRECTORY_PICKER': {
      if (!sender || typeof message.sessionId !== 'string') {
        throw new Error('无效的保存位置请求');
      }
      return success(await mergeDirectoryPickerContext(message.sessionId, sender));
    }
    case 'SET_MERGE_DIRECTORY_TARGET': {
      if (
        !sender ||
        typeof message.sessionId !== 'string' ||
        (message.mode !== 'automatic' && message.mode !== 'custom')
      ) {
        throw new Error('无效的自定义保存位置请求');
      }
      return success(
        await setMergeDirectoryTarget(message.sessionId, message.mode, sender, message.directory),
      );
    }
    case 'CANCEL_MERGE_DIRECTORY_PICKER': {
      if (!sender || typeof message.sessionId !== 'string') {
        throw new Error('无效的目录选择取消请求');
      }
      await cancelMergeDirectoryPicker(message.sessionId, sender);
      return success(null);
    }
    case 'GET_MERGE_DOCK_VIEW': {
      if (!sender) throw new Error('合并任务请求缺少页面上下文');
      if (typeof message.token !== 'string') throw new Error('无效的合并任务凭据');
      const job = await authorizedMergeDockJob(message.token, 'action', sender, true);
      return success(await mergeDockView(job));
    }
    case 'START_SOURCE_CAPTURE': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      const expected =
        message.expectedPageUrl != null && message.expectedMediaEpoch != null
          ? {
              kind: 'capture-source' as const,
              tabId: tab.id,
              blobAssetId: message.blobAssetId,
              expectedPageUrl: message.expectedPageUrl,
              expectedMediaEpoch: message.expectedMediaEpoch,
              ...(message.expectedMedia ? { expectedMedia: message.expectedMedia } : {}),
            }
          : undefined;
      return success(await startSourceCapture(tab.id, message.blobAssetId, expected));
    }
    case 'RELOAD_SOURCE_CAPTURE': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      return success(await reloadSourceCapture(tab.id, message.captureId));
    }
    case 'DOWNLOAD_RESOLVED_SOURCE': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      return success(await downloadResolvedSource(tab.id, message.captureId));
    }
    case 'CANCEL_SOURCE_CAPTURE': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      await cancelSourceCapture(tab.id, message.captureId);
      return success(null);
    }
    case 'OPEN_VIDEO_VIEW': {
      if (
        !sender ||
        sender.id !== chrome.runtime.id ||
        sender.tab ||
        !['popup.html', 'sidepanel.html'].some((page) => sender.url === chrome.runtime.getURL(page))
      )
        throw new Error('视频入口请求无效。');
      if (!['resources', 'playback'].includes(message.target)) throw new Error('无效的界面目标');
      const tab = await chrome.tabs.get(message.tabId);
      const state = await getTabState(message.tabId);
      if (
        !state ||
        tab.url !== message.pageUrl ||
        state.pageUrl !== message.pageUrl ||
        (state.mediaEpoch ?? 0) !== message.mediaEpoch
      )
        throw new Error('当前视频已变化，请重新打开入口。');
      const reply = (await sendAgentRequest(message.tabId, 0, {
        ...message,
        type: 'AGENT_OPEN_VIDEO_VIEW',
      })) as ApiResponse<PlaybackCommandResult> | undefined;
      if (!reply?.ok || !reply.data.applied)
        throw new Error(reply && !reply.ok ? reply.error : '无法打开控制器，请重试。');
      resourceCenterPresence.yieldTab(message.tabId);
      return success(null);
    }
    case 'PLAYBACK_COMMAND': {
      const tab = await resolveTab(message.tabId);
      if (!tab.id) throw new Error('标签页缺少 ID');
      return success(
        await sendPlaybackCommand(
          tab.id,
          message.command,
          message.frameId,
          message.elementId,
          message.expectedView,
        ),
      );
    }
    case 'GET_SETTINGS':
      return success(await getSettings());
    case 'SAVE_SETTINGS':
      throw new Error('旧设置页面尚未升级；未写入任何偏好，请手动重新打开设置后保存。');
    case 'GET_SETTINGS_V2': {
      ensureSettingsPublisher();
      const view = await settingsOrder.view();
      settingsFanout?.retry();
      return success(view);
    }
    case 'STAGE_SETTINGS_SAVE_V2':
      ensureSettingsPublisher();
      if (typeof message.authorityId !== 'string') throw new Error('设置页面尚未升级，请重新打开');
      return success(await settingsOrder.stage(message.patch, message.base, message.authorityId));
    case 'WAIT_SETTINGS_SAVE_V2':
      ensureSettingsPublisher();
      return success(await settingsOrder.wait(message.token));
    case 'IMPORT_SETTINGS_CANDIDATE_V2':
      ensureSettingsPublisher();
      return success(
        await settingsOrder.stageImport(message.authorityId, message.fingerprint, message.saveAs),
      );
    case 'READ_SETTINGS_SAVE_V2':
      ensureSettingsPublisher();
      return success(await settingsOrder.read(message.token));
    case 'OPEN_SIDE_PANEL': {
      if (message.tabId == null) throw new Error('标签页缺少 ID');
      // This must be the first gated Chrome call in the message handler so user activation survives.
      await chrome.sidePanel.open({ tabId: message.tabId });
      resourceCenterPresence.markOpening(message.tabId);
      return success(null);
    }
    case 'START_MSE_CACHE_CAPTURE': {
      const agentTab = message.tabId == null ? sender?.tab : undefined;
      const tab = agentTab ?? (await resolveTab(message.tabId));
      const pageUrl = resolveCacheCapturePageUrl(tab.url, sender?.url, agentTab != null);
      if (!tab.id || !pageUrl || !canInject(pageUrl)) {
        throw new Error('当前页面无法启动缓存捕获');
      }
      if (isYouTubePage(pageUrl)) throw new Error('YouTube 缓存下载暂未开放。');
      if (agentTab) {
        const frameId = message.frameId ?? sender?.frameId ?? 0;
        const sessionId = await startMseCacheCaptureForFrame(
          tab.id,
          frameId,
          tab.title || '当前页面',
          undefined,
          false,
          message.expectedPageUrl ?? pageUrl,
          message.expectedMedia,
        );
        return success({ sessionId });
      }
      let state = await getTabState(tab.id);
      if (!state || state.pageUrl !== pageUrl) state = await scanTab(tab.id);
      const preferredElement = state.mediaElements[0];
      const preferredAsset = state.assets.find(
        (asset) => asset.kind === 'video' || asset.kind === 'audio',
      );
      const frameId = message.frameId ?? preferredElement?.frameId ?? preferredAsset?.frameId ?? 0;
      const expectedMedia = message.expectedMedia ?? state.activeMedia;
      const sessionId = await startMseCacheCaptureForFrame(
        tab.id,
        frameId,
        state.pageTitle || tab.title || '当前页面',
        undefined,
        false,
        pageUrl,
        expectedMedia,
      );
      return success({ sessionId });
    }
    case 'RESET_MSE_CACHE_AND_RELOAD': {
      if (sender?.id !== chrome.runtime.id) throw new StaleTabOperationError();
      const extensionUi = ['popup.html', 'sidepanel.html'].some(
        (page) => sender.url === chrome.runtime.getURL(page),
      );
      const tabId = extensionUi ? message.tabId : sender.tab?.id;
      if (!Number.isSafeInteger(tabId) || tabId! < 0) throw new Error('标签页缺少有效 ID');
      if (
        !extensionUi &&
        (sender.frameId !== 0 ||
          !sender.documentId ||
          (sender.documentLifecycle != null && sender.documentLifecycle !== 'active') ||
          !sender.url ||
          !canInject(sender.url) ||
          (message.tabId !== undefined && message.tabId !== tabId))
      )
        throw new StaleTabOperationError();
      const expectedPageUrl = message.expectedPageUrl ?? (extensionUi ? undefined : sender.url);
      if (
        expectedPageUrl !== undefined &&
        (typeof expectedPageUrl !== 'string' || !canInject(expectedPageUrl))
      )
        throw new StaleTabOperationError();
      await resetCacheAndReload(
        tabId!,
        message.frameId ?? 0,
        expectedPageUrl,
        navigationEpoch(tabId!),
        undefined,
        extensionUi ? undefined : sender.documentId,
      );
      return success(null);
    }
    case 'OPEN_OPTIONS':
      if (sender?.id !== chrome.runtime.id) throw new Error('设置入口无效。');
      return success(
        await openSettingsPage(
          undefined,
          sender?.tab?.id ?? message.tabId,
          (target, token, section) =>
            sendAgentRequest(target, 0, {
              type: 'AGENT_OPEN_SETTINGS',
              token,
              ...(section ? { section } : {}),
            }),
        ),
      );
    case 'GET_DOWNLOADS':
      return success(await getDownloadHistory());
    case 'CLEAR_DOWNLOADS': {
      const remainingDownloads = await clearSettledDownloadHistory(releaseMediaRequestContexts);
      await broadcast({ type: 'DOWNLOADS_UPDATED', downloads: remainingDownloads });
      return success(null);
    }
  }
}

function isAgentEvent(message: unknown): boolean {
  if (message == null || typeof message !== 'object' || !('type' in message)) return false;
  return (
    (message as { type?: string }).type === 'AGENT_STATE' ||
    (message as { type?: string }).type === 'AGENT_PAGE_CHANGED' ||
    (message as { type?: string }).type === 'AGENT_READY'
  );
}

export default defineBackground(() => {
  installLocalPerformanceConsole();
  // The options page may read its initial ready receipt without a Worker GET.
  // Bind publication before any Worker path can commit preferences or a policy.
  ensureSettingsPublisher();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'session') return;
    for (const key of Object.keys(changes)) {
      const match = /^foxfetch:(?:tab:(0|[1-9]\d*)|tab-catalog:(0|[1-9]\d*):[01])$/u.exec(key);
      if (!match) continue;
      const tabId = Number(match[1] ?? match[2]);
      if (Number.isSafeInteger(tabId)) invalidateAgentStateCommit(tabId);
    }
  });
  void pendingMaintenance.run();
  void closedTabMaintenance.run();
  requestCacheSessionCleanup();
  void backgroundWorkflowActivity
    .run(async () => {
      const keys = await budgetedSessionStorage.getKeys();
      for (const key of keys) {
        const match = /^foxfetch:tab:(0|[1-9]\d*)$/u.exec(key);
        if (!match) continue;
        const tabId = Number(match[1]);
        if (!Number.isSafeInteger(tabId)) continue;
        await serializeTabStateMutation(tabId, () => migrateTabInlineImages(tabId));
      }
    })
    .catch(() => console.warn('FoxFetch: inline-image state migration deferred.'));
  chrome.runtime.onInstalled.addListener(() => {
    void backgroundWorkflowActivity.run(initializeSettingsOnInstall);
    void backgroundWorkflowActivity.run(reinjectOpenAutomaticMediaAgents);
  });

  chrome.runtime.onStartup.addListener(() => {
    void backgroundWorkflowActivity.run(reinjectOpenAutomaticMediaAgents);
    void resumePendingMediaAccessIntents();
    void resumePendingPermissionMediaIntents();
    void recoverMergeJobs();
  });

  startNetworkObserver(mergeNetworkAsset, boundedCaptureNetworkObservation, currentMediaEpoch);
  void backgroundWorkflowActivity
    .run(() => mergeDockGrantBroker.pruneExpired())
    .catch(() => console.warn('FoxFetch: expired Dock grant cleanup deferred.'));
  void resumePendingMediaAccessIntents();
  void resumePendingPermissionMediaIntents();
  void recoverMergeJobs();

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'foxfetch-resource-center') return;
    resourceCenterPresence.connect(port);
  });

  chrome.permissions.onAdded.addListener((permissions) => {
    nativePermissionHistoryOwner.noteChange();
    const workflowTicket = backgroundWorkflowActivity.begin();
    let continued = false;
    try {
      if (permissions.permissions?.includes('webRequest') || permissions.origins?.length) {
        startNetworkObserver(
          mergeNetworkAsset,
          boundedCaptureNetworkObservation,
          currentMediaEpoch,
        );
      }
      void (async () => {
        try {
          try {
            await resumePermissionContinuations();
            await youtubePermissionContinuation.resumePending();
          } finally {
            await refreshMediaDocksAfterPermissionAdded();
          }
        } finally {
          backgroundWorkflowActivity.end(workflowTicket);
        }
      })();
      continued = true;
    } finally {
      if (!continued) backgroundWorkflowActivity.end(workflowTicket);
    }
  });

  chrome.permissions.onRemoved.addListener((permissions) => {
    nativePermissionHistoryOwner.noteChange();
    const workflowTicket = backgroundWorkflowActivity.begin();
    try {
      youtubeContextObservations.clearAll();
      if (permissions.permissions?.includes('webRequest') || permissions.origins?.length) {
        stopNetworkObserver();
        startNetworkObserver(
          mergeNetworkAsset,
          boundedCaptureNetworkObservation,
          currentMediaEpoch,
        );
      }
    } finally {
      backgroundWorkflowActivity.end(workflowTicket);
    }
  });

  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    if (isMergeOffscreenEvent(message) && message.type === 'CUSTOM_SAVED') {
      const expectedUrl = chrome.runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH);
      if (sender.tab || sender.url !== expectedUrl) {
        sendResponse(failure('拒绝非后台合并宿主的任务事件'));
        return false;
      }
      const workflowTicket = backgroundWorkflowActivity.begin();
      let task: Promise<MergeCustomSaveAcknowledgement>;
      try {
        task = handleCustomDirectorySaved(message);
      } catch (error) {
        backgroundWorkflowActivity.end(workflowTicket);
        throw error;
      }
      deliverCustomSaveReceiptResponse(task, sendResponse, workflowTicket);
      return true;
    }
    let messageWorkflowTicket = backgroundWorkflowActivity.beginAdmission();
    let messageWorkflowContinued = false;
    try {
      // A content-script click preserves user activation only for this synchronous
      // message turn. Only a capability that this live Service Worker issued for
      // the active tab may open Chrome's durable optional-permission prompt.
      let mergePermissionRequest: Promise<boolean> | undefined;
      let mediaDownloadPermissionRequest: Promise<boolean> | undefined;
      let youtubeDockPermissionRequest:
        { owner: YouTubeTaskOwner; permission: Promise<boolean> } | undefined;
      const senderTabId = sender.tab?.id;
      const permissionSourceCurrent = senderTabId === undefined || !tabsNavigating.has(senderTabId);
      if (
        permissionSourceCurrent &&
        message &&
        typeof message === 'object' &&
        (message as { type?: unknown }).type === 'START_YOUTUBE_DOWNLOAD' &&
        sender.id === chrome.runtime.id &&
        sender.frameId === 0 &&
        senderTabId !== undefined &&
        sender.documentId
      ) {
        const owner = youtubeDockPermissionCapabilities.claimDocument(
          (message as { permissionToken?: unknown }).permissionToken,
          {
            tabId: senderTabId,
            documentId: sender.documentId,
            navigationEpoch: navigationEpoch(senderTabId),
            mediaEpoch: currentMediaEpoch(senderTabId),
          },
        );
        if (owner)
          try {
            youtubeDockPermissionRequest = {
              owner,
              permission: nativePermissionHistoryOwner
                .task(() => chrome.permissions.request(YOUTUBE_SOURCE_PERMISSIONS))
                .catch(() => false),
            };
          } catch {
            youtubeDockPermissionRequest = { owner, permission: Promise.resolve(false) };
          }
      }
      const mergePermissionToken = permissionSourceCurrent && claimMergeDockPermissionFromMessage(
        message,
        sender,
        mergeDockGrantBroker,
      );
      if (mergePermissionToken) {
        try {
          mergePermissionRequest = nativePermissionHistoryOwner
            .task(() => requestFullMediaAccess())
            .catch(() => false);
        } catch {
          mergePermissionRequest = Promise.resolve(false);
        }
      }
      if (permissionSourceCurrent && claimMediaDockPermissionFromMessage(message, sender, mediaDockGrantBroker)) {
        try {
          mediaDownloadPermissionRequest = nativePermissionHistoryOwner
            .task(() => requestFullMediaAccess())
            .catch(() => false);
        } catch {
          mediaDownloadPermissionRequest = Promise.resolve(false);
        }
      }
      void (async () => {
        try {
          if (isMergeOffscreenEvent(message)) {
            const expectedUrl = chrome.runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH);
            if (sender.tab || sender.url !== expectedUrl) {
              sendResponse(failure('拒绝非后台合并宿主的任务事件'));
              return;
            }
            if (
              (message.type === 'COMPLETED' || message.type === 'MERGE_OUTPUT_READY' ||
                message.type === 'SEPARATE_COMPLETED') &&
              !isVerifiedOutputEvent(message, chrome.runtime.getURL(''))
            ) {
              sendResponse(failure('无法核实合并宿主的输出信息，已保留任务。'));
              return;
            }
            const acknowledgement = await handleMergeOffscreenEvent(message);
            sendResponse(success(acknowledgement ?? null));
            return;
          }
          if (
            message != null &&
            typeof message === 'object' &&
            (message as { type?: unknown }).type === 'AUTO_ACTIVATE_AGENT'
          ) {
            const tabId = sender.tab?.id;
            if (tabId == null || !isAutomaticMediaSite(sender.url ?? sender.tab?.url)) {
              sendResponse(failure('当前页面不在自动媒体识别范围内'));
              return;
            }
            if (
              isYouTubePage(sender.url ?? sender.tab?.url ?? '') &&
              (await getSettings()).youtubeEnabled === false
            ) {
              sendResponse(success(null));
              return;
            }
            if (await resumeCacheRestart(tabId, sender.url ?? sender.tab?.url, sender.documentId)) {
              if (resourceCenterPresence.has(tabId)) await setMediaDockSuppressed(tabId, true);
              sendResponse(success(null));
              return;
            }
            if (!(await getSettings()).autoScanGrantedSites) {
              sendResponse(success(null));
              return;
            }
            await ensureMediaAgent(tabId, sender.frameId ?? 0);
            if (resourceCenterPresence.has(tabId)) await setMediaDockSuppressed(tabId, true);
            sendResponse(success(null));
            return;
          }
          const requestType =
            message && typeof message === 'object'
              ? Object.getOwnPropertyDescriptor(message, 'type')
              : undefined;
          if (
            requestType &&
            Object.hasOwn(requestType, 'value') &&
            (requestType.value === 'AGENT_WORKER_DOMAIN_READ' ||
              requestType.value === 'AGENT_WORKER_DOMAIN_CHECK' ||
              requestType.value === 'AGENT_WORKER_DOMAIN_RELEASE')
          ) {
            // A source-owned readonly route must not invalidate its own proof
            // or initialize cold authority merely to answer an observation.
            backgroundWorkflowActivity.endReadonlyAdmission(messageWorkflowTicket);
            messageWorkflowTicket = undefined;
            const request = readAgentWorkerDomainRequest(message);
            let reply = agentWorkerDomainResync(request?.requestId);
            if (request && agentStateCommitCoordinator) {
              if (request.type === 'AGENT_WORKER_DOMAIN_READ')
                reply = await agentStateCommitCoordinator.readWorkerDomain(sender, request);
              else if (request.type === 'AGENT_WORKER_DOMAIN_CHECK')
                reply = await agentStateCommitCoordinator.checkWorkerDomain(sender, request);
              else reply = await agentStateCommitCoordinator.releaseWorkerDomain(sender, request);
            }
            sendResponse(success(reply));
            return;
          }
          if (
            requestType &&
            Object.hasOwn(requestType, 'value') &&
            requestType.value === 'AGENT_MAIN_CERTIFICATE_READ'
          ) {
            // The synchronous ordinary admission phase is finished. The source-
            // owned readonly branch must not count its own proof as business work.
            backgroundWorkflowActivity.endReadonlyAdmission(messageWorkflowTicket);
            messageWorkflowTicket = undefined;
            const request = readAgentMainCertificateRequest(message);
            const reply =
              request && agentStateCommitCoordinator
                ? await agentStateCommitCoordinator.observeMainCertificate(sender, request)
                : agentMainCertificateResync(request?.requestId);
            sendResponse(success(reply));
            return;
          }
          if (isAgentStateCommitCheck(message)) {
            backgroundWorkflowActivity.endReadonlyAdmission(messageWorkflowTicket);
            messageWorkflowTicket = undefined;
            const request = readAgentStateCommitCheck(message);
            const reply =
              request && agentStateCommitCoordinator
                ? await agentStateCommitCoordinator.check(sender, request)
                : agentStateCommitResync(request ? { queryId: request.queryId } : {});
            sendResponse(success(reply));
            return;
          }
          if (isAgentEvent(message)) {
            const event = message as AgentEvent;
            if (sender.tab?.id != null) {
              if (sender.documentLifecycle != null && sender.documentLifecycle !== 'active') {
                sendResponse(success(null));
                return;
              }
              const documentLifecycle = sender.documentLifecycle as
                AgentDocumentLifecycle | undefined;
              if (event.type === 'AGENT_PAGE_CHANGED') {
                await handleAgentPageChanged(
                  sender.tab.id,
                  sender.frameId ?? 0,
                  event,
                  sender.documentId,
                  documentLifecycle,
                );
              } else if (event.type === 'AGENT_STATE') {
                const publication = agentCommitPublicationForSender(event, sender);
                let coordinator: ReturnType<typeof createAgentStateCommitCoordinator> | undefined;
                let candidate: AgentCommitCandidate | undefined;
                let pairingRetry: { wait: AgentPairingWait; generation: number } | undefined;
                if (publication) {
                  try {
                    coordinator = ensureAgentStateCommitCoordinator();
                  } catch {
                    /* Optional proof unavailable: ordinary state still commits. */
                  }
                }
                const state = await mergeAgentEvent(
                  sender.tab.id,
                  sender.frameId ?? 0,
                  event,
                  sender.documentId,
                  documentLifecycle,
                  publication && coordinator
                    ? async (committed, mutationTicket) => {
                        const mutationGeneration = currentAgentStateCommitMutationGeneration(
                          sender.tab!.id!,
                          mutationTicket,
                        );
                        const pairingObserver = (wait: AgentPairingWait) => {
                          if (mutationGeneration !== undefined) pairingRetry = { wait, generation: mutationGeneration };
                        };
                        candidate = await coordinator!.capture(
                          sender,
                          publication,
                          committed,
                          mutationGeneration,
                          ...(event.retryAfterPairing === true ? [pairingObserver] as const : [] as const),
                        );
                        if (
                          currentAgentStateCommitMutationGeneration(
                            sender.tab!.id!,
                            mutationTicket,
                          ) !== mutationGeneration
                        ) {
                          candidate = undefined;
                          pairingRetry = undefined;
                        }
                      }
                    : undefined,
                );
                if (state && (sender.frameId ?? 0) === 0) {
                  scheduleMediaDockSnapshot(sender.tab.id);
                  reconcileMediaSettlementRetry(sender.tab.id, state);
                  const documentKey =
                    sender.documentId ?? `${state.pageUrl}\n${state.mediaEpoch ?? 0}`;
                  if (mergeDockRestoredDocuments.get(sender.tab.id) !== documentKey) {
                    mergeDockRestoredDocuments.set(sender.tab.id, documentKey);
                    await restoreMergeDockForTab(state);
                  }
                }
                if (publication) {
                  const reply = coordinator
                    ? await coordinator.finish(sender, candidate, publication)
                    : agentStateCommitResync(publication);
                  let outgoing = reply;
                  let wakeAfterReply: (() => boolean) | undefined;
                  if (reply.status === 'resync-required' && reply.publicationId === publication.publicationId &&
                      state?.status === 'ready' && state.mediaEpoch === event.mediaEpoch && pairingRetry &&
                      sender.documentId && state.pageUrl === event.pageUrl) {
                    const { wait, generation } = pairingRetry;
                    const { id: tabId } = sender.tab;
                    const documentId = sender.documentId;
                    const { pageUrl, mediaEpoch } = event;
                    const current = () =>
                      agentStateCommitRuntime.sourceGeneration(tabId) === generation &&
                      navigationEpoch(tabId) === wait.route.epoch &&
                      currentMediaEpoch(tabId) === mediaEpoch &&
                      tabRouteGenerations.get(tabId) === wait.route &&
                      !tabsNavigating.has(tabId) &&
                      tabFrameDocuments.get(tabId)?.get(0) === documentId &&
                      !retiredTabDocuments.get(tabId)?.has(documentId);
                    const wake = (promised = false) => current() && schedulePairedStateWake(tabId, documentId, wait.deadline,
                      { type: 'AGENT_RETRY_PAIRED_STATE', publicationId: publication.publicationId, pageUrl, mediaEpoch },
                      current, undefined, promised, false, generation);
                    wakeAfterReply = wake;
                    if (event.deferManifestRetry === true && coordinator) {
                      try {
                        const confirmed = await coordinator.confirmPairingWrite(state, publication,
                          { documentId, generation, epoch: wait.route.epoch, deadline: wait.deadline },
                          current, () => chrome.tabs.get(tabId));
                        if (confirmed && Date.now() < wait.deadline && wake(true)) {
                          outgoing = { ...reply, pairingRetryUntil: wait.deadline };
                          wakeAfterReply = undefined;
                        }
                      } catch {
                        // An unproven write or unarmed wake cannot authorize deferral.
                      }
                    }
                  }
                  sendResponse(success(outgoing));
                  try { wakeAfterReply?.(); } catch { /* The original resync remains valid. */ }
                  return;
                }
              } else if (event.type === 'AGENT_READY') {
                const tabId = sender.tab.id;
                const frameId = sender.frameId ?? 0;
                const documentId = sender.documentId;
                const completionProof = !event.passiveProof && event.completionProof;
                const proof = completionProof || (!event.completionProof && event.passiveProof);
                const readyQueue = proof && tabScanFlights.get(tabId);
                const preparing = readyQueue && tabScanPreparations.get(readyQueue);
                const binding = preparing && (completionProof
                  ? preparing.attempt.completionReady : preparing.attempt.passiveReady);
                const readyDiscovery = frameId === 0 && documentLifecycle === 'active' && documentId
                  ? observeActiveReadyDiscovery(tabId, event.pageUrl, documentId) : undefined;
                const currentTab = await chrome.tabs.get(tabId).catch(() => undefined);
                const routeBeforeRegistration = tabRouteGenerations.get(tabId);
                const routeMatches = Boolean(
                  currentTab?.url &&
                  sameHttpOrigin(currentTab.url, event.pageUrl) &&
                  siteMediaRouteKey(currentTab.url) === siteMediaRouteKey(event.pageUrl),
                );
                if (
                  currentTab?.pendingUrl !== undefined ||
                  (frameId === 0 && !routeMatches) ||
                  !registerReadyFrameDocument(
                    tabId,
                    frameId,
                    sender.documentId,
                    documentLifecycle,
                    event.pageUrl,
                  )
                ) {
                  sendResponse(success(null));
                  return;
                }
                if (frameId === 0) clearTabNavigationGate(tabId);
                scheduleMediaDockSnapshot(tabId);
                if (frameId === 0 && routeMatches && isSupportedMediaVideoPage(event.pageUrl)) {
                  const mediaEpoch = currentMediaEpoch(tabId);
                  const route = tabRouteGenerations.get(tabId);
                  // A scan can itself send READY while refreshing the registered
                  // Agent. Keep registration and Dock scheduling, but don't run
                  // the scan prelude again merely to join the exact active flight.
                  const exact = isBilibiliVideoPage(event.pageUrl) && currentTab?.status === 'complete' &&
                    currentTab.id === tabId && currentTab.url === event.pageUrl && documentLifecycle === 'active' &&
                    documentId && tabFrameDocuments.get(tabId)?.get(0) === documentId &&
                    !retiredTabDocuments.get(tabId)?.has(documentId) && route?.documentId === documentId &&
                    route.pageUrl === event.pageUrl && route.epoch === navigationEpoch(tabId) &&
                    mediaEpoch !== UNKNOWN_MEDIA_EPOCH;
                  if (exact && binding && preparing && readyQueue && proof &&
                      currentTab.active === false && currentTab.pendingUrl === undefined &&
                      tabScanFlights.get(tabId) === readyQueue && tabScanPreparations.get(readyQueue) === preparing &&
                      (completionProof ? preparing.attempt.completionReady : preparing.attempt.passiveReady) === binding &&
                      preparing.pageUrl === event.pageUrl &&
                      preparing.generation === tabScanGeneration(route.epoch, mediaEpoch, documentId) &&
                      readyQueue.hasActiveFlight(preparing.generation))
                    binding.register(sender, proof);
                  if (!(exact && tabScanFlights.get(tabId)?.hasActiveFlight(tabScanGeneration(route.epoch, mediaEpoch, documentId)))) {
                    const settled = exact && currentTab.active === false
                      ? readyDiscovery?.(routeBeforeRegistration, route) : undefined;
                    let stillCovered = false;
                    if (settled && documentId) {
                      const [native, stored] = await Promise.all([
                        chrome.tabs.get(tabId).catch(() => undefined),
                        getTabState(tabId, { documentId, pageUrl: settled.pageUrl }).catch(() => undefined),
                      ]);
                      if (native?.pendingUrl !== undefined) {
                        sendResponse(success(null));
                        return;
                      }
                      stillCovered = native?.id === tabId && native.url === settled.pageUrl && native.active === false &&
                        native.status === 'complete' &&
                        readyDiscovery?.(routeBeforeRegistration, route) === settled &&
                        sameSessionSnapshot(settled, stored, { ignoreObjectKeyOrder: true, allowUndefined: true });
                    }
                    if (!stillCovered) {
                      if (exact && !event.completionProof && event.passiveProof && validAgentCommitNonce(event.passiveProof.nonce) &&
                          sender.id === chrome.runtime.id && sender.url === event.pageUrl &&
                          Object.is(sender.frameId, 0) && currentTab.active === false)
                        void scanTab(tabId, false, undefined, undefined, undefined, undefined, undefined,
                          { nonce: event.passiveProof.nonce, route, documentId, pageUrl: event.pageUrl, mediaEpoch })
                          .catch(() => undefined);
                      else void scanTab(tabId).catch(() => undefined);
                    }
                  }
                }
              }
            }
            sendResponse(success(null));
            return;
          }
          sendResponse(
            await handleUiRequest(
              message as UiRequest,
              sender,
              mergePermissionRequest,
              mediaDownloadPermissionRequest,
              youtubeDockPermissionRequest,
            ),
          );
        } catch (error) {
          sendResponse(failure(error));
        } finally {
          backgroundWorkflowActivity.end(messageWorkflowTicket);
        }
      })();
      messageWorkflowContinued = true;
      return true;
    } finally {
      if (!messageWorkflowContinued) backgroundWorkflowActivity.end(messageWorkflowTicket);
    }
  });

  chrome.commands.onCommand.addListener((command) => {
    void backgroundWorkflowActivity
      .run(async () => {
        const tab = await getActiveTab();
        if (!tab.id) return;
        const map: Record<string, PlaybackCommand> = {
          'increase-rate': { action: 'adjustRate', delta: 0.25 },
          'decrease-rate': { action: 'adjustRate', delta: -0.25 },
          'reset-rate': { action: 'resetRate' },
          'toggle-controller': { action: 'toggleController' },
        };
        const playbackCommand = map[command];
        if (playbackCommand) await sendPlaybackCommand(tab.id, playbackCommand);
      })
      .catch(() => undefined);
  });

  type InterruptionLookup = { changed: boolean; superseded?: boolean; error: string | undefined };
  const pendingInterruptionReasons = new Map<number, InterruptionLookup>();
  const maxInterruptionLookups = 32;
  let activeInterruptionSearches = 0;
  // The 500 ms diagnostic deadline cannot cancel a Chrome search. Keep its
  // slot until native settlement, independently of the event's history row.
  const searchInterruptionReason = async (id: number) => {
    activeInterruptionSearches++;
    try {
      return await searchPublicationDownload(id);
    } finally {
      activeInterruptionSearches--;
    }
  };
  chrome.downloads.onChanged.addListener((delta) => {
    nativeDownloadEventObservation.noteChange();
    if (!delta.state && !delta.error && !delta.filename) return;
    const downloadId = delta.id;
    const prior = pendingInterruptionReasons.get(downloadId);
    if (prior && (delta.state || delta.error)) {
      prior.changed = true;
      prior.error = !delta.state && delta.error?.current &&
        browserDownloadInterrupted(delta.error.current).reason !== 'BROWSER_DOWNLOAD_INTERRUPTED'
        ? delta.error.current : undefined;
      // A resumed download has no terminal result yet. A newer terminal
      // event owns both exports, even if the old search resolves last.
      if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted' ||
          delta.state?.current === 'in_progress')
        prior.superseded = true;
      if (delta.state) pendingInterruptionReasons.delete(downloadId);
    }
    // Only state-first events need a short-lived slot. Never queue an unbounded
    // number of diagnostics or retain native text after settlement.
    const lookup: InterruptionLookup | undefined =
      delta.state?.current === 'interrupted' && !delta.error &&
      pendingInterruptionReasons.size < maxInterruptionLookups
        ? { changed: false, error: undefined } : undefined;
    if (lookup) pendingInterruptionReasons.set(downloadId, lookup);
    let terminalError = delta.error?.current;
    let reasonOwner: [] | [string] = [];
    const patch: Parameters<typeof updateDownloadByChromeId>[1] = {};
    if (delta.state?.current === 'complete') patch.state = 'complete';
    if (delta.state?.current === 'interrupted') patch.state = 'interrupted';
    if (delta.error?.current) patch.error = delta.error.current;
    else if (delta.error || delta.state?.current === 'in_progress') patch.clearError = true;
    if (delta.filename?.current) patch.filename = basenameFromPath(delta.filename.current);
    const mergeTerminalState =
      delta.state?.current === 'complete' || delta.state?.current === 'interrupted'
        ? delta.state.current
        : undefined;
    // History is one terminal obligation, not the authority for browser save.
    // Keep each export independent and preserve ordering on the successful
    // history path. A history failure must not retire publication ownership or
    // publish a fabricated downloads list.
    const settle = async (
      category: Parameters<typeof runtimePerformance.count>[0],
      work: () => Promise<void>,
    ): Promise<void> => {
      try {
        await work();
      } catch {
        try {
          runtimePerformance.count(category);
        } catch {
          // Optional local diagnostics cannot suppress another obligation.
        }
      }
    };
    let exportSettlement: Promise<void> | undefined;
    let mergeHistory: DownloadRecord[] | undefined;
    const settleExports = (): Promise<void> => {
      if (!mergeTerminalState || lookup?.superseded) return Promise.resolve();
      return (exportSettlement ??= Promise.all([
        settle('download.mergeSettlementFailure', async () => {
          const outcome = await finalizeMergeExport(downloadId, mergeTerminalState, terminalError, ...reasonOwner);
          if (outcome !== 'history-pending') mergeHistory = outcome;
        }),
        settle('download.separateSettlementFailure', async () => {
          await finalizeSeparateExport(downloadId, mergeTerminalState, terminalError, ...reasonOwner);
        }),
      ]).then(() => undefined));
    };
    const settleDownload = () =>
      updateDownloadByChromeId(downloadId, patch)
        .then(async (downloads) => {
          const record = downloads.find((item) => item.chromeDownloadId === downloadId);
          // The serialized history update can already hold an earlier error-only
          // delta. Carry only a known enum, scoped to this publication's row.
          if (mergeTerminalState === 'interrupted' && !delta.error &&
              record?.state === 'interrupted' && record.id && record.error &&
              browserDownloadInterrupted(record.error).reason !== 'BROWSER_DOWNLOAD_INTERRUPTED') {
            terminalError = record.error;
            reasonOwner = [record.id];
          } else if (
            lookup && !lookup.changed && activeInterruptionSearches < maxInterruptionLookups &&
            record?.state === 'interrupted' && record.id && !record.error &&
            typeof record.assetId === 'string' &&
            /^local-(?:merge|separate-(?:audio|video))-/.test(record.assetId) &&
            record.url === chrome.runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH)
          ) {
            // A state-only event can precede the error delta. Once settled,
            // the publication is gone, so consult Chrome once before retiring it.
            let timer: ReturnType<typeof backgroundWorkflowActivity.setTimeout> | undefined;
            try {
              const item = await Promise.race([
                backgroundWorkflowActivity.run(() => searchInterruptionReason(downloadId)),
                new Promise<undefined>((resolve) => {
                  timer = backgroundWorkflowActivity.setTimeout(() => resolve(undefined), 500);
                }),
              ]);
              if (
                item?.state === 'interrupted' && item.byExtensionId &&
                item.byExtensionId === chrome.runtime.id && item.error &&
                browserDownloadInterrupted(item.error).reason !== 'BROWSER_DOWNLOAD_INTERRUPTED'
              ) {
                terminalError = item.error;
                reasonOwner = [record.id];
              }
            } catch {
              // Missing diagnostics must not prevent either terminal obligation.
            } finally {
              if (timer !== undefined) backgroundWorkflowActivity.clearTimeout(timer);
            }
          }
          let publishedDownloads = downloads;
          // Independent terminal obligations must survive another stage's error.
          // Preserve normal ordering and await both exports before publication;
          // a failure is not a successful cleanup or a durable retry receipt.
          if (
            record?.requestRuleId != null &&
            (record.state === 'complete' || record.state === 'interrupted')
          ) {
            await settle('download.ruleSettlementFailure', async () => {
              const cleanedRecord = await releaseSettledDownloadContext(record);
              if (cleanedRecord.requestRuleId == null)
                publishedDownloads = await clearDownloadRequestRule(
                  record.id,
                  record.requestRuleId!,
                );
            });
          }
          if (record?.state === 'complete' || record?.state === 'interrupted') {
            await settle('download.fallbackSettlementFailure', async () => {
              const fallback = await takeMseDownloadFallback(downloadId);
              if (fallback && record.state === 'interrupted')
                await triggerMseCacheFallback(fallback, record.error, record);
            });
          }
          if (lookup?.changed && record?.id && record.state === 'interrupted') {
            terminalError = lookup.error;
            reasonOwner = terminalError ? [record.id] : [];
          }
          await settleExports();
          await settle('download.settlementBroadcastFailure', async () => {
            // The newer event publishes its own snapshot.
            if (lookup?.changed) return;
            await broadcast({
              type: 'DOWNLOADS_UPDATED',
              downloads: mergeHistory ?? publishedDownloads,
            });
          });
          if (record?.owner)
            await settle('download.settlementActivityFailure', async () => {
              notifyDownloadActivity(() => pushDownloadActivity(record.owner!.tabId));
            });
        })
        .catch(async () => {
          try {
            runtimePerformance.count('download.historyFailure');
          } catch {
            // Counters are optional and bounded, not a prerequisite for saving.
          }
          await settleExports();
        });
    void backgroundWorkflowActivity.run(lookup ? async () => {
      try {
        await settleDownload();
      } finally {
        if (pendingInterruptionReasons.get(downloadId) === lookup)
          pendingInterruptionReasons.delete(downloadId);
      }
    } : settleDownload);
  });
  nativeDownloadEventObservation.listen(chrome.downloads);

  chrome.tabs.onRemoved.addListener((tabId) => {
    retireWorkerTabActivationWatch(tabId);
    // Revoke the wake before cleanup. An in-flight native call still owns
    // its activity ticket until settlement, but no longer owns a tab entry.
    const wake = scanPairingRecoveryTimers.get(tabId);
    if (wake) {
      scanPairingRecoveryTimers.delete(tabId);
      if (!wake.fired) backgroundWorkflowActivity.clearTimeout(wake.timer);
    }
    agentStateBroadcastOwners.delete(tabId);
    agentStateCommitRuntime.removeTab(tabId);
    agentStateCommitMutations.delete(tabId);
    void backgroundWorkflowActivity.run(() =>
      cacheSessionCleanup
        .retireTab(tabId)
        .catch(() => runtimePerformance.count('cache.sweepFailure'))
        .finally(requestCacheSessionCleanup),
    );
    youtubeContextObservations.clear(tabId);
    void backgroundWorkflowActivity
      .run(() => youtubeDirectoryPickers.sourceRemoved(tabId))
      .catch(() => undefined);
    downloadActivityRevisions.delete(tabId);
    clearMediaSettlementRetry(tabId);
    clearMainWorldAssets(tabId);
    const mediaDockTimer = mediaDockPushTimers.get(tabId);
    if (mediaDockTimer) backgroundWorkflowActivity.clearTimeout(mediaDockTimer.handle);
    mediaDockPushTimers.delete(tabId);
    mediaDockLastPushedRevision.delete(tabId);
    mediaDockRequestSequences.delete(tabId);
    mediaDockManifestReads.delete(tabId);
    mediaDockHistoryPublications.delete(tabId);
    mergeDockRestoredDocuments.delete(tabId);
    void backgroundWorkflowActivity
      .run(() => mediaDockGrantBroker.clearTab(tabId))
      .catch(() => undefined);
    void backgroundWorkflowActivity
      .run(() => mergeDockGrantBroker.clearTab(tabId))
      .catch(() => undefined);
    void backgroundWorkflowActivity
      .run(() => clearMergeDirectoryPickersForSourceTab(tabId))
      .catch(() => undefined);
    clearCaptureAnalysisTimer(tabId);
    clearCaptureTimeout(tabId);
    captureObservationGenerations.delete(tabId);
    captureReloadTabs.delete(tabId);
    tabNavigationEpochs.delete(tabId);
    tabCompletionAdmissions.delete(tabId);
    sameAddressLoadingDocuments.delete(tabId);
    cacheControlNavigationTokens.delete(tabId);
    tabMediaEpochs.delete(tabId);
    tabRouteGenerations.delete(tabId);
    tabScanFlights.delete(tabId);
    tabScanIds.delete(tabId);
    clearPendingAgentPageChange(tabId);
    clearTabNavigationGate(tabId);
    tabNavigationGates.delete(tabId);
    tabFrameDocuments.delete(tabId);
    retiredTabDocuments.delete(tabId);
    resourceCenterPresence.removeTab(tabId);
    cacheReloadHandoffs.delete(tabId);
    void backgroundWorkflowActivity
      .run(() => cacheRestartStore.clearTab(tabId))
      .catch(() => undefined);
    retireCaptureObservationForTab(tabId);
    void backgroundWorkflowActivity
      .run(() => removeCaptureSessionsForTab(tabId))
      .catch(() => undefined);
    void backgroundWorkflowActivity
      .run(() => clearMseDownloadFallbacksForTab(tabId))
      .catch(() => undefined);
    void serializeTabStateMutation(tabId, () => clearTabState(tabId)).catch(() => {
      runtimePerformance.count('tab.cleanupFailure');
      closedTabMaintenance.schedule();
    });
  });

  chrome.windows.onRemoved.addListener((windowId) => {
    void backgroundWorkflowActivity
      .run(() => youtubeDirectoryPickers.windowRemoved(windowId))
      .catch(() => undefined);
    void backgroundWorkflowActivity
      .run(() => mergeDirectoryPickerSessionBroker.consumePopupWindow(windowId))
      .catch(() => undefined);
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, updatedTab) => {
    if (changeInfo.status === 'loading' || changeInfo.url) {
      invalidateAgentStateCommit(tabId);
      tabCompletionAdmissions.delete(tabId);
      const pendingLoadingDocument = sameAddressLoadingDocuments.get(tabId);
      observeCacheReloadNavigation(tabId, changeInfo, updatedTab.url);
      cacheControlNavigationTokens.delete(tabId);
      youtubeContextObservations.clear(tabId);
      // A directory selection is tied to one source document/navigation, not
      // merely the tab. Running downloads retain their own confirmed target.
      void backgroundWorkflowActivity
        .run(() => youtubeDirectoryPickers.sourceRemoved(tabId))
        .catch(() => undefined);
      mediaDockLastPushedRevision.delete(tabId);
      void backgroundWorkflowActivity
        .run(() => mediaDockGrantBroker.clearTab(tabId))
        .catch(() => undefined);
      const reload = captureReloadTabs.get(tabId);
      const expectedReloadUrl = reload?.url;
      const navigationUrl = changeInfo.url ?? updatedTab.url ?? '';
      const liveDocumentId = tabFrameDocuments.get(tabId)?.get(0);
      const previousRoute = tabRouteGenerations.get(tabId);
      const previousMediaEpoch = currentMediaEpoch(tabId);
      const sameAddressLoading = changeInfo.status === 'loading' && changeInfo.url === undefined &&
        updatedTab.active === false && updatedTab.pendingUrl === undefined &&
        expectedReloadUrl === undefined && isBilibiliVideoPage(navigationUrl);
      const observeSameAddressDocument = sameAddressLoading && liveDocumentId &&
        previousRoute?.documentId === liveDocumentId && previousRoute.pageUrl === navigationUrl &&
        !retiredTabDocuments.get(tabId)?.has(liveDocumentId) && !tabsNavigating.has(tabId);
      const mainBeforeLoading = observeSameAddressDocument && liveDocumentId &&
        previousMediaEpoch !== UNKNOWN_MEDIA_EPOCH && runtimePerformance.observationRun() !== undefined
          ? captureConsumedMainSourceWitness({
              tabId, pageUrl: navigationUrl, documentId: liveDocumentId, mediaEpoch: previousMediaEpoch,
            })
          : undefined;
      // Bilibili sometimes emits status=loading during a History SPA edge. A
      // still-live document plus same-origin media-route change is stronger
      // evidence than status alone; a later Agent documentId change remains the
      // authority for a true document replacement.
      const sameDocumentSpaEvidence = Boolean(
        liveDocumentId &&
        previousRoute &&
        isBilibiliVideoPage(previousRoute.pageUrl) &&
        isBilibiliVideoPage(navigationUrl) &&
        sameHttpOrigin(previousRoute.pageUrl, navigationUrl) &&
        siteMediaRouteKey(previousRoute.pageUrl) !== siteMediaRouteKey(navigationUrl),
      );
      const documentNavigation = changeInfo.status === 'loading' && !sameDocumentSpaEvidence;
      const preserveCapture =
        documentNavigation && !!reload && reload.phase !== 'preparing' && navigationUrl === expectedReloadUrl;
      if (preserveCapture && reload.phase === 'dispatch') {
        // Loading owns the handoff now. A late rejection must not undo it.
        captureReloadTabs.set(tabId, { ...reload, phase: 'loading' });
      }
      const routeClaim = beginRouteGeneration(tabId, navigationUrl, 'tabs', {
        documentNavigation,
        urlChanged: changeInfo.url != null,
        ...(liveDocumentId ? { documentId: liveDocumentId } : {}),
      });
      const epoch = routeClaim.epoch;
      const routeOwner = tabRouteGenerations.get(tabId);
      // An identical pending notification belongs to the original retired
      // document. Completion still has to confirm it natively.
      const identicalPendingLoading = pendingLoadingDocument !== undefined &&
        sameAddressLoading && documentNavigation && !liveDocumentId &&
        !routeClaim.advanced && routeClaim.pairedSpaTransition &&
        pendingLoadingDocument.epoch === epoch && pendingLoadingDocument.pageUrl === navigationUrl &&
        previousRoute?.awaitingAgent === true &&
        previousRoute.documentId === pendingLoadingDocument.documentId &&
        retiredTabDocuments.get(tabId)?.has(pendingLoadingDocument.documentId) === true &&
        sameSessionSnapshot(previousRoute, routeOwner);
      if (observeSameAddressDocument && routeClaim.advanced && liveDocumentId) {
        if (!pendingLoadingDocument && sameAddressLoadingDocuments.size >= 64) {
          const oldest = sameAddressLoadingDocuments.keys().next().value;
          if (oldest !== undefined) sameAddressLoadingDocuments.delete(oldest);
        }
        sameAddressLoadingDocuments.set(tabId, { epoch, pageUrl: navigationUrl,
          documentId: liveDocumentId, mediaEpoch: previousMediaEpoch,
          ...(mainBeforeLoading && { mainBeforeLoading }) });
      } else if (pendingLoadingDocument && !identicalPendingLoading) {
        sameAddressLoadingDocuments.delete(tabId);
      }
      const loadingProof = identicalPendingLoading || observeSameAddressDocument && routeClaim.advanced
        ? sameAddressLoadingDocuments.get(tabId) : undefined;
      if (routeClaim.advanced) {
        clearMediaSettlementRetry(tabId);
        void backgroundWorkflowActivity
          .run(() => clearMergeDirectoryPickersForSourceTab(tabId))
          .catch(() => undefined);
        clearCaptureAnalysisTimer(tabId);
        if (!preserveCapture) clearCaptureTimeout(tabId);
        bumpCaptureObservationGeneration(tabId);
        if (!preserveCapture)
          void backgroundWorkflowActivity
            .run(() => clearMseDownloadFallbacksForTab(tabId))
            .catch(() => undefined);
        if (!preserveCapture) {
          captureReloadTabs.delete(tabId);
          retireCaptureObservationForTab(tabId);
        }
      }
      if (documentNavigation && !routeClaim.pairedSpaTransition) markTabNavigating(tabId);
      const scanAtTransition = tabScanIds.get(tabId);
      const ownsRouteMarker = () => routeOwner !== undefined && navigationEpoch(tabId) === epoch &&
        tabRouteGenerations.get(tabId) === routeOwner;
      // A duplicate loading event can replace the marker with an identical
      // pending claim. The first event still owns durable cleanup/transition.
      const ownsTransition = () => ownsRouteMarker() || (
        documentNavigation && routeClaim.advanced && routeOwner?.awaitingAgent === true &&
        navigationEpoch(tabId) === epoch &&
        sameSessionSnapshot(routeOwner, tabRouteGenerations.get(tabId))
      );
      const ownsDuplicateLoading = () => loadingProof !== undefined &&
        sameAddressLoadingDocuments.get(tabId) === loadingProof && !loadingProof.readmitted &&
        tabsNavigating.has(tabId) && !tabFrameDocuments.get(tabId)?.get(0) &&
        retiredTabDocuments.get(tabId)?.has(loadingProof.documentId) === true && ownsTransition();
      const ownsPublication = () => ownsRouteMarker() && tabScanIds.get(tabId) === scanAtTransition &&
        (!identicalPendingLoading || ownsDuplicateLoading());
      const assertTransitionOwner = () => {
        if (!ownsTransition() || (identicalPendingLoading && !ownsDuplicateLoading()))
          throw new StaleTabOperationError();
      };
      const transition = serializeTabStateMutation(tabId, async () => {
        if (!ownsTransition()) return;
        const tab = await chrome.tabs.get(tabId).catch(() => undefined);
        if (!tab || !ownsTransition() ||
            (navigationUrl && tab.url !== navigationUrl && tab.pendingUrl !== navigationUrl)) return;
        if (identicalPendingLoading && (tab.id !== tabId || tab.url !== navigationUrl ||
            tab.status !== 'loading' || tab.active !== false || tab.pendingUrl !== undefined || !ownsDuplicateLoading()))
          return;
        const current = identicalPendingLoading
          ? await readTabStateForDockPublication(tabId).catch(() => undefined)
          : !routeClaim.advanced || preserveCapture ? await getTabState(tabId) : undefined;
        if (!ownsTransition()) return;
        if (identicalPendingLoading && !ownsDuplicateLoading()) return;
        if ((routeClaim.advanced && !preserveCapture) || (identicalPendingLoading && !loadingProof?.captureSessionsCleared)) {
          if (identicalPendingLoading) await removeCaptureSessionsForTab(tabId, assertTransitionOwner);
          else await removeCaptureSessionsForTab(tabId);
          if (loadingProof && sameAddressLoadingDocuments.get(tabId) === loadingProof)
            loadingProof.captureSessionsCleared = true;
        }
        if (!ownsTransition()) return;
        const pageUrl = changeInfo.url ?? tab.url ?? navigationUrl;
        if (identicalPendingLoading && !ownsDuplicateLoading()) return;
        const sameMediaRoute =
          current != null && siteMediaRouteKey(current.pageUrl) === siteMediaRouteKey(pageUrl);
        const next =
          identicalPendingLoading
            ? createRouteTransitionState(tabId, pageUrl, tab.title ?? current?.pageTitle ?? '当前页面')
            : !routeClaim.advanced && sameMediaRoute
            ? rebaseSameMediaRouteState(current, pageUrl, tab.title ?? current.pageTitle)
            : createRouteTransitionState(tabId, pageUrl, tab.title ?? '当前页面', current, {
                preserveSourceCapture: preserveCapture,
              });
        // A prior write can fail. Adopt only the witnessed empty state from
        // this loading record, with the same title and persisted contents.
        const committed = loadingProof?.committedLoadingState;
        const equality = { ignoreObjectKeyOrder: true };
        if (identicalPendingLoading && current && committed &&
            sameSessionSnapshot(current, committed, equality) &&
            sameSessionSnapshot(current, { ...next, scannedAt: current.scannedAt }, equality))
          return current;
        const saved = await setOwnedTabState(next, assertTransitionOwner);
        if (loadingProof && sameAddressLoadingDocuments.get(tabId) === loadingProof)
          loadingProof.committedLoadingState = saved;
        return saved;
      });
      // Publishing continues after the tab-state queue releases its ticket.
      void backgroundWorkflowActivity
        .run(async () => {
          const state = await transition;
          if (!state) return;
          if (ownsPublication() && !routeClaim.advanced) {
            await rememberMainWorldAssets(
              tabId,
              state,
              state.assets.filter((asset) => asset.detectedBy.includes('manifest')),
              liveDocumentId,
            );
          }
          if (ownsPublication()) await updateBadge(tabId, state, ownsPublication);
          if (ownsPublication()) await broadcast({ type: 'TAB_STATE_UPDATED', state }, ownsPublication);
          if (ownsPublication()) scheduleMediaDockSnapshot(tabId);
          if (ownsRouteMarker()) void consumePendingAgentPageChange(tabId).catch(() => undefined);
          if (routeClaim.advanced && changeInfo.url && !documentNavigation) {
            const stillAtAddress = () => navigationEpoch(tabId) === epoch &&
              tabRouteGenerations.get(tabId)?.pageUrl === changeInfo.url;
            if (!stillAtAddress()) return;
            await ensureMediaAgent(tabId, 0);
            if (!stillAtAddress()) return;
            await sendAgentRequest(tabId, 0, {
              type: 'AGENT_NAVIGATION',
              pageUrl: changeInfo.url,
            });
          }
        })
        .catch(() => undefined);
    }
    if (changeInfo.status === 'complete') {
      const epoch = navigationEpoch(tabId);
      const gate = tabNavigationGates.get(tabId);
      const wasNavigating = tabsNavigating.has(tabId);
      const reload = captureReloadTabs.get(tabId);
      if (reload && reload.phase !== 'loading') return;
      const reloadGeneration = reload && captureObservationGenerations.get(tabId);
      const route = tabRouteGenerations.get(tabId);
      const expectedUrl = route?.pageUrl ?? updatedTab.url;
      const admission = tabCompletionAdmissions.get(tabId) ?? { issued: 0, admitted: 0, pending: 0 };
      tabCompletionAdmissions.set(tabId, admission);
      const order = ++admission.issued;
      admission.pending++;
      const ownsCompletion = () =>
        navigationEpoch(tabId) === epoch &&
        tabNavigationGates.get(tabId) === gate &&
        tabCompletionAdmissions.get(tabId) === admission &&
        admission.admitted <= order;
      void backgroundWorkflowActivity
        .run(async () => {
          if (wasNavigating || reload) {
            const completedTab = await chrome.tabs.get(tabId).catch(() => undefined);
            if (!ownsCompletion() || !expectedUrl ||
                completedTab?.id !== tabId || completedTab.url !== expectedUrl ||
                completedTab.status !== 'complete' || completedTab.pendingUrl !== undefined ||
                tabRouteGenerations.get(tabId) !== route || captureReloadTabs.get(tabId) !== reload ||
                (reload && (reload.url !== expectedUrl || captureObservationGenerations.get(tabId) !== reloadGeneration)))
              return;
            clearTabNavigationGate(tabId);
            captureReloadTabs.delete(tabId);
          }
          if ((await resumeCacheRestart(tabId, undefined, undefined, ownsCompletion, wasNavigating ? gate : undefined)) ||
              !ownsCompletion() || tabsNavigating.has(tabId)) return;
          const capture = await readCaptureSessionForTab(tabId);
          if (!ownsCompletion()) return;
          const tab = await chrome.tabs.get(tabId);
          // Distinct same-address completions can share a navigation epoch.
          // Only a completion that finishes preflight supersedes an older one.
          if (!ownsCompletion() || tabsNavigating.has(tabId) || captureReloadTabs.has(tabId) ||
              (reload && capture && reload.captureId !== capture.id)) return;
          // Chrome can expose the next navigation before its loading event
          // reaches this Worker, even while the exact address is unchanged.
          if (tab.id !== tabId || tab.pendingUrl !== undefined || tab.status === 'loading') return;
          admission.admitted = order;
          forgetHistoryManifestCompletion(tabId);
          if (
            capture &&
            capture.state !== 'resolved' &&
            capture.state !== 'failed' &&
            capture.state !== 'cancelled'
          ) {
            if (tab.url && canInject(tab.url)) await scanTab(tabId).catch(() => undefined);
            if (ownsCompletion() && !tabsNavigating.has(tabId) && !captureReloadTabs.has(tabId)) {
              await activateCaptureAfterNavigation(tabId, capture.id);
            }
            return;
          }
          if (isAutomaticMediaSite(tab.url)) {
            if (tab.url && isBilibiliVideoPage(tab.url)) {
              await scanCompletedBilibiliTab(tabId, tab.url, ownsCompletion, tab);
            } else {
              await ensureMediaAgent(tabId, 0);
              if (!ownsCompletion()) return;
              await scanTab(tabId).catch(() => undefined);
            }
            if (ownsCompletion() && resourceCenterPresence.has(tabId))
              await setMediaDockSuppressed(tabId, true);
            return;
          }
          if (!tab.url || !/^https?:\/\//.test(tab.url)) return;
          const settings: AppSettings = await getSettings();
          if (!settings.autoScanGrantedSites || !ownsCompletion()) return;
          const origin = originPermissionPattern(tab.url);
          if (!origin) return;
          if ((await chrome.permissions.contains({ origins: [origin] })) && ownsCompletion())
            await scanTab(tabId);
        })
        .catch(() => undefined)
        .finally(() => {
          admission.pending--;
          if (admission.pending === 0 && tabCompletionAdmissions.get(tabId) === admission)
            tabCompletionAdmissions.delete(tabId);
        });
    }
  });
});
import { loadInlineImage } from '../modules/downloads/inline-image-source';
import { migrateTabInlineImages } from '../modules/storage/tab-state';
