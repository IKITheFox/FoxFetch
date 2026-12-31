import { bootStaticBilibiliIsolatedTransport } from '../modules/detector/bilibili-owned-notification-transport';
import { bootStaticBilibiliNavigationEdge } from '../modules/detector/bilibili-navigation-edge';
import { enrollStaticBilibiliHistoryVerifier } from '../modules/detector/bilibili-history-attestation';
import { bootStaticBilibiliOccurrenceReader } from '../modules/detector/bilibili-history-occurrences';

declare const __FOXFETCH_AGENT_BUILD_ID__: string | undefined;

/**
 * Wake the isolated media agent on the two first-class v0.4 sites. The MAIN
 * world MSE hook is installed separately at document_start; this lightweight
 * bridge only asks the service worker to mount detection and the unified Dock.
 */
export default defineContentScript({
  matches: [
    'https://bilibili.com/*',
    'https://*.bilibili.com/*',
    'https://youtube.com/*',
    'https://*.youtube.com/*',
    'https://youtube-nocookie.com/*',
    'https://*.youtube-nocookie.com/*',
  ],
  runAt: 'document_start',
  world: 'ISOLATED',
  main() {
    if (window.top !== window) return;
    // YouTube has no paired MAIN guard; unknown/late state keeps ordinary wake.
    try {
      const hostname = window.location.hostname;
      if (
        import.meta.env.PROD &&
        typeof hostname === 'string' &&
        (hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com'))
      ) {
        const buildId =
          typeof __FOXFETCH_AGENT_BUILD_ID__ === 'string' ? __FOXFETCH_AGENT_BUILD_ID__ : '';
        bootStaticBilibiliNavigationEdge(buildId);
        const verify = enrollStaticBilibiliHistoryVerifier(buildId);
        if (verify) {
          bootStaticBilibiliOccurrenceReader(buildId);
          bootStaticBilibiliIsolatedTransport(buildId, globalThis, undefined, verify);
        } else bootStaticBilibiliIsolatedTransport(buildId);
      }
    } catch {
      // Private transport failure must not interrupt the existing wake path.
    }
    let recoveryReloadRequested = false;
    const isInvalidated = (error: unknown): boolean =>
      /extension context invalidated|context invalidated/iu.test(
        error instanceof Error ? error.message : String(error ?? ''),
      );
    const wake = async (): Promise<void> => {
      try {
        await chrome.runtime.sendMessage({
          type: 'AUTO_ACTIVATE_AGENT',
          agentProtocolVersion: 5,
          agentBuildId: 'foxfetch-media-agent-v5',
        });
      } catch (error) {
        if (!isInvalidated(error) || recoveryReloadRequested) return;
        // Extension updates invalidate content-script APIs in already-open
        // tabs. A single document reload is the only safe way to reinstall the
        // MAIN hook before the site's player creates its MediaSource.
        recoveryReloadRequested = true;
        window.setTimeout(() => window.location.reload(), 120);
      }
    };

    void wake();
    window.addEventListener('pageshow', () => void wake());
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') void wake();
    });
  },
});
