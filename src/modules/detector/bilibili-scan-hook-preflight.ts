import type { MseCaptureHookInstallResult } from '../resolver/mse-capture-main';

export const BILIBILI_MANIFEST_INSTALL_STATE_KEY = '__foxfetchBilibiliManifestCaptureStateV2__';

export interface BilibiliManifestProbe {
  installed: boolean;
  healthy: boolean;
  pageUrl?: string;
}

/** Serialized independently into MAIN, so runtime module references stay outside. */
export function inspectBilibiliManifestMainWorld(
  stateKey: string,
  expectedVersion: number,
): BilibiliManifestProbe {
  const pageUrl = window.location.href;
  try {
    const state = Reflect.get(window, stateKey) as
      | {
          version?: number;
          fetch?: { wrapped?: typeof window.fetch };
          xhr?: {
            prototype?: XMLHttpRequest;
            open?: XMLHttpRequest['open'];
            send?: XMLHttpRequest['send'];
          };
          routeBridge?: {
            receiverBoundaryVersion?: number;
            historyCausality?: { version?: number };
            history?: Pick<History, 'pushState' | 'replaceState'>;
            pushState?: History['pushState'];
            replaceState?: History['replaceState'];
            popstateBound?: boolean;
          };
        }
      | undefined;
    const bootstrap = Reflect.get(window, '__foxfetchBilibiliManifestMainBootstrapV1__') as
      | {
          version?: number;
          historyCauseVersion?: number;
          receiverBoundaryVersion?: number;
          ensureInstalled?: unknown;
          retire?: unknown;
        }
      | undefined;
    const installed = state?.version === expectedVersion;
    const fetchHealthy = Boolean(state?.fetch?.wrapped && window.fetch === state.fetch.wrapped);
    const prototype = window.XMLHttpRequest?.prototype;
    const xhrHealthy = Boolean(
      prototype &&
      state?.xhr?.prototype === prototype &&
      state.xhr.open === prototype.open &&
      state.xhr.send === prototype.send,
    );
    const routeBridgeHealthy = Boolean(
      state?.routeBridge?.receiverBoundaryVersion === 1 &&
      state.routeBridge.historyCausality?.version === 1 &&
      state?.routeBridge?.popstateBound &&
      state.routeBridge.history === window.history &&
      state.routeBridge.pushState === window.history.pushState &&
      state.routeBridge.replaceState === window.history.replaceState,
    );
    // Upgrade liveness only: these page-visible implementation markers
    // are not a certificate of event origin or permission to quiet work.
    const bootstrapHealthy = Boolean(
      bootstrap?.version === expectedVersion &&
      bootstrap.historyCauseVersion === 1 &&
      bootstrap.receiverBoundaryVersion === 1 &&
      typeof bootstrap.ensureInstalled === 'function' &&
      typeof bootstrap.retire === 'function',
    );
    if (window.location.href !== pageUrl) return { installed: false, healthy: false };
    return {
      pageUrl,
      installed,
      healthy: installed && fetchHealthy && xhrHealthy && routeBridgeHealthy && bootstrapHealthy,
    };
  } catch {
    return {
      ...(window.location.href === pageUrl ? { pageUrl } : {}),
      installed: false,
      healthy: false,
    };
  }
}

export interface BilibiliScanHookProbe {
  mse: MseCaptureHookInstallResult['health'] | null;
  manifest?: BilibiliManifestProbe;
}

export async function hasMountedBilibiliScanHooks(
  tabId: number,
  pageUrl: string,
  documentId: string,
  scripting: Pick<typeof chrome.scripting, 'executeScript'> = chrome.scripting,
): Promise<boolean> {
  const results = await scripting
    .executeScript<[], BilibiliScanHookProbe>({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      files: ['bilibili-scan-hook-probe.js'],
    })
    .catch(() => []);
  if (!Array.isArray(results)) return false;
  const top = results.find((item) => item?.frameId === 0);
  if (
    !top ||
    top.documentId !== documentId ||
    top.result?.manifest?.pageUrl !== pageUrl ||
    top.result.manifest.installed !== true ||
    top.result.manifest.healthy !== true
  ) {
    return false;
  }
  const documents = new Set<string>();
  const frames = new Set<number>();
  for (const row of results) {
    if (!row) return false;
    const { documentId: id, frameId, result } = row;
    if (typeof id !== 'string' || !id || !Number.isSafeInteger(frameId) || frameId < 0 ||
        documents.has(id) || frames.has(frameId)) return false;
    documents.add(id);
    frames.add(frameId);
    // Any missing marker means MSE installation may change History methods.
    // Use the original ordered recovery and take a fresh manifest probe there.
    const health = result?.mse;
    if (health !== 'ready' && health !== 'unsupported' && health !== 'reload-required') return false;
  }
  return true;
}
