import {
  readBilibiliHistoryEdgeBinding,
  type BilibiliHistoryEdgeBinding,
} from './bilibili-history-edge-binding';

/** This is an independent browser observation of a same-document History edge.
 * It carries no page data and cannot certify the origin of a MAIN notification. */
export interface BilibiliNavigationEdgeObservation {
  readonly sequence: number;
  readonly navigationType: 'push' | 'replace';
}

const SLOT = '__foxfetchBilibiliNavigationEdgeV1__';
const buildPattern = /^foxfetch-media-agent-source-v1-[a-f0-9]{64}$/u;

interface EntryStamp {
  url: string;
  key: string;
  id: string;
  index: number;
}

function sameEntry(left: EntryStamp, right: EntryStamp): boolean {
  return (
    left.url === right.url &&
    left.key === right.key &&
    left.id === right.id &&
    left.index === right.index
  );
}

/** Called only by the packaged ISOLATED document_start entry. Keep one
 * document-local observation and never construct a replacement on recovery. */
export function bootStaticBilibiliNavigationEdge(
  buildId: string,
  isolatedGlobal: object = globalThis,
  suppliedView?: Window & typeof globalThis,
): void {
  try {
    if (
      typeof buildId !== 'string' ||
      !buildPattern.test(buildId) ||
      Object.hasOwn(isolatedGlobal, SLOT)
    )
      return;
    const view = suppliedView ?? window;
    const document = view.document;
    const navigation = view.navigation;
    if (!navigation || view.top !== view || document.defaultView !== view) return;
    const clock = view.performance;
    const timeOrigin = clock.timeOrigin;
    if (!Number.isFinite(timeOrigin) || timeOrigin < 0) return;
    const nativeGetters = {
      current: Object.getOwnPropertyDescriptor(view.Navigation.prototype, 'currentEntry')?.get,
      from: Object.getOwnPropertyDescriptor(
        view.NavigationCurrentEntryChangeEvent.prototype,
        'from',
      )?.get,
      type: Object.getOwnPropertyDescriptor(
        view.NavigationCurrentEntryChangeEvent.prototype,
        'navigationType',
      )?.get,
    };
    const { prototype } = view.NavigationHistoryEntry;
    const url = Object.getOwnPropertyDescriptor(prototype, 'url')?.get;
    const key = Object.getOwnPropertyDescriptor(prototype, 'key')?.get;
    const id = Object.getOwnPropertyDescriptor(prototype, 'id')?.get;
    const index = Object.getOwnPropertyDescriptor(prototype, 'index')?.get;
    const inDocument = Object.getOwnPropertyDescriptor(prototype, 'sameDocument')?.get;
    if (
      !nativeGetters.current ||
      !nativeGetters.from ||
      !nativeGetters.type ||
      !url ||
      !key ||
      !id ||
      !index ||
      !inDocument
    )
      return;
    const currentEntry = nativeGetters.current;
    const entryFrom = nativeGetters.from;
    const navigationType = nativeGetters.type;
    const stamp = (entry: NavigationHistoryEntry | null): EntryStamp | undefined => {
      if (!entry || inDocument.call(entry) !== true) return;
      const currentUrl: unknown = url.call(entry);
      const currentKey: unknown = key.call(entry);
      const currentId: unknown = id.call(entry);
      const currentIndex: unknown = index.call(entry);
      if (
        typeof currentUrl !== 'string' ||
        !currentUrl ||
        currentUrl.length > 16_384 ||
        typeof currentKey !== 'string' ||
        !currentKey ||
        currentKey.length > 128 ||
        typeof currentId !== 'string' ||
        !currentId ||
        currentId.length > 128 ||
        typeof currentIndex !== 'number' ||
        !Number.isSafeInteger(currentIndex)
      )
        return;
      return { url: currentUrl, key: currentKey, id: currentId, index: currentIndex };
    };
    const readCurrent = () => {
      if (
        view.document !== document ||
        document.defaultView !== view ||
        view.navigation !== navigation ||
        view.performance !== clock ||
        !Object.is(clock.timeOrigin, timeOrigin)
      )
        return;
      const entry = stamp(currentEntry.call(navigation));
      return entry &&
        entry.index >= 0 &&
        entry.url === document.URL &&
        entry.url === view.location.href
        ? entry
        : undefined;
    };
    let previous = readCurrent();
    let retained:
      | { entry: EntryStamp; fromId: string; observation: BilibiliNavigationEdgeObservation }
      | undefined;
    let sequence = 0,
      retired = false;
    let replacement: symbol | undefined;
    let onNavigate: ((event: NavigateEvent) => void) | undefined;
    const onChange = (event: NavigationCurrentEntryChangeEvent) => {
      if (retired || event.isTrusted !== true || event.currentTarget !== navigation) return;
      if (sequence === Number.MAX_SAFE_INTEGER) {
        retire();
        return;
      }
      const observedSequence = ++sequence;
      const observedReplacement = replacement;
      const before = previous;
      previous = undefined;
      retained = undefined;
      try {
        const after = readCurrent();
        const from = stamp(entryFrom.call(event));
        const kind: unknown = navigationType.call(event);
        if (retired || sequence !== observedSequence) return;
        previous = after;
        if (
          observedReplacement !== replacement ||
          !before ||
          !from ||
          !after ||
          from.url !== before.url ||
          before.url !== after.url ||
          from.key !== before.key ||
          from.id !== before.id ||
          after.id === before.id ||
          (kind !== 'push' && kind !== 'replace') ||
          (kind === 'push'
            ? after.key === before.key || after.index !== before.index + 1
            : after.key !== before.key || after.index !== before.index)
        )
          return;
        retained = {
          entry: after,
          fromId: before.id,
          observation: Object.freeze({ sequence: observedSequence, navigationType: kind }),
        };
      } catch {
        if (sequence === observedSequence) previous = undefined;
      }
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (event.isTrusted === true && event.currentTarget === view) retire();
    };
    const retire = () => {
      retired = true;
      previous = retained = undefined;
      try {
        view.removeEventListener('pagehide', onPageHide);
      } catch {
        // A retiring native context can already have removed the listener.
      }
      try {
        navigation.removeEventListener('currententrychange', onChange);
      } catch {
        // A retiring native context can already have removed the listener.
      }
      if (onNavigate) {
        try {
          navigation.removeEventListener('navigate', onNavigate);
        } catch {
          // The observer is retired even if its native listener is unavailable.
        }
      }
    };
    const read = (): BilibiliNavigationEdgeObservation | undefined => {
      if (retired || !retained) return;
      const prior = retained;
      try {
        const current = readCurrent();
        if (!retired && retained === prior && current && sameEntry(current, prior.entry))
          return prior.observation;
      } catch {
        // Unknown native data retires the retained observation.
      }
      if (retained === prior) retained = undefined;
      return;
    };
    const matches = (
      edge: BilibiliNavigationEdgeObservation,
      binding: BilibiliHistoryEdgeBinding,
    ) => {
      const prior = retained;
      return (
        !!prior &&
        prior.observation === edge &&
        edge.navigationType === binding.navigationType &&
        prior.fromId === binding.fromId &&
        prior.entry.id === binding.toId &&
        read() === edge
      );
    };
    Object.defineProperty(isolatedGlobal, SLOT, {
      value: Object.freeze(Object.assign(Object.create(null), { buildId, read, matches })),
    });
    try {
      navigation.addEventListener('currententrychange', onChange);
      view.addEventListener('pagehide', onPageHide);
    } catch {
      retire();
      return;
    }
    try {
      const readDestination = Object.getOwnPropertyDescriptor(view.NavigateEvent.prototype, 'destination')?.get;
      const readSameDocument = Object.getOwnPropertyDescriptor(view.NavigationDestination.prototype, 'sameDocument')?.get;
      if (retired || !readDestination || !readSameDocument) return;
      onNavigate = (event) => {
        if (retired || event.isTrusted !== true || event.currentTarget !== navigation) return;
        try {
          const destination = readDestination.call(event);
          if (destination && readSameDocument.call(destination) === false) {
            // The request can outlive this event. Revoke the old edge now,
            // while retaining the entry baseline if replacement is canceled.
            retained = undefined;
            replacement = Symbol();
          }
        } catch {
          // Some navigations have no usable destination observation.
        }
      };
      navigation.addEventListener('navigate', onNavigate);
    } catch {
      // Keep entry observation on browsers without these optional getters.
    }
  } catch {
    // Optional evidence must not interfere with ordinary Agent activation.
  }
}

function readNavigationEdgeOwner(buildId: string, isolatedGlobal: object): object | undefined {
  if (typeof buildId !== 'string' || !buildPattern.test(buildId)) return;
  try {
    const slot = Object.getOwnPropertyDescriptor(isolatedGlobal, SLOT);
    if (
      !slot ||
      !Object.hasOwn(slot, 'value') ||
      slot.configurable ||
      slot.writable ||
      slot.enumerable
    )
      return;
    const holder: unknown = slot.value;
    if (
      !holder ||
      typeof holder !== 'object' ||
      Object.getPrototypeOf(holder) !== null ||
      !Object.isFrozen(holder)
    )
      return;
    const owner = Object.getOwnPropertyDescriptor(holder, 'buildId');
    if (owner?.value === buildId) return holder;
  } catch {
    return undefined;
  }
}

/** Never starts a listener or invokes an unknown global accessor. */
export function readBilibiliNavigationEdge(
  buildId: string,
  isolatedGlobal: object = globalThis,
): BilibiliNavigationEdgeObservation | undefined {
  try {
    const owner = readNavigationEdgeOwner(buildId, isolatedGlobal);
    const read = owner && Object.getOwnPropertyDescriptor(owner, 'read');
    if (typeof read?.value === 'function') return read.value();
  } catch {
    return undefined;
  }
}

/** Relate a batch to the current native edge without publishing native IDs here. */
export function matchesBilibiliNavigationEdge(
  buildId: string,
  edge: BilibiliNavigationEdgeObservation,
  value: unknown,
  isolatedGlobal: object = globalThis,
): boolean {
  try {
    const binding = readBilibiliHistoryEdgeBinding(value);
    const owner = binding && readNavigationEdgeOwner(buildId, isolatedGlobal);
    const matches = owner && Object.getOwnPropertyDescriptor(owner, 'matches');
    return typeof matches?.value === 'function' && matches.value(edge, binding) === true;
  } catch {
    return false;
  }
}
