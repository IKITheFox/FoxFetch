import type { DownloadActivityView } from '../../shared/types';

/** One Agent/document owns this gate; absent or stale evidence is never idle. */
export class DownloadScanActivity {
  private view: DownloadActivityView | undefined;
  private revision = 0;

  // Terminal states also pass isIdle(), but they change the displayed result.
  // Only a newer repeat of the exact empty view can be a no-op for playback.
  repeatsEmptyView(activity: DownloadActivityView): boolean {
    const view = this.view;
    return !!view && view.state === 'idle' && view.activeCount === 0 &&
      activity.state === 'idle' && activity.activeCount === 0 &&
      activity.pageIdentity === view.pageIdentity && activity.mediaEpoch === view.mediaEpoch &&
      Number.isSafeInteger(activity.revision) && activity.revision > this.revision &&
      Number.isFinite(activity.updatedAt) && activity.updatedAt >= view.updatedAt;
  }

  ownsEmptyView(activity: DownloadActivityView): boolean {
    const view = this.view;
    return !!view && view.state === 'idle' && view.activeCount === 0 &&
      activity.pageIdentity === view.pageIdentity && activity.mediaEpoch === view.mediaEpoch &&
      activity.revision === view.revision && activity.updatedAt === view.updatedAt;
  }

  update(activity: DownloadActivityView, pageIdentity: string, mediaEpoch: number): boolean {
    if (activity.pageIdentity !== pageIdentity || activity.mediaEpoch !== mediaEpoch) return false;
    if (!Number.isSafeInteger(activity.revision) || activity.revision <= 0) {
      this.view = undefined;
      return false;
    }
    if (activity.revision <= this.revision) return false;
    this.revision = activity.revision;
    if (
      !Number.isSafeInteger(activity.mediaEpoch) ||
      activity.mediaEpoch < 0 ||
      !Number.isSafeInteger(activity.activeCount) ||
      activity.activeCount < 0 ||
      !Number.isFinite(activity.updatedAt) ||
      activity.updatedAt < 0 ||
      !['idle', 'preparing', 'downloading', 'completed', 'failed', 'cancelled'].includes(
        activity.state,
      )
    ) {
      this.view = undefined;
      return false;
    }
    this.view = {
      pageIdentity: activity.pageIdentity,
      mediaEpoch: activity.mediaEpoch,
      revision: activity.revision,
      activeCount: activity.activeCount,
      state: activity.state,
      updatedAt: activity.updatedAt,
    };
    return true;
  }

  isIdle(pageIdentity: string, mediaEpoch: number): boolean {
    const view = this.view;
    return (
      view != null &&
      view.pageIdentity === pageIdentity &&
      view.mediaEpoch === mediaEpoch &&
      view.activeCount === 0 &&
      view.state !== 'preparing' &&
      view.state !== 'downloading'
    );
  }
}
