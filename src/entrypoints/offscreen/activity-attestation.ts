import {
  OFFSCREEN_ACTIVITY_ATTEST,
  readOffscreenActivityRequest,
  readOffscreenActivitySnapshot,
  type OffscreenActivityAttestation,
} from '../../shared/offscreen-activity-observation';
import {
  OFFSCREEN_MERGE_STATUS_ATTEST,
  readOffscreenMergeStatusRequest,
  type OffscreenMergeStatusAttestation,
} from '../../modules/jobs/offscreen-merge-status';
import type { MergeOffscreenStatusResponse } from '../../modules/jobs/offscreen-protocol';

/** The Worker transfers a private reply port to the native WindowClient it
 * selected. Runtime broadcast messages do not establish that binding. */
export function installOffscreenActivityAttestation(
  readActivity: () => unknown,
  readMergeStatus: (jobId: string) => MergeOffscreenStatusResponse | undefined,
): void {
  let incarnation: string | undefined;

  navigator.serviceWorker?.addEventListener('message', (event: MessageEvent<unknown>) => {
    if (
      event.isTrusted !== true ||
      typeof ServiceWorker === 'undefined' ||
      !(event.source instanceof ServiceWorker) ||
      event.source.scriptURL !== chrome.runtime.getURL('background.js') ||
      (event.origin !== '' && event.origin !== `chrome-extension://${chrome.runtime.id}`) ||
      event.ports.length !== 1 ||
      typeof MessagePort === 'undefined'
    )
      return;
    const port = event.ports[0];
    if (!(port instanceof MessagePort)) return;

    const request = readOffscreenActivityRequest(event.data);
    const statusRequest = request ? undefined : readOffscreenMergeStatusRequest(event.data);
    if (!request && !statusRequest) return;
    try {
      if (statusRequest) {
        const status = readMergeStatus(statusRequest.jobId);
        if (status)
          port.postMessage({
            type: OFFSCREEN_MERGE_STATUS_ATTEST,
            ...statusRequest,
            status,
          } satisfies OffscreenMergeStatusAttestation);
        return;
      }
      if (!request) return;
      const activity = readOffscreenActivitySnapshot(readActivity());
      if (!activity) return;
      port.postMessage({
        type: OFFSCREEN_ACTIVITY_ATTEST,
        nonce: request.nonce,
        incarnation: (incarnation ??= crypto.randomUUID()),
        activity,
      } satisfies OffscreenActivityAttestation);
    } catch {
      // Unavailable evidence leaves the caller without an attestation.
    } finally {
      port.close();
    }
  });
}
