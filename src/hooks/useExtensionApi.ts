import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';

import { DEFAULT_SETTINGS } from '../shared/constants';
import { setLanguage, t as uiText } from '../shared/i18n';
import { useLanguage } from './useLanguage';
import { mediaActionContext, useMediaFeedbackGuard } from './useMediaActionScope';
import { subscribeWithInitialSnapshot } from './initial-snapshot-subscription';
import { initialUiThemeMode } from '../shared/ui-theme';
import { SettingsReceiptFence } from '../modules/storage/settings-receipt-fence';
import type { SettingsOrderReceipt } from '../modules/storage/settings-order-receipt';
import type {
  SettingsOrderView,
  SettingsSaveResult,
  SettingsSaveToken,
} from '../modules/storage/settings-order';
import { siteMediaRouteKey } from '../modules/detector/site-media';
import { selectCachedNetworkTrackPair } from '../modules/resolver/cached-track-policy';
import type {
  ActiveTabInfo,
  ApiResponse,
  AppSettings,
  DownloadRecord,
  MediaAccessIntent,
  MediaAccessIntentAction,
  MediaAccessIntentResult,
  MediaAccessIntentStaged,
  MediaProductDownloadMode,
  MediaProductDownloadResult,
  PermissionGatedMediaAction,
  PermissionGatedMediaIntent,
  PermissionGatedMediaIntentResult,
  PermissionGatedMediaIntentStaged,
  PlaybackCommand,
  PlaybackCommandResult,
  ResolvedSourceDownload,
  SourceCaptureStarted,
  TabMediaState,
  ThemeMode,
  UiRequest,
} from '../shared/types';
import {
  FULL_MEDIA_ACCESS_PERMISSIONS,
  createPermissionIntent,
  runMediaAccessIntent,
  runPermissionIntent,
} from '../modules/permissions';

interface TabStateUpdatedEvent {
  type: 'TAB_STATE_UPDATED';
  state: TabMediaState;
}

interface DownloadsUpdatedEvent {
  type: 'DOWNLOADS_UPDATED';
  downloads: DownloadRecord[];
}

interface SettingsUpdatedEvent {
  type: 'SETTINGS_UPDATED' | 'SETTINGS_UPDATED_V2';
  settings?: AppSettings;
  receipt?: unknown;
}

type UiEvent = TabStateUpdatedEvent | DownloadsUpdatedEvent | SettingsUpdatedEvent;

function uiEvent(message: unknown): Partial<UiEvent> | undefined {
  if (message == null || typeof message !== 'object' || Array.isArray(message)) return undefined;
  return message as Partial<UiEvent>;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '操作未完成，请稍后重试';
}

export function isTransientPageSyncError(error: unknown): boolean {
  return /(?:页面|媒体)(?:已变化|正在变化)|重新扫描后再解析/u.test(errorMessage(error));
}

export async function sendUiRequest<T>(request: UiRequest): Promise<T> {
  const response = (await chrome.runtime.sendMessage(request)) as ApiResponse<T> | undefined;
  if (!response) throw new Error('扩展后台暂时没有响应');
  if (!response.ok) throw new Error(response.error || '操作失败');
  return response.data;
}

/**
 * Opens the resource center through the background so the user-activation-gated
 * side-panel call and Dock suppression happen as one ordered operation.
 */
export async function openResourceCenterForTab(tabId: number): Promise<void> {
  await sendUiRequest<null>({ type: 'OPEN_SIDE_PANEL', tabId });
}

/**
 * Durable permission gateway for merge actions. The background can finish the
 * staged action through permissions.onAdded even if an action popup closes.
 */
export function startMediaAccessIntent(
  action: MediaAccessIntentAction,
): Promise<MediaAccessIntentResult> {
  return runMediaAccessIntent(action, {
    stage: (intent: MediaAccessIntent) =>
      sendUiRequest<MediaAccessIntentStaged>({ type: 'STAGE_MEDIA_ACCESS_INTENT', intent }),
    commit: (intentId: string) =>
      sendUiRequest<MediaAccessIntentResult>({
        type: 'COMMIT_MEDIA_ACCESS_INTENT',
        intentId,
      }),
    cancel: (intentId: string) =>
      sendUiRequest<null>({ type: 'CANCEL_MEDIA_ACCESS_INTENT', intentId }).then(() => undefined),
  });
}

/** Durable permission gateway shared by direct downloads and source capture. */
export function startPermissionMediaIntent(
  action: PermissionGatedMediaAction,
  permissions: chrome.permissions.Permissions,
): Promise<PermissionGatedMediaIntentResult> {
  const intent = createPermissionIntent(action) as PermissionGatedMediaIntent;
  return runPermissionIntent(intent, permissions, {
    stage: (stagedIntent: PermissionGatedMediaIntent) =>
      sendUiRequest<PermissionGatedMediaIntentStaged>({
        type: 'STAGE_PERMISSION_MEDIA_INTENT',
        intent: stagedIntent,
      }),
    commit: (intentId: string) =>
      sendUiRequest<PermissionGatedMediaIntentResult>({
        type: 'COMMIT_PERMISSION_MEDIA_INTENT',
        intentId,
      }),
    cancel: (intentId: string) =>
      sendUiRequest<null>({ type: 'CANCEL_PERMISSION_MEDIA_INTENT', intentId }).then(
        () => undefined,
      ),
  });
}

export interface InitialSettingsView {
  (): Promise<Extract<SettingsOrderView, { status: 'ready' }> | undefined>;
  takeInitialSuspension?: () => boolean;
}

export function useAppSettings(
  initialAppearance?: Promise<ThemeMode>,
  readInitialView?: InitialSettingsView,
) {
  useLanguage();
  const [settings, setSettings] = useState<AppSettings>(() => ({
    ...DEFAULT_SETTINGS,
    themeMode: initialUiThemeMode(),
  }));
  const [appearanceReady, setAppearanceReady] = useState(!initialAppearance);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const pendingSaves = useRef(0);
  const [error, setErrorState] = useState<string>();
  const errorOwner = useRef<object | undefined>(undefined);
  const readErrorOwner = useRef<object | undefined>(undefined);
  const setError = useCallback((value: SetStateAction<string | undefined>) => {
    // Foreground/save feedback supersedes an older read, even before React commits.
    errorOwner.current = {};
    readErrorOwner.current = undefined;
    setErrorState(value);
  }, []);
  const [settingsRecovery, setSettingsRecovery] =
    useState<Extract<SettingsOrderView, { status: 'recovery-required' }>>();
  const saveFeedbackGuard = useMediaFeedbackGuard('settings-save');
  const receiptFence = useRef(new SettingsReceiptFence());
  const refreshSettings = useRef<(() => Promise<void>) | undefined>(undefined);
  const optionsSuspended = useRef<boolean | undefined>(undefined);
  const initialView = useRef<ReturnType<InitialSettingsView> | null | undefined>(undefined);

  useEffect(() => {
    let disposed = false,
      reading: Promise<void> | undefined,
      readStarting = false,
      readDirty = false;
    let suspended = false;
    let generation = 0;
    const apply = (receipt: unknown, authoritative = false) => {
      if (disposed) return;
      const result = receiptFence.current.accept(receipt, authoritative);
      if (result === 'applied') {
        const value = receiptFence.current.current!.settings;
        setLanguage(value.uiLanguage);
        setSettings(value);
        if (initialAppearance) setAppearanceReady(true);
      }
      return result;
    };
    const read = (): Promise<void> => {
      if (disposed || suspended) return Promise.resolve();
      if (reading) {
        readDirty = true;
        return reading;
      }
      if (readStarting) {
        readDirty = true;
        return Promise.resolve();
      }
      const startedGeneration = generation;
      const live = () => !disposed && !suspended && generation === startedGeneration;
      const started = receiptFence.current.current;
      const startedErrorOwner = errorOwner.current;
      const precedingReadError = readErrorOwner.current;
      const publishReadError = (message: string) => {
        if (disposed || errorOwner.current !== startedErrorOwner) return;
        const owner = {};
        errorOwner.current = owner;
        readErrorOwner.current = owner;
        setErrorState(message);
      };
      readStarting = true;
      if (readInitialView && initialView.current === undefined) {
        const pending = Promise.resolve().then(readInitialView).catch(() => undefined);
        initialView.current = pending;
        void pending.then(() => {
          if (initialView.current === pending) initialView.current = null;
        });
      }
      const workerView = () => sendUiRequest<SettingsOrderView>({ type: 'GET_SETTINGS_V2' });
      const request = initialView.current
        ? initialView.current.then((view) => {
            if (view) return view;
            if (!live()) throw new Error('Settings view is no longer mounted');
            return workerView();
          })
        : workerView();
      const pendingRead = request
        .then((view) => {
          if (!live()) return;
          const authority = receiptFence.current.authorityId;
          if (authority !== started?.authorityId && authority !== view.receipt?.authorityId) {
            // A newer publication established another authority during this read.
            readDirty = true;
            return;
          }
          if (view.status !== 'ready') {
            setSettingsRecovery(view);
            if (view.receipt) apply(view.receipt, true);
            publishReadError(view.reason);
            return;
          }
          setSettingsRecovery(undefined);
          if (apply(view.receipt, true) === 'resync') throw new Error('设置回执不一致，请重新打开');
          const current = receiptFence.current.current;
          if (
            precedingReadError !== undefined &&
            errorOwner.current === startedErrorOwner &&
            readErrorOwner.current === precedingReadError &&
            current?.authorityId === view.receipt.authorityId &&
            current.revision === view.receipt.revision &&
            current.requestId === view.receipt.requestId
          ) {
            // Only a verified current receipt retires this read's own obsolete
            // error. A stale reply cannot erase newer mutation/save feedback.
            errorOwner.current = undefined;
            readErrorOwner.current = undefined;
            setErrorState(undefined);
          }
        })
        .catch((reason) => {
          const current = receiptFence.current.current;
          if (
            live() &&
            (!current ||
              (current.authorityId === started?.authorityId &&
                current.revision === started?.revision))
          )
            publishReadError(errorMessage(reason));
        })
        .finally(() => {
          if (!live()) return;
          reading = undefined;
          setLoading(false);
          if (readDirty) {
            readDirty = false;
            void read();
          }
        });
      readStarting = false;
      if (live()) reading = pendingRead;
      else if (!disposed && !suspended && readDirty) {
        readDirty = false;
        void read();
      }
      return pendingRead;
    };
    const listener = (message: unknown) => {
      if (suspended) return;
      const event = uiEvent(message);
      if (event?.type === 'SETTINGS_UPDATED_V2') {
        const result = apply(event.receipt);
        if (result === 'resync') void read();
        else if (result === 'applied' && (reading || readStarting)) readDirty = true;
        else if (
          (result === 'applied' || result === 'ignored') &&
          !reading &&
          !readStarting &&
          readErrorOwner.current !== undefined &&
          errorOwner.current === readErrorOwner.current
        ) {
          // An accepted push proves a commit, not current native-witness readiness.
          // Only its current stamp may wake one authoritative read to recover the
          // owned READ error; stale events and foreground/save errors cannot do so.
          const current = receiptFence.current.current;
          const receipt = event.receipt as SettingsOrderReceipt; // validated by apply
          if (
            current?.authorityId === receipt.authorityId &&
            current.revision === receipt.revision &&
            current.requestId === receipt.requestId
          )
            void read();
        }
      } else if (event?.type === 'SETTINGS_UPDATED') void read();
    };
    const changed = (changes: Record<string, unknown>, area: string) => {
      if (
        (area === 'sync' && 'foxfetch:settings' in changes) ||
        (area === 'local' && 'foxfetch:video-save-policy' in changes)
      )
        void read();
    };
    const visible = () => {
      if (document.visibilityState !== 'hidden') void read();
    };
    // pagehide can leave the URL unchanged. A restored document must not wait on
    // a suspended read, or let its completion clear the next read's slot.
    const hide = () => {
      suspended = optionsSuspended.current = true;
      generation++;
      initialView.current = null;
      reading = undefined;
      readDirty = false;
    };
    const show = (event: PageTransitionEvent) => {
      if (!suspended || event.persisted === false) return;
      suspended = optionsSuspended.current = false;
      void read();
    };
    if (readInitialView) {
      window.addEventListener('pagehide', hide);
      window.addEventListener('pageshow', show);
      // Take the bootstrap snapshot after subscribing. StrictMode can replay
      // effects, so retain the live state rather than reusing a stale snapshot.
      optionsSuspended.current ??= readInitialView.takeInitialSuspension?.() ?? false;
      if (optionsSuspended.current) hide();
    }
    refreshSettings.current = read;
    chrome.runtime.onMessage.addListener(listener);
    chrome.storage?.onChanged?.addListener(changed);
    window.addEventListener('focus', visible);
    document.addEventListener('visibilitychange', visible);
    void read();
    if (initialAppearance) {
      void initialAppearance.then((themeMode) => {
        // The raw appearance fallback never overrides a verified settings receipt.
        if (disposed || receiptFence.current.current) return;
        setSettings((previous) => ({ ...previous, themeMode }));
        setAppearanceReady(true);
      });
    }
    return () => {
      disposed = true;
      if (readInitialView) {
        window.removeEventListener('pagehide', hide);
        window.removeEventListener('pageshow', show);
      }
      refreshSettings.current = undefined;
      chrome.runtime.onMessage.removeListener(listener);
      chrome.storage?.onChanged?.removeListener(changed);
      window.removeEventListener('focus', visible);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [initialAppearance, readInitialView]);

  const saveSettingsWithReceipt = useCallback(
    async (patch: Partial<AppSettings>, base?: AppSettings, importChoice?: boolean) => {
      const ownsFeedback = saveFeedbackGuard();
      if (!ownsFeedback()) throw new Error('设置界面已关闭，请重新打开后保存');
      pendingSaves.current += 1;
      setSaving(true);
      setError(undefined);
      try {
        const authorityId = receiptFence.current.current?.authorityId;
        if (!authorityId) throw new Error('设置尚未完成验证，请重新打开后保存');
        const token =
          importChoice === undefined
            ? await sendUiRequest<SettingsSaveToken>({
                type: 'STAGE_SETTINGS_SAVE_V2',
                authorityId,
                patch,
                ...(base ? { base } : {}),
              })
            : await sendUiRequest<SettingsSaveToken>({
                type: 'IMPORT_SETTINGS_CANDIDATE_V2',
                authorityId,
                fingerprint: settingsRecovery?.candidate?.fingerprint ?? '',
                saveAs: importChoice,
              });
        let result: SettingsSaveResult;
        try {
          result = await sendUiRequest<SettingsSaveResult>({
            type: 'WAIT_SETTINGS_SAVE_V2',
            token,
          });
        } catch {
          result = await sendUiRequest<SettingsSaveResult>({
            type: 'READ_SETTINGS_SAVE_V2',
            token,
          });
        }
        // Accepted background saves still settle after the view closes. Only
        // their UI/global-language feedback belongs to this mounted generation.
        if (ownsFeedback()) {
          if (result.status === 'saved') {
            setSettingsRecovery(undefined);
            const accepted = receiptFence.current.accept(result.receipt);
            if (accepted === 'applied') {
              const value = receiptFence.current.current!.settings;
              setLanguage(value.uiLanguage);
              setSettings(value);
            } else if (accepted === 'resync') void refreshSettings.current?.();
          } else if (result.status === 'receipt-pending') {
            setSettingsRecovery(undefined);
            setError(uiText('settings.receiptPending'));
          }
        }
        if (result.status === 'failed') throw new Error(result.error);
        if (result.status === 'partial')
          throw new Error(uiText('settings.partialWrite'));
        if (result.status === 'queued')
          throw new Error(uiText('settings.saveQueued'));
        return result;
      } catch (reason) {
        const message = errorMessage(reason);
        if (ownsFeedback()) setError(message);
        throw reason;
      } finally {
        pendingSaves.current -= 1;
        if (ownsFeedback()) setSaving(pendingSaves.current > 0);
      }
    },
    [saveFeedbackGuard, settingsRecovery, setError],
  );
  const saveSettings = useCallback(
    async (patch: Partial<AppSettings>, base?: AppSettings) => {
      const result = await saveSettingsWithReceipt(patch, base);
      return result.status === 'saved' ? result.receipt.settings : result.settings;
    },
    [saveSettingsWithReceipt],
  );

  const confirmSettingsImport = useCallback(
    (saveAs: boolean) => saveSettingsWithReceipt({}, undefined, saveAs),
    [saveSettingsWithReceipt],
  );
  return {
    settings,
    setSettings,
    appearanceReady,
    loading,
    saving,
    error,
    setError,
    saveSettings,
    saveSettingsWithReceipt,
    settingsRecovery,
    confirmSettingsImport,
  };
}

export interface UseTabMediaOptions {
  scanOnMount?: boolean;
  requestHostPermissionOnManualScan?: boolean;
}

/** Ignore cosmetic/tracking-query URL churn while retaining real media routes. */
export function sameTabMediaViewContext(
  left: ActiveTabInfo | undefined,
  right: ActiveTabInfo | undefined,
): boolean {
  return Boolean(
    left &&
    right &&
    left.tabId === right.tabId &&
    siteMediaRouteKey(left.url) === siteMediaRouteKey(right.url),
  );
}

function hostPermissionPattern(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return `${parsed.protocol}//${parsed.hostname}/*`;
  } catch {
    return undefined;
  }
}

export function downloadPermissionOrigins(
  state: Pick<TabMediaState, 'assets'> | undefined,
  assetIds: readonly string[],
): string[] {
  const selectedIds = new Set(assetIds);
  return [
    ...new Set(
      (state?.assets ?? [])
        .filter((asset) => selectedIds.has(asset.id))
        .map((asset) => hostPermissionPattern(asset.url))
        .filter((origin): origin is string => origin != null),
    ),
  ];
}

/**
 * Start the optional CDN host-permission prompt while the download click still
 * owns a user activation. An async function runs synchronously until its first
 * await, so chrome.permissions.request is invoked before this function returns.
 */
export async function requireDownloadHostPermissions(
  state: Pick<TabMediaState, 'assets'> | undefined,
  assetIds: readonly string[],
): Promise<void> {
  const origins = downloadPermissionOrigins(state, assetIds);
  if (origins.length === 0) return;

  const granted = await chrome.permissions.request({ origins });
  if (!granted) {
    throw new Error('未获得所选媒体 CDN 的网站访问权限，无法开始下载');
  }
}

export function mediaProductAssetIds(
  mode: MediaProductDownloadMode,
  videoAssetId: string,
  audioAssetId?: string,
): string[] {
  if (mode === 'video-only') return [videoAssetId];
  if (mode === 'complete') {
    return audioAssetId ? [videoAssetId, audioAssetId] : [videoAssetId];
  }
  if (!audioAssetId) throw new Error('尚未识别到可下载的独立音轨');
  return [audioAssetId];
}

/** Capture the displayed selection before the first asynchronous operation. */
export function playbackRequestForView(
  state: TabMediaState | undefined,
  tabId: number | undefined,
  command: PlaybackCommand,
  frameId?: number,
  elementId?: string,
): Extract<UiRequest, { type: 'PLAYBACK_COMMAND' }> {
  if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
  const request: Extract<UiRequest, { type: 'PLAYBACK_COMMAND' }> = {
    type: 'PLAYBACK_COMMAND',
    tabId,
    command,
    ...(frameId == null ? {} : { frameId }),
    ...(elementId == null ? {} : { elementId }),
  };
  if (command.action === 'showController' || command.action === 'toggleController') return request;
  if (!state || state.tabId !== tabId) throw new Error('当前媒体已变化，请稍后再试');
  const target = state.mediaElements.find(
    (element) =>
      (elementId == null || element.elementId === elementId) &&
      (frameId == null || element.frameId === frameId),
  );
  if (
    !target ||
    !target.documentKey ||
    !Number.isSafeInteger(target.lifecycleGeneration) ||
    target.lifecycleGeneration < 0 ||
    !Number.isSafeInteger(state.mediaEpoch ?? 0) ||
    (state.mediaEpoch ?? 0) < 0
  )
    throw new Error('当前媒体正在更新，请稍后再试');
  request.frameId = target.frameId;
  request.elementId = target.elementId;
  request.expectedView = {
    pageUrl: state.pageUrl,
    mediaEpoch: state.mediaEpoch ?? 0,
    frameId: target.frameId,
    elementId: target.elementId,
    lifecycleGeneration: target.lifecycleGeneration,
    documentKey: target.documentKey,
  };
  return request;
}

export function useTabMedia({
  scanOnMount = true,
  requestHostPermissionOnManualScan = false,
}: UseTabMediaOptions = {}) {
  const [activeTab, setActiveTab] = useState<ActiveTabInfo>();
  const [state, setState] = useState<TabMediaState>();
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string>();
  const activeTabRef = useRef<ActiveTabInfo | undefined>(undefined);
  const requestGenerationRef = useRef(0);
  const snapshotReceiptRevisionRef = useRef(0);
  const latestMediaStateRef = useRef<TabMediaState | undefined>(undefined);
  const committedFeedbackGuard = useMediaFeedbackGuard(mediaActionContext(activeTab, state));
  const observedActionContext = useRef<string | undefined>(undefined);
  const actionContextRevision = useRef(0);
  const commitMediaState = useCallback((next: TabMediaState | undefined) => {
    latestMediaStateRef.current = next;
    const context = mediaActionContext(activeTabRef.current, next);
    if (observedActionContext.current !== context) {
      observedActionContext.current = context;
      actionContextRevision.current += 1;
    }
    setState(next);
  }, []);
  const operationFeedbackGuard = useCallback(() => {
    const ownsCommittedContext = committedFeedbackGuard();
    const revision = actionContextRevision.current;
    // Runtime events can arrive in the same React batch as an older reply.
    // Invalidate at snapshot receipt, not only after React commits the view.
    return () => ownsCommittedContext() && revision === actionContextRevision.current;
  }, [committedFeedbackGuard]);

  const scanTab = useCallback(
    async (tabId: number, showController: boolean | undefined, generation: number) => {
      if (generation !== requestGenerationRef.current) return undefined;
      setScanning(true);
      setError(undefined);
      const receipt = snapshotReceiptRevisionRef.current;
      const startedEpoch = latestMediaStateRef.current?.mediaEpoch;
      try {
        const next = await sendUiRequest<TabMediaState>({
          type: 'SCAN_TAB',
          tabId,
          ...(showController == null ? {} : { showController }),
        });
        if (generation === requestGenerationRef.current && activeTabRef.current?.tabId === tabId) {
          if (next.tabId !== tabId ||
              siteMediaRouteKey(next.pageUrl) !== siteMediaRouteKey(activeTabRef.current.url))
            return undefined;
          const latest = latestMediaStateRef.current;
          if (receipt !== snapshotReceiptRevisionRef.current && latest) {
            const epoch = latest.mediaEpoch ?? 0;
            const incoming = next.mediaEpoch ?? 0;
            // A scan also broadcasts intermediate progress. Keep its final
            // reply unless a newer media generation or ready snapshot won.
            if (epoch > incoming || (epoch === incoming && latest.status === 'ready' &&
                latest.scannedAt >= next.scannedAt)) return latest;
          }
          commitMediaState(next);
          return next;
        }
        return undefined;
      } catch (reason) {
        if (generation !== requestGenerationRef.current || activeTabRef.current?.tabId !== tabId)
          return undefined;
        const latest = latestMediaStateRef.current;
        if (receipt !== snapshotReceiptRevisionRef.current && latest?.status === 'ready' &&
            latest.tabId === tabId && startedEpoch !== undefined && startedEpoch >= 0 &&
            latest.mediaEpoch !== undefined && latest.mediaEpoch > startedEpoch)
          return undefined;
        setError(isTransientPageSyncError(reason) ? undefined : errorMessage(reason));
        return undefined;
      } finally {
        if (generation === requestGenerationRef.current) setScanning(false);
      }
    },
    [commitMediaState],
  );

  const refresh = useCallback(async () => {
    const generation = ++requestGenerationRef.current;
    setLoading(true);
    setScanning(false);
    setError(undefined);
    try {
      const tab = await sendUiRequest<ActiveTabInfo>({ type: 'GET_ACTIVE_TAB' });
      if (generation !== requestGenerationRef.current) return;
      const previousTab = activeTabRef.current;
      const preserveCommittedState = sameTabMediaViewContext(previousTab, tab);
      activeTabRef.current = tab;
      setActiveTab(tab);
      if (!preserveCommittedState && previousTab) commitMediaState(undefined);
      let current: TabMediaState | undefined;
      const receiptRevision = snapshotReceiptRevisionRef.current;
      try {
        current = await sendUiRequest<TabMediaState>({ type: 'GET_TAB_STATE', tabId: tab.tabId });
        if (generation !== requestGenerationRef.current) return;
        // A same-route push can supersede this read without cancelling the
        // current scan. Reconcile both commit and auto-scan from that receipt.
        if (receiptRevision !== snapshotReceiptRevisionRef.current)
          current = latestMediaStateRef.current;
        else if (current.tabId === tab.tabId && siteMediaRouteKey(current.pageUrl) === siteMediaRouteKey(tab.url))
          commitMediaState(current);
        else current = undefined;
      } catch {
        if (generation !== requestGenerationRef.current) return;
        current =
          receiptRevision !== snapshotReceiptRevisionRef.current
            ? latestMediaStateRef.current
            : undefined;
      }
      if (scanOnMount && (!current || current.status === 'idle')) {
        await scanTab(tab.tabId, undefined, generation);
      }
    } catch (reason) {
      if (generation === requestGenerationRef.current) setError(errorMessage(reason));
    } finally {
      if (generation === requestGenerationRef.current) setLoading(false);
    }
  }, [scanOnMount, scanTab, commitMediaState]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleRefresh = () => {
      if (refreshTimer != null) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => void refresh(), 0);
    };
    const handleTabActivated = () => {
      requestGenerationRef.current += 1;
      setScanning(false);
      scheduleRefresh();
    };
    const handleWindowFocus = (windowId: number) => {
      if (windowId !== chrome.windows.WINDOW_ID_NONE) handleTabActivated();
    };
    const handleTabUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (
      tabId,
      changeInfo,
      tab,
    ) => {
      if (tabId !== activeTabRef.current?.tabId) return;
      if (changeInfo.url) {
        requestGenerationRef.current += 1;
        const previousTab = activeTabRef.current;
        const nextTab: ActiveTabInfo = {
          tabId,
          title: tab.title ?? previousTab.title,
          url: changeInfo.url,
        };
        activeTabRef.current = nextTab;
        setActiveTab(nextTab);
        if (!sameTabMediaViewContext(previousTab, nextTab)) commitMediaState(undefined);
        setScanning(false);
        setError(undefined);
        scheduleRefresh();
      } else if (changeInfo.title) {
        const current = activeTabRef.current;
        const nextTab = { ...current, title: changeInfo.title };
        activeTabRef.current = nextTab;
        setActiveTab(nextTab);
      }
    };
    chrome.tabs.onActivated.addListener(handleTabActivated);
    chrome.tabs.onUpdated.addListener(handleTabUpdated);
    chrome.windows.onFocusChanged.addListener(handleWindowFocus);
    return () => {
      requestGenerationRef.current += 1;
      if (refreshTimer != null) clearTimeout(refreshTimer);
      chrome.tabs.onActivated.removeListener(handleTabActivated);
      chrome.tabs.onUpdated.removeListener(handleTabUpdated);
      chrome.windows.onFocusChanged.removeListener(handleWindowFocus);
    };
  }, [refresh, commitMediaState]);

  useEffect(() => {
    let disposed = false;
    const listener = (message: unknown) => {
      if (disposed) return;
      const event = uiEvent(message);
      if (event?.type !== 'TAB_STATE_UPDATED' || !('state' in event) || !event.state) return;
      const currentTab = activeTabRef.current;
      if (
        event.state.tabId === currentTab?.tabId &&
        siteMediaRouteKey(event.state.pageUrl) === siteMediaRouteKey(currentTab.url)
      ) {
        snapshotReceiptRevisionRef.current += 1;
        const nextTab: ActiveTabInfo = {
          tabId: event.state.tabId,
          url: event.state.pageUrl,
          title: event.state.pageTitle,
        };
        activeTabRef.current = nextTab;
        setActiveTab(nextTab);
        commitMediaState(event.state);
        if (event.state.status === 'scanning' || event.state.status === 'ready') {
          setError(undefined);
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => {
      disposed = true;
      chrome.runtime.onMessage.removeListener(listener);
    };
  }, [commitMediaState]);

  const download = useCallback(
    async (assetIds: string[]) => {
      if (assetIds.length === 0) return [];
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null || !state || state.tabId !== tabId) {
          throw new Error('正在读取当前标签页，请稍后再试');
        }
        const selectedIds = new Set(assetIds);
        const selectedAssets = state.assets.filter((asset) => selectedIds.has(asset.id));
        if (
          selectedIds.size !== assetIds.length ||
          selectedAssets.length !== selectedIds.size ||
          selectedAssets.some((asset) => !asset.downloadable)
        ) {
          throw new Error('当前媒体已变化或没有可下载资源，列表会自动更新');
        }
        const expectedMediaEpoch = state.mediaEpoch ?? 0;
        const action: PermissionGatedMediaAction = {
          kind: 'download-assets',
          tabId,
          assetIds,
          expectedPageUrl: state.pageUrl,
          expectedMediaEpoch,
          ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
        };
        const origins = downloadPermissionOrigins(state, assetIds);
        const records =
          origins.length > 0
            ? await startPermissionMediaIntent(action, { origins }).then((result) => {
                if (result.kind !== 'download-assets') throw new Error('下载待办响应类型不匹配');
                return result.downloads;
              })
            : await sendUiRequest<DownloadRecord[]>({
                type: 'DOWNLOAD_ASSETS',
                assetIds,
                tabId,
                expectedPageUrl: state.pageUrl,
                expectedMediaEpoch,
                ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
              });
        const failures = records.filter((record) => record.state === 'interrupted');
        if (failures.length > 0) {
          const detail = failures[0]?.error;
          const message = `${failures.length}/${records.length} 个下载未能启动${detail ? `：${detail}` : ''}`;
          if (ownsFeedback()) setError(message);
          if (failures.length === records.length) throw new Error(message);
        }
        return records;
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [state, operationFeedbackGuard],
  );

  const downloadMediaProduct = useCallback(
    async (
      productId: string,
      mode: MediaProductDownloadMode,
      videoAssetId: string,
      audioAssetId?: string,
      qualityId?: string,
      videoTrackId?: string,
    ): Promise<MediaProductDownloadResult> => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
        if (!state || state.tabId !== tabId) {
          throw new Error('当前媒体正在自动更新，请稍后再试');
        }
        const assetIds = mediaProductAssetIds(mode, videoAssetId, audioAssetId);
        const result: MediaProductDownloadResult =
          mode === 'complete' && audioAssetId
            ? await startMediaAccessIntent({
                kind: 'media-product-merge',
                tabId,
                productId,
                videoAssetId,
                audioAssetId,
                ...(videoTrackId ? { videoTrackId } : {}),
                ...(qualityId ? { qualityId } : {}),
                expectedPageUrl: state.pageUrl,
                expectedMediaEpoch: state.mediaEpoch ?? 0,
                ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
              })
            : await (async () => {
                const action: PermissionGatedMediaAction = {
                  kind: 'download-media-product',
                  tabId,
                  productId,
                  mode,
                  videoAssetId,
                  ...(audioAssetId ? { audioAssetId } : {}),
                  ...(videoTrackId ? { videoTrackId } : {}),
                  ...(qualityId ? { qualityId } : {}),
                  expectedPageUrl: state.pageUrl,
                  expectedMediaEpoch: state.mediaEpoch ?? 0,
                  ...(state?.activeMedia ? { expectedMedia: state.activeMedia } : {}),
                };
                const origins = downloadPermissionOrigins(state, assetIds);
                if (origins.length > 0) {
                  const permissionResult = await startPermissionMediaIntent(action, { origins });
                  if (permissionResult.kind !== 'download-media-product') {
                    throw new Error('成品下载待办响应类型不匹配');
                  }
                  return permissionResult.result;
                }
                return sendUiRequest<MediaProductDownloadResult>({
                  type: 'DOWNLOAD_MEDIA_PRODUCT',
                  tabId,
                  productId,
                  mode,
                  videoAssetId,
                  ...(audioAssetId ? { audioAssetId } : {}),
                  ...(videoTrackId ? { videoTrackId } : {}),
                  ...(qualityId ? { qualityId } : {}),
                  expectedPageUrl: state.pageUrl,
                  expectedMediaEpoch: state.mediaEpoch ?? 0,
                  ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
                });
              })();
        if (result.mode === 'download') {
          const failures = result.downloads.filter((record) => record.state === 'interrupted');
          if (failures.length > 0) {
            const detail = failures[0]?.error;
            const message = detail || '下载未能启动';
            if (ownsFeedback()) setError(message);
            throw new Error(message);
          }
        }
        return result;
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [state, operationFeedbackGuard],
  );

  const playback = useCallback(
    async (command: PlaybackCommand, frameId?: number, elementId?: string) => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const request = playbackRequestForView(
          state,
          activeTabRef.current?.tabId,
          command,
          frameId,
          elementId,
        );
        return await sendUiRequest<PlaybackCommandResult>(request);
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [state, operationFeedbackGuard],
  );

  const openSidePanel = useCallback(async () => {
    const tabId = activeTabRef.current?.tabId;
    if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
    // The background performs chrome.sidePanel.open as its first gated call,
    // then suppresses the in-page Dock while the resource center is present.
    await openResourceCenterForTab(tabId);
  }, []);

  const startSourceCapture = useCallback(
    async (blobAssetId: string) => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
        const sourceAsset = state?.assets.find((asset) => asset.id === blobAssetId);
        if (!state || state.tabId !== tabId || !sourceAsset) {
          throw new Error('当前媒体已变化，列表正在自动更新，请稍后再试');
        }
        const failedHttpUrl = /^https?:\/\//iu.test(sourceAsset.url) ? sourceAsset.url : undefined;
        const cachedPair = selectCachedNetworkTrackPair(
          state,
          sourceAsset.frameId,
          failedHttpUrl ? new Set([failedHttpUrl]) : undefined,
        );
        if (!cachedPair) {
          const result = await startPermissionMediaIntent(
            {
              kind: 'capture-source',
              tabId,
              blobAssetId,
              expectedPageUrl: state.pageUrl,
              expectedMediaEpoch: state.mediaEpoch ?? 0,
              ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
            },
            FULL_MEDIA_ACCESS_PERMISSIONS,
          );
          if (result.kind !== 'capture-source') {
            throw new Error('真实源捕获待办响应类型不匹配');
          }
          return result.result;
        }
        return await sendUiRequest<SourceCaptureStarted>({
          type: 'START_SOURCE_CAPTURE',
          tabId,
          blobAssetId,
          expectedPageUrl: state.pageUrl,
          expectedMediaEpoch: state.mediaEpoch ?? 0,
          ...(state.activeMedia ? { expectedMedia: state.activeMedia } : {}),
        });
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [state, operationFeedbackGuard],
  );

  const reloadSourceCapture = useCallback(
    async (captureId: string) => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
        return await sendUiRequest<SourceCaptureStarted>({
          type: 'RELOAD_SOURCE_CAPTURE',
          tabId,
          captureId,
        });
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [operationFeedbackGuard],
  );

  const downloadResolvedSource = useCallback(
    async (captureId: string) => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
        if (!state || state.tabId !== tabId) {
          throw new Error('当前媒体正在自动更新，请稍后再试');
        }
        const capture = state.sourceCapture;
        if (
          capture?.id === captureId &&
          capture.videoAssetId != null &&
          capture.audioAssetId != null
        ) {
          return await startMediaAccessIntent({
            kind: 'merge-assets',
            tabId,
            videoAssetId: capture.videoAssetId,
            audioAssetId: capture.audioAssetId,
            expectedPageUrl: state.pageUrl,
            expectedMediaEpoch: state.mediaEpoch ?? 0,
          });
        }
        return await sendUiRequest<ResolvedSourceDownload>({
          type: 'DOWNLOAD_RESOLVED_SOURCE',
          tabId,
          captureId,
        });
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [state, operationFeedbackGuard],
  );

  const cancelSourceCapture = useCallback(
    async (captureId: string) => {
      const ownsFeedback = operationFeedbackGuard();
      setError(undefined);
      try {
        const tabId = activeTabRef.current?.tabId;
        if (tabId == null) throw new Error('正在读取当前标签页，请稍后再试');
        await sendUiRequest<null>({ type: 'CANCEL_SOURCE_CAPTURE', tabId, captureId });
      } catch (reason) {
        if (ownsFeedback()) setError(errorMessage(reason));
        throw reason;
      }
    },
    [operationFeedbackGuard],
  );

  const scanCurrent = useCallback(
    async (showController?: boolean) => {
      const generation = ++requestGenerationRef.current;
      // Superseded requests can no longer release their own indicators.
      setLoading(false);
      setScanning(false);
      let currentTab = activeTabRef.current;
      try {
        if (!currentTab) {
          if (requestHostPermissionOnManualScan) {
            throw new Error('当前标签页仍在更新，请稍后再点一次扫描');
          }
          currentTab = await sendUiRequest<ActiveTabInfo>({ type: 'GET_ACTIVE_TAB' });
          if (generation !== requestGenerationRef.current) return undefined;
          activeTabRef.current = currentTab;
          setActiveTab(currentTab);
        }

        if (requestHostPermissionOnManualScan) {
          const origin = hostPermissionPattern(currentTab.url);
          if (!origin) throw new Error('此类浏览器页面不允许扩展扫描');
          // Invoke request synchronously from the click handler so Chrome preserves user activation.
          const permissionRequest = chrome.permissions.request({ origins: [origin] });
          if (!(await permissionRequest)) throw new Error('需要当前网站权限才能在侧栏中扫描');
          if (generation !== requestGenerationRef.current) return undefined;
        }

        return await scanTab(currentTab.tabId, showController, generation);
      } catch (reason) {
        if (generation === requestGenerationRef.current) setError(errorMessage(reason));
        return undefined;
      }
    },
    [requestHostPermissionOnManualScan, scanTab],
  );

  return {
    activeTab,
    state,
    loading,
    scanning,
    error,
    setError,
    scan: () => scanCurrent(),
    showController: () => scanCurrent(true),
    refresh,
    download,
    downloadMediaProduct,
    playback,
    openSidePanel,
    startSourceCapture,
    reloadSourceCapture,
    downloadResolvedSource,
    cancelSourceCapture,
  };
}

export function useDownloads() {
  const [downloads, setDownloads] = useState<DownloadRecord[]>([]);

  useEffect(() => {
    return subscribeWithInitialSnapshot<DownloadRecord[]>({
      subscribe(receive) {
        const listener = (message: unknown) => {
          const event = uiEvent(message);
          if (
            event?.type === 'DOWNLOADS_UPDATED' &&
            'downloads' in event &&
            Array.isArray(event.downloads)
          ) {
            receive(event.downloads);
          }
        };
        chrome.runtime.onMessage.addListener(listener);
        return () => chrome.runtime.onMessage.removeListener(listener);
      },
      read: () => sendUiRequest<DownloadRecord[]>({ type: 'GET_DOWNLOADS' }),
      receive: setDownloads,
    });
  }, []);

  return downloads;
}
