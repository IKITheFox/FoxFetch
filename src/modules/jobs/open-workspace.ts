import type { MergeDockView, TabMediaState } from '../../shared/types';
import type { MergeJob } from './types';

export interface MergeWorkspaceLocation {
  tabId: number;
  reused: boolean;
}

export interface MergeWorkspaceChrome {
  tabs: {
    sendMessage(
      tabId: number,
      message:
        | { type: 'AGENT_PROBE_MERGE_DOCK' }
        | { type: 'AGENT_OPEN_MERGE_DOCK'; view: MergeDockView }
        | { type: 'AGENT_UPDATE_MERGE_DOCK'; view: MergeDockView },
      options: { frameId: 0 },
    ): Promise<unknown>;
  };
}

export class MergeWorkspaceDeliveryUnknownError extends Error {
  constructor() {
    super('下载面板通知超时，送达状态尚未确认。');
    this.name = 'MergeWorkspaceDeliveryUnknownError';
  }
}

const DELIVERY_WAIT_MS = 5_000;
const MAX_PENDING_DELIVERIES = 64;
interface PendingDelivery {
  tabId: number;
  timedOut: boolean;
}
const pendingDeliveries = new WeakMap<MergeWorkspaceChrome, Set<PendingDelivery>>();
const pendingProbes = new WeakMap<MergeWorkspaceChrome, Set<number>>();

/** A hint never authorizes a view. Only a fresh, explicit no-listener reply can skip progress. */
export async function mergeWorkspaceReceiverAbsent(
  tabId: number,
  api: MergeWorkspaceChrome = chrome,
): Promise<boolean> {
  let pending = pendingProbes.get(api);
  if (!pending) {
    pending = new Set();
    pendingProbes.set(api, pending);
  }
  if (pending.has(tabId) || pending.size >= MAX_PENDING_DELIVERIES) return false;
  pending.add(tabId);
  // Keep slow probes out of the delivery slots needed by terminal notifications.
  const release = () => { pending.delete(tabId); };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sent = api.tabs.sendMessage(tabId, { type: 'AGENT_PROBE_MERGE_DOCK' }, { frameId: 0 });
    const observed = sent.then(
      () => { release(); return false; },
      (error: unknown) => {
        release();
        return error instanceof Error &&
          error.message === 'Could not establish connection. Receiving end does not exist.';
      },
    );
    return await Promise.race([
      observed,
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 250); }),
    ]);
  } catch {
    release();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function deliver(
  api: MergeWorkspaceChrome,
  tabId: number,
  message: Parameters<MergeWorkspaceChrome['tabs']['sendMessage']>[1],
): Promise<void> {
  let pending = pendingDeliveries.get(api);
  if (!pending) { pending = new Set(); pendingDeliveries.set(api, pending); }
  // A deadline releases the caller, not the physical browser operation. Avoid
  // accumulating more sends after a renderer's delivery has timed out.
  // Normal overlapping progress/terminal updates retain their existing revision
  // ordering. Only a timed-out transport blocks further work for that tab.
  if ([...pending].some(entry => entry.tabId === tabId && entry.timedOut) ||
      pending.size >= MAX_PENDING_DELIVERIES)
    throw new Error('下载面板通知繁忙，请稍后重试。');
  const entry = { tabId, timedOut: false };
  pending.add(entry);
  const release = () => { pending.delete(entry); };
  let physical: Promise<unknown>;
  try {
    physical = api.tabs.sendMessage(tabId, message, { frameId: 0 });
    void physical.then(release, release);
  } catch (error) {
    release();
    throw error;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      physical,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          entry.timedOut = true;
          reject(new MergeWorkspaceDeliveryUnknownError());
        }, DELIVERY_WAIT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Open a merge task inside the source page's existing Shadow DOM Dock. */
export async function openMergeWorkspace(
  tabId: number,
  view: MergeDockView,
  api: MergeWorkspaceChrome = chrome,
): Promise<MergeWorkspaceLocation> {
  await deliver(api, tabId, { type: 'AGENT_OPEN_MERGE_DOCK', view });
  return { tabId, reused: true };
}

/** Refresh an already-open Dock without navigating or creating browser UI. */
export async function updateMergeWorkspace(
  tabId: number,
  view: MergeDockView,
  api: MergeWorkspaceChrome = chrome,
): Promise<void> {
  await deliver(api, tabId, { type: 'AGENT_UPDATE_MERGE_DOCK', view });
}

/** A worker restart must not reopen a Dock the user has minimized in the page. */
export async function restoreMergeDockForOwner(
  jobs: readonly MergeJob[],
  owner: Pick<TabMediaState, 'tabId' | 'pageUrl' | 'mediaEpoch'>,
  publish: (job: MergeJob, open: false) => Promise<unknown>,
): Promise<void> {
  const job = jobs.find(
    (candidate) =>
      candidate.ownerTabId === owner.tabId &&
      (candidate.ownerPageUrl ??
        candidate.videoContext?.pageUrl ??
        candidate.audioContext?.pageUrl ??
        '') === owner.pageUrl &&
      (candidate.ownerMediaEpoch ?? 0) === (owner.mediaEpoch ?? 0) &&
      !['failed', 'completed', 'cancelled', 'blocked_drm'].includes(candidate.state),
  );
  if (job) await publish(job, false);
}
