import type {
  DownloadActivityOwner,
  DownloadActivityView,
  DownloadRecord,
} from '../../shared/types';

export const DOWNLOAD_ACTIVITY_TERMINAL_MS = 12_000;

/** Local evidence of native event delivery. The Worker still needs fresh,
 * exact-ID native reads to establish the contents of the browser's records. */
export function createNativeDownloadEventObservation() {
  const owner = {};
  let epoch = {};
  let listening = false;
  const noteChange = (): void => {
    // No event payload or native download IDs are retained by this source.
    epoch = {};
  };
  return {
    noteChange,
    read: () => ({ owner, epoch, settled: listening }),
    // The Worker calls this only after its ordinary onChanged registration.
    listen(downloads: Pick<typeof chrome.downloads, 'onCreated' | 'onErased'>): void {
      if (listening) return;
      try {
        const { onCreated, onErased } = downloads;
        onCreated.addListener(noteChange);
        try {
          onErased.addListener(noteChange);
        } catch {
          onCreated.removeListener(noteChange);
          return;
        }
        listening = true;
      } catch {
        // Missing optional observation leaves the source unsettled without
        // altering ordinary terminal download settlement or Worker startup.
      }
    },
  };
}

export function sameDownloadActivityOwner(
  left: DownloadActivityOwner | undefined,
  right: DownloadActivityOwner,
): boolean {
  return (
    left?.tabId === right.tabId &&
    left.pageIdentity === right.pageIdentity &&
    left.mediaEpoch === right.mediaEpoch &&
    left.documentId === right.documentId
  );
}

/** Reconstruct a URL-free status from records owned by this exact player generation. */
export function presentDownloadActivity(
  records: readonly DownloadRecord[],
  owner: DownloadActivityOwner,
  revision: number,
  now = Date.now(),
  pendingStarts = 0,
): DownloadActivityView {
  let activeCount = 0;
  let downloading = false;
  let recent: DownloadRecord | undefined;
  let latest = -Infinity;
  for (const record of records) {
    if (!sameDownloadActivityOwner(record.owner, owner)) continue;
    if (record.state === 'downloading') downloading = true;
    if (record.state === 'downloading' || record.state === 'queued') activeCount++;
    const timestamp = record.updatedAt;
    if (timestamp > latest) {
      latest = timestamp;
      recent = record;
    }
  }
  const pending = Math.max(0, Math.floor(pendingStarts));
  let state: DownloadActivityView['state'] = 'idle';
  if (downloading) state = 'downloading';
  else if (activeCount || pending) state = 'preparing';
  else if (
    recent &&
    now >= latest &&
    now - latest < DOWNLOAD_ACTIVITY_TERMINAL_MS
  ) {
    state =
      recent.state === 'complete'
        ? 'completed'
        : recent.error === 'USER_CANCELED'
          ? 'cancelled'
          : 'failed';
  }
  return {
    pageIdentity: owner.pageIdentity,
    mediaEpoch: owner.mediaEpoch,
    revision,
    state,
    // Only admitted records are counted. A pending batch is not one download.
    activeCount,
    updatedAt: activeCount || pending || !recent ? now : latest,
  };
}

/** UI delivery must never gate a download, its result, or its cleanup. */
export function notifyDownloadActivity(publish: () => Promise<void>): void {
  try {
    void publish().catch(() => undefined);
  } catch {
    // The authoritative job/history continues even if a disconnected UI rejects synchronously.
  }
}
