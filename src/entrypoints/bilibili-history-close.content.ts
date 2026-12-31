import { closeStaticBilibiliHistoryEnrollment } from '../modules/detector/bilibili-history-attestation';
import { closeStaticBilibiliOccurrenceEnrollment } from '../modules/detector/bilibili-history-occurrences';

declare const __FOXFETCH_AGENT_BUILD_ID__: string | undefined;

/** The final static entry retires enrollment even when the isolated peer is absent. */
export default defineContentScript({
  matches: ['https://bilibili.com/*', 'https://*.bilibili.com/*'],
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    if (import.meta.env.PROD && typeof __FOXFETCH_AGENT_BUILD_ID__ === 'string') {
      closeStaticBilibiliOccurrenceEnrollment(__FOXFETCH_AGENT_BUILD_ID__);
      closeStaticBilibiliHistoryEnrollment(__FOXFETCH_AGENT_BUILD_ID__);
    }
  },
});
