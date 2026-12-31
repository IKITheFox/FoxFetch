import {
  BILIBILI_MANIFEST_HOOK_VERSION,
  installBilibiliManifestCaptureMainWorld,
  type BilibiliManifestCaptureInstallOptions,
  type BilibiliManifestHookStatusDetail,
} from './bilibili-manifest-capture-main';
import {
  BILIBILI_MANIFEST_HOOK_CHECK_EVENT,
  BILIBILI_MANIFEST_HOOK_STATUS_EVENT,
} from '../playback/manifest-ready';
import { installBilibiliInitialIdentityCapture } from './bilibili-initial-capture';

const MAIN_BOOTSTRAP_STATE_KEY = '__foxfetchBilibiliManifestMainBootstrapV1__';

interface MainBootstrapState {
  version: typeof BILIBILI_MANIFEST_HOOK_VERSION;
  historyCauseVersion?: 1;
  /** Implementation/liveness marker only, never an origin credential. */
  receiverBoundaryVersion?: 1;
  ensureInstalled: EventListener;
  retire?: () => void;
}

export type BilibiliBootstrapOptions = BilibiliManifestCaptureInstallOptions;

/** Ordinary bootstrap only: late recovery never imports or starts a static transport. */
export function bootstrapBilibiliManifestMain(options?: BilibiliBootstrapOptions): void {
  installBilibiliInitialIdentityCapture();
  const scope = window as Window & { [MAIN_BOOTSTRAP_STATE_KEY]?: MainBootstrapState };
  const previous = scope[MAIN_BOOTSTRAP_STATE_KEY];
  const attempt = (operation: () => void): void => {
    try {
      operation();
    } catch {
      /* Independent passive hook cleanup/registration. */
    }
  };
  const bindCheckListener = (listener: EventListener): void => {
    attempt(() => window.removeEventListener(BILIBILI_MANIFEST_HOOK_CHECK_EVENT, listener));
    attempt(() => window.addEventListener(BILIBILI_MANIFEST_HOOK_CHECK_EVENT, listener));
  };
  if (
    previous?.version === BILIBILI_MANIFEST_HOOK_VERSION &&
    previous.historyCauseVersion === 1 &&
    previous.receiverBoundaryVersion === 1 &&
    typeof previous.ensureInstalled === 'function' &&
    typeof previous.retire === 'function'
  ) {
    // Dynamic reinjection is the old-tab recovery path. Rebind the existing
    // listener without stacking a second bootstrap closure.
    bindCheckListener(previous.ensureInstalled);
    previous.ensureInstalled(new Event(BILIBILI_MANIFEST_HOOK_CHECK_EVENT));
    return;
  }
  if (previous?.ensureInstalled) {
    attempt(() => previous.retire?.());
    attempt(() =>
      window.removeEventListener(BILIBILI_MANIFEST_HOOK_CHECK_EVENT, previous.ensureInstalled),
    );
  }

  let active = true;
  const ensureCaptureInstalled: EventListener = (): void => {
    if (!active) return;
    const result = installBilibiliManifestCaptureMainWorld(undefined, options);
    const detail: BilibiliManifestHookStatusDetail = Object.freeze({
      version: result.version,
      checkRevision: result.checkRevision,
      captureRevision: result.captureRevision,
      fetch: result.fetch,
      xhr: result.xhr,
      routeBridgeBound: result.routeBridgeBound,
    });
    window.dispatchEvent(new CustomEvent(BILIBILI_MANIFEST_HOOK_STATUS_EVENT, { detail }));
  };
  try {
    Object.defineProperty(scope, MAIN_BOOTSTRAP_STATE_KEY, {
      configurable: true,
      enumerable: false,
      writable: true,
      value: {
        version: BILIBILI_MANIFEST_HOOK_VERSION,
        historyCauseVersion: 1,
        receiverBoundaryVersion: 1,
        ensureInstalled: ensureCaptureInstalled,
        retire: () => {
          active = false;
        },
      },
    });
  } catch {
    scope[MAIN_BOOTSTRAP_STATE_KEY] = {
      version: BILIBILI_MANIFEST_HOOK_VERSION,
      historyCauseVersion: 1,
      receiverBoundaryVersion: 1,
      ensureInstalled: ensureCaptureInstalled,
      retire: () => {
        active = false;
      },
    };
  }
  bindCheckListener(ensureCaptureInstalled);
  ensureCaptureInstalled(new Event(BILIBILI_MANIFEST_HOOK_CHECK_EVENT));
}
