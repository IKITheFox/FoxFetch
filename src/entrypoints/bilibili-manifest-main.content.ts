import { bootstrapBilibiliManifestMain } from '../modules/detector/bilibili-manifest-bootstrap';
import { startStaticBilibiliHistorySigner } from '../modules/detector/bilibili-history-attestation';
import { startStaticBilibiliOccurrenceDispatcher } from '../modules/detector/bilibili-history-occurrences';
import { createStaticBilibiliHistoryMainReader } from '../modules/detector/bilibili-history-main-comparison';
import { startStaticBilibiliMainTransport } from '../modules/detector/bilibili-owned-notification-transport';

declare const __FOXFETCH_AGENT_BUILD_ID__: string | undefined;

/** Static-only owner. Already-open documents use the separate ordinary recovery bundle. */
export default defineContentScript({
  matches: ['https://bilibili.com/*', 'https://*.bilibili.com/*'],
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    let transport: ReturnType<typeof startStaticBilibiliMainTransport> | undefined;
    let privateNotificationDispatch: ReturnType<typeof startStaticBilibiliOccurrenceDispatcher>;
    let privateMainInputs: ReturnType<typeof createStaticBilibiliHistoryMainReader>;
    try {
      // Development HMR may evaluate an entry in an already-running page.
      // That path is not a fresh static document_start installation.
      if (import.meta.env.PROD) {
        const buildId =
          typeof __FOXFETCH_AGENT_BUILD_ID__ === 'string' ? __FOXFETCH_AGENT_BUILD_ID__ : '';
        const sign = startStaticBilibiliHistorySigner(buildId);
        transport = sign
          ? startStaticBilibiliMainTransport(buildId, undefined, sign)
          : startStaticBilibiliMainTransport(buildId);
        if (sign) {
          const dispatcher = startStaticBilibiliOccurrenceDispatcher(buildId);
          privateNotificationDispatch = dispatcher;
          const read = dispatcher && createStaticBilibiliHistoryMainReader();
          if (dispatcher && read)
            privateMainInputs = (href, url) =>
              dispatcher.isAvailable() ? read(href, url) : undefined;
        }
      }
    } catch {
      // Missing native primitives or ownership never blocks ordinary capture.
    }
    bootstrapBilibiliManifestMain(
      transport
        ? Object.freeze({
            privateObservationSink: transport.observeOwnedBatch,
            ...(privateNotificationDispatch ? { privateNotificationDispatch } : {}),
            ...(privateMainInputs ? { privateMainInputs } : {}),
          })
        : undefined,
    );
  },
});
