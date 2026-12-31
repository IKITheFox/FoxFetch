import type { AgentStateCommitPublication } from '../../shared/agent-state-commit';
import { readAgentCommitOwner, type AgentCommitFrameBinding } from './agent-commit-receipts';
import type { AgentCommitOwnerView } from './agent-state-commit-coordinator';
import type { RouteGenerationMarker } from './route-convergence';
import { readAgentStateCommitPublication } from './agent-state-commit-protocol';
import { siteMediaRouteKey } from './site-media';

export interface AgentCommitRuntimeLive {
  navigationEpoch: number;
  mediaEpoch: number;
  navigating: boolean;
  /** null is a known absence; undefined is not proof. */
  captureGeneration: number | null;
  route: RouteGenerationMarker | undefined;
  frames: readonly AgentCommitFrameBinding[];
  retiredDocumentIds: readonly string[];
}

export interface AgentPairingWait {
  route: RouteGenerationMarker;
  deadline: number;
}

export interface AgentStateCommitRuntimeDependencies {
  runtimeId(): string;
  getTab(tabId: number): Promise<Pick<chrome.tabs.Tab, 'id' | 'url' | 'pendingUrl' | 'status'>>;
  readLive(tabId: number): AgentCommitRuntimeLive | undefined;
  onInvalidate(tabId: number): void;
  /** Tests only, to exercise finite ticket exhaustion. */
  initialTicket?: number;
}

const MAX_TRACKED_TABS = 64;
const MAX_FRAMES = 256;
const MAX_RETIRED_DOCUMENTS = 256;
const counter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const documentId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;
const pageUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16_384) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
};

/** These injected snapshots are trusted observations, not authorization to fix
 * an incomplete view. Accessors/missing data fail closed without invoking them. */
function data(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function nativeSender(sender: chrome.runtime.MessageSender, runtimeId: string) {
  const tab = data(sender, 'tab');
  const tabId = data(tab, 'id'),
    url = data(sender, 'url'),
    tabUrl = data(tab, 'url');
  const nativeDocumentId = data(sender, 'documentId'),
    frameId = data(sender, 'frameId');
  if (
    typeof runtimeId !== 'string' ||
    !runtimeId ||
    data(sender, 'id') !== runtimeId ||
    frameId !== 0 ||
    Object.is(frameId, -0) ||
    data(sender, 'documentLifecycle') !== 'active' ||
    !counter(tabId) ||
    !documentId(nativeDocumentId) ||
    !pageUrl(url) ||
    tabUrl !== url
  )
    return undefined;
  return { tabId, documentId: nativeDocumentId, pageUrl: url };
}

function liveSnapshot(
  value: AgentCommitRuntimeLive | undefined,
  expected: { pageUrl: string; mediaEpoch: number; documentId: string },
  inspectPairing?: true,
) {
  const navigationEpoch = data(value, 'navigationEpoch'),
    mediaEpoch = data(value, 'mediaEpoch');
  const captureGeneration = data(value, 'captureGeneration');
  const framesValue = data(value, 'frames'),
    retiredValue = data(value, 'retiredDocumentIds');
  const route = data(value, 'route');
  if (
    !counter(navigationEpoch) ||
    !counter(mediaEpoch) ||
    mediaEpoch !== expected.mediaEpoch ||
    data(value, 'navigating') !== false ||
    (captureGeneration !== null && !counter(captureGeneration)) ||
    !Array.isArray(framesValue) ||
    framesValue.length === 0 ||
    framesValue.length > MAX_FRAMES ||
    !Array.isArray(retiredValue) ||
    retiredValue.length > MAX_RETIRED_DOCUMENTS ||
    data(route, 'pageUrl') !== expected.pageUrl ||
    data(route, 'epoch') !== navigationEpoch ||
    data(route, 'documentId') !== expected.documentId ||
    data(route, 'awaitingAgent') !== Boolean(inspectPairing) ||
    data(route, 'routeKey') !== siteMediaRouteKey(expected.pageUrl)
  )
    return undefined;
  // A pairing/provisional field is unresolved evidence even if its deadline is
  // old. The route owner must settle it; this read never silently repairs it.
  for (const key of [
    'provisionalDocumentId',
    'awaitingAgentUntil',
    'awaitingTabsUntil',
    'awaitingTrailingTabsUntil',
  ]) {
    if (inspectPairing && key === 'awaitingAgentUntil') continue;
    if (Object.getOwnPropertyDescriptor(route, key)) return undefined;
  }
  const retiredDocumentIds: string[] = [];
  for (let index = 0; index < retiredValue.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(retiredValue, String(index));
    const retired = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    if (!documentId(retired)) return undefined;
    retiredDocumentIds.push(retired);
  }
  retiredDocumentIds.sort();
  if (new Set(retiredDocumentIds).size !== retiredDocumentIds.length) return undefined;
  const retired = new Set(retiredDocumentIds);
  const frames: AgentCommitFrameBinding[] = [];
  const seenDocuments = new Set<string>();
  for (let index = 0; index < framesValue.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(framesValue, String(index));
    const frame = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
    const frameId = data(frame, 'frameId'),
      nativeDocumentId = data(frame, 'documentId');
    if (
      !counter(frameId) ||
      !documentId(nativeDocumentId) ||
      retired.has(nativeDocumentId) ||
      seenDocuments.has(nativeDocumentId)
    )
      return undefined;
    frames.push({ frameId, documentId: nativeDocumentId });
    seenDocuments.add(nativeDocumentId);
  }
  frames.sort((a, b) => a.frameId - b.frameId);
  if (
    frames[0]!.frameId !== 0 ||
    frames[0]!.documentId !== expected.documentId ||
    frames.some((frame, index) => index > 0 && frames[index - 1]!.frameId === frame.frameId)
  )
    return undefined;
  return { navigationEpoch, mediaEpoch, captureGeneration, retiredDocumentIds, frames };
}

function sameFrames(
  left: readonly AgentCommitFrameBinding[],
  right: readonly AgentCommitFrameBinding[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.frameId !== b.frameId || a.documentId !== b.documentId) return false;
  }
  return true;
}

type LiveSnapshot = NonNullable<ReturnType<typeof liveSnapshot>>;
function sameLiveSnapshot(left: LiveSnapshot, right: LiveSnapshot): boolean {
  if (
    left.navigationEpoch !== right.navigationEpoch ||
    left.mediaEpoch !== right.mediaEpoch ||
    left.captureGeneration !== right.captureGeneration ||
    left.retiredDocumentIds.length !== right.retiredDocumentIds.length ||
    !sameFrames(left.frames, right.frames)
  )
    return false;
  for (let index = 0; index < left.retiredDocumentIds.length; index++) {
    if (left.retiredDocumentIds[index] !== right.retiredDocumentIds[index]) return false;
  }
  return true;
}

const canonicalViews = (() => {
  try {
    const views = new WeakSet<AgentCommitOwnerView>();
    return {
      add: views.add.bind(views),
      has: views.has.bind(views),
      freeze: Object.freeze,
      isFrozen: Object.isFrozen,
    };
  } catch {
    return undefined;
  }
})();

function retainCanonicalView(view: AgentCommitOwnerView): AgentCommitOwnerView {
  if (!canonicalViews) return view;
  try {
    const { freeze, isFrozen, add } = canonicalViews;
    freeze(view.owner);
    const { frames } = view;
    for (let index = 0; index < frames.length; index++) freeze(frames[index]!);
    freeze(view.frames);
    freeze(view);
    if (!isFrozen(view) || !isFrozen(view.owner) || !isFrozen(frames)) return view;
    for (let index = 0; index < frames.length; index++) {
      if (!isFrozen(frames[index]!)) return view;
    }
    add(view);
  } catch {
    // Leave the view unbranded so the caller can still use its ordinary comparison.
  }
  return view;
}

/** Compare only the immutable scalar and frame data constructed by readOwner. */
export function sameCanonicalAgentCommitOwnerView(
  left: AgentCommitOwnerView,
  right: AgentCommitOwnerView,
): boolean | undefined {
  if (!canonicalViews?.has(left) || !canonicalViews.has(right)) return undefined;
  const a = left.owner;
  const b = right.owner;
  return (
    a.schema === b.schema &&
    a.version === b.version &&
    a.tabId === b.tabId &&
    a.frameId === b.frameId &&
    a.documentId === b.documentId &&
    a.pageUrl === b.pageUrl &&
    a.navigationEpoch === b.navigationEpoch &&
    a.mediaEpoch === b.mediaEpoch &&
    a.agentOwner === b.agentOwner &&
    a.publicationId === b.publicationId &&
    a.sourceGeneration === b.sourceGeneration &&
    a.routeGeneration === b.routeGeneration &&
    sameFrames(left.frames, right.frames)
  );
}

/** Worker-local optimization admission only. This module never registers a
 * frame, hydrates an epoch, clears a route gate, reads storage or writes state.
 * beginMutation must run synchronously at the mutable queue ENTRY; pass that
 * returned ticket into its callback. A read-only barrier uses the same raw tab
 * tail without calling beginMutation. Never reacquire a ticket at execution.
 */
export function createAgentStateCommitRuntime(dependencies: AgentStateCommitRuntimeDependencies) {
  const tracked = new Map<number, number | undefined>();
  let ticket = dependencies.initialTicket ?? 0;
  if (!counter(ticket)) throw new Error('Invalid initial Agent commit ticket');
  let exhausted = false;
  const cleanup = (tabId: number): boolean => {
    try {
      dependencies.onInvalidate(tabId);
      return true;
    } catch {
      return false;
    }
  };
  const allocate = (): number | undefined => {
    if (exhausted) return undefined;
    if (ticket === Number.MAX_SAFE_INTEGER) {
      exhausted = true;
      // Preserve the bounded set of opted-in tabs, but disable every ticket.
      // No safe integer remains: removal cannot make an old ticket reusable.
      for (const tabId of tracked.keys()) {
        tracked.set(tabId, undefined);
        cleanup(tabId);
      }
      return undefined;
    }
    return ++ticket;
  };
  const invalidateTab = (tabId: number): number | undefined => {
    if (!counter(tabId) || !tracked.has(tabId)) return undefined;
    const previous = tracked.get(tabId);
    if (previous === undefined) {
      cleanup(tabId);
      return undefined;
    }
    const next = allocate();
    if (next === undefined) return undefined;
    tracked.set(tabId, next);
    if (!cleanup(tabId)) {
      tracked.set(tabId, undefined);
      return undefined;
    }
    return tracked.get(tabId);
  };
  return {
    track(tabId: number): number | undefined {
      if (!counter(tabId)) return undefined;
      if (tracked.has(tabId)) return tracked.get(tabId);
      if (tracked.size >= MAX_TRACKED_TABS) return undefined;
      const next = allocate();
      if (next === undefined) return undefined;
      tracked.set(tabId, next);
      return next;
    },
    sourceGeneration: (tabId: number) => (counter(tabId) ? tracked.get(tabId) : undefined),
    invalidateTab,
    beginMutation: invalidateTab,
    removeTab(tabId: number): void {
      if (!counter(tabId) || !tracked.delete(tabId)) return;
      cleanup(tabId);
    },
    async readOwner(
      sender: chrome.runtime.MessageSender,
      publication: AgentStateCommitPublication,
      expected: { pageUrl: string; mediaEpoch: number },
      onPairingWait?: (wait: AgentPairingWait) => void,
    ): Promise<AgentCommitOwnerView | undefined> {
      try {
        const runtimeId = dependencies.runtimeId();
        const native = nativeSender(sender, runtimeId);
        const published = readAgentStateCommitPublication(publication);
        const expectedPageUrl = data(expected, 'pageUrl'),
          expectedMediaEpoch = data(expected, 'mediaEpoch');
        if (
          !native ||
          !published ||
          !pageUrl(expectedPageUrl) ||
          !counter(expectedMediaEpoch) ||
          native.pageUrl !== expectedPageUrl
        )
          return undefined;
        const generation = tracked.get(native.tabId);
        if (generation === undefined) return undefined;
        const expectation = {
          pageUrl: expectedPageUrl,
          mediaEpoch: expectedMediaEpoch,
          documentId: native.documentId,
        };
        const live = dependencies.readLive(native.tabId);
        const before = liveSnapshot(live, expectation);
        if (!before || tracked.get(native.tabId) !== generation) {
          // A pending pairing remains inadmissible. Report it separately only
          // when all other live ownership checks pass for this offer.
          if (!before && onPairingWait && tracked.get(native.tabId) === generation) {
            const route = data(live, 'route') as AgentCommitRuntimeLive['route'];
            const deadline = data(route, 'awaitingAgentUntil');
            if (route && counter(deadline) && deadline >= Date.now() &&
                liveSnapshot(live, expectation, true))
              onPairingWait({ route, deadline });
          }
          return undefined;
        }
        const currentTab = await dependencies.getTab(native.tabId);
        const status = data(currentTab, 'status');
        if (
          data(currentTab, 'id') !== native.tabId ||
          data(currentTab, 'url') !== expectedPageUrl ||
          data(currentTab, 'pendingUrl') !== undefined ||
          (status !== undefined && status !== 'complete') ||
          dependencies.runtimeId() !== runtimeId ||
          tracked.get(native.tabId) !== generation
        )
          return undefined;
        const currentSender = nativeSender(sender, runtimeId);
        if (
          !currentSender ||
          currentSender.tabId !== native.tabId ||
          currentSender.documentId !== native.documentId ||
          currentSender.pageUrl !== native.pageUrl
        )
          return undefined;
        const currentPublication = readAgentStateCommitPublication(publication);
        if (
          !currentPublication ||
          currentPublication.schema !== published.schema ||
          currentPublication.version !== published.version ||
          currentPublication.agentOwner !== published.agentOwner ||
          currentPublication.publicationId !== published.publicationId ||
          data(expected, 'pageUrl') !== expectedPageUrl ||
          data(expected, 'mediaEpoch') !== expectedMediaEpoch
        )
          return undefined;
        const after = liveSnapshot(dependencies.readLive(native.tabId), expectation);
        if (!after || !sameLiveSnapshot(before, after) || tracked.get(native.tabId) !== generation)
          return undefined;
        const owner = readAgentCommitOwner({
          schema: 'foxfetch-agent-commit-owner',
          version: 1,
          tabId: native.tabId,
          frameId: 0,
          documentId: native.documentId,
          pageUrl: expectedPageUrl,
          navigationEpoch: after.navigationEpoch,
          mediaEpoch: expectedMediaEpoch,
          agentOwner: published.agentOwner,
          publicationId: published.publicationId,
          sourceGeneration: generation,
          routeGeneration: after.navigationEpoch,
        });
        return owner && tracked.get(native.tabId) === generation
          ? retainCanonicalView({ owner, frames: after.frames })
          : undefined;
      } catch {
        return undefined;
      }
    },
  };
}
