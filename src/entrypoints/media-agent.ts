import { serveCacheRetry } from '../shared/cache-retry-channel';
import { CACHE_RESTART_RETRY_MESSAGE } from '../modules/resolver/cache-restart-intents';
import { DEFAULT_SETTINGS } from '../shared/constants';
import { isYouTubePage } from '../modules/youtube/inspection';
import { shouldAcceptMergeDockView } from '../shared/merge-dock-state';
import type {
  ActiveMediaFingerprint,
  AgentEvent,
  AgentRequest,
  AgentSnapshot,
  AgentSettingsApplyReply,
  ApiResponse,
  AppSettings,
  MediaDockProductDownloadMode,
  MediaDockResourceSnapshot,
  MediaElementInfo,
  MergeDockAction,
  MergeDockPathChoice,
  MergeDockView,
  MediaProductDownloadResult,
  ObservedHistoryManifestScan,
  PendingHistoryManifestScan,
  PlaybackCommandResult,
  ScanStateHandoff,
} from '../shared/types';
import { mergeDeepSettings } from '../shared/utils';
import { SettingsReceiptFence } from '../modules/storage/settings-receipt-fence';
import type { SettingsOrderView } from '../modules/storage/settings-order';
import { settingsOrderReceipt } from '../modules/storage/settings-order-receipt';
import { readBoundMediaArtwork } from '../modules/media-products/media-artwork';
import { acceptMediaArtworkIdentity } from '../modules/media-products/media-artwork-identity';
import { isSupportedMediaVideoPage, MediaDetector, siteMediaRouteKey } from '../modules/detector';
import {
  createAgentStateCommitClient,
  isMatchedAgentStateResync,
  ownsPendingAgentStatePublication,
  readAgentStatePairingRetryDeadline,
  readAgentStateCommittedPayload,
} from '../modules/detector/agent-state-commit-client';
import { readAgentFrameTimingObservation, readAgentIsolatedDocumentIdentity } from '../modules/detector/agent-main-certificate';
import { createAgentMainCertificateClient } from '../modules/detector/agent-main-certificate-client';
import { validAgentCommitNonce } from '../modules/detector/agent-state-commit-protocol';
import { createAgentWorkerDomainClient } from '../modules/detector/agent-worker-domain-client';
import type { AgentStateCommitCheckRequest, AgentStateCommitPublication } from '../shared/agent-state-commit';
import type { AgentWorkerDomainRequest } from '../shared/agent-worker-domain';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  matchesConsumerObservation,
  type ConsumerObservation,
  type ConsumerObservationInput,
} from '../modules/detector/consumer-observation';
import {
  matchesBilibiliNavigationEdge,
  readBilibiliNavigationEdge,
  type BilibiliNavigationEdgeObservation,
} from '../modules/detector/bilibili-navigation-edge';
import { takeStaticBilibiliOccurrence } from '../modules/detector/bilibili-history-occurrences';
import type { BilibiliHistoryMainComparison } from '../modules/detector/bilibili-history-main-comparison';
import {
  readKnownBilibiliIsolatedTransport,
  type BilibiliOwnedIsolatedTransport,
  type BilibiliTransportedHistoryBatch,
} from '../modules/detector/bilibili-owned-notification-transport';
import { createAgentWorkflowActivity } from '../modules/detector/agent-workflow-activity';
import { DownloadScanActivity } from '../modules/detector/download-scan-activity';
import {
  activeMediaIdentityKey,
  BILIBILI_MANIFEST_HOOK_CHECK_EVENT,
  BILIBILI_MANIFEST_READY_EVENT,
  BILIBILI_ROUTE_CHANGED_EVENT,
  bilibiliRouteChangedIdentityForCurrentRoute,
  createActiveMediaFingerprint,
  FLOATING_CONTROLLER_HOST_ID,
  FloatingPlaybackController,
  manifestReadyIdentityForCurrentRoute,
  PlaybackManager,
  sameActiveMediaIdentity,
  type FloatingControllerOptions,
  type FloatingResourceContext,
} from '../modules/playback';
import { isMainMediaAtBeginning, pollRestartAtBeginning } from '../modules/playback/restart-target';
import {
  MseCacheCaptureRuntime,
  type MseCacheMediaIdentity,
} from '../modules/resolver/mse-cache-capture';

import { AGENT_GLOBAL_KEY, AGENT_BUILD_ID } from '../shared/agent-identity';
const MANIFEST_READY_DEBOUNCE_MS = 80;
const STATE_PUBLICATION_DEBOUNCE_MS = 50;
const VISIBLE_MEDIA_INTEGRITY_INTERVAL_MS = 7_500;
const HISTORY_TAIL_INTEGRITY_COALESCE_MS = 500;
const WORKER_HISTORY_REPLY_MS = 250;

interface ExposedMediaAgent {
  readonly version: 6;
  readonly buildId: typeof AGENT_BUILD_ID;
  reactivate(): AgentSnapshot;
  destroy(): void;
}

type AgentGlobal = typeof globalThis & {
  [AGENT_GLOBAL_KEY]?: ExposedMediaAgent;
};

interface AgentTimer {
  handle: number;
}

interface ScanStateRecovery {
  id: string;
  pageUrl: string;
  navigationEpoch: number;
  mediaEpoch: number;
  edgeSequence: number;
  requested?: true;
  readmittedBody?: ConsumerObservation;
  // An automatic scan can compare a later refresh, but cannot join a
  // manifest publication or attest a Worker commit with this snapshot.
  completionComparison?: {
    body: ConsumerObservation;
    mediaIdentity: string;
    adjacent?: CompletionStep & {
      timer: StateTimer;
      manifest: ManifestReadyTimer;
      observed: BilibiliNavigationEdgeObservation;
    };
  };
  offer?: {
    client: ReturnType<typeof createAgentStateCommitClient>;
    publication: AgentStateCommitPublication;
    body: ConsumerObservation;
    manifestSequence?: number;
    earlierBackup?: {
      backup: DeferredManifestState;
      previous: DeferredManifestState['scope'];
      manifest: ManifestReadyTimer;
      edge: BilibiliNavigationEdgeObservation;
      step?: CompletionStep;
    };
  };
}

interface StateTimer extends AgentTimer {
  playbackOnly: boolean;
  scanRecovery?: ScanStateRecovery;
  initialReadmission?: {
    recovery: ScanStateRecovery;
    manifest: ManifestReadyTimer;
    supersededBy?: ManifestReadyTimer;
    sequence: number;
    cid: string;
    handle: number;
    deadline: number;
    discovery: NonNullable<ManifestReadyTimer['deferredDiscovery']>;
    publish: NonNullable<ManifestReadyTimer['publishDue']>;
    pair: NonNullable<ManifestReadyTimer['historyPair']>;
    edge: BilibiliNavigationEdgeObservation;
    media: string;
    documentKey: string;
    elementId: string;
    lifecycleGeneration: number;
    controller: FloatingPlaybackController;
  };
  completionRecovery?: ScanStateRecovery & { current(): boolean };
  // Local comparison only. Never forward a recovery ID to a later edge.
  continuation?: Pick<ScanStateRecovery, 'pageUrl' | 'navigationEpoch' | 'mediaEpoch' |
    'edgeSequence' | 'readmittedBody' | 'completionComparison'>;
  /** Synchronous comparison only. Never changes who owns the timer or its deadline. */
  comparison?: { notified: boolean };
}

interface ScanRecoveryFlight {
  timer: StateTimer;
  scope: ScanStateRecovery;
  fallbackDue: boolean;
}

interface PairedStateRetry {
  publicationId: string;
  pageUrl: string;
  mediaEpoch: number;
  navigationEpoch: number;
  edge: BilibiliNavigationEdgeObservation;
  resync?: true;
  requested?: true;
  pairingRetryUntil?: number;
  retryDrain?: Promise<void>;
  committedRetryBody?: ConsumerObservation;
}

interface PendingTimerStatePublication {
  scope: PairedStateRetry;
  client: ReturnType<typeof createAgentStateCommitClient>;
  body: ConsumerObservation;
  drain: Promise<void>;
}

// One cursor, not a chain of old manifests or receipts. An offer alone
// never discharges a backup. Only the latest live commit can do so.
interface CompletionStep {
  backup: DeferredManifestState;
  scope: DeferredManifestState['scope'];
  arm: NonNullable<DeferredManifestState['arm']>;
  client: PendingTimerStatePublication['client'];
  pair: NonNullable<ManifestReadyTimer['historyPair']>;
  edge: number;
  sequence: number;
  cid: string;
}

interface DeferredManifestState {
  scope: Pick<PairedStateRetry, 'pageUrl' | 'navigationEpoch' | 'mediaEpoch' | 'edge'>;
  readmission?: true;
  view: Window;
  handle: number | undefined;
  arm?: { allowRetry: boolean; playback?: () => void };
  admitPlayback?: () => void;
  step?: CompletionStep;
  drain?: Promise<void>;
  sending?: Promise<void>;
  backupOffer?: Pick<PendingTimerStatePublication, 'client' | 'body' | 'drain'> & {
    timer: ManifestReadyTimer;
    publication: AgentStateCommitPublication;
    scope: DeferredManifestState['scope'];
    waiting?: true;
    successor?: ConsumerObservation;
  };
}

interface ManifestReadyTimer extends AgentTimer {
  dueAt?: number;
  publishDue?: (fromIdle?: boolean) => void;
  joined?: {
    deferred: DeferredManifestState;
    body: ConsumerObservation;
    completion?: {
      timer: StateTimer;
      recovery: NonNullable<StateTimer['completionRecovery']>;
      offer: NonNullable<ScanStateRecovery['offer']>;
      arm: NonNullable<DeferredManifestState['arm']>;
    };
  };
  sequence: number;
  cid: string;
  historyEdge: BilibiliNavigationEdgeObservation | undefined;
  deferredDiscovery?: (replacement?: ManifestReadyTimer) => void;
  validatedPrevious?: true;
  /** Only a reason to compare live detector inputs, never a publication proof. */
  overlapDetector?: { current(): boolean; followup: boolean };
  historyPair?: { pageUrl: string; navigationEpoch: number; mediaEpoch: number };
  observedHistoryManifest?: ObservedHistoryManifestScan;
  timerPublication?: PendingTimerStatePublication;
  recoveredState?: Pick<PendingTimerStatePublication, 'client' | 'body'>;
}

interface ResourceHistoryAdoption {
  publicationId: string;
  current(): boolean;
}

interface ManifestDetectorRead {
  nonce: string;
  current(): boolean;
  keepInitialRead?: () => boolean;
  pendingComparison?: () => (() => boolean) | undefined;
  successorDetectorCurrent?: () => boolean;
  successorBase?: Pick<CompletionStep, 'backup' | 'scope' | 'arm' | 'client'>;
  historyEpoch: object;
  deferredRequestSent?: true;
  deferredReadyEpoch?: object;
  invalidation?: false | { epoch: object; navigation: number; sequence: number; revision: string };
}

function success<T>(data: T): ApiResponse<T> {
  return { ok: true, data };
}

function failure(error: unknown): ApiResponse<never> {
  return {
    ok: false,
    error: error instanceof Error ? error.message : String(error),
  };
}

function cloneDefaultSettings(): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    playback: { ...DEFAULT_SETTINGS.playback },
    download: { ...DEFAULT_SETTINGS.download },
  };
}

function isTopFrame(): boolean {
  try {
    return window.top === window;
  } catch {
    return false;
  }
}

function observeAgentStateOffer(
  offer: Extract<AgentEvent, { type: 'AGENT_STATE' }>,
): ConsumerObservation {
  const observation = createConsumerObservationBuilder();
  observation.value('agent-state-offer', offer);
  return observation.finish();
}

function isAgentRequest(message: unknown): message is AgentRequest {
  if (message == null || typeof message !== 'object' || !('type' in message)) return false;
  const type = (message as { type?: unknown }).type;
  return (
    type === 'AGENT_READ_INLINE_IMAGE' ||
    type === 'AGENT_SCAN' ||
    type === 'AGENT_RECOVER_SCAN_STATE' ||
    type === 'AGENT_RETRY_PAIRED_STATE' ||
    type === 'AGENT_CACHE_RESTART_NOTICE' ||
    type === 'AGENT_NAVIGATION' ||
    type === 'AGENT_PLAYBACK_COMMAND' ||
    type === 'AGENT_OPEN_VIDEO_VIEW' ||
    type === 'AGENT_START_MSE_CACHE_CAPTURE' ||
    type === 'AGENT_SET_MEDIA_DOCK' ||
    type === 'AGENT_OPEN_SETTINGS' ||
    type === 'AGENT_SET_MEDIA_PRODUCTS' ||
    type === 'AGENT_BIND_ARTWORK_IDENTITY' ||
    type === 'AGENT_OPEN_MERGE_DOCK' ||
    type === 'AGENT_PROBE_MERGE_DOCK' ||
    type === 'AGENT_UPDATE_MERGE_DOCK' ||
    type === 'AGENT_UPDATE_DOWNLOAD_ACTIVITY' ||
    type === 'AGENT_APPLY_SETTINGS' ||
    type === 'AGENT_APPLY_SETTINGS_V2'
  );
}

function isTransientDockSnapshot(snapshot: MediaDockResourceSnapshot): boolean {
  if (snapshot.status !== 'error') return false;
  const message = snapshot.error ?? snapshot.message ?? '';
  return /(?:stale|页面.{0,8}(?:更新|变化|切换)|媒体.{0,8}(?:更新|变化|切换)|自动更新|正在扫描|稍后再试|已过期|已失效)/iu.test(
    message,
  );
}

function resourceSnapshotSemanticKey(snapshot: MediaDockResourceSnapshot): string {
  if (snapshot.revision) return `revision:${snapshot.revision}`;
  return JSON.stringify([
    snapshot.status,
    snapshot.message ?? '',
    snapshot.error ?? '',
    snapshot.products.map((product) => [
      product.renderKey ?? '',
      product.title,
      product.domain,
      product.duration ?? null,
      product.selectedQuality ?? '',
      (product.qualities ?? []).map((quality) => [
        quality.id ?? quality.label,
        quality.label,
        quality.detail ?? '',
        quality.completeAvailable,
        quality.videoOnlyAvailable,
      ]),
      product.options.map((option) => [
        option.mode,
        option.available ?? true,
        option.label ?? '',
        option.detail ?? '',
      ]),
    ]),
  ]);
}

class MediaAgentRuntime implements ExposedMediaAgent {
  readonly version = 6 as const;
  readonly buildId = AGENT_BUILD_ID;
  private readonly artworkDocumentKey = crypto.randomUUID();
  private settings = cloneDefaultSettings();
  private readonly settingsReceipt = new SettingsReceiptFence();
  private settingsRead: Promise<void> | undefined;
  private settingsReadDirty = false;
  private lastSettingsResync: string | undefined;
  private readonly settingsChanged = (changes: Record<string, unknown>, area: string) => {
    if (
      (area === 'sync' && 'foxfetch:settings' in changes) ||
      (area === 'local' && 'foxfetch:video-save-policy' in changes)
    )
      void this.loadSettings(true);
  };
  private destroyed = false;
  private readonly workflowActivity = createAgentWorkflowActivity();
  private agentCommitClient: ReturnType<typeof createAgentStateCommitClient> | undefined;
  private mainCertificateClient?: ReturnType<typeof createAgentMainCertificateClient>;
  private workerHistoryDomain?: ReturnType<typeof createAgentWorkerDomainClient>;
  private workerHistoryRequestPending = false;
  private historyTransport?: { endpoint: BilibiliOwnedIsolatedTransport; release: () => void };
  private historyBatch: BilibiliTransportedHistoryBatch | undefined;
  private historyOccurrences:
    | {
        readonly route: number;
        readonly cachedReady: number;
        readonly sequence: number;
        readonly mainRoute?: BilibiliHistoryMainComparison;
        readonly mainCachedReady?: BilibiliHistoryMainComparison;
      }
    | undefined;
  private historyConsumerRead: { reentered: boolean } | undefined;
  private readonly cancelReplyWaiters = new Set<() => void>();
  private controller?: FloatingPlaybackController;
  private stateTimer: StateTimer | undefined;
  private scanRecoveryRefresh: { timer: StateTimer | undefined; notified: boolean } | undefined;
  private readonly detector: MediaDetector;
  private readonly playback: PlaybackManager;
  private readonly cacheCapture: MseCacheCaptureRuntime;
  private retireCacheRetry?: () => void;
  private retryPage?: string;
  private restartSeekTimer: number | undefined;
  private restartSeekGeneration = 0;
  private navigationSync: Promise<void> = Promise.resolve();
  private navigationSending = false;
  private stateSync: Promise<void> | undefined;
  private stateDirty = false;
  private stateOfferRecovery: StateTimer | undefined;
  private scanRecoveryFlight: ScanRecoveryFlight | undefined;
  private stateOfferPairing: true | PairedStateRetry | undefined;
  private pairedStateRetry: PairedStateRetry | undefined;
  private pendingTimerStatePublication: PendingTimerStatePublication | undefined;
  private deferredManifestState: DeferredManifestState | undefined;
  private readySync: Promise<void> | undefined;
  private activeReadyPublication: AgentStateCommitPublication | undefined;
  private lastPassiveRegistration?: { nonce: string; navigation: number; edge: number; media: number; pageUrl: string };
  private pendingReadyPageUrl: string | undefined;
  private pendingNavigation: Extract<AgentEvent, { type: 'AGENT_PAGE_CHANGED' }> | undefined;
  private selectedElementId: string | undefined;
  private activeMedia: ActiveMediaFingerprint | undefined;
  private activeMediaIdentity = '';
  private awaitingPlayerRouteKey: string | undefined;
  private mediaEpoch = 0;
  private navigationEpoch = 0;
  private resourcePageIdentity: string;
  private resourceSnapshotSequence = 0;
  private resourceSnapshotKey: string | undefined;
  private lastResourcePushKey: string | undefined;
  private lastResourcePushOwner: object | undefined;
  private resourceHistoryEpoch = {};
  private resourceHistoryAdoption: ResourceHistoryAdoption | undefined;
  private pendingManifestDetectorRead: ManifestDetectorRead | undefined;
  private hiddenDiscoveryInFlight = false;
  private manifestReadyTimer: ManifestReadyTimer | undefined;
  private manifestReadySequence = 0;
  private historyDiscoveryQueued: {
    edge: BilibiliNavigationEdgeObservation;
    cid: string;
    sequence: number;
  } | undefined;
  private historyDiscoveryRetired = false;
  private manifestPublicationPending = false;
  private pendingManifestPublication:
    | {
        sequence: number;
        identity: NonNullable<ReturnType<typeof manifestReadyIdentityForCurrentRoute>>;
        context: Pick<FloatingResourceContext, 'navigationEpoch' | 'pageIdentity'>;
        state: Promise<void>;
        historyManifest?: ObservedHistoryManifestScan;
      }
    | undefined;
  private integrityTimer: number | undefined;
  private integrityDeadline: number | undefined;
  private integrityPending = false;
  private integrityManifestReplay:
    { identity?: NonNullable<ReturnType<typeof manifestReadyIdentityForCurrentRoute>> } | undefined;
  private lastResetMediaEpoch = 0;
  private routeKey: string;
  private mergeDockView?: MergeDockView;
  private readonly downloadScanActivity = new DownloadScanActivity();
  private artworkProviderIdentity: string | undefined;
  private observedFrameInputs: {
    evidence?: {
      id: string;
      pageUrl: string;
      timeOrigin: number;
      navigationEpoch: number;
      mediaEpoch: number;
      read: () => boolean;
      readPlayback?: (between?: () => void) => boolean;
    };
  } | undefined;

  constructor(private readonly doc: Document = document) {
    this.routeKey = siteMediaRouteKey(doc.URL);
    this.resourcePageIdentity = this.routeKey;
    this.detector = new MediaDetector(doc, {
      isBackgroundIdle: () => this.isBackgroundScanIdle(),
      ...(isTopFrame()
        ? {
            recordHistoryScanInputs: this.routeKey.startsWith('bilibili:'),
            runPersistedResume: () => this.runWakeIntegrity(),
            runHistoryTailIntegrity: () => this.runWakeIntegrity(true),
          }
        : {}),
      onDiff: ({ routeChanged }) => {
        if (this.destroyed) return;
        if (routeChanged) this.handleDetectedNavigation();
        this.publishDetectedState();
      },
    });
    this.playback = new PlaybackManager(doc, {
      settings: this.settings.playback,
      onChange: (elements, refreshOwner) => {
        if (this.destroyed) return;
        this.controller?.update(elements);
        // Let the controller resolve automatic-vs-explicit selection first.
        // Otherwise a retained but inactive SPA player can briefly advance the
        // epoch before the controller switches to the actually playing video.
        this.reconcileActiveMedia(elements);
        this.detector.refreshActivity();
        this.scheduleState(true, refreshOwner);
      },
      onShowController: () => {
        this.controller?.show();
      },
      onToggleController: () => {
        this.controller?.toggle();
      },
    });
    this.cacheCapture = new MseCacheCaptureRuntime(doc, {
      themeMode: this.settings.themeMode,
      downloadSaveAs: this.settings.download.saveAs,
      onRequestStart: async () => {
        this.assertLive();
        this.playback.refresh();
        const expectedMedia = this.activeMedia;
        const response = (await chrome.runtime.sendMessage({
          type: 'START_MSE_CACHE_CAPTURE',
          expectedPageUrl: this.doc.URL,
          ...(expectedMedia ? { expectedMedia } : {}),
        })) as ApiResponse<{ sessionId: string }> | undefined;
        if (!response?.ok) throw new Error(response?.error || '无法启动缓存捕获');
      },
      onRequestResetAndReload: async () => {
        this.assertLive();
        const response = (await chrome.runtime.sendMessage({
          type: 'RESET_MSE_CACHE_AND_RELOAD',
          expectedPageUrl: this.doc.URL,
        })) as ApiResponse<null> | undefined;
        if (!response?.ok) throw new Error(response?.error || '无法刷新页面并重新捕获');
      },
      shouldAutoDownload: () => this.playback.isNearEnd(this.controller?.getSelectedElementId()),
    });
    const prepare = this.detector.configureRoutePreparation;
    if (typeof prepare === 'function')
      prepare.call(this.detector, (resetBeforeScan) => {
        if (this.destroyed) return undefined;
        this.agentCommitClient?.invalidate();
        this.scheduleIntegrityCheck();
        this.synchronizeResourceNavigationGeneration();
        this.invalidateActiveMediaForRouteChange(resetBeforeScan);
        return undefined;
      });
  }

  start(): AgentSnapshot {
    this.assertLive();
    if (isTopFrame()) {
      try {
        const endpoint = readKnownBilibiliIsolatedTransport(this.buildId);
        const release = endpoint?.subscribeBatches((observation) => {
          if (!this.destroyed) this.historyBatch = observation;
        });
        if (endpoint && release) this.historyTransport = { endpoint, release };
      } catch {
        // Observation transport availability does not control ordinary capture.
      }
      this.doc.addEventListener('visibilitychange', this.handleIntegrityVisibilityChange);
      this.doc.defaultView?.addEventListener(
        BILIBILI_MANIFEST_READY_EVENT,
        this.handleManifestReady,
      );
      this.doc.defaultView?.addEventListener(
        BILIBILI_ROUTE_CHANGED_EVENT,
        this.handleBilibiliRouteChanged,
      );
      this.doc.defaultView?.addEventListener('pagehide', this.retireHistoryDiscovery);
      this.requestManifestHookCheck();
      this.scheduleIntegrityCheck();
    }
    this.playback.start();
    this.detector.start();
    if (isTopFrame()) {
      const controllerOptions: FloatingControllerOptions & {
        onMergeDockAction: (token: string, action: MergeDockAction) => Promise<void>;
        onMergeDockPathModeChange: (token: string, mode: MergeDockPathChoice) => Promise<void>;
      } = {
        themeMode: this.settings.themeMode,
        playback: this.settings.playback,
        cacheCapture: this.cacheCapture,
        onSelectedMediaChange: (media) => this.handleSelectedMediaChange(media),
        onResourceViewRequest: (force, manifestRefresh, historyManifest) =>
          this.refreshDockResources(force, manifestRefresh, historyManifest),
        onResourceProductDownload: (token, mode, qualityToken) =>
          this.downloadDockProduct(token, mode, qualityToken),
        onMergeDockAction: (token, action) => this.runMergeDockAction(token, action),
        onMergeDockPathModeChange: (token, mode) => this.changeMergeDockPathMode(token, mode),
      };
      this.controller = new FloatingPlaybackController(this.doc, this.playback, controllerOptions);
      this.controller.resetForNavigation(this.resourceContext());
      if (this.doc.URL.startsWith('https://www.bilibili.com/')) {
        this.retireCacheRetry = serveCacheRetry(
          () => this.doc.URL,
          (send) => this.cacheCapture.subscribe((snapshot) => send(
            this.retryPage === this.doc.URL &&
            snapshot.status === 'reload_required' &&
            snapshot.message === CACHE_RESTART_RETRY_MESSAGE,
          )),
        );
      }
    }
    chrome.runtime.onMessage.addListener(this.handleMessage);
    chrome.storage?.onChanged?.addListener(this.settingsChanged);
    void this.loadSettings();
    void this.sendReady();
    void this.sendState();
    return this.getSnapshot();
  }

  reactivate(
    observeTiming?: Parameters<MediaDetector['scanNow']>[0],
    scanStateHandoff?: ScanStateHandoff,
    observeConsumed?: Parameters<MediaDetector['scanNow']>[1],
  ): AgentSnapshot {
    this.assertLive();
    const readmitted = scanStateHandoff?.readmitted;
    const manifestRead = !readmitted && scanStateHandoff?.manifestDetectorNonce !== undefined &&
      this.pendingManifestDetectorRead?.nonce === scanStateHandoff.manifestDetectorNonce
      ? this.pendingManifestDetectorRead : undefined;
    const observed = readmitted && this.readPausedScanStateHandoff();
    const scanOwner = scanStateHandoff?.documentKey === this.artworkDocumentKey &&
      scanStateHandoff.pageUrl === this.doc.URL &&
      scanStateHandoff.mediaEpoch === this.mediaEpoch &&
      (!readmitted || (
        observed?.readmitted?.navigationEpoch === readmitted.navigationEpoch &&
        observed.readmitted.edgeSequence === readmitted.edgeSequence &&
        observed.readmitted.elementId === readmitted.elementId &&
        observed.readmitted.lifecycleGeneration === readmitted.lifecycleGeneration
      )) && {
      pageUrl: this.doc.URL,
      navigationEpoch: this.navigationEpoch,
      mediaEpoch: this.mediaEpoch,
      mediaIdentity: this.activeMediaIdentity,
      edge: this.readNativeHistoryEdgeObservation()?.sequence,
    };
    // Save only the prior body for comparison. READY still invalidates the
    // old receipt as usual.
    const passive = scanStateHandoff?.passiveSettlement === true && !readmitted &&
      scanStateHandoff.manifestDetectorNonce === undefined && !scanStateHandoff.manifestReadyRegistered;
    const priorTimer = passive && !this.stateTimer?.scanRecovery ? this.stateTimer : undefined;
    const priorOffer =
      scanOwner &&
      ((scanOwner.edge === undefined && !this.stateTimer) || priorTimer) &&
      !this.stateSync &&
      !this.stateDirty &&
      this.doc === document &&
      isTopFrame() &&
      this.doc.visibilityState === 'hidden'
        ? readAgentStateCommittedPayload(this.agentCommitClient)
        : undefined;
    void this.loadSettings();
    this.scheduleIntegrityCheck();
    const ownsReadmittedDetector = () => Boolean(scanOwner && readmitted &&
      scanOwner.edge === readmitted.edgeSequence &&
      this.readNativeHistoryEdgeObservation()?.sequence === readmitted.edgeSequence &&
      !this.historyDiscoveryRetired && !this.destroyed &&
      this.doc.URL === scanOwner.pageUrl && this.navigationEpoch === scanOwner.navigationEpoch &&
      this.mediaEpoch === scanOwner.mediaEpoch && this.activeMediaIdentity === scanOwner.mediaIdentity &&
      this.canCoalesceHistoryDiscovery(scanOwner.pageUrl));
    const ownsDetector = () => manifestRead
      ? this.pendingManifestDetectorRead === manifestRead && manifestRead.current()
      : ownsReadmittedDetector();
    // A pending automatic retry can reuse only the local Detector result.
    // It confers no manifest, READY, or state recovery ownership.
    const ownsPassive = () => {
      try {
        return Boolean(scanOwner && this.doc === document && isTopFrame() &&
          !this.cacheCapture.hasScanActivity() && this.canCoalesceHistoryDiscovery(scanOwner.pageUrl) &&
          this.readNativeHistoryEdgeObservation()?.sequence === scanOwner.edge &&
          !this.pendingManifestDetectorRead && !this.historyDiscoveryRetired && !this.destroyed &&
          this.doc.URL === scanOwner.pageUrl && this.navigationEpoch === scanOwner.navigationEpoch &&
          this.mediaEpoch === scanOwner.mediaEpoch && this.activeMediaIdentity === scanOwner.mediaIdentity);
      } catch {
        return false;
      }
    };
    const reusedDetector = !observeTiming && !observeConsumed && scanOwner &&
      (passive || !!manifestRead || !!readmitted) &&
      this.reuseHistoryDetector(scanOwner.pageUrl, passive ? ownsPassive : ownsDetector);
    const completion = this.manifestReadyTimer;
    // A second, independent live read is still required on tab completion.
    // This decision cannot confer any READY or state recovery privileges.
    let completionValidated = false;
    if (!reusedDetector && !observeTiming && !observeConsumed && scanOwner &&
        scanOwner.edge !== undefined && scanStateHandoff?.completionDetectorOnly === true &&
        !readmitted && !scanStateHandoff.passiveSettlement && !scanStateHandoff.passiveReadyNonce &&
        !scanStateHandoff.registeredPassiveNonce && !scanStateHandoff.manifestDetectorNonce &&
        !scanStateHandoff.manifestReadyRegistered && completion?.validatedPrevious) {
      try {
        completionValidated = this.reuseHistoryDetector(scanOwner.pageUrl, () =>
          ownsPassive() && this.readPendingHistoryManifestScan()?.edgeSequence === scanOwner.edge &&
          this.manifestReadyTimer === completion);
      } catch { /* An unavailable local proof requires ordinary scanning. */ }
    }
    // The previous discovery can arrive after its own notice validated
    // the next paired edge. Re-read live detector inputs for that edge only.
    // The stale request still cannot own READY, a receipt or discovery.
    let successorValidated = false;
    const successorRead = this.pendingManifestDetectorRead;
    const ownsSuccessor = successorRead?.successorDetectorCurrent;
    const ownsValidatedSuccessor = !reusedDetector && !completionValidated && !observeTiming &&
      !observeConsumed && scanOwner && !readmitted && successorRead && ownsSuccessor &&
      successorRead.nonce === scanStateHandoff?.manifestDetectorNonce
      ? () => ownsSuccessor() &&
          this.pendingManifestDetectorRead === successorRead &&
          successorRead.successorDetectorCurrent === ownsSuccessor && this.hiddenDiscoveryInFlight &&
          this.navigationEpoch === scanOwner.navigationEpoch && this.mediaEpoch === scanOwner.mediaEpoch &&
          this.activeMediaIdentity === scanOwner.mediaIdentity &&
          this.readNativeHistoryEdgeObservation()?.sequence === scanOwner.edge
      : undefined;
    if (ownsValidatedSuccessor && scanOwner) {
      try {
        successorValidated = this.reuseHistoryDetector(scanOwner.pageUrl, ownsValidatedSuccessor);
      } catch { /* Fall through to full discovery on uncertain live inputs. */ }
    }
    // A document-targeted fallback can be followed immediately by a READY
    // scan. Both must run and independently check their current live inputs.
    let overlapValidated = false;
    const overlap = completion?.overlapDetector;
    if (completion && overlap) {
      delete completion.overlapDetector;
      try {
        const expected = overlap.followup
          ? scanOwner && scanStateHandoff && Object.keys(scanStateHandoff).every(
              key => key === 'documentKey' || key === 'pageUrl' || key === 'mediaEpoch',
            )
          : scanStateHandoff === undefined;
        if (expected && !observeTiming && !observeConsumed && !reusedDetector &&
            !completionValidated && !successorValidated) {
          const current = () => !this.pendingManifestDetectorRead && !this.hiddenDiscoveryInFlight &&
            overlap.current() && this.manifestReadyTimer === completion && !completion.overlapDetector;
          overlapValidated = current() && this.reuseHistoryDetector(this.doc.URL, current) && current();
          if (overlapValidated && !overlap.followup)
            completion.overlapDetector = { current: overlap.current, followup: true };
        }
      } catch { /* A lost or unreadable owner still needs the ordinary scan. */ }
    }
    // The old request can reach this document before its draft or reply.
    // Compare the successor's inputs only. Do not confer READY, discovery
    // or state-publication authority on the superseded request.
    if (!reusedDetector && !completionValidated && !successorValidated && !overlapValidated &&
        !observeTiming && !observeConsumed && scanOwner && !readmitted &&
        successorRead?.pendingComparison && successorRead.nonce === scanStateHandoff?.manifestDetectorNonce &&
        !successorRead.successorDetectorCurrent && !scanStateHandoff?.manifestReadyRegistered &&
        !scanStateHandoff?.completionDetectorOnly && !scanStateHandoff?.completionReadyNonce &&
        !scanStateHandoff?.passiveSettlement && !scanStateHandoff?.passiveReadyNonce &&
        !scanStateHandoff?.registeredPassiveNonce) {
      const compare = successorRead.pendingComparison;
      delete successorRead.pendingComparison;
      try {
        const check = compare();
        const current = () => !!check && check() && !this.navigationSending && !this.pendingNavigation &&
          this.pendingManifestDetectorRead === successorRead && this.hiddenDiscoveryInFlight &&
          successorRead.deferredRequestSent === true && successorRead.invalidation === undefined &&
          this.manifestReadyTimer === completion && completion?.historyEdge?.sequence === scanOwner.edge;
        overlapValidated = current() && this.reuseHistoryDetector(scanOwner.pageUrl, current) && current();
      } catch { /* Preserve full discovery on any uncertain observation. */ }
    }
    if (!reusedDetector && !completionValidated && !successorValidated && !overlapValidated) {
      if (observeConsumed) this.detector.scanNow(observeTiming, observeConsumed);
      else if (observeTiming) this.detector.scanNow(observeTiming);
      else this.detector.scanNow();
    }
    if (completionValidated && !this.stateTimer && !this.scanRecoveryRefresh &&
        scanStateHandoff?.completionReadyNonce && validAgentCommitNonce(scanStateHandoff.completionReadyNonce))
      this.deferredManifestState?.admitPlayback?.();
    const previousTimer = this.stateTimer;
    const previousRecovery = previousTimer?.scanRecovery;
    const enclosingRefresh = this.scanRecoveryRefresh;
    // Capture the exact timer send before playback refresh invalidates its
    // retry. Its body is only a comparison, never a committed state.
    const sending = completionValidated && !previousTimer && !enclosingRefresh &&
      !this.stateDirty && this.stateSync && this.pairedStateRetry &&
      this.pendingTimerStatePublication?.scope === this.pairedStateRetry &&
      this.pendingTimerStatePublication.drain === this.stateSync &&
      this.pendingTimerStatePublication.client === this.agentCommitClient &&
      completion?.timerPublication === this.pendingTimerStatePublication
      ? this.pendingTimerStatePublication : undefined;
    const priorState = previousRecovery ?? previousTimer?.continuation;
    const local = priorState?.completionComparison;
    const stillDeferred = () => !this.manifestPublicationPending && !this.mergeDockView &&
      this.resourceSnapshotSequence === 0 &&
      this.controller?.hasDeferredInitialRead?.(this.resourceContext()) === true;
    const priorBody = priorState?.readmittedBody ??
      (scanOwner && local?.mediaIdentity === scanOwner.mediaIdentity ? local?.body : undefined);
    const carry = completionValidated && scanOwner && previousTimer?.playbackOnly &&
      !enclosingRefresh && !previousTimer.comparison && !previousRecovery?.requested &&
      !previousRecovery?.offer && priorState && priorBody &&
      priorState.edgeSequence + 1 === scanOwner.edge &&
      priorState.pageUrl === scanOwner.pageUrl && priorState.mediaEpoch === scanOwner.mediaEpoch &&
      priorState.navigationEpoch === scanOwner.navigationEpoch
      ? { notified: false, body: priorBody } : undefined;
    const refresh =
      !enclosingRefresh && scanOwner &&
      ((((priorOffer && !priorTimer) || readmitted || completionValidated || successorValidated) && !previousTimer) ||
        (previousTimer && previousRecovery && !previousRecovery.requested &&
          this.isCurrentScanRecovery(previousTimer)))
        ? { timer: previousTimer, notified: false }
        : undefined;
    // An independent notification invalidates the client's prior body. A
    // matching commit here must therefore have arrived after that notification.
    // Keep its timer as-is and never confer scan recovery rights on this path.
    const comparison = priorTimer && priorTimer === previousTimer && !previousRecovery &&
      !enclosingRefresh && !priorTimer.comparison && priorOffer?.complete &&
      !priorOffer.identities.length && reusedDetector && ownsPassive() &&
      readAgentStateCommittedPayload(this.agentCommitClient) === priorOffer
      ? { notified: false } : undefined;
    let publicationDue = false;
    let handedOff = false;
    try {
      if (comparison && priorTimer) priorTimer.comparison = comparison;
      if (carry && previousTimer) previousTimer.comparison = carry;
      this.scanRecoveryRefresh = refresh;
      try {
        if (refresh || comparison || carry) this.playback.refresh(false, undefined, refresh || comparison || carry);
        else this.playback.refresh();
      } finally {
        this.scanRecoveryRefresh = enclosingRefresh;
      }
      this.controller?.update(this.playback.getMediaElements());
      const timer = this.stateTimer;
      const ownsTimer = readmitted
        ? refresh?.notified === true && timer === refresh.timer &&
          (!previousTimer || timer?.scanRecovery === previousRecovery)
        : !previousTimer ||
          (refresh?.notified === true && timer === previousTimer && timer.scanRecovery === previousRecovery);
      const edge = this.readNativeHistoryEdgeObservation();
      const sameReadmission = !readmitted || (
        scanOwner && edge?.sequence === scanOwner.edge && !this.historyDiscoveryRetired &&
        this.doc.URL === scanOwner.pageUrl && this.navigationEpoch === scanOwner.navigationEpoch &&
        this.mediaEpoch === scanOwner.mediaEpoch && this.activeMediaIdentity === scanOwner.mediaIdentity
      );
      if (sameReadmission && ownsTimer && timer?.playbackOnly && edge && this.canCoalesceHistoryDiscovery(this.doc.URL)) {
        timer.scanRecovery = {
          id: crypto.randomUUID(),
          pageUrl: this.doc.URL,
          navigationEpoch: this.navigationEpoch,
          mediaEpoch: this.mediaEpoch,
          edgeSequence: edge.sequence,
        };
      }
      const ownsManifestRecovery = Boolean(manifestRead && reusedDetector &&
        !this.readySync && this.pendingReadyPageUrl === undefined && ownsDetector());
      const last = this.lastPassiveRegistration;
      const registered = !!last && passive && reusedDetector && !scanStateHandoff.passiveReadyNonce &&
        last.nonce === scanStateHandoff.registeredPassiveNonce && last.pageUrl === this.doc.URL &&
        last.navigation === this.navigationEpoch && last.media === this.mediaEpoch &&
        last.edge === edge?.sequence && this.pendingReadyPageUrl === undefined && ownsPassive();
      const alreadyRegistered = registered || (ownsManifestRecovery && scanStateHandoff?.manifestReadyRegistered === true);
      const passiveNonce = passive && reusedDetector && edge && !this.readySync &&
        this.pendingReadyPageUrl === undefined && validAgentCommitNonce(scanStateHandoff?.passiveReadyNonce) &&
        ownsPassive() ? scanStateHandoff.passiveReadyNonce : undefined;
      let completionNonce: string | undefined;
      try {
        if (completionValidated && !this.readySync && this.pendingReadyPageUrl === undefined &&
            scanStateHandoff?.completionReadyNonce && validAgentCommitNonce(scanStateHandoff.completionReadyNonce) &&
            ownsPassive() && stillDeferred()) completionNonce = scanStateHandoff.completionReadyNonce;
      } catch { /* Optional evidence cannot prevent ordinary registration. */ }
      const pairedReady = (ownsManifestRecovery && !alreadyRegistered) || !!passiveNonce;
      let keepReadyOffer: (() => boolean) | undefined;
      let passiveProof: Extract<AgentEvent, { type: 'AGENT_READY' }>['passiveProof'];
      if (completionNonce) void this.sendReady(false, () => keepReadyOffer?.() === true, undefined, () => passiveProof);
      else if (pairedReady) void this.sendReady(false, () => keepReadyOffer?.() === true, () => passiveProof);
      else void this.sendReady(alreadyRegistered);
      if (!scanOwner) void this.sendState();
      publicationDue = !!scanOwner;
      const snapshot = this.getSnapshot();
      const recovery = ownsTimer && timer && this.isCurrentScanRecovery(timer)
        ? timer.scanRecovery
        : undefined;
      // The Worker receives the same current snapshot as the immediate offer.
      // Leave its timed fallback armed if the scan never reaches commit.
      handedOff = Boolean(
        scanOwner && recovery && !this.stateSync &&
        recovery.pageUrl === scanOwner.pageUrl &&
        recovery.navigationEpoch === scanOwner.navigationEpoch &&
        recovery.mediaEpoch === scanOwner.mediaEpoch &&
        this.activeMediaIdentity === scanOwner.mediaIdentity &&
        (!readmitted || !this.historyDiscoveryRetired) &&
        recovery.edgeSequence === scanOwner.edge,
      );
      // A new automatic scan can return its fresh snapshot without queuing
      // the identical state behind a timer send on this same edge. Keep the
      // refresh's own timer even on rejection or a late response.
      if (!handedOff && sending && completionNonce && scanOwner && recovery && timer &&
          refresh?.notified && refresh.timer === timer && completion?.historyPair &&
          edge && completion.historyEdge === edge && sending.scope.edge === edge) {
        const current = () => stillDeferred() && ownsPassive() &&
          this.readPendingHistoryManifestScan()?.edgeSequence === edge.sequence &&
          this.readNativeHistoryEdgeObservation() === edge && this.manifestReadyTimer === completion &&
          this.manifestReadySequence === completion.sequence && completion.timerPublication === sending &&
          sending.scope.pageUrl === scanOwner.pageUrl && sending.scope.mediaEpoch === scanOwner.mediaEpoch &&
          sending.scope.navigationEpoch === scanOwner.navigationEpoch &&
          this.pendingTimerStatePublication === sending && this.stateSync === sending.drain &&
          this.agentCommitClient === sending.client && !this.stateDirty &&
          !this.navigationSending && !this.pendingNavigation && this.stateTimer === timer &&
          timer.playbackOnly && timer.scanRecovery === recovery && !recovery.requested;
        try {
          if (current()) {
            const body = observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot });
            if (body.complete && !body.identities.length && equalConsumerObservations(sending.body, body) && current()) {
              recovery.completionComparison = { body, mediaIdentity: scanOwner.mediaIdentity };
              handedOff = true;
              return snapshot;
            }
          }
        } catch { /* Preserve immediate publication if any input is uncertain. */ }
      }
      if (carry && timer && timer === previousTimer && scanOwner && edge && !recovery) {
        // The Worker receives the fresh snapshot. Only this refresh's own
        // notification can share the outstanding playback timer, at its
        // original deadline and without any new commit authority.
        const current = () => (!local || stillDeferred()) &&
          ownsPassive() && this.manifestReadyTimer === completion &&
          this.readPendingHistoryManifestScan()?.edgeSequence === edge.sequence &&
          this.readNativeHistoryEdgeObservation() === edge && carry.notified &&
          this.stateTimer === timer && timer.comparison === carry && !timer.scanRecovery &&
          !this.stateSync && !this.stateDirty && !this.navigationSending && !this.pendingNavigation;
        try {
          if (current() && equalConsumerObservations(carry.body,
              observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot })) && current()) {
            timer.continuation = {
              pageUrl: scanOwner.pageUrl, navigationEpoch: scanOwner.navigationEpoch,
              mediaEpoch: scanOwner.mediaEpoch, edgeSequence: edge.sequence,
              ...(local ? { completionComparison: local } : { readmittedBody: carry.body }),
            };
            timer.playbackOnly = true;
            handedOff = true;
          }
        } catch { /* Preserve immediate publication on an uncertain comparison. */ }
      }
      if (!handedOff && priorOffer && comparison && timer && timer === priorTimer && !recovery) {
        const current = () => ownsPassive() && comparison.notified && timer.comparison === comparison &&
          this.stateTimer === timer && !timer.scanRecovery && !this.stateSync && !this.stateDirty;
        try {
          handedOff = current() &&
            equalConsumerObservations(priorOffer, observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot })) &&
            current();
        } catch {
          // Keep the immediate offer whenever comparison fails.
        }
      }
      if (!handedOff && priorOffer && !priorTimer && scanOwner && timer && !previousTimer &&
          refresh?.notified && refresh.timer === timer && edge === undefined) {
        const current = () =>
          !this.destroyed &&
          this.canCoalesceHistoryDiscovery(scanOwner.pageUrl) &&
          this.readNativeHistoryEdgeObservation() === undefined &&
          !this.destroyed && this.doc === document && this.doc.URL === scanOwner.pageUrl &&
          this.navigationEpoch === scanOwner.navigationEpoch &&
          this.mediaEpoch === scanOwner.mediaEpoch && this.activeMediaIdentity === scanOwner.mediaIdentity &&
          !this.stateSync && !this.stateDirty && this.stateTimer === timer && timer.playbackOnly &&
          !timer.scanRecovery;
        try {
          // The scan receives the fresh snapshot. Leave the original timer to
          // send the next real offer after this already-published body.
          handedOff = current() &&
            equalConsumerObservations(priorOffer, observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot })) &&
            current();
        } catch {
          // An unavailable local comparison preserves the immediate offer.
        }
      }
      // A fresh challenge may use the current scan's own publication, never
      // the previous comparison's body or recovery id. Leave the timer alone.
      if (completionNonce && handedOff && timer?.playbackOnly && scanOwner && edge &&
          completion?.historyPair && completion.historyEdge === edge &&
          ((!previousTimer && refresh?.notified && refresh.timer === timer) ||
            (carry?.notified && timer === previousTimer && timer.continuation?.edgeSequence === edge.sequence))) {
        const controller = this.controller;
        const pair = completion.historyPair;
        const candidate = {
          id: crypto.randomUUID(), pageUrl: scanOwner.pageUrl, edgeSequence: edge.sequence,
          navigationEpoch: scanOwner.navigationEpoch, mediaEpoch: scanOwner.mediaEpoch,
          current: () => this.manifestReadyTimer === completion && this.readNativeHistoryEdgeObservation() === edge &&
            this.readPendingHistoryManifestScan()?.edgeSequence === edge.sequence &&
            this.activeMediaIdentity === scanOwner.mediaIdentity && stillDeferred() && ownsPassive() &&
            this.readNativeHistoryEdgeObservation() === edge && this.doc.visibilityState === 'hidden' &&
            this.controller === controller && this.manifestReadyTimer === completion &&
            completion.historyPair === pair && completion.historyEdge === edge &&
            completion.sequence === this.manifestReadySequence && !this.historyDiscoveryRetired &&
            !this.navigationSending && !this.pendingNavigation && !this.destroyed &&
            this.mediaEpoch === scanOwner.mediaEpoch && this.navigationEpoch === scanOwner.navigationEpoch &&
            this.activeMediaIdentity === scanOwner.mediaIdentity && !this.pendingManifestDetectorRead &&
            !this.manifestPublicationPending && !this.mergeDockView && this.resourceSnapshotSequence === 0,
        };
        timer.completionRecovery = candidate;
        const publication = this.offerScanRecovery(timer, candidate, snapshot);
        const offer = timer.completionRecovery?.offer;
        if (publication && offer) {
          if (recovery && !previousTimer && this.canCommitScanRecovery(timer, recovery))
            recovery.completionComparison = { body: offer.body, mediaIdentity: scanOwner.mediaIdentity };
          passiveProof = { nonce: completionNonce, recoveryId: candidate.id, publication };
          keepReadyOffer = () => timer.completionRecovery === candidate &&
            this.agentCommitClient === offer.client && ownsPendingAgentStatePublication(offer.client, publication) &&
            this.canCommitScanRecovery(timer, candidate);
          return { ...snapshot, scanStateRecoveryId: candidate.id, scanStateRecoveryPublication: publication };
        }
        if (timer.completionRecovery === candidate) delete timer.completionRecovery;
      }
      if (!recovery || (readmitted && !handedOff)) return snapshot;
      if ((completionValidated || successorValidated) && !previousTimer && handedOff && scanOwner && edge &&
          timer?.playbackOnly && refresh?.notified && refresh.timer === timer &&
          completion?.historyEdge === edge && completion.historyPair && this.resourceSnapshotSequence === 0) {
        // The first timer may have already fired during a burst. Only a new
        // timer created by this exact refresh can seed a local comparison.
        try {
          // An overlapping discovery can compare this refresh's own live
          // snapshot only. Its backup and the earlier send remain independent.
          const current = () => stillDeferred() &&
            (ownsValidatedSuccessor
              ? completion.validatedPrevious === true && !this.cacheCapture.hasScanActivity() &&
                this.readNativeHistoryEdgeObservation() === edge && ownsValidatedSuccessor()
              : ownsPassive()) &&
            this.readPendingHistoryManifestScan()?.edgeSequence === edge.sequence &&
            this.manifestReadyTimer === completion && this.manifestReadySequence === completion.sequence &&
            timer.playbackOnly && this.canCommitScanRecovery(timer, recovery);
          if (current()) {
            const body = observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot });
            if (body.complete && !body.identities.length && current()) {
              recovery.completionComparison = { body, mediaIdentity: scanOwner.mediaIdentity };
              // The superseded discovery cannot publish. Keep one local
              // comparison on its own timer, never a receipt or a retry ID.
              const base = successorRead?.successorBase;
              if (successorValidated && ownsValidatedSuccessor && base &&
                  this.deferredManifestState === base.backup && base.backup.arm === base.arm &&
                  base.backup.scope === base.scope && base.backup.handle !== undefined &&
                  this.doc.defaultView === base.backup.view && this.agentCommitClient === base.client &&
                  base.scope.edge.sequence + 1 === edge.sequence && completion.cid) {
                recovery.completionComparison.adjacent = {
                  ...base, timer, manifest: completion, observed: edge, pair: completion.historyPair,
                  edge: edge.sequence, sequence: completion.sequence, cid: completion.cid,
                };
              }
            }
          }
        } catch { /* The original timer still publishes without a comparison. */ }
      }
      if (readmitted && handedOff && reusedDetector && timer?.playbackOnly &&
          this.manifestReadyTimer?.historyPair && this.resourceSnapshotSequence === 0) {
        try {
          if (this.controller?.hasDeferredInitialRead?.(this.resourceContext())) {
            const body = observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot });
            if (body.complete && !body.identities.length && this.canCommitScanRecovery(timer, recovery)) {
              recovery.readmittedBody = body;
              if (!previousTimer && refresh?.timer === timer && refresh.notified &&
                  scanOwner && scanOwner.mediaIdentity && edge && completion?.historyPair &&
                  completion === this.manifestReadyTimer && completion.historyEdge === edge &&
                  completion.sequence === this.manifestReadySequence && this.controller && observed &&
                  completion.deferredDiscovery && completion.publishDue && completion.dueAt !== undefined) {
                timer.initialReadmission = {
                  recovery, manifest: completion, pair: completion.historyPair, edge,
                  sequence: completion.sequence, cid: completion.cid, handle: completion.handle,
                  deadline: completion.dueAt, discovery: completion.deferredDiscovery, publish: completion.publishDue,
                  media: scanOwner.mediaIdentity, controller: this.controller,
                  documentKey: observed.documentKey, elementId: readmitted.elementId,
                  lifecycleGeneration: readmitted.lifecycleGeneration,
                };
              }
            }
          }
        } catch { /* Keep the normal playback timer. */ }
      }
      const publication = handedOff && timer &&
        (passiveNonce ? ownsPassive() : ownsManifestRecovery && ownsDetector())
        ? this.offerScanRecovery(timer, recovery, snapshot)
        : undefined;
      const offer = pairedReady && publication && recovery.offer;
      if (offer && timer) {
        if (passiveNonce) passiveProof = { nonce: passiveNonce, recoveryId: recovery.id, publication: offer.publication };
        // Only this scan's pending offer can survive its own queued READY.
        // Other publication, navigation, and timer invalidations still apply.
        keepReadyOffer = () => (!passiveNonce || ownsPassive()) &&
          recovery.offer === offer && this.agentCommitClient === offer.client &&
          ownsPendingAgentStatePublication(offer.client, offer.publication) && this.canCommitScanRecovery(timer, recovery);
      }
      return {
        ...snapshot,
        scanStateRecoveryId: recovery.id,
        ...(publication && { scanStateRecoveryPublication: publication }),
      };
    } finally {
      if (carry && previousTimer?.comparison === carry) delete previousTimer.comparison;
      if (priorTimer && comparison && priorTimer.comparison === comparison) delete priorTimer.comparison;
      if (publicationDue && !handedOff) void this.sendState();
    }
  }

  private isCurrentScanRecovery(timer: StateTimer): boolean {
    const scope = timer.scanRecovery;
    return this.stateTimer === timer && scope !== undefined && this.isCurrentScanRecoveryScope(scope);
  }

  private canCommitScanRecovery(timer: StateTimer, recovery: ScanStateRecovery): boolean {
    const ownsTimer = () => {
      if (this.stateTimer) return this.stateTimer === timer;
      // The playback timer has fired. Only its original, still-armed
      // replacement can accept the exact completion before manifest dispatch.
      const joined = this.manifestReadyTimer?.joined;
      const held = joined?.completion;
      return !!joined && !!held && held.timer === timer && held.recovery === recovery &&
        held.offer === recovery.offer && this.deferredManifestState === joined.deferred &&
        joined.deferred.arm === held.arm && joined.deferred.handle !== undefined &&
        joined.deferred.view === this.doc.defaultView && !this.readySync &&
        this.pendingReadyPageUrl === undefined && !this.hiddenDiscoveryInFlight &&
        !this.pendingManifestDetectorRead && !this.pendingTimerStatePublication;
    };
    return !recovery.requested &&
      !this.navigationSending && !this.pendingNavigation &&
      !this.historyDiscoveryRetired && !this.stateSync && !this.stateDirty &&
      this.doc === document && this.doc.visibilityState === 'hidden' &&
      isTopFrame() && (timer.scanRecovery === recovery
        ? this.isCurrentScanRecovery(timer)
        : timer.completionRecovery === recovery && timer.playbackOnly &&
          timer.completionRecovery.current() && ownsTimer() &&
          timer.completionRecovery === recovery && !this.stateDirty && !this.stateSync);
  }

  private offerScanRecovery(
    timer: StateTimer,
    recovery: ScanStateRecovery,
    snapshot: AgentSnapshot,
  ): AgentStateCommitPublication | undefined {
    try {
      const backup = timer.completionRecovery === recovery ? this.deferredManifestState : undefined;
      const previous = backup?.scope;
      const last = backup?.step;
      const arm = backup?.arm;
      const initialManifest = this.manifestReadyTimer;
      if (!this.canCommitScanRecovery(timer, recovery) ||
          snapshot.pageUrl !== recovery.pageUrl || snapshot.mediaEpoch !== recovery.mediaEpoch) return;
      const body = observeAgentStateOffer({ type: 'AGENT_STATE', ...snapshot });
      if (!body.complete || body.identities.length || !this.canCommitScanRecovery(timer, recovery)) return;
      const comparison = timer.continuation?.completionComparison;
      const adjacent = comparison?.adjacent;
      const carried = !last && adjacent && adjacent.timer === timer &&
        adjacent.manifest.historyPair === adjacent.pair && adjacent.manifest.validatedPrevious &&
        adjacent.manifest.sequence === adjacent.sequence && adjacent.manifest.cid === adjacent.cid &&
        adjacent.manifest.historyEdge === adjacent.observed && adjacent.observed.sequence === adjacent.edge &&
        adjacent.pair.pageUrl === recovery.pageUrl && adjacent.pair.mediaEpoch === recovery.mediaEpoch &&
        adjacent.pair.navigationEpoch === recovery.navigationEpoch &&
        comparison.mediaIdentity === this.activeMediaIdentity &&
        equalConsumerObservations(comparison.body, body) ? adjacent : undefined;
      const client = this.agentCommitClient ??= createAgentStateCommitClient();
      const publication = client.beginPublication({
        pageUrl: snapshot.pageUrl,
        mediaEpoch: snapshot.mediaEpoch,
      });
      if (publication && this.canCommitScanRecovery(timer, recovery) && this.agentCommitClient === client) {
        const manifest = this.manifestReadyTimer;
        const edge = manifest?.historyEdge;
        const pair = manifest?.historyPair;
        const prior = last ?? (timer.continuation?.completionComparison === comparison ? carried : undefined);
        let step: CompletionStep | undefined;
        if (backup?.readmission && previous && arm && backup.arm === arm &&
            backup.step === last && backup.scope === previous && backup.handle !== undefined &&
            this.deferredManifestState === backup && this.doc.defaultView === backup.view &&
            manifest && manifest === initialManifest && pair && edge && manifest.cid &&
            manifest.sequence === this.manifestReadySequence && edge.sequence === recovery.edgeSequence &&
            pair.pageUrl === previous.pageUrl && pair.navigationEpoch === previous.navigationEpoch &&
            pair.mediaEpoch === previous.mediaEpoch &&
            (previous.edge.sequence + 1 === edge.sequence ||
              (manifest.validatedPrevious && prior?.backup === backup && prior.scope === previous &&
                prior.client === client && prior.arm === arm && prior.cid === manifest.cid &&
                prior.edge + 1 === edge.sequence && prior.sequence + 1 === manifest.sequence))) {
          step = { backup, scope: previous, arm, client, pair, edge: edge.sequence,
            sequence: manifest.sequence, cid: manifest.cid };
          backup.step = step;
        }
        recovery.offer = {
          client, publication, body,
          ...(backup?.readmission && previous && backup.scope === previous &&
            this.deferredManifestState === backup && manifest && manifest === initialManifest &&
            manifest.historyPair && edge && edge.sequence === recovery.edgeSequence &&
            (previous.edge.sequence + 1 === edge.sequence || step) &&
            { earlierBackup: { backup, previous, manifest, edge, ...(step && { step }) } }),
          ...(manifest?.historyPair && manifest.historyEdge?.sequence === recovery.edgeSequence &&
            { manifestSequence: manifest.sequence }),
        };
        return publication;
      }
    } catch {
      // The ordinary timer remains armed if the optional offer cannot be produced.
    }
  }

  private acceptScanRecovery(
    timer: StateTimer,
    recovery: ScanStateRecovery,
    reply: Extract<AgentRequest, { type: 'AGENT_RECOVER_SCAN_STATE' }>['scanCommit'],
  ): boolean {
    const offer = recovery.offer;
    if (!offer || !reply) return false;
    const current = () => this.canCommitScanRecovery(timer, recovery) &&
      recovery.offer === offer && this.agentCommitClient === offer.client;
    try {
      if (!current()) return false;
      const artwork = this.readSnapshotArtwork();
      const body = observeAgentStateOffer({ type: 'AGENT_STATE', ...this.projectSnapshot(artwork) });
      if (!equalConsumerObservations(offer.body, body) || !current()) return false;
      this.controller?.setArtwork(artwork);
      if (!current() || !offer.client.acceptCommitted(offer.publication, success(reply), offer.body) ||
          !current()) return false;
      this.clearStateTimer();
      this.retireDeferredManifestState(offer.body, undefined, offer);
      const manifest = this.manifestReadyTimer;
      if (manifest && manifest.sequence === offer.manifestSequence &&
          manifest.historyEdge?.sequence === recovery.edgeSequence &&
          readAgentStateCommittedPayload(offer.client) === offer.body) {
        manifest.recoveredState = { client: offer.client, body: offer.body };
      }
      return true;
    } catch {
      return false;
    }
  }

  private isCurrentScanRecoveryScope(scope: ScanStateRecovery): boolean {
    return (
      !this.destroyed &&
      this.doc.URL === scope.pageUrl &&
      this.navigationEpoch === scope.navigationEpoch &&
      this.mediaEpoch === scope.mediaEpoch &&
      this.readNativeHistoryEdgeObservation()?.sequence === scope.edgeSequence &&
      this.canCoalesceHistoryDiscovery(scope.pageUrl)
    );
  }

  async reactivateWithFrameTiming(scanStateHandoff?: ScanStateHandoff): Promise<AgentSnapshot> {
    let work: ReturnType<typeof readAgentFrameTimingObservation> | undefined;
    let read: (() => boolean) | undefined;
    const navigationEpoch = this.navigationEpoch;
    const observation: NonNullable<MediaAgentRuntime['observedFrameInputs']> = {};
    this.observedFrameInputs = observation;
    const snapshot = this.reactivate(
      (entries) => { work = readAgentFrameTimingObservation(entries); },
      scanStateHandoff,
      (current) => { read = current; },
    );
    if (!work) return snapshot;
    const playbackDeadline = performance.now() + 80;
    const readPlayback = read && this.observeFramePlayback(snapshot, navigationEpoch);
    let deadline: number | undefined;
    try {
      const proof = await Promise.race([
        work,
        new Promise<undefined>((resolve) => { deadline = setTimeout(resolve, 80); }),
      ]);
      if (!this.destroyed && this.navigationEpoch === navigationEpoch && this.mediaEpoch === snapshot.mediaEpoch &&
          proof?.complete && proof.timing && proof.pageUrl === snapshot.pageUrl) {
        if (read && this.observedFrameInputs === observation) {
          try {
            const playbackCurrent = readPlayback && performance.now() < playbackDeadline &&
              readPlayback() && performance.now() < playbackDeadline;
            if (this.observedFrameInputs === observation)
              observation.evidence = { id: crypto.randomUUID(), read, pageUrl: snapshot.pageUrl,
                timeOrigin: proof.timeOrigin, navigationEpoch, mediaEpoch: snapshot.mediaEpoch,
                ...(playbackCurrent && { readPlayback }) };
          } catch {
            // A timing observation remains available without consumed inputs.
          }
        }
        const scanId = observation.evidence?.id;
        return { ...snapshot, observedFrameTiming: { timeOrigin: proof.timeOrigin, timing: proof.timing,
          ...(scanId ? { scanId } : {}), ...(proof.frameTree ? { frameTree: proof.frameTree } : {}),
          ...(observation.evidence?.readPlayback && { playbackObserved: true }) } };
      }
      return snapshot;
    } finally {
      if (deadline !== undefined) clearTimeout(deadline);
    }
  }

  // Keep the exact published playback projection local to this diagnostic scan.
  private observeFramePlayback(
    snapshot: AgentSnapshot,
    navigationEpoch: number,
  ): ((between?: () => void) => boolean) | undefined {
    const playback = this.playback;
    const read = PlaybackManager.prototype.readConsumerObservation;
    const published = PlaybackManager.prototype.readPublishedElements;
    const { pageUrl, mediaEpoch, artworkDocumentKey } = snapshot;
    if (!artworkDocumentKey) return;
    const ownsPlayback = () => !this.destroyed && this.playback === playback && this.doc === document &&
      this.doc.visibilityState === 'hidden' && this.doc.URL === pageUrl &&
      this.navigationEpoch === navigationEpoch && this.mediaEpoch === mediaEpoch &&
      this.artworkDocumentKey === artworkDocumentKey &&
      typeof read === 'function' && playback.readConsumerObservation === read &&
      typeof published === 'function' && playback.readPublishedElements === published;
    const project = (writer: ConsumerObservationInput, elements: readonly MediaElementInfo[], title: string,
      active?: ActiveMediaFingerprint) => {
      writer.value('frame-playback-projection', { elements, title, active,
        selectedElementId: this.selectedElementId, activeMediaIdentity: this.activeMediaIdentity });
    };
    try {
      if (!ownsPlayback()) return;
      const builder = createConsumerObservationBuilder();
      project(builder, snapshot.mediaElements, snapshot.pageTitle, snapshot.activeMedia);
      const expected = builder.finish();
      if (!expected.complete) return;
      const projectionCurrent = () => {
        if (!ownsPlayback()) return false;
        const elements = published.call(playback);
        if (!elements) return false;
        for (const element of elements) element.documentKey = artworkDocumentKey;
        const matches = matchesConsumerObservation(expected, (writer) => {
          project(writer, elements, this.doc.title || '当前页面', this.activeMedia);
        });
        return matches && ownsPlayback();
      };
      const capture = (between?: (observation: ConsumerObservation) => void) => {
        if (!ownsPlayback()) return;
        const current = read.call(playback, true, between && ((before) => {
          if (projectionCurrent()) between(before);
        }));
        if (current.complete && projectionCurrent()) return current;
      };
      const baseline = capture();
      const textUnits = (values: readonly unknown[]) => values.reduce<number>((total, value) =>
        total + (typeof value === 'string' ? value.length : 0), 0);
      if (!baseline || baseline.identities.length > 512 ||
          baseline.values.length + expected.values.length > 32_768 ||
          textUnits(baseline.values) + textUnits(expected.values) > 64 * 1024) return;
      const { values } = baseline;
      const identities = baseline.identities.map((identity) => new WeakRef(identity));
      const matchesBaseline = (current: ConsumerObservation) => current.complete &&
        current.values.length === values.length && current.identities.length === identities.length &&
        values.every((value, index) => Object.is(value, current.values[index])) &&
        identities.every((identity, index) => identity.deref() === current.identities[index]);
      let retired = false;
      return (between) => {
        if (retired) return false;
        try {
          let bracketed: ConsumerObservation | undefined;
          const current = capture(between && ((before) => {
            if (!matchesBaseline(before)) return;
            bracketed = before;
            between();
          }));
          // PlaybackManager returns the exact first capture after matching
          // the second. It was already checked against the retained baseline.
          if (current && (between ? current === bracketed : matchesBaseline(current))) return true;
        } catch {
          // An unreadable playback projection also retires its old receipt.
        }
        retired = true;
        return false;
      };
    } catch {
      // Optional playback evidence does not affect ordinary discovery.
    }
  }

  readObservedFrameScanInputs(): { id: string; current: boolean; playbackCurrent?: boolean } | undefined {
    const slot = this.observedFrameInputs;
    const evidence = slot?.evidence;
    if (!evidence || !slot) return;
    const currentDocument = () => {
      const identity = readAgentIsolatedDocumentIdentity();
      return !this.destroyed && this.observedFrameInputs === slot && this.doc === document &&
        this.navigationEpoch === evidence.navigationEpoch && this.mediaEpoch === evidence.mediaEpoch &&
        identity.complete && identity.pageUrl === evidence.pageUrl && identity.timeOrigin === evidence.timeOrigin;
    };
    if (!currentDocument()) return;
    let detectorStarted = false;
    let current: boolean | undefined;
    // Compare playback on both sides of the Detector read using the pair it
    // already captures. A failed playback proof does not suppress the Detector read.
    const readDetector = () => {
      if (!currentDocument()) return;
      detectorStarted = true;
      current = evidence.read();
    };
    const playbackCurrent = evidence.readPlayback?.(readDetector);
    if (!detectorStarted) readDetector();
    if (current !== undefined && currentDocument()) return { id: evidence.id, current,
      ...(playbackCurrent === undefined ? {} : { playbackCurrent }) };
  }

  /** Most recent received diagnostic, scoped to this Agent and a live document. */
  readHistoryBatchObservation(): BilibiliTransportedHistoryBatch | undefined {
    try {
      return !this.destroyed && this.historyTransport?.endpoint.status().phase === 'connected'
        ? this.historyBatch
        : undefined;
    } catch {
      return undefined;
    }
  }

  readHistoryOccurrenceObservation() {
    return this.historyOccurrences;
  }

  private noteHistoryOccurrence(kind: 'route' | 'cachedReady', event: Event) {
    const occurrence = takeStaticBilibiliOccurrence(this.buildId, event);
    if (!occurrence) return;
    const native = this.readNativeHistoryEdgeObservation();
    if (!native || !matchesBilibiliNavigationEdge(this.buildId, native, occurrence.edge)) return;
    const previous = this.historyOccurrences;
    const sameEdge = previous?.sequence === native.sequence ? previous : undefined;
    const mainRoute = kind === 'route' ? occurrence.mainComparison : sameEdge?.mainRoute;
    const mainCachedReady =
      kind === 'cachedReady' ? occurrence.mainComparison : sameEdge?.mainCachedReady;
    this.historyOccurrences = Object.freeze({
      route: (previous?.route ?? 0) + Number(kind === 'route'),
      cachedReady: (previous?.cachedReady ?? 0) + Number(kind === 'cachedReady'),
      sequence: native.sequence,
      ...(mainRoute ? { mainRoute } : {}),
      ...(mainCachedReady ? { mainCachedReady } : {}),
    });
    return occurrence.mainComparison === 'unchanged' ? native : undefined;
  }

  /** Browser-provided edge, independent of MAIN batch delivery and ownership. */
  readNativeHistoryEdgeObservation() {
    return !this.destroyed && this.doc === document && isTopFrame()
      ? readBilibiliNavigationEdge(this.buildId)
      : undefined;
  }

  /** Identity only. The mount probe does not scan or publish Agent state. */
  readPausedScanStateHandoff(): ScanStateHandoff | undefined {
    try {
      const edge = this.readNativeHistoryEdgeObservation();
      const { activeMedia, artworkDocumentKey, mediaEpoch, navigationEpoch } = this;
      const pageUrl = this.doc.URL;
      if (
        !edge || this.historyDiscoveryRetired ||
        !activeMedia || activeMedia.kind !== 'video' || activeMedia.frameId !== 0 ||
        !validAgentCommitNonce(artworkDocumentKey) ||
        !this.canCoalesceHistoryDiscovery(pageUrl) ||
        this.readNativeHistoryEdgeObservation() !== edge ||
        this.destroyed || this.historyDiscoveryRetired || this.doc.URL !== pageUrl ||
        this.activeMedia !== activeMedia || this.artworkDocumentKey !== artworkDocumentKey ||
        this.mediaEpoch !== mediaEpoch || this.navigationEpoch !== navigationEpoch
      ) return;
      return {
        documentKey: artworkDocumentKey, pageUrl, mediaEpoch,
        readmitted: {
          navigationEpoch, edgeSequence: edge.sequence, elementId: activeMedia.elementId,
          lifecycleGeneration: activeMedia.lifecycleGeneration,
        },
      };
    } catch {
      // The mount remains usable without an optional handoff observation.
    }
  }

  /** Exact pending pair identity. The timer still owns discovery. */
  readPendingHistoryManifestScan(): PendingHistoryManifestScan | undefined {
    const timer = this.manifestReadyTimer;
    const owner = timer?.historyPair;
    if (!owner || !timer.historyEdge || !timer.deferredDiscovery) return;
    const current = () =>
      !this.destroyed && !this.historyDiscoveryRetired && this.manifestReadyTimer === timer &&
      this.doc.URL === owner.pageUrl && this.navigationEpoch === owner.navigationEpoch &&
      this.mediaEpoch === owner.mediaEpoch;
    if (!current() || !this.canCoalesceHistoryDiscovery(owner.pageUrl)) return;
    const timeOrigin = this.doc.defaultView?.performance.timeOrigin;
    if (typeof timeOrigin !== 'number' || !Number.isFinite(timeOrigin) || timeOrigin <= 0 ||
      this.readNativeHistoryEdgeObservation() !== timer.historyEdge || !current()) return;
    return { sequence: timer.sequence, edgeSequence: timer.historyEdge.sequence,
      timeOrigin, mediaEpoch: owner.mediaEpoch };
  }

  observePendingHistoryManifestScan(): ObservedHistoryManifestScan | undefined {
    const timer = this.manifestReadyTimer;
    const marker = this.readPendingHistoryManifestScan();
    if (!timer || !marker || timer !== this.manifestReadyTimer) return;
    return (timer.observedHistoryManifest ??= { ...marker, nonce: crypto.randomUUID() });
  }

  /** Current MAIN data on demand. Neither the triggering batch nor this result
   * authorizes suppression of ordinary History work. */
  readMainHistoryCheckpoint(
    requireCommittedConsumers = false,
    requireConsumedMain = false,
    workerDomain?: unknown,
    joinedCurrent?: () => boolean,
  ) {
    if (
      (requireConsumedMain && !requireCommittedConsumers) ||
      (workerDomain !== undefined && !requireConsumedMain)
    )
      return Promise.resolve(undefined);
    const batch = this.readHistoryBatchObservation();
    const nativeEdge = this.readNativeHistoryEdgeObservation();
    const client = this.agentCommitClient;
    const epoch = this.mediaEpoch;
    const navigation = this.navigationEpoch;
    if (!batch || !nativeEdge || !client || this.doc !== document || !isTopFrame())
      return Promise.resolve(undefined);
    const batchCurrent = () =>
      this.readHistoryBatchObservation() === batch &&
      (!requireCommittedConsumers ||
        matchesBilibiliNavigationEdge(this.buildId, nativeEdge, batch.batch.edge));
    if (!batchCurrent() || joinedCurrent?.() === false) return Promise.resolve(undefined);
    const recheck = requireCommittedConsumers
      ? this.readLocalHistoryConsumerCheckpoint(true)
      : undefined;
    if (requireCommittedConsumers && !recheck) return Promise.resolve(undefined);
    return (this.mainCertificateClient ??= createAgentMainCertificateClient()).read(
      client,
      readAgentIsolatedDocumentIdentity,
      () =>
        !this.destroyed &&
        this.agentCommitClient === client &&
        this.mediaEpoch === epoch &&
        this.navigationEpoch === navigation &&
        // A browser edge can change before the next MAIN packet reaches us.
        this.readNativeHistoryEdgeObservation() === nativeEdge &&
        batchCurrent() &&
        joinedCurrent?.() !== false,
      (request) =>
        request.mediaEpoch === epoch
          ? chrome.runtime.sendMessage(request)
          : Promise.resolve(undefined),
      requireConsumedMain,
      workerDomain,
      recheck ? () => recheck() && batchCurrent() : undefined,
    );
  }

  /** Explicit joined observation. Ordinary History dispatch does not call it. */
  readWorkerMainHistoryCheckpoint() {
    return this.observeWorkerMainHistoryCheckpoint();
  }

  /** Production observation requires evidence from an adopted ordinary Dock GET. */
  readAdoptedWorkerMainHistoryCheckpoint() {
    const adoption = this.resourceHistoryAdoption;
    if (!adoption?.current()) return Promise.resolve(undefined);
    return this.observeWorkerMainHistoryCheckpoint(adoption);
  }

  private async observeWorkerMainHistoryCheckpoint(adoption?: ResourceHistoryAdoption) {
    const source = this.agentCommitClient;
    const edge = this.readNativeHistoryEdgeObservation();
    const batch = this.readHistoryBatchObservation();
    if (
      this.destroyed ||
      this.workerHistoryRequestPending ||
      !source ||
      !edge ||
      batch?.authority !== 'static-main-authenticated' ||
      !matchesBilibiliNavigationEdge(this.buildId, edge, batch.batch.edge)
    )
      return;
    const recheck = this.readLocalHistoryConsumerCheckpoint(true);
    if (!recheck) return;
    const current = () =>
      !this.destroyed &&
      this.agentCommitClient === source &&
      this.readNativeHistoryEdgeObservation() === edge &&
      this.readHistoryBatchObservation() === batch &&
      (!adoption || (this.resourceHistoryAdoption === adoption && adoption.current()));
    if (!current()) return;
    const worker = (this.workerHistoryDomain ??= createAgentWorkerDomainClient(source));
    const read = adoption ? worker.beginRead(adoption.publicationId) : worker.beginRead();
    if (!read) return;
    const adoptionCurrent = adoption ? current : undefined;
    try {
      const observed = await this.requestWorkerHistoryReply(read, adoptionCurrent);
      if (!worker.acceptObserved(read, observed) || !current()) return;
      const main = await this.readMainHistoryCheckpoint(true, true, worker, adoptionCurrent);
      if (!main || !current()) return;
      const check = worker.beginCheck();
      if (!check) return;
      const reply = await this.requestWorkerHistoryReply(check, adoptionCurrent);
      return current() && recheck() && current() && worker.acceptCurrent(check, reply) && current()
        ? main
        : undefined;
    } finally {
      const release = worker.beginRelease();
      if (release)
        void Promise.resolve()
          .then(() => chrome.runtime.sendMessage(release))
          .then(
            (reply) => worker.acceptReleased(release, reply),
            () => worker.acceptReleased(release, undefined),
          );
    }
  }

  private async requestWorkerHistoryReply(
    request: AgentWorkerDomainRequest | AgentStateCommitCheckRequest,
    current?: () => boolean,
    timeoutMs = WORKER_HISTORY_REPLY_MS,
  ): Promise<unknown> {
    // A checkpoint can yield to another caller while waiting for MAIN.
    // Only the original transport's settlement may release its slot.
    if (this.workerHistoryRequestPending) return undefined;
    this.workerHistoryRequestPending = true;
    const actual = Promise.resolve()
      .then(() =>
        this.destroyed || (current && !current()) ? undefined : chrome.runtime.sendMessage(request),
      )
      .catch(() => undefined)
      .finally(() => {
        this.workerHistoryRequestPending = false;
      });
    let timer: number | undefined;
    try {
      return await Promise.race([
        actual,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** An isolated, single-use recheck of local History consumers. Committed mode
   * also compares the live projection with the exact acknowledged local offer. */
  readLocalHistoryConsumerCheckpoint(requireCommitted = false): (() => boolean) | undefined {
    if (this.historyConsumerRead) {
      this.historyConsumerRead.reentered = true;
      return;
    }
    const { doc, detector, playback, controller, cacheCapture } = this;
    if (!controller) return;
    const commitClient = requireCommitted ? this.agentCommitClient : undefined;
    const acknowledged = requireCommitted
      ? readAgentStateCommittedPayload(commitClient)
      : undefined;
    if (requireCommitted && !acknowledged) return;
    const detectorRead = MediaDetector.prototype.readConsumerObservation;
    const playbackRead = PlaybackManager.prototype.readConsumerObservation;
    const playbackPublication = PlaybackManager.prototype.readPublishedElements;
    const controllerRead = FloatingPlaybackController.prototype.readResourceConsumerObservation;
    if (
      typeof detectorRead !== 'function' ||
      typeof playbackRead !== 'function' ||
      typeof controllerRead !== 'function'
    )
      return;

    const readers = [
      () => detectorRead.call(detector, true),
      () => playbackRead.call(playback, true),
      () => controllerRead.call(controller),
    ];
    type Capture = {
      edge: object;
      pageUrl: string;
      timeOrigin: number;
      inputs: ConsumerObservation[];
    };
    const read = (expected?: Capture): Capture | undefined => {
      if (this.historyConsumerRead) {
        this.historyConsumerRead.reentered = true;
        return;
      }
      const reader = { reentered: false };
      this.historyConsumerRead = reader;
      try {
        const edge = this.readNativeHistoryEdgeObservation();
        const identity = readAgentIsolatedDocumentIdentity();
        if (
          !edge ||
          !identity.complete ||
          (expected &&
            (expected.edge !== edge ||
              expected.pageUrl !== identity.pageUrl ||
              !Object.is(expected.timeOrigin, identity.timeOrigin)))
        )
          return;
        const readAgent = () => {
          const current = readAgentIsolatedDocumentIdentity();
          if (
            this.destroyed ||
            document !== doc ||
            doc.visibilityState !== 'hidden' ||
            Object.getOwnPropertyDescriptor(globalThis, AGENT_GLOBAL_KEY)?.value !== this ||
            this.detector !== detector ||
            this.playback !== playback ||
            this.controller !== controller ||
            this.cacheCapture !== cacheCapture ||
            detector.readConsumerObservation !== detectorRead ||
            playback.readConsumerObservation !== playbackRead ||
            controller.readResourceConsumerObservation !== controllerRead ||
            this.readNativeHistoryEdgeObservation() !== edge ||
            !current.complete ||
            current.pageUrl !== identity.pageUrl ||
            !Object.is(current.timeOrigin, identity.timeOrigin)
          )
            return;
          const workflow = this.readHistoryWorkflowReadiness().local;
          if (!workflow.settled || !this.isBackgroundScanIdle()) return;
          const bridge = cacheCapture.readHistoryBridgeObservation();
          if (!bridge.settled) return;
          const observation = createConsumerObservationBuilder();
          if (acknowledged) {
            if (
              this.agentCommitClient !== commitClient ||
              readAgentStateCommittedPayload(commitClient) !== acknowledged ||
              detector.getAssets !== MediaDetector.prototype.getAssets ||
              typeof playbackPublication !== 'function' ||
              playback.readPublishedElements !== playbackPublication
            )
              return;
            const elements = playbackPublication.call(playback);
            if (!elements) return;
            const offeredNow = observeAgentStateOffer({
              type: 'AGENT_STATE',
              ...this.projectSnapshot(this.readSnapshotArtwork(), elements),
            });
            if (
              !equalConsumerObservations(acknowledged, offeredNow) ||
              readAgentStateCommittedPayload(commitClient) !== acknowledged
            )
              return;
            observation.node('acknowledged-state-offer', acknowledged);
          }
          observation.value('workflow', workflow);
          observation.node('cache-bridge-owner', bridge.owner);
          observation.node('cache-bridge-epoch', bridge.epoch);
          observation.value('consumer-inputs', {
            settings: this.settings,
            routeKey: this.routeKey,
            resourcePageIdentity: this.resourcePageIdentity,
            resourceSnapshotKey: this.resourceSnapshotKey,
            lastResourcePushKey: this.lastResourcePushKey,
            selectedElementId: this.selectedElementId,
            activeMedia: this.activeMedia,
            activeMediaIdentity: this.activeMediaIdentity,
            artworkDocumentKey: this.artworkDocumentKey,
            artworkProviderIdentity: this.artworkProviderIdentity,
            mergeDockView: this.mergeDockView,
          });
          return observation.finish();
        };
        const agent = readAgent();
        if (!agent?.complete || reader.reentered) return;
        const first = [];
        for (const input of readers) {
          const observed = input();
          if (!observed.complete || reader.reentered) return;
          first.push(observed);
        }
        // Finish with the Detector so it sees Resource Timing created while
        // reading the other consumers, even before observer delivery.
        for (let index = readers.length - 1; index >= 0; index--) {
          if (!equalConsumerObservations(first[index]!, readers[index]!()) || reader.reentered)
            return;
        }
        const after = readAgent();
        if (
          after &&
          !reader.reentered &&
          equalConsumerObservations(agent, after) &&
          (!acknowledged || readAgentStateCommittedPayload(commitClient) === acknowledged)
        )
          return {
            edge,
            pageUrl: identity.pageUrl,
            timeOrigin: identity.timeOrigin,
            inputs: [agent, ...first],
          };
      } catch {
        return;
      } finally {
        this.historyConsumerRead = undefined;
      }
    };
    let previous = read();
    if (!previous) return;
    return () => {
      const expected = previous;
      previous = undefined;
      if (!expected) return false;
      const fresh = read(expected);
      return (
        fresh !== undefined &&
        expected.inputs.every((value, index) =>
          equalConsumerObservations(value, fresh.inputs[index]!),
        )
      );
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.observedFrameInputs = undefined;
    this.invalidateResourceHistoryAdoption();
    this.pendingNavigation = undefined;
    this.pendingReadyPageUrl = undefined;
    delete this.lastPassiveRegistration;
    this.pendingManifestPublication = undefined;
    this.stateDirty = false;
    this.pairedStateRetry = undefined;
    const scope = globalThis as AgentGlobal;
    if (scope[AGENT_GLOBAL_KEY] === this) delete scope[AGENT_GLOBAL_KEY];
    let cleanupFailureReported = false;
    const cleanIndependently = (cleanup: () => void): void => {
      try {
        cleanup();
      } catch {
        // One teardown failure is not authority to strand other resources or the
        // Agent message listener. Do not expose private exception contents.
        if (cleanupFailureReported) return;
        cleanupFailureReported = true;
        try {
          console.warn('FoxFetch media Agent cleanup failed.');
        } catch {
          // A diagnostic sink must not prevent the remaining cleanup either.
        }
      }
    };
    cleanIndependently(() => this.mainCertificateClient?.destroy());
    cleanIndependently(() => {
      const release = this.workerHistoryDomain?.destroy();
      if (release) void chrome.runtime.sendMessage(release).catch(() => undefined);
    });
    cleanIndependently(() => this.agentCommitClient?.destroy());
    const historyTransport = this.historyTransport;
    delete this.historyTransport;
    this.historyBatch = undefined;
    this.historyOccurrences = undefined;
    cleanIndependently(() => historyTransport?.release());
    for (const cancelWait of this.cancelReplyWaiters) {
      this.cancelReplyWaiters.delete(cancelWait);
      cleanIndependently(cancelWait);
    }
    const view = this.doc.defaultView;
    const restartSeekTimer = this.restartSeekTimer;
    this.restartSeekTimer = undefined;
    this.restartSeekGeneration += 1;
    if (restartSeekTimer != null) cleanIndependently(() => view?.clearTimeout(restartSeekTimer));
    cleanIndependently(() => this.clearStateTimer());
    cleanIndependently(() => this.clearDeferredManifestState());
    const manifestReadyTimer = this.manifestReadyTimer;
    this.manifestReadyTimer = undefined;
    if (manifestReadyTimer != null)
      cleanIndependently(() => view?.clearTimeout(manifestReadyTimer.handle));
    const integrityTimer = this.integrityTimer;
    this.integrityTimer = undefined;
    this.integrityDeadline = undefined;
    if (integrityTimer != null) cleanIndependently(() => view?.clearTimeout(integrityTimer));
    cleanIndependently(() =>
      this.doc.removeEventListener('visibilitychange', this.handleIntegrityVisibilityChange),
    );
    cleanIndependently(() =>
      view?.removeEventListener(BILIBILI_MANIFEST_READY_EVENT, this.handleManifestReady),
    );
    cleanIndependently(() =>
      view?.removeEventListener(BILIBILI_ROUTE_CHANGED_EVENT, this.handleBilibiliRouteChanged),
    );
    cleanIndependently(() => view?.removeEventListener('pagehide', this.retireHistoryDiscovery));
    cleanIndependently(() => this.detector.stop({ discardSnapshot: true }));
    cleanIndependently(() => this.playback.stop());
    cleanIndependently(() => this.controller?.destroy());
    delete this.controller;
    cleanIndependently(() => this.retireCacheRetry?.());
    cleanIndependently(() => this.cacheCapture.destroy());
    try {
      chrome.runtime.onMessage.removeListener(this.handleMessage);
      chrome.storage?.onChanged?.removeListener(this.settingsChanged);
    } catch {
      // An invalidated extension context cannot remove its listener, but the
      // browser discards that isolated world when the document reloads.
    }
  }

  private getSnapshot(): AgentSnapshot {
    const artwork = this.readSnapshotArtwork();
    this.controller?.setArtwork(artwork);
    return this.projectSnapshot(artwork);
  }

  private readSnapshotArtwork(): AgentSnapshot['artwork'] {
    return readBoundMediaArtwork(this.doc, {
      pageUrl: this.doc.URL,
      mediaEpoch: this.mediaEpoch,
      ...(this.activeMedia ? { activeMedia: this.activeMedia } : {}),
      ...(this.artworkProviderIdentity ? { providerIdentity: this.artworkProviderIdentity } : {}),
    });
  }

  private projectSnapshot(
    artwork: AgentSnapshot['artwork'],
    publishedElements?: readonly MediaElementInfo[],
  ): AgentSnapshot {
    return {
      pageUrl: this.doc.URL,
      pageTitle: this.doc.title || '当前页面',
      assets: this.detector.getAssets(),
      mediaElements: (publishedElements ?? this.playback.getMediaElements()).map((element) => ({
        ...element,
        documentKey: this.artworkDocumentKey,
      })),
      mediaEpoch: this.mediaEpoch,
      artworkDocumentKey: this.artworkDocumentKey,
      ...(this.activeMedia ? { activeMedia: this.activeMedia } : {}),
      ...(artwork ? { artwork } : {}),
    };
  }

  /** Pure local work facts, NOT a complete consumer/Controller/Worker proof.
   * No snapshots, media projections, observer consumption or IO are performed.
   * Arbitrary strings/URLs, DOM nodes, functions and Promises are not exposed.
   */
  readHistoryWorkflowReadiness() {
    return this.workflowActivity.read({
      destroyed: this.destroyed,
      settingsPending: this.settingsRead !== undefined,
      statePending: this.stateSync !== undefined,
      stateDirty: this.stateDirty,
      stateTimer: this.stateTimer !== undefined || this.deferredManifestState !== undefined,
      navigationSending: this.navigationSending,
      pendingNavigation: this.pendingNavigation !== undefined,
      readyPending: this.readySync !== undefined,
      pendingReadyPage: this.pendingReadyPageUrl !== undefined,
      manifestTimer: this.manifestReadyTimer !== undefined,
      manifestPublicationPending: this.manifestPublicationPending,
      latestManifestPending: this.pendingManifestPublication !== undefined,
      latestManifestStatePresent: this.pendingManifestPublication?.state !== undefined,
      integrityTimer: this.integrityTimer !== undefined,
      integrityPending: this.integrityPending,
      integrityReplay: this.integrityManifestReplay !== undefined,
      restartSeekTimer: this.restartSeekTimer !== undefined,
      awaitingPlayer: this.awaitingPlayerRouteKey !== undefined,
      selectedElementPresent: this.selectedElementId !== undefined,
      activeMediaPresent: this.activeMedia !== undefined,
      activeMediaIdentityPresent: this.activeMediaIdentity !== '',
      artworkDocumentPresent: this.artworkDocumentKey.length > 0,
      artworkProviderPresent: this.artworkProviderIdentity !== undefined,
      resourceSnapshotKnown: this.resourceSnapshotKey !== undefined,
      lastResourcePushKnown: this.lastResourcePushKey !== undefined,
      controllerPresent: this.controller !== undefined,
      cancelReplyWaiters: this.cancelReplyWaiters.size,
      mediaEpoch: this.mediaEpoch,
      navigationEpoch: this.navigationEpoch,
      lastResetMediaEpoch: this.lastResetMediaEpoch,
      restartSeekGeneration: this.restartSeekGeneration,
      resourceSnapshotSequence: this.resourceSnapshotSequence,
    });
  }

  private readonly handleMessage = (
    message: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: ApiResponse<unknown>) => void,
  ): boolean | undefined => {
    if (this.destroyed || !isAgentRequest(message)) return undefined;
    if (
      (message.type === 'AGENT_READ_INLINE_IMAGE' ||
        message.type === 'AGENT_RECOVER_SCAN_STATE' ||
        message.type === 'AGENT_RETRY_PAIRED_STATE' ||
        message.type === 'AGENT_BIND_ARTWORK_IDENTITY' ||
        message.type === 'AGENT_OPEN_SETTINGS') &&
      (sender.id !== chrome.runtime.id ||
        sender.tab != null ||
        (sender.url != null && sender.url !== chrome.runtime.getURL('background.js')))
    )
      return undefined;
    void this.handleRequest(message, sender)
      .then((data) => {
        this.assertLive();
        sendResponse(success(data));
      })
      .catch((error: unknown) => sendResponse(failure(error)));
    return true;
  };

  private async handleRequest(
    request: AgentRequest,
    sender?: chrome.runtime.MessageSender,
  ): Promise<AgentSnapshot | PlaybackCommandResult | string | AgentSettingsApplyReply> {
    switch (request.type) {
      case 'AGENT_READ_INLINE_IMAGE':
        return readInlineImage(this.doc, request.token, request.pageUrl, request.preview, () =>
          scanDocument(this.doc, { inlineImageBodies: true }),
        );
      case 'AGENT_SCAN':
        this.detector.scanNow();
        this.playback.refresh();
        await this.sendState();
        return this.getSnapshot();
      case 'AGENT_RECOVER_SCAN_STATE': {
        const timer = this.stateTimer ?? this.manifestReadyTimer?.joined?.completion?.timer;
        const completion = timer?.completionRecovery;
        if (timer && completion && completion.id === request.recoveryId) {
          if (!request.scanCommit || request.pageUrl !== completion.pageUrl ||
              request.mediaEpoch !== completion.mediaEpoch) return 'ignored';
          return this.acceptScanRecovery(timer, completion, request.scanCommit) ? 'committed' : 'ignored';
        }
        if (!this.stateTimer) return 'ignored';
        const recovery = timer?.scanRecovery;
        if (
          !timer ||
          !recovery ||
          recovery.requested ||
          request.recoveryId !== recovery.id ||
          request.pageUrl !== recovery.pageUrl ||
          request.mediaEpoch !== recovery.mediaEpoch ||
          !this.isCurrentScanRecovery(timer)
        )
          return 'ignored';
        if (this.acceptScanRecovery(timer, recovery, request.scanCommit)) return 'committed';
        if (recovery.requested || !this.isCurrentScanRecovery(timer)) return 'ignored';
        recovery.requested = true;
        void this.sendState(timer).catch(() => undefined);
        return 'scheduled';
      }
      case 'AGENT_RETRY_PAIRED_STATE': {
        const retry = this.pairedStateRetry;
        if (!retry?.resync || retry.requested || request.publicationId !== retry.publicationId ||
            request.pageUrl !== retry.pageUrl || request.mediaEpoch !== retry.mediaEpoch ||
            !this.isCurrentPairedState(retry))
          return 'ignored';
        if (this.manifestReadyTimer?.publishDue && this.joinDuePairedRetry(retry)) return 'scheduled';
        if (!this.isCurrentPairedState(retry) || this.pairedStateRetry !== retry || retry.requested)
          return 'ignored';
        retry.requested = true;
        retry.retryDrain = this.sendState(undefined, retry);
        void retry.retryDrain.catch(() => undefined);
        return 'scheduled';
      }
      case 'AGENT_NAVIGATION':
        if (!isTopFrame()) return this.getSnapshot();
        if (request.pageUrl !== this.doc.URL) return this.getSnapshot();
        this.synchronizeResourceNavigationGeneration();
        this.invalidateActiveMediaForRouteChange();
        this.requestManifestHookCheck();
        this.detector.markNavigation();
        this.detector.scanNow();
        this.playback.refresh();
        this.controller?.update(this.playback.getMediaElements());
        this.resourceSnapshotKey = undefined;
        this.lastResourcePushKey = undefined;
        this.lastResourcePushOwner = undefined;
        this.invalidateResourceHistoryAdoption();
        this.controller?.resetForNavigation(this.resourceContext());
        await this.sendState();
        return this.getSnapshot();
      case 'AGENT_OPEN_VIDEO_VIEW': {
        if (
          !isTopFrame() ||
          request.pageUrl !== this.doc.URL ||
          request.mediaEpoch !== this.mediaEpoch ||
          !this.controller
        )
          throw new Error('页面已变化，请重新打开视频入口。');
        if (request.target !== 'resources' && request.target !== 'playback')
          throw new Error('无效的界面目标');
        this.controller.suppress(false);
        if (request.target === 'resources') this.controller.openResources('regular', true);
        else this.controller.openPlayback();
        return { applied: true };
      }
      case 'AGENT_PLAYBACK_COMMAND': {
        const controllerOnly =
          request.command.action === 'showController' ||
          request.command.action === 'toggleController';
        if (!controllerOnly) {
          const expected = request.expectedTarget;
          if (
            !expected ||
            !expected.elementId ||
            expected.documentKey !== this.artworkDocumentKey ||
            !Number.isSafeInteger(expected.lifecycleGeneration) ||
            expected.lifecycleGeneration < 0 ||
            (request.elementId != null && request.elementId !== expected.elementId)
          )
            return { applied: false };
          const selected = this.playback
            .getMediaElements()
            .find((element) => element.elementId === expected.elementId);
          if (!selected || selected.lifecycleGeneration !== expected.lifecycleGeneration)
            return { applied: false };
        }
        const result = await this.playback.execute(
          request.command,
          controllerOnly ? request.elementId : request.expectedTarget!.elementId,
        );
        this.controller?.update(this.playback.getMediaElements());
        await this.sendState();
        return result;
      }
      case 'AGENT_START_MSE_CACHE_CAPTURE':
        return this.startCacheCapture(request);
      case 'AGENT_CACHE_RESTART_NOTICE':
        if (isTopFrame() && request.pageUrl === this.doc.URL) {
          this.retryPage = request.pageUrl;
          this.cacheCapture.showRestartRequired(request.message);
        }
        return this.getSnapshot();
      case 'AGENT_SET_MEDIA_DOCK':
        this.controller?.applyExternalMode(request.mode);
        return this.getSnapshot();
      case 'AGENT_OPEN_SETTINGS':
        if (!isTopFrame() || !this.controller) throw new Error('此页面无法显示设置浮窗。');
        await this.controller.openSettings(request.token, request.section);
        return this.getSnapshot();
      case 'AGENT_SET_MEDIA_PRODUCTS': {
        const discover = this.applyPushedResourceSnapshot(
          request.snapshot,
          sender?.id === chrome.runtime.id && sender?.tab == null &&
            sender?.url === chrome.runtime.getURL('background.js'),
          request.deferIfHidden === true,
          request.discoverForHidden === true,
          request.continueHiddenRead === true,
          request.keepQueuedInitialRead === true,
        );
        if (!discover) return this.getSnapshot();
        // The short reply replaces only the snapshot projection. Preserve
        // the same bound poster update as getSnapshot before returning.
        try {
          this.controller?.setArtwork(this.readSnapshotArtwork());
        } catch {
          // A failed poster paint must not strand the pending discovery.
        }
        return 'discover-hidden';
      }
      case 'AGENT_BIND_ARTWORK_IDENTITY': {
        if (!isTopFrame()) return this.getSnapshot();
        const identity = acceptMediaArtworkIdentity(
          request.binding,
          {
            pageUrl: this.doc.URL,
            mediaEpoch: this.mediaEpoch,
            ...(this.activeMedia ? { activeMedia: this.activeMedia } : {}),
            ...(this.artworkProviderIdentity
              ? { providerIdentity: this.artworkProviderIdentity }
              : {}),
          },
          this.artworkDocumentKey,
        );
        if (identity) this.artworkProviderIdentity = identity;
        // Return the fresh binding without recursively publishing AGENT_STATE;
        // the background revalidates and commits this reply itself.
        return this.getSnapshot();
      }
      case 'AGENT_PROBE_MERGE_DOCK':
        return 'present';
      case 'AGENT_OPEN_MERGE_DOCK':
        this.applyMergeDockView(request.view, true);
        return this.getSnapshot();
      case 'AGENT_UPDATE_MERGE_DOCK':
        this.applyMergeDockView(request.view, false);
        return this.getSnapshot();
      case 'AGENT_UPDATE_DOWNLOAD_ACTIVITY':
        if (
          request.activity.pageIdentity === this.resourcePageIdentity &&
          request.activity.mediaEpoch === this.mediaEpoch
        ) {
          // A fired playback timer may have handed its exact completion
          // to the manifest. A duplicate idle notice must not consume it.
          const held = !this.stateTimer ? this.manifestReadyTimer?.joined?.completion : undefined;
          const timer = this.stateTimer ?? held?.timer;
          const completion = timer?.completionRecovery;
          const scan = timer?.scanRecovery;
          const recovery = completion ?? scan;
          const offer = recovery?.offer;
          const client = this.agentCommitClient;
          // Never retain a committed receipt on the strength of an idle UI
          // notice. Both kinds of pending scan still need the Worker's ACK.
          const pending = () => !!offer && client === this.agentCommitClient &&
            offer.client === client && ownsPendingAgentStatePublication(client, offer.publication);
          // Playback and route checks may reenter. Preserve the exact slot,
          // not just an offer that could have moved to another timer.
          const ownsSlot = () => !!timer && !!recovery &&
            (held ? !this.stateTimer && this.manifestReadyTimer?.joined?.completion === held &&
              held.timer === timer && held.recovery === recovery && held.offer === offer
              : this.stateTimer === timer) &&
            timer.playbackOnly && timer.completionRecovery === completion && timer.scanRecovery === scan &&
            recovery.offer === offer && !recovery.requested && !this.destroyed &&
            !this.stateDirty && !this.stateSync && !this.historyDiscoveryRetired &&
            !this.navigationSending && !this.pendingNavigation && pending();
          const current = () => {
            try {
              return !!timer && !!recovery && ownsSlot() &&
                this.canCommitScanRecovery(timer, recovery) && ownsSlot();
            } catch { return false; }
          };
          const manifest = this.manifestReadyTimer;
          const joined = manifest?.joined;
          const wake = joined && !joined.completion && !timer && sender?.id === chrome.runtime.id &&
            sender?.tab == null && sender?.url === chrome.runtime.getURL('background.js') &&
            this.downloadScanActivity.repeatsEmptyView(request.activity);
          const ownedAtEntry = pending();
          const keep = ownedAtEntry && sender?.id === chrome.runtime.id && sender?.tab == null &&
            sender?.url === chrome.runtime.getURL('background.js') &&
            this.downloadScanActivity.repeatsEmptyView(request.activity) && current();
          if (!keep && (!ownedAtEntry || pending())) client?.invalidate();
          let confirmed = false;
          try {
            const updated = this.downloadScanActivity.update(
              request.activity,
              this.resourcePageIdentity,
              this.mediaEpoch,
            );
            this.controller?.setDownloadActivity(request.activity);
            this.detector.refreshActivity();
            const snapshot = this.getSnapshot();
            confirmed = keep && updated && current() &&
              this.downloadScanActivity.ownsEmptyView(request.activity);
            // Hidden timers can wake in the same batch. Let a validated idle
            // notification service an overdue manifest before that batch.
            // It cannot satisfy, move or cancel the independent state backup.
            if (wake && updated && manifest?.publishDue && joined) {
              const { publishDue, dueAt, sequence, historyEdge } = manifest;
              const { deferred, body } = joined;
              const { arm, handle, scope, view } = deferred;
              const active = () => this.manifestReadyTimer === manifest &&
                this.manifestReadySequence === sequence && manifest.joined === joined &&
                !joined.completion && manifest.publishDue === publishDue && manifest.dueAt === dueAt &&
                historyEdge === scope.edge && manifest.historyEdge === historyEdge &&
                this.deferredManifestState === deferred && deferred.scope === scope &&
                arm?.allowRetry === true && deferred.arm === arm &&
                handle !== undefined && deferred.handle === handle && !deferred.sending &&
                view === this.doc.defaultView && this.doc.visibilityState === 'hidden' &&
                this.downloadScanActivity.ownsEmptyView(request.activity);
              if (active() && Number.isFinite(dueAt) && dueAt !== undefined &&
                  view.performance.now() >= dueAt) {
                queueMicrotask(() => {
                  try {
                    if (!active() || !this.canJoinHiddenState(scope) ||
                        !equalConsumerObservations(body, observeAgentStateOffer({
                          type: 'AGENT_STATE', ...this.getSnapshot(),
                        })) || !this.canJoinHiddenState(scope) || !active()) return;
                    publishDue(true);
                  } catch { /* Leave the original timer and state fallback in charge. */ }
                });
              }
            }
            return snapshot;
          } finally {
            if (keep && !confirmed && pending()) client?.invalidate();
          }
        }
        return this.getSnapshot();
      case 'AGENT_APPLY_SETTINGS':
        // Unstamped old pushes cannot override current settings. Never refresh
        // the page or discard a capture to upgrade this protocol.
        void this.loadSettings(true);
        return { version: 2, status: 'reopen-required' };
      case 'AGENT_APPLY_SETTINGS_V2': {
        const status = this.settingsReceipt.accept(request.receipt);
        if (status === 'resync') {
          try {
            const { authorityId, requestId, revision } = settingsOrderReceipt(request.receipt);
            const stamp = `${authorityId}:${revision}:${requestId}`;
            // The read itself can wake a retry of this same fanout delivery.
            if (this.lastSettingsResync !== stamp) {
              this.lastSettingsResync = stamp;
              void this.loadSettings(true);
            }
          } catch {
            // A malformed push can ask for a read, but cannot invalidate one.
            void this.loadSettings();
          }
          return { version: 2, status };
        }
        if (status === 'applied') {
          this.applySettings(this.settingsReceipt.current!.settings);
          await this.sendState();
        }
        return {
          version: 2,
          authorityId: request.receipt.authorityId,
          requestId: request.receipt.requestId,
          revision: request.receipt.revision,
          status,
        };
      }
    }
  }

  private handleSelectedMediaChange(media: MediaElementInfo | undefined): void {
    this.selectedElementId = media?.elementId;
    this.reconcileActiveMedia(this.playback.getMediaElements());
    this.scheduleState();
  }

  private reconcileActiveMedia(elements: readonly MediaElementInfo[]): void {
    const nextRouteKey = siteMediaRouteKey(this.doc.URL);
    const routeChanged = nextRouteKey !== this.routeKey;
    if (routeChanged) this.invalidateActiveMediaForRouteChange();
    const visibleVideoExists = elements.some(
      (element) => element.kind === 'video' && element.visibleArea > 0,
    );
    let selected = this.selectedElementId
      ? elements.find((element) => element.elementId === this.selectedElementId)
      : undefined;
    if (selected?.kind === 'video' && selected.visibleArea <= 0 && visibleVideoExists) {
      selected = undefined;
    }
    // PlaybackManager exposes only media admitted to the current route session.
    // In particular, a retained visible player from the previous Bilibili route
    // is absent until it has completed a real lifecycle/source handoff.
    if (!selected) selected = elements[0];
    if (selected?.elementId !== this.selectedElementId)
      this.selectedElementId = selected?.elementId;

    if (!selected) {
      if (this.awaitingPlayerRouteKey === nextRouteKey) return;
      if (!routeChanged && !this.activeMedia && !this.activeMediaIdentity) return;
      const hadPreviousMedia = this.activeMedia != null || this.activeMediaIdentity !== '';
      this.mediaEpoch += 1;
      this.artworkProviderIdentity = undefined;
      this.activeMedia = undefined;
      this.activeMediaIdentity = '';
      // Some SPAs remove the old player and insert its replacement in separate
      // tasks. Reset while the old identity is still known; otherwise the later
      // insertion looks like an initial player and could inherit its performance
      // discoveries on the unchanged URL.
      if (hadPreviousMedia && !routeChanged) this.detector.resetForMediaChange();
      this.resetCacheForMediaEpoch();
      return;
    }

    if (this.awaitingPlayerRouteKey === nextRouteKey) {
      // The route edge already advanced mediaEpoch. Bind the first stable player
      // to that epoch instead of creating a provisional second generation.
      this.awaitingPlayerRouteKey = undefined;
      this.activeMedia = createActiveMediaFingerprint(this.doc.URL, this.mediaEpoch, selected);
      this.activeMediaIdentity = activeMediaIdentityKey(this.activeMedia);
      return;
    }

    const candidate = createActiveMediaFingerprint(this.doc.URL, this.mediaEpoch, selected);
    const identity = activeMediaIdentityKey(candidate);
    if (identity === this.activeMediaIdentity) {
      this.activeMedia = candidate;
      return;
    }

    const hadPreviousMedia =
      routeChanged || this.activeMedia != null || this.activeMediaIdentity !== '';
    this.mediaEpoch += 1;
    this.artworkProviderIdentity = undefined;
    this.activeMedia = createActiveMediaFingerprint(this.doc.URL, this.mediaEpoch, selected);
    this.activeMediaIdentity = activeMediaIdentityKey(this.activeMedia);
    if (hadPreviousMedia) {
      // A same-URL player swap does not trigger MediaDetector's route reset.
      // Reset its document-scoped Resource Timing generation before publishing
      // this media epoch so stale performance/network provenance cannot be
      // reintroduced into the new snapshot.
      if (!routeChanged) this.detector.resetForMediaChange();
      this.resetCacheForMediaEpoch();
    } else {
      this.lastResetMediaEpoch = this.mediaEpoch;
    }
  }

  private invalidateActiveMediaForRouteChange(resetBeforeScan?: () => void): boolean {
    const nextRouteKey = siteMediaRouteKey(this.doc.URL);
    if (nextRouteKey === this.routeKey) return false;
    this.routeKey = nextRouteKey;
    this.artworkProviderIdentity = undefined;
    this.playback.beginRouteTransition(this.doc.URL);
    this.awaitingPlayerRouteKey = nextRouteKey;
    this.selectedElementId = undefined;
    this.activeMedia = undefined;
    this.activeMediaIdentity = '';
    this.mediaEpoch += 1;
    if (resetBeforeScan) resetBeforeScan();
    else this.detector.resetForMediaChange();
    this.resetCacheForMediaEpoch();
    return true;
  }

  private resetCacheForMediaEpoch(): void {
    if (this.lastResetMediaEpoch === this.mediaEpoch) return;
    this.lastResetMediaEpoch = this.mediaEpoch;
    this.resourceSnapshotKey = undefined;
    this.lastResourcePushKey = undefined;
    this.lastResourcePushOwner = undefined;
    this.invalidateResourceHistoryAdoption();
    this.cancelRestartAtBeginning();
    const runtime = this.cacheCapture as MseCacheCaptureRuntime & {
      resetForMediaChange?: (media?: string | MseCacheMediaIdentity) => void;
    };
    if (typeof runtime.resetForMediaChange === 'function') {
      runtime.resetForMediaChange(this.cacheMediaIdentity(this.activeMedia));
    } else {
      runtime.resetForNavigation();
    }
    this.controller?.resetForNavigation(this.resourceContext());
  }

  private async startCacheCapture(
    request: Extract<AgentRequest, { type: 'AGENT_START_MSE_CACHE_CAPTURE' }>,
  ): Promise<AgentSnapshot> {
    if (isYouTubePage(this.doc.URL)) throw new Error('YouTube 缓存下载暂未开放。');
    if (!(await this.waitForNavigationSync())) this.assertLive();
    this.playback.refresh();
    if (!(await this.waitForNavigationSync())) this.assertLive();

    if (request.expectedPageUrl && request.expectedPageUrl !== this.doc.URL) {
      throw new Error('页面已切换，已取消过期的缓存捕获请求');
    }
    const activeMedia = this.activeMedia;
    if (
      request.expectedMedia &&
      !sameActiveMediaIdentity(request.expectedMedia, activeMedia, true)
    ) {
      throw new Error('播放器已切换，已取消过期的缓存捕获请求');
    }

    this.resetCacheForMediaEpoch();
    const mediaIdentity = this.cacheMediaIdentity(activeMedia);
    const startOptions: Parameters<MseCacheCaptureRuntime['start']>[0] = {
      sessionId: request.sessionId,
      title: request.title,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(request.hookSupported == null ? {} : { hookSupported: request.hookSupported }),
      pageUrl: this.doc.URL,
      ...(activeMedia?.sourceUrl ? { targetSourceUrl: activeMedia.sourceUrl } : {}),
      ...(mediaIdentity ? { mediaIdentity } : {}),
    };
    this.cacheCapture.start(startOptions);
    this.detector.refreshActivity();
    this.controller?.openCache();
    if (request.restartAtBeginning) {
      this.restartAtBeginning(request.sessionId, activeMedia);
    } else if (activeMedia && isMainMediaAtBeginning(this.playback.getMediaElements(), 0.25, activeMedia) &&
        this.confirmRestartPosition(activeMedia, false)) {
      this.cacheCapture.markStartedAtBeginning();
    }
    return this.getSnapshot();
  }

  private cacheMediaIdentity(
    media: ActiveMediaFingerprint | undefined,
  ): MseCacheMediaIdentity | undefined {
    if (!media) return undefined;
    return {
      pageUrl: this.doc.URL,
      routeKey: media.routeKey,
      mediaEpoch: media.mediaEpoch,
      elementId: media.elementId,
      frameId: media.frameId,
      ...(media.sourceUrl ? { sourceUrl: media.sourceUrl } : {}),
      ...(media.duration == null ? {} : { duration: media.duration }),
      ...(media.width == null ? {} : { width: media.width }),
      ...(media.height == null ? {} : { height: media.height }),
    };
  }

  private applySettings(settings: AppSettings): void {
    if (this.destroyed) return;
    this.agentCommitClient?.invalidate();
    const wasDisabled = isYouTubePage(this.doc.URL) && this.settings.youtubeEnabled === false;
    this.settings = mergeDeepSettings(cloneDefaultSettings(), settings);
    this.playback.applySettings(this.settings.playback);
    this.controller?.applySettings(
      this.settings.themeMode,
      isYouTubePage(this.doc.URL) && settings.youtubeEnabled === false
        ? { ...this.settings.playback, showController: false }
        : this.settings.playback,
    );
    if (isYouTubePage(this.doc.URL) && settings.youtubeEnabled === false) {
      this.detector.stop();
      this.playback.stop();
    } else if (wasDisabled) {
      this.playback.start();
      this.detector.start();
    }
    this.cacheCapture.applyTheme(this.settings.themeMode);
    this.cacheCapture.applyDownloadSaveAs(this.settings.download.saveAs);
    this.scheduleIntegrityCheck();
  }

  private resourceContext(): FloatingResourceContext {
    return {
      navigationEpoch: this.navigationEpoch,
      mediaEpoch: this.mediaEpoch,
      pageIdentity: this.resourcePageIdentity,
    };
  }

  private isBackgroundScanIdle(): boolean {
    const route = siteMediaRouteKey(this.doc.URL);
    if (
      this.destroyed ||
      route !== this.resourcePageIdentity ||
      !this.downloadScanActivity.isIdle(route, this.mediaEpoch) ||
      this.playback.hasPlayingMedia() ||
      this.cacheCapture.hasScanActivity()
    )
      return false;
    const merge = this.mergeDockView;
    return (
      !merge ||
      merge.state === 'completed' ||
      merge.state === 'cancelled' ||
      merge.state === 'failed'
    );
  }

  private isCurrentResourceContext(context: FloatingResourceContext): boolean {
    return (
      !this.destroyed &&
      context.navigationEpoch === this.navigationEpoch &&
      context.mediaEpoch === this.mediaEpoch &&
      context.pageIdentity === this.resourcePageIdentity &&
      context.pageIdentity === siteMediaRouteKey(this.doc.URL)
    );
  }

  private isCurrentRouteSession(
    context: Pick<FloatingResourceContext, 'navigationEpoch' | 'pageIdentity'>,
  ): boolean {
    return (
      !this.destroyed &&
      context.navigationEpoch === this.navigationEpoch &&
      context.pageIdentity === this.resourcePageIdentity &&
      context.pageIdentity === siteMediaRouteKey(this.doc.URL)
    );
  }

  private synchronizeResourceNavigationGeneration(): boolean {
    const pageIdentity = siteMediaRouteKey(this.doc.URL);
    if (pageIdentity === this.resourcePageIdentity) return false;
    this.resourcePageIdentity = pageIdentity;
    this.navigationEpoch += 1;
    this.resourceSnapshotKey = undefined;
    this.lastResourcePushKey = undefined;
    this.lastResourcePushOwner = undefined;
    this.invalidateResourceHistoryAdoption();
    this.controller?.resetForNavigation(this.resourceContext());
    return true;
  }

  private normalizeResourceSnapshot(
    snapshot: MediaDockResourceSnapshot,
    context: FloatingResourceContext,
    sequence: number,
  ): MediaDockResourceSnapshot {
    return {
      status: snapshot.status,
      products: snapshot.products,
      navigationEpoch: context.navigationEpoch,
      mediaEpoch: context.mediaEpoch,
      sequence,
      pageIdentity: context.pageIdentity,
      ...(snapshot.revision ? { revision: snapshot.revision } : {}),
      ...(snapshot.message ? { message: snapshot.message } : {}),
      ...(snapshot.error ? { error: snapshot.error } : {}),
      ...(snapshot.youtube ? { youtube: snapshot.youtube } : {}),
    };
  }

  private snapshotMatchesResourceContext(
    snapshot: MediaDockResourceSnapshot,
    context: FloatingResourceContext,
  ): boolean {
    if (snapshot.pageIdentity && snapshot.pageIdentity !== context.pageIdentity) return false;
    if (snapshot.mediaEpoch != null && snapshot.mediaEpoch !== context.mediaEpoch) return false;
    return true;
  }

  private invalidateResourceHistoryAdoption(): void {
    this.resourceHistoryEpoch = {};
    this.resourceHistoryAdoption = undefined;
  }

  private applyPushedResourceSnapshot(
    snapshot: MediaDockResourceSnapshot,
    fromBackground = false,
    deferIfHidden = false,
    discoverForHidden = false,
    continueHiddenRead = false,
    keepQueuedInitialRead = false,
  ): true | undefined {
    if (this.destroyed) return;
    // A background push may have been queued before a newer GET completed, and
    // MV3 worker restarts reset producer-local counters. Treat every push as a
    // URL-free invalidation signal and re-read the current tab through the
    // request/response channel instead of ever applying an unbound payload.
    const context = this.resourceContext();
    if (!this.snapshotMatchesResourceContext(snapshot, context)) return;
    const priorEpoch = this.resourceHistoryEpoch;
    this.invalidateResourceHistoryAdoption();
    const read = this.pendingManifestDetectorRead;
    let coveredRequest: ManifestDetectorRead | undefined;
    if (read) {
      const prior = read.invalidation;
      const { revision, navigationEpoch, requestSequence } = snapshot;
      // Track even duplicate revisions. A later notification, missing stamp,
      // or separate history invalidation prevents the in-flight reply covering it.
      read.invalidation = false;
      // A complete, empty notice can have been queued before discovery
      // started. It cannot attest the request or its catalog. Keep the
      // invalidation and the controller's outstanding first read separately.
      if (prior === undefined && read.historyEpoch === priorEpoch && read.deferredRequestSent &&
          this.hiddenDiscoveryInFlight && fromBackground && deferIfHidden &&
          !discoverForHidden && !continueHiddenRead && snapshot.status === 'ready' &&
          snapshot.pendingHistoryScanNonce === undefined && snapshot.pendingHistoryReadNonce === undefined &&
          snapshot.pageIdentity === context.pageIdentity && snapshot.mediaEpoch === context.mediaEpoch &&
          context.pageIdentity.startsWith('bilibili:') &&
          Array.isArray(snapshot.products) && snapshot.products.length === 0 &&
          typeof revision === 'string' && revision.length > 0 &&
          typeof navigationEpoch === 'number' && Number.isSafeInteger(navigationEpoch) && navigationEpoch >= 0 &&
          typeof requestSequence === 'number' && Number.isSafeInteger(requestSequence) && requestSequence > 0) {
        const epoch = this.resourceHistoryEpoch;
        try {
          if (this.doc === document && isTopFrame() && read.current() &&
              !this.destroyed && !this.historyDiscoveryRetired && this.doc.visibilityState === 'hidden' &&
              !this.navigationSending && !this.pendingNavigation &&
              this.pendingManifestDetectorRead === read && this.hiddenDiscoveryInFlight &&
              this.resourceHistoryEpoch === epoch && read.invalidation === false) {
            read.deferredReadyEpoch = epoch;
            return;
          }
        } catch { /* Fall through to the ordinary resource request. */ }
      }
      // The draft has no catalog to adopt. Keep the existing discovery
      // obligation only for its unopened view. A failed or late reply
      // still takes the normal refresh fallback.
      if (prior === undefined && read.historyEpoch === priorEpoch && read.deferredRequestSent &&
          this.hiddenDiscoveryInFlight && fromBackground && snapshot.status === 'loading' &&
          snapshot.pendingHistoryScanNonce === read.nonce && snapshot.pendingHistoryReadNonce === undefined &&
          !deferIfHidden && !discoverForHidden && !continueHiddenRead &&
          snapshot.pageIdentity === context.pageIdentity && snapshot.mediaEpoch === context.mediaEpoch &&
          Array.isArray(snapshot.products) && snapshot.products.length === 0 &&
          typeof revision === 'string' && revision.length > 0 &&
          typeof navigationEpoch === 'number' && Number.isSafeInteger(navigationEpoch) && navigationEpoch >= 0 &&
          typeof requestSequence === 'number' && Number.isSafeInteger(requestSequence) && requestSequence > 0) {
        const epoch = this.resourceHistoryEpoch;
        try {
          if (read.current() && this.pendingManifestDetectorRead === read && this.hiddenDiscoveryInFlight &&
              this.resourceHistoryEpoch === epoch && this.doc.visibilityState === 'hidden') {
            read.invalidation = { epoch, navigation: navigationEpoch, sequence: requestSequence, revision };
            return;
          }
          // Only the exact empty draft of the active hidden discovery may
          // wait on an independently checked, adjacent initial read.
          if (read.keepInitialRead && this.pendingManifestDetectorRead === read &&
              this.hiddenDiscoveryInFlight && this.resourceHistoryEpoch === epoch &&
              read.invalidation === false && !this.navigationSending && !this.pendingNavigation) {
            const stamp = { epoch, navigation: navigationEpoch, sequence: requestSequence, revision };
            read.invalidation = stamp;
            let kept = false;
            try {
              kept = read.keepInitialRead() && this.pendingManifestDetectorRead === read &&
                this.hiddenDiscoveryInFlight && read.invalidation === stamp && this.resourceHistoryEpoch === epoch;
              if (kept) return;
            } finally {
              if (!kept && read.invalidation === stamp) read.invalidation = false;
            }
          }
        } catch { /* Unknown ownership needs the ordinary refresh. */ }
      }
      if (
        prior !== false && (prior?.epoch ?? read.historyEpoch) === priorEpoch &&
        fromBackground && snapshot.pendingHistoryScanNonce === undefined && snapshot.pendingHistoryReadNonce === read.nonce &&
        snapshot.status === 'ready' && snapshot.pageIdentity === context.pageIdentity &&
        snapshot.mediaEpoch === context.mediaEpoch && !!revision &&
        typeof navigationEpoch === 'number' && Number.isSafeInteger(navigationEpoch) && navigationEpoch >= 0 &&
        typeof requestSequence === 'number' && Number.isSafeInteger(requestSequence) && requestSequence >= 0 &&
        (!prior || (prior.navigation === navigationEpoch && prior.revision === revision))
      ) {
        read.invalidation = { epoch: this.resourceHistoryEpoch, navigation: navigationEpoch,
          sequence: Math.max(prior?.sequence ?? 0, requestSequence), revision };
        coveredRequest = read;
      }
    }
    const key = resourceSnapshotSemanticKey(snapshot);
    if (key === this.resourceSnapshotKey || key === this.lastResourcePushKey) return;
    const controller = this.controller;
    if (!controller) return;
    // The transition has already invalidated history. Only preserve a read
    // owed by this unopened view, without adopting a catalog or a revision.
    if (keepQueuedInitialRead && fromBackground && !deferIfHidden && !discoverForHidden &&
        !continueHiddenRead && !read && snapshot.status === 'loading' &&
        !Object.hasOwn(snapshot, 'mediaEpoch') && snapshot.pageIdentity === context.pageIdentity &&
        context.pageIdentity.startsWith('bilibili:') && typeof snapshot.revision === 'string' &&
        snapshot.revision.length > 0 && Array.isArray(snapshot.products) && !snapshot.products.length &&
        snapshot.pendingHistoryReadNonce === undefined && snapshot.pendingHistoryScanNonce === undefined &&
        Number.isSafeInteger(snapshot.navigationEpoch) && Number(snapshot.navigationEpoch) >= 0 &&
        Number.isSafeInteger(snapshot.requestSequence) && Number(snapshot.requestSequence) > 0 &&
        snapshot.sequence === snapshot.requestSequence) {
      const epoch = this.resourceHistoryEpoch;
      const manifest = this.manifestReadyTimer;
      const current = () => manifest && this.manifestReadyTimer === manifest &&
        this.manifestReadySequence === manifest.sequence && this.controller === controller &&
        this.doc.visibilityState === 'hidden' && this.isCurrentResourceContext(context) &&
        !this.navigationSending && !this.pendingNavigation && !this.pendingManifestDetectorRead &&
        !this.hiddenDiscoveryInFlight && !this.mergeDockView && !this.historyDiscoveryRetired &&
        this.resourceSnapshotSequence === 0 && this.resourceSnapshotKey === undefined &&
        this.lastResourcePushKey === undefined && this.resourceHistoryEpoch === epoch;
      try {
        if (this.doc === document && isTopFrame() && current() && !this.cacheCapture.hasScanActivity() &&
            this.readPendingHistoryManifestScan()?.mediaEpoch === context.mediaEpoch &&
            controller.hasDeferredInitialRead?.(context) && current()) return;
      } catch { /* Unknown ownership requires an ordinary read. */ }
    }
    // The pending hidden discovery already owns the refresh obligation.
    // Keep the invalidation above, but do not turn its own empty notice into
    // a competing card request. Opening the view still requires a fresh GET.
    if (coveredRequest?.deferredRequestSent && this.hiddenDiscoveryInFlight &&
        !deferIfHidden && !discoverForHidden && !continueHiddenRead &&
        typeof snapshot.revision === 'string' && Number(snapshot.requestSequence) > 0 &&
        Array.isArray(snapshot.products) && snapshot.products.length === 0) {
      const stamp = coveredRequest.invalidation;
      try {
        if (stamp && coveredRequest.current() &&
            this.pendingManifestDetectorRead === coveredRequest && this.hiddenDiscoveryInFlight &&
            this.resourceHistoryEpoch === stamp.epoch && coveredRequest.invalidation === stamp &&
            this.controller === controller && this.doc.visibilityState === 'hidden') return;
        if (stamp && this.pendingManifestDetectorRead === coveredRequest &&
            coveredRequest.invalidation === stamp && this.resourceHistoryEpoch === stamp.epoch &&
            coveredRequest.keepInitialRead?.()) return;
      } catch { /* A lost owner needs the ordinary invalidation below. */ }
    }
    // Remember only the need to read. No pushed grants, products or revision
    // are adopted while the initial resource view is waiting.
    const discovery = discoverForHidden && !deferIfHidden && snapshot.status === 'loading' &&
      Number.isSafeInteger(snapshot.requestSequence) && Number(snapshot.requestSequence) > 0 &&
      Number.isSafeInteger(snapshot.navigationEpoch) && Number(snapshot.navigationEpoch) >= 0;
    if (
      fromBackground && (discovery || (deferIfHidden && !discoverForHidden && snapshot.status === 'ready')) &&
      !read && !this.historyDiscoveryRetired &&
      this.resourceSnapshotSequence === 0 && this.resourceSnapshotKey === undefined &&
      this.lastResourcePushKey === undefined && !this.mergeDockView &&
      Array.isArray(snapshot.products) && snapshot.products.length === 0 &&
      typeof snapshot.revision === 'string' && snapshot.revision.length > 0 &&
      snapshot.pendingHistoryReadNonce === undefined && snapshot.pendingHistoryScanNonce === undefined &&
      snapshot.pageIdentity === context.pageIdentity &&
      snapshot.mediaEpoch === context.mediaEpoch && context.pageIdentity.startsWith('bilibili:')
    ) {
      try {
        if (
          this.doc === document && isTopFrame() && this.isCurrentResourceContext(context) &&
          this.canCoalesceHistoryDiscovery(this.doc.URL) && !this.cacheCapture.hasScanActivity() &&
          (continueHiddenRead
            ? discovery && this.readPendingHistoryManifestScan()?.mediaEpoch === context.mediaEpoch &&
              controller.hasDeferredInitialRead?.(context)
            : controller.deferInitialResourceRead?.(context))
        ) return discovery ? true : undefined;
      } catch {
        // Unknown local state must not lose an invalidation.
      }
    }
    this.lastResourcePushKey = key;
    this.lastResourcePushOwner = this.resourceHistoryEpoch;
    // This is invalidation of a snapshot already produced by the background,
    // not a user request to supersede an in-flight scan. Forcing another scan
    // here feeds its own result back into scanning and invalidates SCAN_TAB.
    if (coveredRequest) controller.refreshResources(false, undefined, undefined, coveredRequest);
    else controller.refreshResources(false);
    return;
  }

  private async refreshDockResources(
    force = false,
    manifestRefresh?: true,
    historyManifest?: ObservedHistoryManifestScan,
  ): Promise<void> {
    const activity = this.workflowActivity.begin('resources');
    try {
      this.assertLive();
      const context = this.resourceContext();
      const sequence = ++this.resourceSnapshotSequence;
      const pushOwner = this.lastResourcePushOwner;
      this.invalidateResourceHistoryAdoption();
      const historyEpoch = this.resourceHistoryEpoch;
      const controller = this.controller;
      const capture = controller?.captureResourceResponse;
      const owner =
        typeof capture === 'function' &&
        capture === FloatingPlaybackController.prototype.captureResourceResponse
          ? capture.call(controller!)
          : undefined;
      const documentBefore =
        owner && context.pageIdentity.startsWith('bilibili:')
          ? readAgentIsolatedDocumentIdentity()
          : undefined;
      let detectorRead: ManifestDetectorRead | undefined;
      if (force && manifestRefresh && historyManifest && validAgentCommitNonce(historyManifest.nonce)) {
        const pageUrl = this.doc.URL;
        const edge = this.readNativeHistoryEdgeObservation();
        const current = () => edge !== undefined && historyManifest.edgeSequence === edge.sequence &&
          !this.historyDiscoveryRetired && sequence === this.resourceSnapshotSequence &&
          historyManifest.sequence === this.manifestReadySequence &&
          historyManifest.mediaEpoch === context.mediaEpoch && this.isCurrentResourceContext(context) &&
          this.doc.URL === pageUrl &&
          historyManifest.timeOrigin === this.doc.defaultView?.performance.timeOrigin &&
          this.canCoalesceHistoryDiscovery(pageUrl) && this.readNativeHistoryEdgeObservation() === edge;
        if (current()) {
          detectorRead = { nonce: historyManifest.nonce, current, historyEpoch };
          this.pendingManifestDetectorRead = detectorRead;
        }
      }
      let response: ApiResponse<MediaDockResourceSnapshot> | undefined;
      try {
        response = (await chrome.runtime.sendMessage({
          type: 'GET_MEDIA_DOCK_RESOURCES',
          ...(!manifestRefresh && context.pageIdentity.startsWith('bilibili:') &&
            siteMediaRouteKey(this.doc.URL) === context.pageIdentity && { readPageUrl: this.doc.URL }),
          ...(force ? { force: true } : {}),
          ...(force && manifestRefresh ? { manifestRefresh } : {}),
          ...(detectorRead ? { historyManifestNonce: detectorRead.nonce } : {}),
        })) as ApiResponse<MediaDockResourceSnapshot> | undefined;
        if (!response?.ok) throw new Error(response?.error || '无法刷新常规下载资源');
        if (!this.isCurrentResourceContext(context)) return;
        if (!this.snapshotMatchesResourceContext(response.data, context)) {
          throw new Error('页面媒体已更新，请刷新资源列表。');
        }
        if (isTransientDockSnapshot(response.data)) {
          throw new Error(response.data.error || response.data.message || '页面媒体正在更新');
        }
      } catch (error) {
        // Leave later deliveries eligible to retry only this read's invalidation.
        if (
          pushOwner &&
          this.lastResourcePushOwner === pushOwner &&
          controller === this.controller &&
          sequence === this.resourceSnapshotSequence &&
          this.isCurrentResourceContext(context)
        ) {
          this.lastResourcePushOwner = undefined;
          this.lastResourcePushKey = undefined;
        }
        throw error;
      } finally {
        if (detectorRead && this.pendingManifestDetectorRead === detectorRead)
          this.pendingManifestDetectorRead = undefined;
      }
      if (!controller || this.controller !== controller) return;
      const key = resourceSnapshotSemanticKey(response.data);
      const snapshot = this.normalizeResourceSnapshot(response.data, context, sequence);
      if (
        (owner ? owner.apply(snapshot) : controller.setResourceSnapshot(snapshot)) === true &&
        this.controller === controller &&
        this.isCurrentResourceContext(context)
      ) {
        this.resourceSnapshotKey = key;
        if (
          owner &&
          documentBefore?.complete &&
          response.data.status === 'ready' &&
          response.data.pageIdentity === context.pageIdentity &&
          response.data.mediaEpoch === context.mediaEpoch
        ) {
          try {
            const stamp = Object.getOwnPropertyDescriptor(response.data, 'historyPublicationId');
            if (!stamp?.enumerable || !Object.hasOwn(stamp, 'value')) return;
            const publicationId: unknown = stamp.value;
            if (!validAgentCommitNonce(publicationId)) return;
            const invalidation = detectorRead?.invalidation;
            const covered = detectorRead && invalidation && this.resourceHistoryEpoch === invalidation.epoch &&
              response.data.navigationEpoch === invalidation.navigation &&
              response.data.revision === invalidation.revision &&
              typeof response.data.requestSequence === 'number' && Number.isSafeInteger(response.data.requestSequence) &&
              response.data.requestSequence > invalidation.sequence && detectorRead.current();
            const adoptedEpoch = covered ? invalidation.epoch : historyEpoch;
            const current = () => {
              const now = readAgentIsolatedDocumentIdentity();
              return (
                now.complete &&
                now.pageUrl === documentBefore.pageUrl &&
                Object.is(now.timeOrigin, documentBefore.timeOrigin) &&
                this.resourceHistoryEpoch === adoptedEpoch &&
                this.controller === controller &&
                this.doc === document &&
                this.isCurrentResourceContext(context) &&
                owner.current()
              );
            };
            if (current()) {
              this.resourceHistoryAdoption = { publicationId, current };
              if (covered && detectorRead) owner.consumeInvalidation(detectorRead);
            }
          } catch {
            // Optional evidence must not change an already adopted business response.
          }
        }
      }
    } finally {
      this.workflowActivity.end(activity);
    }
  }

  private async downloadDockProduct(
    token: string,
    mode: MediaDockProductDownloadMode,
    qualityToken?: string,
  ): Promise<void> {
    this.assertLive();
    const response = (await chrome.runtime.sendMessage({
      type: 'DOWNLOAD_MEDIA_DOCK_PRODUCT',
      token,
      mode,
      ...(qualityToken ? { qualityToken } : {}),
    })) as ApiResponse<MediaProductDownloadResult> | undefined;
    if (!response?.ok) throw new Error(response?.error || '无法下载所选视频资源');
    if (response.data.mode !== 'download') return;
    const failed = response.data.downloads.find((record) => record.state === 'interrupted');
    if (failed) {
      throw new Error(
        failed.error
          ? `常规下载未能启动：${failed.error}`
          : '常规下载未能启动；可切换到缓存下载重试',
      );
    }
  }

  private applyMergeDockView(view: MergeDockView, open: boolean): void {
    if (this.destroyed) return;
    if (!shouldAcceptMergeDockView(this.mergeDockView, view, { allowTaskChange: open })) return;
    this.mergeDockView = { ...view };
    this.detector.refreshActivity();
    const controller = this.controller as
      | (FloatingPlaybackController & {
          openMerge?: (snapshot: MergeDockView) => void;
          setMergeSnapshot?: (snapshot: MergeDockView) => void;
        })
      | undefined;
    if (!controller) return;
    if (open && controller.openMerge) controller.openMerge(this.mergeDockView);
    else controller.setMergeSnapshot?.(this.mergeDockView);
  }

  private async runMergeDockAction(token: string, action: MergeDockAction): Promise<void> {
    this.assertLive();
    const reply = chrome.runtime.sendMessage({
      type: 'RUN_MERGE_DOCK_ACTION',
      token,
      action,
    }) as Promise<ApiResponse<MergeDockView> | undefined>;
    // This bounds only the UI's response wait. It is neither a stopped ACK nor
    // authority to cancel/release the owned background operation or send it again.
    const response = action === 'cancel' ? await this.waitForCancelReply(reply) : await reply;
    if (!response?.ok) throw new Error(response?.error || '无法执行合并下载操作');
    this.applyMergeDockView(response.data, false);
  }

  private async waitForCancelReply<T>(reply: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelWait!: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      cancelWait = () => reject(new Error('页面已关闭，取消结果尚未确认。'));
      this.cancelReplyWaiters.add(cancelWait);
      timer = setTimeout(
        () => reject(new Error('取消请求的回复超时，结果尚未确认；请检查任务状态后重试。')),
        25_000,
      );
    });
    try {
      // The race observes late rejection but never applies a late response.
      // Independent authoritative state notifications remain revision-checked.
      return await Promise.race([reply, interrupted]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.cancelReplyWaiters.delete(cancelWait);
    }
  }

  /**
   * Apply choices that do not need a File System Access prompt in place. A
   * A new directory grant belongs to the extension origin, so its picker uses
   * a top-level extension surface with a fresh user gesture. Shadow DOM itself
   * is not the browser security boundary; cross-origin context and handle
   * ownership prevent embedding this authorization in a third-party frame.
   */
  private async changeMergeDockPathMode(token: string, mode: MergeDockPathChoice): Promise<void> {
    this.assertLive();
    if (mode === 'custom') {
      await this.openMergeDirectoryPicker(token);
      return;
    }
    const response = (await chrome.runtime.sendMessage({
      type: 'SET_MERGE_DOCK_PATH_MODE',
      token,
      mode,
    })) as ApiResponse<MergeDockView> | undefined;
    if (!response?.ok) throw new Error(response?.error || '无法更改保存位置');
    this.applyMergeDockView(response.data, false);
  }

  /** Ask the Service Worker to open the trusted top-level directory picker. */
  private async openMergeDirectoryPicker(token: string): Promise<void> {
    this.assertLive();
    const response = (await chrome.runtime.sendMessage({
      type: 'OPEN_MERGE_DIRECTORY_PICKER',
      token,
    })) as ApiResponse<unknown> | undefined;
    if (!response?.ok) throw new Error(response?.error || '无法打开保存位置窗口');
  }

  private loadSettings(refreshAfterCurrent = false): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (this.settingsRead) {
      this.settingsReadDirty ||= refreshAfterCurrent;
      return this.settingsRead;
    }
    const activity = this.workflowActivity.begin('settings');
    // Publish ownership before dispatch: a synchronous invalidation joins this
    // read and marks it dirty instead of starting a competing finally handler.
    let adopt!: (operation: Promise<void>) => void;
    const pending = new Promise<void>((resolve) => { adopt = resolve; });
    this.settingsRead = pending;
    const read = async () => {
      do {
        this.settingsReadDirty = false;
        const authorityAtStart = this.settingsReceipt.authorityId;
        try {
          const response = (await chrome.runtime.sendMessage({ type: 'GET_SETTINGS_V2' })) as
            ApiResponse<SettingsOrderView> | undefined;
          if (this.destroyed || this.settingsReadDirty || !response?.ok) continue;
          if (response.data.status !== 'ready') continue;
          const { receipt } = response.data;
          const currentAuthority = this.settingsReceipt.authorityId;
          if (currentAuthority !== authorityAtStart && currentAuthority !== receipt.authorityId) {
            // A push supplied the first authority while this GET was in flight.
            this.settingsReadDirty = true;
            continue;
          }
          if (this.settingsReceipt.accept(receipt, true) === 'applied')
            this.applySettings(this.settingsReceipt.current!.settings);
        } catch {
          // Fail closed with existing live settings; never admit an unstamped reply.
        }
      } while (!this.destroyed && this.settingsReadDirty);
    };
    adopt(read().finally(() => {
      this.settingsRead = undefined;
      this.workflowActivity.end(activity);
      // Keep an invalidation received after the last reply but before cleanup.
      if (this.settingsReadDirty && !this.destroyed) return this.loadSettings();
      this.settingsReadDirty = false;
    }));
    return pending;
  }

  private publishDetectedState(): void {
    // Detector mutations already converge through its scan debounce. Avoid a
    // second timer (and a second hidden-page throttle) for the completed batch.
    // The shared state drain still waits for navigation and coalesces senders.
    if (this.destroyed) return;
    this.clearStateTimer();
    void this.sendState();
  }

  private scheduleState(playbackOnly = false, refreshOwner?: object): void {
    this.pairedStateRetry = undefined;
    this.agentCommitClient?.invalidate();
    const view = this.doc.defaultView;
    if (this.destroyed || !view) return;
    const refresh = this.scanRecoveryRefresh;
    if (this.stateTimer) {
      delete this.stateTimer.initialReadmission;
      delete this.stateTimer.completionRecovery;
      delete this.stateTimer.continuation;
      const comparison = this.stateTimer.comparison;
      if (comparison) {
        if (playbackOnly && refreshOwner === comparison && !comparison.notified) comparison.notified = true;
        else delete this.stateTimer.comparison;
      }
      if (playbackOnly && refresh === refreshOwner && refresh?.timer === this.stateTimer && !refresh.notified) {
        // Only this scan's own playback notification can share the original
        // deadline. Other notifications still disarm the recovery.
        refresh.notified = true;
        return;
      }
      this.stateTimer.playbackOnly = false;
      delete this.stateTimer.scanRecovery;
      return;
    }
    const timer: StateTimer = {
      playbackOnly,
      handle: view.setTimeout(() => {
        if (this.stateTimer !== timer) return;
        this.stateTimer = undefined;
        // A recovery already on the wire may cover this deadline. Detach
        // the fired timer so a fresh playback notification owns a new one.
        const flight = this.scanRecoveryFlight;
        if (!this.stateDirty && flight?.timer === timer && flight.scope === timer.scanRecovery) {
          flight.fallbackDue = true;
          return;
        }
        if ((timer.scanRecovery?.readmittedBody || timer.continuation?.readmittedBody) &&
            this.joinDueHiddenManifest(timer)) return;
        if (timer.initialReadmission?.supersededBy && this.keepSupersededPlaybackBackup(timer)) return;
        void this.sendState(undefined, true);
      }, STATE_PUBLICATION_DEBOUNCE_MS),
    };
    this.stateTimer = timer;
    if (playbackOnly && refresh && refresh === refreshOwner && !refresh.timer) {
      refresh.timer = timer;
      refresh.notified = true;
    }
  }

  private clearStateTimer(): void {
    const timer = this.stateTimer;
    this.stateTimer = undefined;
    if (timer) this.doc.defaultView?.clearTimeout(timer.handle);
  }

  // An overdue playback callback can run after the next same-document edge,
  // before its scan. Keep only the old edge's bounded backup. Do not join the
  // new manifest or transfer a recovery ID, body or publication to it.
  private keepSupersededPlaybackBackup(timer: StateTimer): boolean {
    const initial = timer.initialReadmission;
    const next = initial?.supersededBy;
    const edge = next?.historyEdge;
    const pair = next?.historyPair;
    const recovery = timer.scanRecovery;
    const body = recovery?.readmittedBody;
    const view = this.doc.defaultView;
    if (!initial || !next || !edge || !pair || !view || !recovery || !body?.complete ||
        body.identities.length || !next.deferredDiscovery || !next.publishDue ||
        next.dueAt === undefined || !Number.isFinite(next.dueAt)) return false;
    const { manifest: old, controller, media, documentKey, elementId, lifecycleGeneration } = initial;
    const { pageUrl, navigationEpoch, mediaEpoch } = recovery;
    const { handle, dueAt, deferredDiscovery, publishDue } = next;
    const scope = { pageUrl, navigationEpoch, mediaEpoch, edge };
    const deferred: DeferredManifestState = {
      view, handle: undefined, readmission: true, scope: { ...scope, edge: initial.edge },
    };
    const owned = (expected?: DeferredManifestState) =>
      this.deferredManifestState === expected && !this.scanRecoveryFlight && !this.readySync &&
      this.pendingReadyPageUrl === undefined && !this.pendingNavigation && !this.navigationSending &&
      !this.stateDirty && !this.stateSync && !this.stateTimer && !this.pendingTimerStatePublication &&
      !this.pendingManifestDetectorRead && !this.hiddenDiscoveryInFlight && !this.manifestPublicationPending &&
      !this.destroyed && !this.historyDiscoveryRetired && !this.mergeDockView &&
      this.resourceSnapshotSequence === 0 && this.doc === document && isTopFrame() && this.doc.defaultView === view &&
      this.doc.visibilityState === 'hidden' && this.controller === controller &&
      this.activeMediaIdentity === media && this.artworkDocumentKey === documentKey &&
      this.activeMedia?.elementId === elementId && this.activeMedia.lifecycleGeneration === lifecycleGeneration &&
      this.mediaEpoch === mediaEpoch && this.navigationEpoch === navigationEpoch &&
      timer.initialReadmission === initial && timer.scanRecovery === recovery &&
      initial.recovery === recovery && recovery.readmittedBody === body && !recovery.requested &&
      recovery.pageUrl === pageUrl && recovery.navigationEpoch === navigationEpoch &&
      recovery.mediaEpoch === mediaEpoch &&
      !recovery.offer && !recovery.completionComparison && timer.playbackOnly &&
      !timer.completionRecovery && !timer.continuation && !timer.comparison &&
      initial.manifest === old && old.historyEdge === initial.edge && old.historyPair === initial.pair &&
      old.handle === initial.handle && old.dueAt === initial.deadline && old.sequence === initial.sequence &&
      old.publishDue === initial.publish && old.deferredDiscovery === initial.discovery &&
      !old.joined && !old.recoveredState && !old.timerPublication &&
      initial.pair.pageUrl === pageUrl && initial.pair.navigationEpoch === navigationEpoch &&
      initial.pair.mediaEpoch === mediaEpoch && initial.edge.sequence === recovery.edgeSequence &&
      initial.supersededBy === next && next.validatedPrevious === true && next.cid === initial.cid &&
      old.cid === initial.cid && next.sequence === old.sequence + 1 && edge.sequence === initial.edge.sequence + 1 &&
      next.historyEdge === edge && next.historyPair === pair && next.handle === handle && next.dueAt === dueAt &&
      next.publishDue === publishDue && next.deferredDiscovery === deferredDiscovery &&
      pair.pageUrl === pageUrl && pair.navigationEpoch === navigationEpoch && pair.mediaEpoch === mediaEpoch &&
      this.manifestReadyTimer === next && this.manifestReadySequence === next.sequence &&
      !next.joined && !next.recoveredState && !next.timerPublication;
    const current = (expected?: DeferredManifestState) => {
      const now = view.performance.now();
      if (!Number.isFinite(now) || !Number.isFinite(initial.deadline) || now < initial.deadline ||
          now >= dueAt || dueAt - now > MANIFEST_READY_DEBOUNCE_MS || !owned(expected)) return false;
      const live = this.readPausedScanStateHandoff();
      const marker = this.readPendingHistoryManifestScan();
      return live?.documentKey === documentKey && live.readmitted?.elementId === elementId &&
        live.readmitted.lifecycleGeneration === lifecycleGeneration && live.readmitted.edgeSequence === edge.sequence &&
        marker?.sequence === next.sequence && marker.edgeSequence === edge.sequence &&
        marker.timeOrigin === view.performance.timeOrigin && marker.mediaEpoch === mediaEpoch &&
        this.canJoinHiddenState(scope) && owned(expected);
    };
    try {
      if (!current() || !equalConsumerObservations(body, observeAgentStateOffer({
        type: 'AGENT_STATE', ...this.getSnapshot(),
      })) || !current()) return false;
      this.scheduleDeferredManifestState(deferred, STATE_PUBLICATION_DEBOUNCE_MS, true);
      if (deferred.handle === undefined || !current()) return false;
      const arm = deferred.arm;
      const backupHandle = deferred.handle;
      // Only the next independently validated completion may share this
      // handle. Its playback refresh still has to pass the normal carry
      // comparison. A stale callback cannot publish for another timer.
      if (arm) deferred.admitPlayback = () => {
        try {
          const eligible = () => current(deferred) && deferred.arm === arm &&
            deferred.handle === backupHandle && !arm.playback && !this.scanRecoveryRefresh;
          if (!eligible() || !equalConsumerObservations(body, observeAgentStateOffer({
            type: 'AGENT_STATE', ...this.getSnapshot(),
          })) || !eligible()) return;
          const shared: StateTimer = {
            handle: backupHandle, playbackOnly: true,
            continuation: { pageUrl, navigationEpoch, mediaEpoch,
              edgeSequence: initial.edge.sequence, readmittedBody: body },
          };
          arm.playback = () => {
            if (this.stateTimer !== shared) return;
            this.stateTimer = undefined;
            // Never wait for a later manifest or reuse the old scan's ID.
            const pending = this.manifestReadyTimer;
            if (shared.continuation?.readmittedBody && shared.completionRecovery?.offer &&
                pending?.dueAt !== undefined && view.performance.now() >= pending.dueAt &&
                this.joinDueHiddenManifest(shared)) return;
            void this.sendState(undefined, true);
          };
          this.deferredManifestState = undefined;
          this.stateTimer = shared;
        } catch { /* The independently armed backup remains responsible. */ }
      };
      this.deferredManifestState = deferred;
      return true;
    } catch {
      return false;
    } finally {
      const active = this.deferredManifestState;
      if (deferred.handle !== undefined && !(active?.view === view && active.handle === deferred.handle) &&
          this.manifestReadyTimer?.handle !== deferred.handle && this.stateTimer?.handle !== deferred.handle) {
        try { view.clearTimeout(deferred.handle); } catch { /* Callback also checks backup identity. */ }
      }
    }
  }

  private joinDueHiddenManifest(timer: StateTimer): boolean {
    const recovery = timer.scanRecovery ?? timer.continuation;
    const body = recovery?.readmittedBody;
    const manifest = this.manifestReadyTimer;
    const edge = manifest?.historyEdge;
    const view = this.doc.defaultView;
    if (!manifest || !edge || !view || !recovery || !body || timer.scanRecovery?.requested ||
        !timer.playbackOnly || manifest.dueAt === undefined || !Number.isFinite(manifest.dueAt) || manifest.joined ||
        manifest.recoveredState || manifest.timerPublication || !manifest.historyPair ||
        !manifest.deferredDiscovery || recovery.edgeSequence !== edge.sequence) return false;
    const { sequence, cid, historyPair, deferredDiscovery, dueAt, handle, publishDue } = manifest;
    const { pageUrl, navigationEpoch, mediaEpoch } = historyPair;
    const { scanRecovery, continuation } = timer;
    const initial = timer.initialReadmission;
    const completion = !scanRecovery && continuation ? timer.completionRecovery : undefined;
    const offer = completion?.offer;
    const ownsCompletion = () => !!completion && !!offer &&
      timer.completionRecovery === completion && completion.offer === offer &&
      completion.edgeSequence === edge.sequence && offer.manifestSequence === sequence &&
      this.agentCommitClient === offer.client && ownsPendingAgentStatePublication(offer.client, offer.publication) &&
      completion.current();
    const controller = this.controller;
    const deferred: DeferredManifestState = { view, handle: undefined, readmission: true, scope: {
      pageUrl: recovery.pageUrl, navigationEpoch: recovery.navigationEpoch,
      mediaEpoch: recovery.mediaEpoch, edge,
    } };
    try {
      // Both reading the snapshot and registering its backup may reenter.
      // Keep the exact original timer, pair and body through the last check.
      const current = () => {
        const now = view.performance.now();
        if (!Number.isFinite(now) || now < 0) return false;
        // The original playback timer can overlap only its own manifest.
        // Never transfer a scan ID or a local comparison.
        const early = now < dueAt;
        if (early) {
          if (scanRecovery) {
            if (!initial || continuation || timer.completionRecovery || scanRecovery.offer ||
                scanRecovery.completionComparison || initial.recovery !== scanRecovery ||
                initial.manifest !== manifest || initial.pair !== historyPair || initial.edge !== edge ||
                initial.sequence !== sequence || initial.cid !== cid || initial.handle !== handle ||
                initial.deadline !== dueAt || initial.discovery !== deferredDiscovery || initial.publish !== publishDue ||
                initial.controller !== controller || initial.media !== this.activeMediaIdentity ||
                this.pendingReadyPageUrl !== undefined || dueAt - now > STATE_PUBLICATION_DEBOUNCE_MS)
              return false;
            const live = this.readPausedScanStateHandoff();
            if (!live?.readmitted || live.documentKey !== initial.documentKey ||
                live.readmitted.elementId !== initial.elementId ||
                live.readmitted.lifecycleGeneration !== initial.lifecycleGeneration ||
                live.readmitted.edgeSequence !== edge.sequence) return false;
          } else if (!continuation || continuation.completionComparison) return false;
          if (!body.complete || body.identities.length || typeof publishDue !== 'function' ||
              dueAt - now > MANIFEST_READY_DEBOUNCE_MS || this.doc.visibilityState !== 'hidden' ||
              pageUrl !== recovery.pageUrl || mediaEpoch !== recovery.mediaEpoch ||
              navigationEpoch !== recovery.navigationEpoch) return false;
          const marker = this.readPendingHistoryManifestScan();
          if (!marker || marker.sequence !== sequence || marker.edgeSequence !== edge.sequence ||
              marker.mediaEpoch !== mediaEpoch || marker.timeOrigin !== view.performance.timeOrigin)
            return false;
        }
        return this.canJoinHiddenState(deferred.scope, offer?.publication) &&
          (!this.readySync || ownsCompletion()) &&
          (!early || (this.doc.visibilityState === 'hidden' && !continuation?.completionComparison &&
            (!scanRecovery || (timer.initialReadmission === initial && !scanRecovery.offer &&
              !timer.completionRecovery && !scanRecovery.completionComparison &&
              initial && this.activeMediaIdentity === initial.media && this.artworkDocumentKey === initial.documentKey &&
              this.activeMedia?.elementId === initial.elementId &&
              this.activeMedia?.lifecycleGeneration === initial.lifecycleGeneration &&
              this.pendingReadyPageUrl === undefined)))) &&
          this.doc.defaultView === view && this.controller === controller &&
          this.manifestReadyTimer === manifest && this.manifestReadySequence === sequence &&
          manifest.sequence === sequence && manifest.cid === cid && manifest.handle === handle &&
          manifest.publishDue === publishDue && manifest.dueAt === dueAt && manifest.historyEdge === edge &&
          manifest.historyPair === historyPair && manifest.deferredDiscovery === deferredDiscovery &&
          historyPair.pageUrl === pageUrl && historyPair.navigationEpoch === navigationEpoch &&
          historyPair.mediaEpoch === mediaEpoch &&
          !manifest.joined && !manifest.recoveredState && !manifest.timerPublication &&
          timer.scanRecovery === scanRecovery && timer.continuation === continuation &&
          !scanRecovery?.requested && timer.playbackOnly && recovery.readmittedBody === body &&
          recovery.edgeSequence === edge.sequence && recovery.pageUrl === deferred.scope.pageUrl &&
          recovery.navigationEpoch === deferred.scope.navigationEpoch &&
          recovery.mediaEpoch === deferred.scope.mediaEpoch && !this.deferredManifestState;
      };
      if (!current() || !equalConsumerObservations(body, observeAgentStateOffer({
        type: 'AGENT_STATE', ...this.getSnapshot(),
      })) || !current()) return false;
      // Arm from this callback, never from the later manifest deadline.
      // If the backup wins, the manifest still needs a matching commit.
      this.scheduleDeferredManifestState(deferred, STATE_PUBLICATION_DEBOUNCE_MS, true);
      if (deferred.handle === undefined || !current()) return false;
      const held = completion && offer && deferred.arm && ownsCompletion() &&
        equalConsumerObservations(offer.body, body) ? { timer, recovery: completion, offer, arm: deferred.arm } : undefined;
      if (offer && (!current() || (this.readySync && !held))) return false;
      manifest.joined = { deferred, body, ...(held && { completion: held }) };
      this.deferredManifestState = deferred;
      return true;
    } catch {
      return false;
    } finally {
      const active = this.deferredManifestState;
      if (deferred.handle !== undefined && !(active?.view === view && active.handle === deferred.handle) &&
          this.manifestReadyTimer?.handle !== deferred.handle && this.stateTimer?.handle !== deferred.handle) {
        try { view.clearTimeout(deferred.handle); } catch { /* A stale callback cannot own the backup. */ }
      }
    }
  }

  private joinDuePairedRetry(retry: PairedStateRetry): boolean {
    const manifest = this.manifestReadyTimer;
    const pending = manifest?.timerPublication;
    const pair = manifest?.historyPair;
    const view = this.doc.defaultView;
    const until = retry.pairingRetryUntil;
    if (!manifest?.publishDue || !pair || !view || !pending || pending.scope !== retry ||
        until === undefined || !Number.isSafeInteger(until) || manifest.dueAt === undefined || !Number.isFinite(manifest.dueAt) ||
        !pending.body.complete || pending.body.identities.length) return false;
    const publish = manifest.publishDue;
    const { sequence, cid, dueAt, deferredDiscovery, handle } = manifest;
    const { publicationId, edge } = retry;
    const { body, client } = pending;
    const controller = this.controller;
    const deferred: DeferredManifestState = { scope: retry, view, readmission: true, handle: undefined };
    try {
      const current = () => {
        const now = view.performance.now();
        return Number.isFinite(now) && now >= dueAt && this.canJoinHiddenState(retry) &&
          this.readPendingHistoryManifestScan()?.edgeSequence === retry.edge.sequence &&
          this.doc.visibilityState === 'hidden' && this.doc.defaultView === view &&
          Date.now() > until && manifest.dueAt === dueAt && this.controller === controller &&
          manifest.sequence === sequence && manifest.handle === handle && manifest.cid === cid &&
          manifest.deferredDiscovery === deferredDiscovery && retry.publicationId === publicationId &&
          retry.edge === edge && pending.scope === retry && pending.body === body && pending.client === client &&
          this.pairedStateRetry === retry && retry.resync === true && !retry.requested &&
          retry.pairingRetryUntil === until && this.agentCommitClient === pending.client &&
          this.manifestReadyTimer === manifest && manifest.publishDue === publish &&
          manifest.sequence === this.manifestReadySequence && manifest.historyEdge === retry.edge &&
          manifest.historyPair === pair && pair.pageUrl === retry.pageUrl &&
          pair.navigationEpoch === retry.navigationEpoch && pair.mediaEpoch === retry.mediaEpoch &&
          !!manifest.deferredDiscovery && !manifest.joined && !manifest.recoveredState &&
          manifest.timerPublication === pending && !this.deferredManifestState &&
          !this.stateDirty && !this.stateSync && !this.stateTimer && !this.readySync &&
          !this.navigationSending && !this.pendingNavigation && !this.pendingTimerStatePublication &&
          !this.manifestPublicationPending && !this.hiddenDiscoveryInFlight && !this.pendingManifestDetectorRead &&
          !this.historyDiscoveryRetired && !this.destroyed && !this.mergeDockView && this.resourceSnapshotSequence === 0;
      };
      if (!current() || !equalConsumerObservations(body, observeAgentStateOffer({
        type: 'AGENT_STATE', ...this.getSnapshot(),
      })) || !current()) return false;
      // A resync consumed its token. Dispatch the already due discovery
      // with an independent backup, never reuse the old publication.
      this.scheduleDeferredManifestState(deferred, STATE_PUBLICATION_DEBOUNCE_MS, true);
      if (deferred.handle === undefined || !current()) return false;
      this.deferredManifestState = deferred;
    } catch {
      return false;
    } finally {
      const active = this.deferredManifestState;
      if (deferred.handle !== undefined && !(active?.view === view && active.handle === deferred.handle) &&
          this.manifestReadyTimer?.handle !== deferred.handle && this.stateTimer?.handle !== deferred.handle) {
        try { view.clearTimeout(deferred.handle); } catch { /* Preserve the ordinary retry. */ }
      }
    }
    retry.requested = true;
    this.pairedStateRetry = undefined;
    delete manifest.timerPublication;
    manifest.joined = { deferred, body };
    try { view.clearTimeout(handle); } catch { /* The publication checks its owner on entry. */ }
    publish();
    return true;
  }

  private canJoinHiddenState(scope: DeferredManifestState['scope'], ready?: AgentStateCommitPublication): boolean {
    const idle = () => !this.navigationSending && !this.pendingNavigation && !this.stateSync && !this.stateDirty &&
      (!this.readySync || (!!ready && this.activeReadyPublication === ready && this.pendingReadyPageUrl === undefined)) &&
      !this.stateTimer && !this.pendingTimerStatePublication &&
      !this.pendingManifestDetectorRead && !this.hiddenDiscoveryInFlight &&
      !this.manifestPublicationPending && !this.historyDiscoveryRetired &&
      this.resourceSnapshotSequence === 0 && !this.mergeDockView && !this.destroyed;
    return idle() && !this.cacheCapture.hasScanActivity() &&
      this.controller?.hasDeferredInitialRead?.(this.resourceContext()) === true &&
      this.canCoalesceHistoryDiscovery(scope.pageUrl) && this.isCurrentPairScope(scope) && idle();
  }

  private readonly handleManifestReady = (event: Event): void => {
    if (this.destroyed) return;
    const sequenceAtEntry = this.manifestReadySequence;
    const identity = manifestReadyIdentityForCurrentRoute(
      this.doc.URL,
      (event as CustomEvent<unknown>).detail,
    );
    const view = this.doc.defaultView;
    if (!identity || !view) return;

    // A hook check synchronously replays its current cache. The integrity task
    // already owns discovery/publication for that replay; fresh asynchronous
    // captures and independent checks still take the normal manifest path.
    if (this.integrityManifestReplay) {
      this.integrityManifestReplay.identity = identity;
      return;
    }
    const historyEdge = this.noteHistoryOccurrence('cachedReady', event);
    if (this.destroyed || this.manifestReadySequence !== sequenceAtEntry) return;

    const previousTimer = this.manifestReadyTimer;
    this.manifestReadyTimer = undefined;
    if (previousTimer) view.clearTimeout(previousTimer.handle);
    // A captured BVID/CID belongs to the same route session even if the player
    // lifecycle settles and mediaEpoch changes while this debounce is pending.
    // Fence only by navigation identity here; sendState publishes the current,
    // stable media epoch when the callback runs.
    const resourceContext = this.resourceContext();
    const context = {
      navigationEpoch: resourceContext.navigationEpoch,
      pageIdentity: resourceContext.pageIdentity,
    };
    const publish = (fromIdle = false) => {
      if (this.manifestReadyTimer !== timer) return;
      const inFlight = this.pendingTimerStatePublication;
      const matchingPublication = inFlight && inFlight.scope.edge === timer.historyEdge
        ? inFlight : timer.timerPublication;
      const paired = timer.historyPair && this.readPendingHistoryManifestScan();
      let historyManifest = paired ? timer.observedHistoryManifest : undefined;
      if (paired && !historyManifest) {
        try {
          historyManifest = { ...paired, nonce: crypto.randomUUID() };
        } catch {
          // The forced Dock read remains available without local reuse.
        }
      }
      if (this.manifestReadyTimer !== timer) return;
      this.manifestReadyTimer = undefined;
      if (fromIdle === true) {
        try { view.clearTimeout(timer.handle); } catch { /* Stale timer cannot reclaim this slot. */ }
      }
      const pageUrl = this.doc.URL;
      if (
        !this.isCurrentRouteSession(context) ||
        !manifestReadyIdentityForCurrentRoute(pageUrl, identity)
      ) {
        timer.deferredDiscovery?.();
        return;
      }
      // A synchronous callback may schedule a newer manifest for a different
      // CID on the same URL. Independent revisions of this CID may still publish.
      const current = () =>
        !this.destroyed &&
        this.navigationEpoch === context.navigationEpoch &&
        this.resourcePageIdentity === context.pageIdentity &&
        this.doc.URL === pageUrl &&
        (this.manifestReadySequence === timer.sequence ||
          this.manifestReadyTimer?.cid === timer.cid);

      const ownsPairedDetector = () => Boolean(paired && timer.historyEdge &&
        this.canCoalesceHistoryDiscovery(pageUrl) && current() &&
        this.manifestReadySequence === timer.sequence && this.mediaEpoch === paired.mediaEpoch &&
        !this.historyDiscoveryRetired &&
        this.doc.defaultView?.performance.timeOrigin === paired.timeOrigin &&
        this.readNativeHistoryEdgeObservation() === timer.historyEdge);
      const reusedDetector = this.reuseHistoryDetector(pageUrl, ownsPairedDetector);
      if (!reusedDetector) this.scanBilibiliDiscovery();
      if (!current() || this.manifestReadySequence !== timer.sequence) return;
      this.playback.confirmCurrentRoutePlayerFromManifest();
      if (!current()) return;
      let unchanged: readonly MediaElementInfo[] | undefined;
      this.playback.refresh(true, (elements) => { unchanged = elements; });
      if (!current()) return;
      this.controller?.update(unchanged ?? this.playback.getMediaElements());
      if (!current()) return;
      // Player confirmation may advance mediaEpoch and clear the old binding.
      // Apply this route-checked manifest identity only after that handoff.
      this.artworkProviderIdentity = `bilibili:${identity.bvid}:${identity.cid}`;
      const receipt = timer.recoveredState;
      const joined = timer.joined;
      this.queueManifestPublication(identity, context, historyManifest,
        paired ? matchingPublication : undefined,
        reusedDetector && paired && receipt
          ? () => this.hasRecoveredManifestState(receipt, ownsPairedDetector)
          : reusedDetector && paired && historyManifest && joined
            ? () => {
                const current = () => this.deferredManifestState === joined.deferred &&
                  this.canJoinHiddenState(joined.deferred.scope) && ownsPairedDetector();
                try {
                  return current() && equalConsumerObservations(joined.body, observeAgentStateOffer({
                    type: 'AGENT_STATE', ...this.getSnapshot(),
                  })) && current();
                } catch { return false; }
              }
            : undefined,
        // An earlier scan receipt may already be invalidated by the
        // backup. If its live check fails, consider only this timer's
        // in-flight offer before requesting another state.
        reusedDetector && paired && historyManifest &&
          (!receipt || this.deferredManifestState?.backupOffer?.timer === timer)
          ? () => this.checkManifestState(ownsPairedDetector, timer)
          : undefined);
    };
    const timer: ManifestReadyTimer = {
      dueAt: view.performance.now() + MANIFEST_READY_DEBOUNCE_MS,
      sequence: ++this.manifestReadySequence,
      cid: identity.cid,
      historyEdge,
      publishDue: publish,
      handle: view.setTimeout(publish, MANIFEST_READY_DEBOUNCE_MS),
    };
    this.manifestReadyTimer = timer;
    // A later notification can restart its own debounce, never the discovery
    // that was owed by the old timer. Publish the new timer before scanning.
    previousTimer?.deferredDiscovery?.(timer);
  };

  // A scan accepted while this exact manifest was waiting can discharge
  // only the state offer. Discovery in the Worker still needs the forced read.
  private hasRecoveredManifestState(
    receipt: Pick<PendingTimerStatePublication, 'client' | 'body'>,
    owns: () => boolean,
  ): boolean {
    // The ordinary state drain waits for every queued navigation. A receipt
    // cannot bypass that ordering, even if the URL and player still match.
    const current = () => owns() && !this.navigationSending && !this.pendingNavigation &&
      !this.stateTimer && !this.stateSync && !this.stateDirty &&
      !this.readySync && !this.pendingTimerStatePublication && !this.deferredManifestState &&
      !this.cacheCapture.hasScanActivity() && this.agentCommitClient === receipt.client &&
      readAgentStateCommittedPayload(receipt.client) === receipt.body;
    try {
      if (!current()) return false;
      const latest = observeAgentStateOffer({ type: 'AGENT_STATE', ...this.getSnapshot() });
      return equalConsumerObservations(receipt.body, latest) && current();
    } catch {
      return false;
    }
  }

  // A commit from an earlier edge needs a fresh Worker ownership check.
  // It cannot attest to new media resources or replace the forced Dock read.
  private async checkManifestState(owns: () => boolean, timer?: ManifestReadyTimer): Promise<boolean> {
    const backup = this.deferredManifestState;
    const offer = backup?.backupOffer;
    if (timer && backup && offer?.timer === timer && offer.drain === this.stateSync &&
        backup.sending === offer.drain && backup.scope === offer.scope && !this.stateDirty &&
        !this.stateTimer && !this.readySync && !this.pendingTimerStatePublication &&
        !this.pendingNavigation && !this.navigationSending && !this.hiddenDiscoveryInFlight &&
        ownsPendingAgentStatePublication(offer.client, offer.publication)) {
      // Sending again now would invalidate the very receipt we need. Wait
      // only for the drain this publication would otherwise have joined.
      const { scope } = offer;
      const pair = timer.historyPair;
      const current = () => !!pair && this.manifestReadySequence === timer.sequence &&
        timer.historyPair === pair && timer.historyEdge === scope.edge &&
        pair.navigationEpoch === scope.navigationEpoch && pair.mediaEpoch === scope.mediaEpoch &&
        pair.pageUrl === scope.pageUrl && this.doc.defaultView === backup.view &&
        this.doc.visibilityState === 'hidden' && !this.historyDiscoveryRetired &&
        !this.workerHistoryRequestPending && !this.pendingManifestDetectorRead &&
        !this.hiddenDiscoveryInFlight && !this.mergeDockView && this.resourceSnapshotSequence === 0 &&
        this.agentCommitClient === offer.client && this.isCurrentPairScope(scope) && owns();
      try {
        if (!current() || this.cacheCapture.hasScanActivity()) return false;
        offer.waiting = true;
        await offer.drain;
        // A later state request invalidates the earlier token. Only the
        // later offer's own committed object can cover it in that case.
        return this.hasRecoveredManifestState(
          { client: offer.client, body: offer.successor ?? offer.body }, current,
        );
      } catch { return false; }
    }
    const client = this.agentCommitClient;
    const body = readAgentStateCommittedPayload(client);
    if (!client || !body || this.workerHistoryRequestPending || this.pendingManifestDetectorRead)
      return false;
    try {
      const current = () => owns() && !this.pendingManifestDetectorRead &&
        this.agentCommitClient === client && readAgentStateCommittedPayload(client) === body;
      if (!this.hasRecoveredManifestState({ client, body }, current) || this.workerHistoryRequestPending)
        return false;
      const check = client.beginCheck();
      if (!check || !current()) return false;
      const start = performance.now();
      const budgetMs = 40;
      const timely = () => {
        const elapsed = performance.now() - start;
        return elapsed >= 0 && elapsed < budgetMs;
      };
      const response = await this.requestWorkerHistoryReply(check, () => current() && timely(), budgetMs);
      return timely() && current() && client.acceptCurrent(check, response) &&
        this.hasRecoveredManifestState({ client, body }, current) && timely();
    } catch {
      return false;
    }
  }

  private queueManifestPublication(
    identity: NonNullable<ReturnType<typeof manifestReadyIdentityForCurrentRoute>>,
    context: Pick<FloatingResourceContext, 'navigationEpoch' | 'pageIdentity'>,
    historyManifest?: ObservedHistoryManifestScan,
    pendingTimer?: PendingTimerStatePublication,
    recovered?: () => boolean,
    checkState?: () => Promise<boolean>,
  ): void {
    const sequence = this.manifestReadySequence;
    const ownsManifest = () => !this.destroyed && sequence === this.manifestReadySequence &&
      this.isCurrentRouteSession(context);
    const state = pendingTimer ? pendingTimer.drain.then(async () => {
      if (!ownsManifest()) return;
      // The same Worker retry may have started before this delayed callback.
      // Let it settle before deciding whether this manifest still needs a send.
      if (pendingTimer.scope.retryDrain) {
        await pendingTimer.scope.retryDrain.catch(() => undefined);
        if (!ownsManifest()) return;
      }
      if (this.hasCommittedTimerState(pendingTimer) || !ownsManifest()) return;
      if (!this.deferTimerStateRetry(pendingTimer, ownsManifest) && ownsManifest()) return this.sendState();
    }) : recovered?.() ? Promise.resolve() : checkState ? checkState().then(confirmed => {
      if (!confirmed && ownsManifest()) return this.sendState();
    }) : this.sendState();
    // An unchanged revision can still be needed to rehydrate the Worker.
    // The exact timer publication needs a commit or a verified pairing wait
    // with a separate recovery that remains armed across the Dock request.
    this.pendingManifestPublication = {
      sequence,
      identity,
      context,
      state,
      ...(historyManifest ? { historyManifest } : {}),
    };
    if (this.manifestPublicationPending) return;
    this.manifestPublicationPending = true;
    void this.drainManifestPublications().catch(() => undefined);
  }

  private hasCommittedTimerState(pending: PendingTimerStatePublication): boolean {
    const committedBody = pending.scope.committedRetryBody ?? pending.body;
    const current = () => !this.historyDiscoveryRetired && !this.navigationSending &&
      !this.pendingNavigation && !this.stateSync && !this.stateDirty &&
      this.agentCommitClient === pending.client && this.isCurrentPairedState(pending.scope) &&
      readAgentStateCommittedPayload(pending.client) === committedBody;
    try {
      if (!current()) return false;
      if (committedBody !== pending.body && !equalConsumerObservations(pending.body, committedBody)) return false;
      const artwork = this.readSnapshotArtwork();
      const latest = observeAgentStateOffer({ type: 'AGENT_STATE', ...this.projectSnapshot(artwork) });
      if (!equalConsumerObservations(pending.body, latest) || !current()) return false;
      // The Dock can clear its artwork projection while the timer waits for
      // its receipt. Keep the local update that getSnapshot would perform.
      this.controller?.setArtwork(artwork);
      return current();
    } catch {
      return false;
    }
  }

  private deferTimerStateRetry(pending: PendingTimerStatePublication, ownsManifest: () => boolean): boolean {
    const { scope } = pending;
    const until = scope.pairingRetryUntil;
    const view = this.doc.defaultView;
    if (until === undefined || !view) return false;
    const current = () => !this.deferredManifestState && !this.historyDiscoveryRetired &&
      !this.navigationSending && !this.pendingNavigation &&
      this.pairedStateRetry === scope && scope.resync === true && !scope.requested &&
      !this.stateSync && !this.stateDirty && this.agentCommitClient === pending.client &&
      ownsManifest() && this.isCurrentPairedState(scope);
    try {
      if (!current()) return false;
      const artwork = this.readSnapshotArtwork();
      const latest = observeAgentStateOffer({ type: 'AGENT_STATE', ...this.projectSnapshot(artwork) });
      if (!equalConsumerObservations(pending.body, latest) || !current()) return false;
      this.controller?.setArtwork(artwork);
      if (!current()) return false;
      const delay = until - Date.now();
      if (delay < 0 || delay > 750) return false;
      // The existing Worker wake and the scan-owned fallback have priority.
      // Keep an independent backup for a failed Dock or a lost Worker wake.
      const deferred: DeferredManifestState = { scope, view, handle: undefined };
      this.scheduleDeferredManifestState(deferred, delay + 1 + STATE_PUBLICATION_DEBOUNCE_MS, true);
      if (deferred.handle === undefined) return false;
      if (!current() || Date.now() > until) {
        view.clearTimeout(deferred.handle);
        return false;
      }
      this.deferredManifestState = deferred;
      return true;
    } catch {
      return false;
    }
  }

  private clearDeferredManifestState(): void {
    const deferred = this.deferredManifestState;
    this.deferredManifestState = undefined;
    if (deferred?.handle !== undefined) deferred.view.clearTimeout(deferred.handle);
  }

  private scheduleDeferredManifestState(
    deferred: DeferredManifestState,
    delay: number,
    allowRetry: boolean,
  ): void {
    const arm: NonNullable<DeferredManifestState['arm']> = { allowRetry };
    deferred.arm = arm;
    deferred.handle = deferred.view.setTimeout(() => {
      if (arm.playback) return arm.playback();
      if (this.deferredManifestState !== deferred || deferred.arm !== arm) return;
      delete deferred.arm;
      deferred.handle = undefined;
      // The backup may itself be queued behind an earlier state drain.
      deferred.drain = this.resumeDeferredManifestState(deferred, allowRetry).catch(() => undefined);
    }, delay);
  }

  private async resumeDeferredManifestState(
    deferred: DeferredManifestState,
    allowRetry: boolean,
  ): Promise<void> {
    // The previous drain releases its slot before its Promise settles. A
    // replacement may already be publishing when this continuation runs.
    // Join it once without invalidating its token. Only an accepted receipt
    // can retire the backup; settlement alone still requires a fresh send.
    const first = this.stateSync;
    await first?.catch(() => undefined);
    if (this.deferredManifestState !== deferred) return;
    // A new same-document edge invalidates the old proof, but cannot discharge
    // an unsent state. Rebuild it from the live player for the same route.
    const current = () => this.deferredManifestState === deferred &&
      !this.destroyed && this.doc.defaultView === deferred.view &&
      (deferred.readmission
        ? this.navigationEpoch === deferred.scope.navigationEpoch &&
          this.resourcePageIdentity === siteMediaRouteKey(deferred.scope.pageUrl) &&
          this.resourcePageIdentity === siteMediaRouteKey(this.doc.URL)
        : !this.historyDiscoveryRetired && this.isCurrentPairScope(deferred.scope));
    try {
      const replacement = this.stateSync;
      if (replacement && replacement !== first && current()) {
        await replacement.catch(() => undefined);
      }
      if (current()) {
        if (deferred.readmission) {
          // Rebind only the fresh backup, never the earlier scan proof.
          const edge = this.readNativeHistoryEdgeObservation();
          if (!current()) {
            if (this.deferredManifestState === deferred) this.clearDeferredManifestState();
            return;
          }
          if (edge) deferred.scope = {
            pageUrl: this.doc.URL, mediaEpoch: this.mediaEpoch,
            navigationEpoch: this.navigationEpoch, edge,
          };
        }
        // A matching receipt clears the obligation. Retry an unacknowledged
        // send once with a fresh body while the same pairing is current.
        const sending = this.sendState();
        deferred.sending = sending;
        try {
          await sending.catch(() => undefined);
        } finally {
          if (deferred.sending === sending) {
            delete deferred.sending;
            delete deferred.backupOffer;
          }
        }
        if (allowRetry && current()) {
          this.scheduleDeferredManifestState(deferred, STATE_PUBLICATION_DEBOUNCE_MS, false);
          if (deferred.handle !== undefined) return;
        }
      }
    } catch {
      // Scheduling or inspecting a retiring document can fail closed.
    }
    if (this.deferredManifestState === deferred) this.clearDeferredManifestState();
  }

  private retireDeferredManifestState(
    payload: ConsumerObservation,
    newerTimer: {
      backup: DeferredManifestState;
      previous: DeferredManifestState['scope'];
      timer: PairedStateRetry;
      client: PendingTimerStatePublication['client'];
    } | undefined,
    completion: Pick<NonNullable<ScanStateRecovery['offer']>, 'client' | 'earlierBackup' | 'manifestSequence'>,
  ): void {
    const deferred = this.deferredManifestState;
    if (!deferred) return;
    const scope = deferred.scope;
    const client = completion?.client ?? newerTimer?.client;
    // A backup waiting on stateSync would otherwise rebuild and send this
    // same live state. Only a new, independently committed publication
    // can cover it across edges. Never transfer the older edge's proof.
    const covered = () => {
      const earlier = completion?.earlierBackup;
      if (completion && earlier && deferred?.readmission && deferred === earlier.backup) {
        const { previous, manifest, edge, step } = earlier;
        const pair = manifest.historyPair;
        return !!pair && pair.pageUrl === previous.pageUrl && pair.mediaEpoch === previous.mediaEpoch &&
          pair.navigationEpoch === previous.navigationEpoch &&
          (previous.edge.sequence + 1 === edge.sequence ||
            (!!step && deferred.step === step && step.backup === deferred && step.scope === previous &&
              deferred.arm === step.arm && deferred.handle !== undefined && manifest.validatedPrevious === true &&
              step.client === completion.client && step.pair === pair && step.edge === edge.sequence &&
              step.sequence === manifest.sequence && step.cid === manifest.cid)) &&
          this.canCoalesceHistoryDiscovery(pair.pageUrl) && this.isCurrentPairScope({ ...pair, edge }) &&
          this.manifestReadyTimer === manifest && manifest.historyEdge === edge &&
          manifest.sequence === completion.manifestSequence && manifest.sequence === this.manifestReadySequence &&
          !this.stateTimer && !this.stateSync && !this.navigationSending && !this.pendingNavigation &&
          deferred.scope === previous && this.agentCommitClient === completion.client &&
          readAgentStateCommittedPayload(completion.client) === payload;
      }
      if (!newerTimer || !deferred?.readmission || deferred !== newerTimer.backup) return false;
      const { previous, timer, client } = newerTimer;
      return deferred.scope === previous && this.doc.defaultView === deferred.view &&
        previous.pageUrl === timer.pageUrl && previous.navigationEpoch === timer.navigationEpoch &&
        previous.mediaEpoch === timer.mediaEpoch && previous.edge.sequence < timer.edge.sequence &&
        this.canCoalesceHistoryDiscovery(timer.pageUrl) && this.isCurrentPairScope(timer) &&
        !this.stateTimer && !this.navigationSending && !this.pendingNavigation &&
        this.pairedStateRetry === timer && deferred.scope === previous &&
        this.agentCommitClient === client && readAgentStateCommittedPayload(client) === payload;
    };
    const current = () => this.deferredManifestState === deferred && deferred.scope === scope && !this.stateDirty &&
      !this.historyDiscoveryRetired && (this.isCurrentPairScope(deferred.scope) || covered()) &&
      this.deferredManifestState === deferred && !this.stateDirty && !this.historyDiscoveryRetired &&
      !this.destroyed && this.doc.defaultView === deferred.view && deferred.scope === scope &&
      (!client || (this.agentCommitClient === client && readAgentStateCommittedPayload(client) === payload));
    try {
      if (current() && equalConsumerObservations(payload, observeAgentStateOffer({
        type: 'AGENT_STATE', ...this.projectSnapshot(this.readSnapshotArtwork()),
      })) && current()) this.clearDeferredManifestState();
    } catch {
      // Without equivalent current committed proof the backup remains armed.
    }
  }

  // Discovery must still run for late tracks and subframes. An unopened
  // hidden panel has no card consumer and must not acquire download grants.
  private async discoverForDeferredView(
    marker: ObservedHistoryManifestScan,
    notice?: { cid: string; retry: boolean },
  ): Promise<boolean> {
    if (this.hiddenDiscoveryInFlight || this.pendingManifestDetectorRead ||
        this.resourceSnapshotSequence !== 0 || this.doc.visibilityState !== 'hidden') return false;
    const controller = this.controller;
    const pageUrl = this.doc.URL;
    const context = this.resourceContext();
    const edge = this.readNativeHistoryEdgeObservation();
    const eligible = () => this.doc.visibilityState === 'hidden' &&
      !!edge && marker.edgeSequence === edge.sequence &&
      !this.historyDiscoveryRetired && !this.destroyed && !this.mergeDockView &&
      this.resourceSnapshotSequence === 0 && this.resourceSnapshotKey === undefined &&
      this.lastResourcePushKey === undefined && this.controller === controller &&
      marker.sequence === this.manifestReadySequence && marker.mediaEpoch === context.mediaEpoch &&
      marker.timeOrigin === this.doc.defaultView?.performance.timeOrigin &&
      this.doc.URL === pageUrl && this.isCurrentResourceContext(context) &&
      this.canCoalesceHistoryDiscovery(pageUrl) && !this.cacheCapture.hasScanActivity() &&
      this.readNativeHistoryEdgeObservation() === edge &&
      controller?.hasDeferredInitialRead(context) === true;
    if (!context.pageIdentity.startsWith('bilibili:') || !validAgentCommitNonce(marker.nonce) ||
        !eligible() || this.pendingManifestDetectorRead || this.hiddenDiscoveryInFlight) return false;
    const read: ManifestDetectorRead = {
      nonce: marker.nonce, historyEpoch: this.resourceHistoryEpoch, current: eligible,
    };
    // The previous request cannot attest a new History edge. Only the
    // controller's still-unopened initial read can survive a matching notice.
    let ownsInitialRead: (() => boolean) | undefined;
    let observeOverlap: (() => void) | undefined;
    if (notice?.cid && edge && controller && this.activeMediaIdentity) {
      const backup = this.deferredManifestState;
      if (backup?.readmission && backup.scope.edge === edge && backup.arm &&
          backup.handle !== undefined && this.agentCommitClient && backup.view === this.doc.defaultView &&
          backup.scope.pageUrl === pageUrl && backup.scope.navigationEpoch === context.navigationEpoch &&
          backup.scope.mediaEpoch === marker.mediaEpoch) {
        read.successorBase = { backup, scope: backup.scope, arm: backup.arm, client: this.agentCommitClient };
      }
      const media = this.activeMediaIdentity;
      const doc = this.doc;
      const detector = this.detector;
      // The earlier scan may still be in flight, or its response may be
      // arriving. Only the adjacent edge's own live inputs are comparable.
      const adjacent = (stamp?: Exclude<ManifestDetectorRead['invalidation'], false>) => {
        const next = this.manifestReadyTimer;
        const pair = next?.historyPair;
        const nextEdge = next?.historyEdge;
        if (!next || !pair || !nextEdge || !next.deferredDiscovery ||
            next.sequence !== marker.sequence + 1 || nextEdge.sequence !== edge.sequence + 1 ||
            next.cid !== notice.cid || pair.pageUrl !== pageUrl ||
            pair.mediaEpoch !== marker.mediaEpoch || pair.navigationEpoch !== context.navigationEpoch ||
            next.observedHistoryManifest?.nonce === marker.nonce) return;
        const current = () => {
          const pending = this.readPendingHistoryManifestScan();
          return !!pending && pending.sequence === next.sequence && pending.edgeSequence === nextEdge.sequence &&
            pending.timeOrigin === marker.timeOrigin && pending.mediaEpoch === marker.mediaEpoch &&
            this.doc === doc && doc === document && isTopFrame() && doc.URL === pageUrl &&
            doc.visibilityState === 'hidden' && doc.defaultView?.performance.timeOrigin === marker.timeOrigin &&
            !this.cacheCapture.hasScanActivity() && this.canCoalesceHistoryDiscovery(pageUrl) &&
            this.isCurrentResourceContext(context) && controller.hasDeferredInitialRead(context) &&
            this.readNativeHistoryEdgeObservation() === nextEdge && this.controller === controller &&
            // A stamped notice performs its own detector check at delivery.
            (stamp !== undefined || this.detector === detector) && this.activeMediaIdentity === media &&
            this.mediaEpoch === marker.mediaEpoch && this.navigationEpoch === context.navigationEpoch &&
            !this.destroyed && !this.historyDiscoveryRetired && !this.mergeDockView &&
            this.resourceSnapshotSequence === 0 && this.resourceSnapshotKey === undefined &&
            this.lastResourcePushKey === undefined && this.resourceHistoryEpoch === (stamp?.epoch ?? read.historyEpoch) &&
            this.manifestReadyTimer === next && next.historyPair === pair && next.historyEdge === nextEdge &&
            next.cid === notice.cid && !!next.deferredDiscovery && this.manifestReadySequence === next.sequence &&
            next.sequence === marker.sequence + 1 && nextEdge.sequence === edge.sequence + 1 &&
            next.observedHistoryManifest?.nonce !== marker.nonce && pair.pageUrl === pageUrl &&
            pair.mediaEpoch === marker.mediaEpoch && pair.navigationEpoch === context.navigationEpoch;
        };
        return { next, current };
      };
      if (detector) read.pendingComparison = () => adjacent()?.current;
      observeOverlap = () => {
        const comparison = adjacent();
        if (!comparison) return;
        const { next, current } = comparison;
        if (current() && this.pendingManifestDetectorRead === read && read.invalidation === undefined &&
            !next.overlapDetector) next.overlapDetector = { current, followup: false };
      };
      read.keepInitialRead = () => {
        const stamp = read.invalidation;
        if (!stamp) return false;
        const comparison = adjacent(stamp);
        if (!comparison) return false;
        const { next } = comparison;
        const current = () => comparison.current() && this.pendingManifestDetectorRead === read &&
          read.invalidation === stamp && !this.navigationSending && !this.pendingNavigation;
        const currentDetector = this.detector;
        if (!this.hiddenDiscoveryInFlight || !current() ||
            !this.reuseHistoryDetector(pageUrl, current) || !current() || this.detector !== currentDetector ||
            !this.hiddenDiscoveryInFlight) return false;
        // Only the new edge's own live input check is reusable. Automatic
        // completion still needs its second check and gets no commit rights.
        next.validatedPrevious = true;
        ownsInitialRead = current;
        read.successorDetectorCurrent = () => next.cid === notice.cid && next.validatedPrevious === true &&
          this.navigationEpoch === context.navigationEpoch && this.mediaEpoch === context.mediaEpoch &&
          next.deferredDiscovery !== undefined && current();
        notice.retry = true;
        return true;
      };
    }
    this.pendingManifestDetectorRead = read;
    this.hiddenDiscoveryInFlight = true;
    const activity = this.workflowActivity.begin('resources');
    let timer: number | undefined;
    try {
      // A timeout permits a normal refresh, but only the actual transport
      // settling releases its slot. Never hold up a newer CID or navigation.
      const actual = Promise.resolve().then(() => {
        if (this.pendingManifestDetectorRead !== read || !eligible()) return;
        read.deferredRequestSent = true;
        return chrome.runtime.sendMessage({
          type: 'AGENT_HISTORY_DISCOVERY', nonce: marker.nonce, mediaEpoch: context.mediaEpoch,
        }) as Promise<ApiResponse<unknown>>;
      }).finally(() => {
        this.hiddenDiscoveryInFlight = false;
        this.workflowActivity.end(activity);
      });
      const reply = await Promise.race([
        actual,
        new Promise<undefined>(resolve => {
          timer = setTimeout(resolve, WORKER_HISTORY_REPLY_MS);
        }),
      ]);
      const stamp = read.invalidation;
      if (stamp === undefined && observeOverlap && read.deferredRequestSent &&
          this.pendingManifestDetectorRead === read && !this.hiddenDiscoveryInFlight &&
          reply?.ok === true && reply.data === marker.nonce) {
        try { observeOverlap(); } catch { /* No optional comparison. */ }
      }
      if (notice && ownsInitialRead) {
        if (reply?.ok === true && reply.data === marker.nonce && ownsInitialRead()) notice.retry = false;
        // Never return a successful discovery for the superseded request.
        return false;
      }
      // Only the Worker's own nonce can finish discovery. An independent
      // ready notice stays unread until opening, never a covering stamp.
      if (stamp === false && read.deferredReadyEpoch !== undefined) {
        return reply?.ok === true && reply.data === marker.nonce &&
          this.pendingManifestDetectorRead === read && eligible() &&
          !this.destroyed && !this.historyDiscoveryRetired && this.doc.visibilityState === 'hidden' &&
          this.controller === controller && marker.sequence === this.manifestReadySequence &&
          !this.navigationSending && !this.pendingNavigation &&
          this.pendingManifestDetectorRead === read && read.invalidation === false &&
          read.deferredReadyEpoch === this.resourceHistoryEpoch;
      }
      return reply?.ok === true && reply.data === marker.nonce &&
        this.pendingManifestDetectorRead === read && eligible() &&
        this.pendingManifestDetectorRead === read && stamp !== false &&
        read.invalidation === stamp && (!stamp || stamp.epoch === this.resourceHistoryEpoch);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.pendingManifestDetectorRead === read) this.pendingManifestDetectorRead = undefined;
    }
  }

  private async drainManifestPublications(): Promise<void> {
    const activity = this.workflowActivity.begin('manifest');
    try {
      while (!this.destroyed && this.pendingManifestPublication) {
        const pending = this.pendingManifestPublication;
        try {
          await pending.state;
        } catch {
          // Retire every publication sharing this failed state drain. A newer
          // publication with its own state drain still needs its Dock refresh.
          if (this.pendingManifestPublication?.state === pending.state) {
            this.pendingManifestPublication = undefined;
          }
          continue;
        }
        const latest = this.pendingManifestPublication;
        if (!latest) return;
        // A new drain may start after the previous one settles. Do not publish
        // that newer identity until its own current state has been sent too.
        if (latest.state !== pending.state) continue;
        this.pendingManifestPublication = undefined;
        if (
          latest.sequence !== this.manifestReadySequence ||
          !this.isCurrentRouteSession(latest.context)
        ) continue;
        if (!manifestReadyIdentityForCurrentRoute(this.doc.URL, latest.identity)) continue;
        const backup = this.deferredManifestState;
        const joined = backup?.readmission && backup.scope.edge.sequence === latest.historyManifest?.edgeSequence
          ? backup : undefined;
        if (latest.historyManifest && (joined || (this.resourceSnapshotSequence === 0 &&
            !this.hiddenDiscoveryInFlight &&
            this.controller?.hasDeferredInitialRead?.(this.resourceContext())))) {
          const notice = { cid: latest.identity.cid, retry: false };
          void this.discoverForDeferredView(latest.historyManifest, notice).catch(() => false).then(async discovered => {
            if (discovered) return;
            if (joined && this.deferredManifestState === joined) {
              // A superseded discovery without a retry cannot issue the GET
              // below. Leave the independently armed state deadline intact.
              if (joined.handle !== undefined && joined.arm && !notice.retry &&
                  latest.sequence !== this.manifestReadySequence) return;
              // Restore the ordinary State-before-GET ordering if discovery
              // failed, timed out or lost its hidden consumer.
              if (joined.handle !== undefined) {
                const handle = joined.handle;
                const allowRetry = joined.arm?.allowRetry ?? true;
                delete joined.arm;
                joined.handle = undefined;
                joined.view.clearTimeout(handle);
                // A late failure can meet the already armed retry. Advancing
                // it must not grant another retry or replace a newer owner.
                if (this.deferredManifestState === joined)
                  joined.drain = this.resumeDeferredManifestState(joined, allowRetry);
              }
              await (joined.drain ?? this.stateSync)?.catch(() => undefined);
            }
            if ((latest.sequence === this.manifestReadySequence ||
                (notice.retry && this.resourceSnapshotSequence === 0 && this.lastResourcePushKey === undefined)) &&
                this.isCurrentRouteSession(latest.context) &&
                manifestReadyIdentityForCurrentRoute(this.doc.URL, latest.identity))
              // The earlier transport can still deliver a recovery. Its nonce
              // must never identify the replacement request.
              this.controller?.refreshResources(true, true);
          }).catch(() => undefined);
          continue;
        }
        if (latest.historyManifest) this.controller?.refreshResources(true, true, latest.historyManifest);
        else this.controller?.refreshResources(true, true);
      }
    } finally {
      this.manifestPublicationPending = false;
      this.workflowActivity.end(activity);
    }
  }

  private readonly handleBilibiliRouteChanged = (event: Event): void => {
    if (this.destroyed) return;
    const pageUrl = this.doc.URL;
    const identity = bilibiliRouteChangedIdentityForCurrentRoute(
      pageUrl,
      (event as CustomEvent<unknown>).detail,
    );
    if (!identity) return;
    const historyEdge = this.noteHistoryOccurrence('route', event);
    if (
      !historyEdge ||
      !identity.cid ||
      this.historyDiscoveryQueued ||
      this.historyDiscoveryRetired ||
      this.routeKey !== siteMediaRouteKey(pageUrl) ||
      !this.canCoalesceHistoryDiscovery(pageUrl)
    ) {
      this.scanBilibiliDiscovery();
      return;
    }
    const nextManifestSequence = this.manifestReadySequence + 1;
    const { navigationEpoch, mediaEpoch } = this;
    const currentGeneration = () =>
      !this.destroyed &&
      !this.historyDiscoveryRetired &&
      this.navigationEpoch === navigationEpoch;
    const sameRoute = () => this.doc.URL === pageUrl && currentGeneration();
    const activity = this.workflowActivity.begin('manifest');
    this.historyDiscoveryQueued = { edge: historyEdge, cid: identity.cid, sequence: nextManifestSequence };
    // MAIN sends the route notification and cached replay in the same turn.
    // A matching replay can do one fresh scan on its normal debounce.
    queueMicrotask(() => {
      try {
        if (!currentGeneration()) return;
        const timer = this.manifestReadyTimer;
        if (
          timer &&
          timer.sequence === nextManifestSequence &&
          timer.historyEdge === historyEdge &&
          timer.cid === identity.cid &&
          !timer.deferredDiscovery &&
          this.canCoalesceHistoryDiscovery(pageUrl) &&
          this.readNativeHistoryEdgeObservation() === historyEdge &&
          sameRoute() &&
          this.mediaEpoch === mediaEpoch &&
          this.manifestReadyTimer === timer
        ) {
          timer.historyPair = { pageUrl, navigationEpoch, mediaEpoch };
          timer.deferredDiscovery = (replacement) => {
            if (!sameRoute()) return;
            const queued = this.historyDiscoveryQueued;
            const edge = replacement?.historyEdge;
            if (replacement && edge && queued && queued.edge === edge &&
                queued.sequence === replacement.sequence && replacement.sequence === timer.sequence + 1 &&
                edge.sequence === historyEdge.sequence + 1 &&
                replacement.cid === timer.cid && queued.cid === timer.cid) {
              // The older timer still owes fresh discovery even when a new
              // paired replay supersedes it. Validate its live inputs now.
              const current = () => this.canCoalesceHistoryDiscovery(pageUrl) &&
                !this.cacheCapture.hasScanActivity() && this.readNativeHistoryEdgeObservation() === edge &&
                sameRoute() && this.mediaEpoch === mediaEpoch && this.historyDiscoveryQueued === queued &&
                this.manifestReadyTimer === replacement && this.manifestReadySequence === replacement.sequence;
              try {
                if (this.reuseHistoryDetector(pageUrl, current)) {
                  replacement.validatedPrevious = true;
                  const initial = this.stateTimer?.initialReadmission;
                  if (initial?.manifest === timer && initial.edge === historyEdge && current())
                    initial.supersededBy = replacement;
                  return;
                }
              } catch { /* Preserve the superseded timer's discovery. */ }
            }
            if (sameRoute()) this.scanBilibiliDiscovery();
          };
          return;
        }
        // A changed address may still need discovery if navigation has not
        // taken ownership yet. A superseded generation has no work to replay.
        if (currentGeneration()) this.scanBilibiliDiscovery();
      } finally {
        this.historyDiscoveryQueued = undefined;
        this.workflowActivity.end(activity);
      }
    });
  };

  private canCoalesceHistoryDiscovery(pageUrl: string): boolean {
    const player = this.activeMedia;
    return (
      this.doc.visibilityState === 'hidden' &&
      this.detector.hasCurrentHistoryRoute(pageUrl) &&
      player !== undefined &&
      player.mediaEpoch === this.mediaEpoch &&
      this.playback.isCurrentPausedHistoryVideo(player) &&
      !this.playback.hasPlayingMedia()
    );
  }

  private readonly retireHistoryDiscovery = (event: Event): void => {
    if (!event.isTrusted) return;
    this.historyDiscoveryRetired = true;
    if (this.manifestReadyTimer) {
      delete this.manifestReadyTimer.deferredDiscovery;
      delete this.manifestReadyTimer.historyPair;
    }
  };

  private scanBilibiliDiscovery(): void {
    // The current Detector gates bounded normalization reuse under fresh live
    // reads. Older work doubles/Agents retain their ordinary scanner fallback;
    // neither path suppresses manifest publication or forced Dock discovery.
    const scan = this.detector.scanForSameRouteHistory;
    if (typeof scan === 'function') scan.call(this.detector);
    else this.detector.scanNow();
  }

  private reuseHistoryDetector(pageUrl: string, current: () => boolean): boolean {
    const reuse = MediaDetector.prototype.reuseCurrentHistoryScan;
    return typeof reuse === 'function' && this.detector.reuseCurrentHistoryScan === reuse &&
      current() && reuse.call(this.detector, pageUrl) && current();
  }

  private requestManifestHookCheck(): void {
    const view = this.doc.defaultView;
    if (this.destroyed || !view) return;
    view.dispatchEvent(new view.Event(BILIBILI_MANIFEST_HOOK_CHECK_EVENT));
  }

  private scheduleIntegrityCheck(): void {
    const view = this.doc.defaultView;
    if (!this.canRunIntegrityCheck()) {
      if (view && this.integrityTimer != null) view.clearTimeout(this.integrityTimer);
      this.integrityTimer = undefined;
      this.integrityDeadline = undefined;
      return;
    }
    if (this.destroyed || !view || this.integrityTimer != null || !isTopFrame()) return;
    const now = view.performance?.now?.();
    const timer = view.setTimeout(() => {
      if (this.integrityTimer !== timer) return;
      this.integrityTimer = undefined;
      this.integrityDeadline = undefined;
      if (this.destroyed) return;
      if (!this.integrityPending && this.canRunIntegrityCheck()) {
        // Keep at most one publication continuation when the Worker stalls.
        // The periodic timer remains available to retry after a settled error.
        void this.runIntegrityCheck().catch(() => undefined);
      }
      this.scheduleIntegrityCheck();
    }, VISIBLE_MEDIA_INTEGRITY_INTERVAL_MS);
    this.integrityTimer = timer;
    this.integrityDeadline =
      now !== undefined && Number.isFinite(now)
        ? now + VISIBLE_MEDIA_INTEGRITY_INTERVAL_MS
        : undefined;
  }

  private runWakeIntegrity(nearPeriodicTickOnly = false): boolean {
    const view = this.doc.defaultView;
    if (!view || !this.canRunIntegrityCheck() || this.integrityPending) return false;
    if (nearPeriodicTickOnly) {
      const now = view.performance?.now?.();
      if (this.integrityTimer == null || this.integrityDeadline === undefined || now === undefined)
        return false;
      const remaining = this.integrityDeadline - now;
      if (
        !Number.isFinite(remaining) ||
        remaining < 0 ||
        remaining > HISTORY_TAIL_INTEGRITY_COALESCE_MS
      )
        return false;
    }
    if (this.integrityTimer != null) view.clearTimeout(this.integrityTimer);
    this.integrityTimer = undefined;
    this.integrityDeadline = undefined;
    // Detector's normal debounce has elapsed. Repair the hook and scan once
    // here, then start the periodic interval from this actual integrity run.
    void this.runIntegrityCheck().catch(() => undefined);
    this.scheduleIntegrityCheck();
    return true;
  }

  private canRunIntegrityCheck(): boolean {
    return (
      !this.destroyed &&
      this.doc.visibilityState === 'visible' &&
      !(isYouTubePage(this.doc.URL) && this.settings.youtubeEnabled === false) &&
      isSupportedMediaVideoPage(this.doc.URL)
    );
  }

  private readonly handleIntegrityVisibilityChange = (): void => {
    this.scheduleIntegrityCheck();
  };

  private async runIntegrityCheck(): Promise<void> {
    const activity = this.workflowActivity.begin('integrity');
    this.integrityPending = true;
    try {
      // Preserve hook repair, late-player discovery and same-player handoff.
      const replay: NonNullable<typeof this.integrityManifestReplay> = {};
      this.integrityManifestReplay = replay;
      try {
        this.requestManifestHookCheck();
      } finally {
        this.integrityManifestReplay = undefined;
      }
      this.detector.scanNow();
      const identity = manifestReadyIdentityForCurrentRoute(this.doc.URL, replay.identity);
      if (identity) this.playback.confirmCurrentRoutePlayerFromManifest();
      const previousStateTimer = this.stateTimer;
      this.playback.refresh();
      this.reconcileActiveMedia(this.playback.getMediaElements());
      if (identity) {
        this.artworkProviderIdentity = `bilibili:${identity.bvid}:${identity.cid}`;
      }
      const context = this.resourceContext();
      // Consume only the notification newly queued by this refresh. A timer
      // already owned by another event (including a reentrant hook event) stays.
      if (previousStateTimer == null && this.stateTimer != null) {
        this.clearStateTimer();
      }
      await this.sendState();
      if (this.canRunIntegrityCheck() && this.isCurrentResourceContext(context)) {
        this.controller?.refreshResources();
      }
    } finally {
      this.integrityPending = false;
      this.workflowActivity.end(activity);
    }
  }

  private handleDetectedNavigation(): void {
    if (this.destroyed) return;
    this.agentCommitClient?.invalidate();
    this.scheduleIntegrityCheck();
    this.synchronizeResourceNavigationGeneration();
    // Invalidate synchronously, before refreshing the DOM. Bilibili can retain
    // its old hidden player while mounting the next one, and that player must
    // never cross the route boundary as the selected/active identity.
    this.invalidateActiveMediaForRouteChange();
    this.requestManifestHookCheck();
    this.cancelRestartAtBeginning();
    this.playback.refresh();
    this.reconcileActiveMedia(this.playback.getMediaElements());
    this.controller?.update(this.playback.getMediaElements());
    this.controller?.resetForNavigation(this.resourceContext());
    const event: AgentEvent = {
      type: 'AGENT_PAGE_CHANGED',
      pageUrl: this.doc.URL,
      pageTitle: this.doc.title || '当前页面',
      mediaEpoch: this.mediaEpoch,
      ...(this.activeMedia ? { activeMedia: this.activeMedia } : {}),
    };
    // Keep the in-flight notification ordered, but retain only the newest
    // unsent route. Obsolete routes must not accumulate behind a slow Worker.
    // sendState still waits for this entire drain before publishing assets.
    this.pendingNavigation = event;
    if (!this.navigationSending) {
      this.navigationSending = true;
      this.navigationSync = Promise.resolve().then(async () => {
        const activity = this.workflowActivity.begin('navigation');
        try {
          while (!this.destroyed && this.pendingNavigation) {
            const next = this.pendingNavigation;
            this.pendingNavigation = undefined;
            await this.sendEvent(next);
          }
        } finally {
          this.navigationSending = false;
          this.workflowActivity.end(activity);
        }
      });
    }
  }

  private confirmRestartPosition(owner: Pick<MediaElementInfo, 'elementId' | 'lifecycleGeneration'>, paused: boolean): boolean {
    const media = this.playback.getControlledMediaElement(owner.elementId, owner.lifecycleGeneration);
    if (!media || (paused && !media.paused)) return false;
    const time = media.currentTime;
    return Number.isFinite(time) && time >= 0 && time <= 0.25;
  }

  private restartAtBeginning(sessionId: string, owner?: ActiveMediaFingerprint): void {
    const view = this.doc.defaultView;
    if (this.destroyed || !view) return;
    this.cancelRestartAtBeginning();
    const generation = this.restartSeekGeneration;
    const initialEpoch = this.mediaEpoch;
    const navigation = this.navigationEpoch;
    const current = () => {
      if (this.destroyed || generation !== this.restartSeekGeneration ||
          navigation !== this.navigationEpoch || !this.cacheCapture.ownsPausedRestart(sessionId))
        return false;
      // Only the first player can bind a previously empty page. Subsequent
      // replacements invalidate the generation in resetCacheForMediaEpoch.
      if (!owner && this.activeMedia &&
          (this.mediaEpoch === initialEpoch || this.mediaEpoch === initialEpoch + 1))
        owner = this.activeMedia;
      return owner ? sameActiveMediaIdentity(owner, this.activeMedia, true) : this.mediaEpoch === initialEpoch;
    };

    // The optional buffer-tail follower must not fight the bounded rewind
    // guard. Pausing the runtime stops that UI loop, while the MAIN hook still
    // maintains its bounded beginning archive for the eventual replay.
    this.cacheCapture.pause();

    pollRestartAtBeginning({
      getOwner: () => owner,
      confirmPosition: target => this.confirmRestartPosition(target, true),
      watchSeek: (callback, delayMs) => {
        const handle = view.setTimeout(() => {
          if (this.restartSeekTimer !== handle) return;
          this.restartSeekTimer = undefined;
          callback();
        }, Math.ceil(delayMs));
        this.restartSeekTimer = handle;
        return () => {
          if (this.restartSeekTimer !== handle) return;
          view.clearTimeout(handle);
          this.restartSeekTimer = undefined;
        };
      },
      getElements: () => this.playback.getMediaElements(),
      refresh: () => {
        this.playback.refresh();
      },
      seek: async (elementId) => {
        const result = await this.playback.execute(
          { action: 'seekTo', seconds: 0, pause: true },
          elementId,
        );
        return result.applied;
      },
      onUpdate: (elements) => {
        this.controller?.update([...elements]);
      },
      onStableReset: () => {
        // The site may have emitted watch-history segments while the rewind was
        // stabilizing. Clear them before declaring a from-zero capture; clear()
        // keeps the same session and asks MAIN to replay only its bounded,
        // continuous beginning archive.
        if (!current()) return;
        if (!this.cacheCapture.finishRestart(sessionId, this.cacheMediaIdentity(owner))) {
          void this.sendState();
          return;
        }
        this.doc.dispatchEvent(
          new CustomEvent('foxfetch:restart-at-beginning-ready', {
            detail: { generation },
          }),
        );
        void this.sendState();
      },
      onTimeout: () => {
        // Do not leave capture paused forever if a site never exposes a
        // seekable player. Rebuild from the safely archived beginning, but do
        // not mark it complete because a stable zero position was not proven.
        this.cacheCapture.finishRestart(sessionId);
        void this.sendState();
      },
      isCurrent: current,
      now: () => view.performance.now(),
      schedule: (callback, delayMs) => {
        this.restartSeekTimer = view.setTimeout(() => {
          this.restartSeekTimer = undefined;
          callback();
        }, delayMs);
      },
    });
  }

  private cancelRestartAtBeginning(): void {
    const view = this.doc.defaultView;
    if (this.restartSeekTimer != null) view?.clearTimeout(this.restartSeekTimer);
    this.restartSeekTimer = undefined;
    this.restartSeekGeneration += 1;
  }

  private sendReady(
    alreadyRegistered = false,
    keepOffer?: () => boolean,
    readProof?: () => Extract<AgentEvent, { type: 'AGENT_READY' }>['passiveProof'],
    readCompletion?: () => Extract<AgentEvent, { type: 'AGENT_READY' }>['completionProof'],
  ): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    delete this.lastPassiveRegistration;
    this.pairedStateRetry = undefined;
    this.agentCommitClient?.invalidate();
    if (alreadyRegistered) return Promise.resolve();
    this.pendingReadyPageUrl = this.doc.URL;
    // Reactivation may outpace the Worker reply. Keep one native request and
    // the latest unsent registration, rather than one Promise per injection.
    return (this.readySync ??= Promise.resolve().then(async () => {
      const activity = this.workflowActivity.begin('ready');
      try {
        while (!this.destroyed && this.pendingReadyPageUrl !== undefined) {
          const pageUrl = this.pendingReadyPageUrl;
          this.pendingReadyPageUrl = undefined;
          let preserve = false;
          let passiveProof: Extract<AgentEvent, { type: 'AGENT_READY' }>['passiveProof'];
          let completionProof: typeof passiveProof;
          try {
            preserve = keepOffer?.() === true;
            if (preserve) {
              passiveProof = readProof?.();
              completionProof = readCompletion?.();
            }
          } catch { preserve = false; passiveProof = undefined; completionProof = undefined; }
          readCompletion = undefined;
          keepOffer = undefined;
          readProof = undefined;
          const edge = passiveProof && this.readNativeHistoryEdgeObservation();
          if (passiveProof && edge)
            this.lastPassiveRegistration = { nonce: passiveProof.nonce, navigation: this.navigationEpoch,
              edge: edge.sequence, media: this.mediaEpoch, pageUrl };
          this.activeReadyPublication = completionProof?.publication;
          try {
            if (preserve) await this.sendEvent({ type: 'AGENT_READY', pageUrl,
              ...(passiveProof && { passiveProof }), ...(completionProof && { completionProof }) }, undefined, false, true);
            else await this.sendEvent({ type: 'AGENT_READY', pageUrl });
          } finally {
            this.activeReadyPublication = undefined;
          }
        }
      } finally {
        this.readySync = undefined;
        this.workflowActivity.end(activity);
      }
    }));
  }

  private sendState(recovery?: StateTimer, pairing?: true | PairedStateRetry): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    if (!pairing || pairing === true) this.pairedStateRetry = undefined;
    this.agentCommitClient?.invalidate();
    this.stateDirty = true;
    this.stateOfferRecovery = recovery;
    this.stateOfferPairing = pairing;
    // Share one navigation waiter and one in-flight state payload. Requests
    // arriving during the send mark a fresh snapshot necessary, not a queue of
    // captured snapshots or independent asynchronous publications.
    return (this.stateSync ??= Promise.resolve().then(async () => {
      const activity = this.workflowActivity.begin('state');
      try {
        while (!this.destroyed && this.stateDirty) {
          if (!(await this.waitForNavigationSync())) return;
          this.stateDirty = false;
          const recovery = this.stateOfferRecovery;
          this.stateOfferRecovery = undefined;
          const pairing = this.stateOfferPairing;
          this.stateOfferPairing = undefined;
          const snapshot = this.getSnapshot();
          const scope = recovery?.scanRecovery;
          if (recovery && (!this.isCurrentScanRecovery(recovery) || recovery.scanRecovery !== scope)) continue;
          if (pairing && pairing !== true) {
            if (this.pairedStateRetry !== pairing) continue;
            this.pairedStateRetry = undefined;
            if (!this.isCurrentPairedState(pairing)) continue;
          }
          const flight = recovery && scope ? { timer: recovery, scope, fallbackDue: false } : undefined;
          const pairedRetry = pairing === true ? undefined : pairing;
          const onCommitted = flight ? () => this.retireRecoveredStateTimer(flight)
            : pairedRetry ? () => {
                if (this.stateDirty || !this.isCurrentPairedState(pairedRetry)) return;
                const body = readAgentStateCommittedPayload(this.agentCommitClient);
                if (body) pairedRetry.committedRetryBody = body;
              } : undefined;
          this.scanRecoveryFlight = flight;
          try {
            await this.sendEvent(
              { type: 'AGENT_STATE', ...snapshot },
              onCommitted,
              pairing === true,
            );
          } finally {
            this.scanRecoveryFlight = undefined;
            // A later queued offer owns the next send. Otherwise preserve the
            // original fallback when the exact recovery did not cover it.
            if (flight?.fallbackDue && !this.stateDirty) void this.sendState(undefined, true);
          }
        }
      } finally {
        this.stateOfferRecovery = undefined;
        this.stateOfferPairing = undefined;
        this.stateSync = undefined;
        this.workflowActivity.end(activity);
      }
    }));
  }

  private isCurrentPairedState(retry: PairedStateRetry): boolean {
    return this.isCurrentPairScope(retry) && this.canCoalesceHistoryDiscovery(retry.pageUrl);
  }

  private isCurrentPairScope(retry: DeferredManifestState['scope']): boolean {
    return !this.destroyed && this.doc.URL === retry.pageUrl &&
      this.mediaEpoch === retry.mediaEpoch && this.navigationEpoch === retry.navigationEpoch &&
      this.readNativeHistoryEdgeObservation() === retry.edge;
  }

  private retireRecoveredStateTimer(flight: ScanRecoveryFlight): void {
    const { timer, scope } = flight;
    const current = () => !this.stateDirty && this.scanRecoveryFlight === flight &&
      timer.scanRecovery === scope &&
      (this.stateTimer === timer || (flight.fallbackDue && this.stateTimer === undefined)) &&
      this.isCurrentScanRecoveryScope(scope);
    // Keep the timed recovery if the acknowledged body no longer matches the
    // live paused document or any other state request has joined the timer.
    try {
      if (!current()) return;
      const acknowledged = readAgentStateCommittedPayload(this.agentCommitClient);
      if (!acknowledged) return;
      const offered = observeAgentStateOffer({
        type: 'AGENT_STATE',
        ...this.projectSnapshot(this.readSnapshotArtwork()),
      });
      if (
        equalConsumerObservations(acknowledged, offered) &&
        readAgentStateCommittedPayload(this.agentCommitClient) === acknowledged &&
        current()
      ) {
        flight.fallbackDue = false;
        if (this.stateTimer === timer) this.clearStateTimer();
      }
    } catch {
      // Optional equivalence proof cannot break the state drain.
    }
  }

  private async waitForNavigationSync(): Promise<boolean> {
    let pending: Promise<void>;
    do {
      if (this.destroyed) return false;
      pending = this.navigationSync;
      await pending;
      if (this.destroyed) return false;
    } while (pending !== this.navigationSync);
    return true;
  }

  private assertLive(): void {
    if (this.destroyed)
      throw new DOMException('媒体代理已销毁，请重新打开页面入口。', 'AbortError');
  }

  private async sendEvent(event: AgentEvent, onCommitted?: () => void, fromStateTimer = false, preserveReadyOffer = false): Promise<void> {
    if (this.destroyed) return;
    const backup = fromStateTimer ? this.deferredManifestState : undefined;
    const previous = backup?.scope;
    let publication: ReturnType<
      ReturnType<typeof createAgentStateCommitClient>['beginPublication']
    >;
    let client: ReturnType<typeof createAgentStateCommitClient> | undefined;
    let retry: PairedStateRetry | undefined;
    let pendingTimer: PendingTimerStatePublication | undefined;
    try {
      if (
        event.type === 'AGENT_STATE' &&
        isTopFrame() &&
        siteMediaRouteKey(event.pageUrl).startsWith('bilibili:')
      ) {
        // Retain the ordinary receipt even when no local payload can be observed.
        client = this.agentCommitClient ??= createAgentStateCommitClient();
        publication = client.beginPublication({
          pageUrl: event.pageUrl,
          mediaEpoch: event.mediaEpoch,
        });
      } else if (event.type !== 'AGENT_READY' || !preserveReadyOffer) this.agentCommitClient?.invalidate();
      const edge = fromStateTimer && publication && this.readNativeHistoryEdgeObservation();
      if (edge && publication && event.type === 'AGENT_STATE' &&
          event.pageUrl === this.doc.URL && event.mediaEpoch === this.mediaEpoch &&
          this.canCoalesceHistoryDiscovery(event.pageUrl)) {
        retry = { publicationId: publication.publicationId, pageUrl: event.pageUrl,
          mediaEpoch: event.mediaEpoch, navigationEpoch: this.navigationEpoch, edge };
        this.pairedStateRetry = retry;
      }
      const manifestTimer = this.manifestReadyTimer;
      const deferManifestRetry = retry && manifestTimer?.historyEdge === retry.edge &&
        this.readPendingHistoryManifestScan() !== undefined && this.manifestReadyTimer === manifestTimer;
      const message = publication ? { ...event, commitPublication: publication,
        ...(retry && { retryAfterPairing: true as const }),
        ...(deferManifestRetry && { deferManifestRetry: true as const }) } : event;
      let offered:
        | {
            proof: ConsumerObservation;
            doc: Document;
            pageUrl: string;
            mediaEpoch: number;
            navigationEpoch: number;
          }
        | undefined;
      if (publication && message.type === 'AGENT_STATE') {
        try {
          const doc = this.doc;
          if (
            doc.visibilityState === 'hidden' &&
            doc.URL === message.pageUrl &&
            this.mediaEpoch === message.mediaEpoch
          ) {
            const payload = { ...message };
            delete payload.commitPublication;
            delete payload.retryAfterPairing;
            delete payload.deferManifestRetry;
            const navigationEpoch = this.navigationEpoch;
            const proof = observeAgentStateOffer(payload);
            if (proof.complete)
              offered = {
                proof,
                doc,
                pageUrl: message.pageUrl,
                mediaEpoch: message.mediaEpoch,
                navigationEpoch,
              };
          }
        } catch {
          // Optional local observation must not cancel the publication.
        }
      }
      const drain = this.stateSync;
      const deferred = this.deferredManifestState;
      if (drain && deferred?.readmission && deferred.sending === drain &&
          !fromStateTimer && !this.stateDirty &&
          publication && client && offered?.proof.complete && !offered.proof.identities.length &&
          offered.pageUrl === deferred.scope.pageUrl && offered.mediaEpoch === deferred.scope.mediaEpoch &&
          offered.navigationEpoch === deferred.scope.navigationEpoch) {
        const prior = deferred.backupOffer;
        if (!prior && manifestTimer?.historyPair && manifestTimer.historyEdge === deferred.scope.edge &&
            manifestTimer.sequence === this.manifestReadySequence) {
          deferred.backupOffer = {
            client, publication, drain, body: offered.proof, scope: deferred.scope, timer: manifestTimer,
          };
        } else if (prior?.waiting && prior.drain === drain && prior.client === client &&
            prior.scope === deferred.scope && prior.timer.sequence === this.manifestReadySequence) {
          // Check the live edge after the drain. A failed optional read
          // must never prevent this ordinary message reaching the Worker.
          prior.successor = offered.proof;
        }
      }
      if (retry && client && offered && drain) {
        pendingTimer = { scope: retry, client, body: offered.proof, drain };
        this.pendingTimerStatePublication = pendingTimer;
        // The Worker can answer before the paired manifest timer fires. Keep
        // the exact offer on that timer so its commit or retry can be checked.
        if (deferManifestRetry && manifestTimer && this.manifestReadyTimer === manifestTimer)
          manifestTimer.timerPublication = pendingTimer;
      }
      const response: unknown = await chrome.runtime.sendMessage(message);
      if (publication && client) {
        if (this.destroyed) client.destroy();
        else {
          let payload: ConsumerObservation | undefined;
          try {
            if (
              offered &&
              this.agentCommitClient === client &&
              this.doc === offered.doc &&
              this.doc.URL === offered.pageUrl &&
              this.mediaEpoch === offered.mediaEpoch &&
              this.navigationEpoch === offered.navigationEpoch
            )
              payload = offered.proof;
          } catch {
            // Native document identity may age out before a still-valid receipt arrives.
          }
          if (client.acceptCommitted(publication, response, payload)) {
            onCommitted?.();
            if (payload && this.deferredManifestState) this.retireDeferredManifestState(payload,
              backup && previous && retry ? { backup, previous, timer: retry, client } : undefined,
              { client });
          }
          if (retry && this.pairedStateRetry === retry) {
            const until = deferManifestRetry
              ? readAgentStatePairingRetryDeadline(response, retry.publicationId) : undefined;
            if ((until !== undefined || isMatchedAgentStateResync(response, retry.publicationId)) && this.isCurrentPairedState(retry)) {
              retry.resync = true;
              if (until !== undefined) retry.pairingRetryUntil = until;
            } else this.pairedStateRetry = undefined;
          }
        }
      }
    } catch {
      if (retry && this.pairedStateRetry === retry) this.pairedStateRetry = undefined;
      // Report failure against its original token. A late rejection from an
      // older send must not erase a newer publication's accepted receipt.
      if (publication && client) client.acceptCommitted(publication, undefined);
      // No listener during extension shutdown/reload; the next scan resynchronizes state.
    } finally {
      if (pendingTimer && this.pendingTimerStatePublication === pendingTimer)
        this.pendingTimerStatePublication = undefined;
    }
  }
}

export default defineUnlistedScript({
  // Preserve main()'s return value for chrome.scripting.executeScript InjectionResult.result.
  globalName: true,
  main() {
    const scope = globalThis as AgentGlobal;
    const existing = scope[AGENT_GLOBAL_KEY];
    if (existing?.version === 6 && existing.buildId === AGENT_BUILD_ID) {
      return existing.reactivate();
    }
    const staleHost = document.getElementById(FLOATING_CONTROLLER_HOST_ID);
    if (staleHost) {
      // A pre-update isolated world can keep DOM observers alive even though
      // its extension APIs are invalid. If it later re-appends its old Dock,
      // this permanent inline guard prevents users from invoking stale code.
      staleHost.style.setProperty('display', 'none', 'important');
      staleHost.setAttribute('aria-hidden', 'true');
      staleHost.dataset.agentBuild = 'superseded';
    }
    existing?.destroy();

    const agent = new MediaAgentRuntime(document);
    scope[AGENT_GLOBAL_KEY] = agent;
    try {
      return agent.start();
    } catch (error) {
      // start() can fail after observers, timers or the runtime listener have
      // been attached. Retire that partial instance before any later injection
      // can mistake its published identity for a successfully started Agent.
      agent.destroy();
      throw error;
    }
  },
});
import { readInlineImage } from '../modules/detector/inline-images';
import { scanDocument } from '../modules/detector/media-detector';
