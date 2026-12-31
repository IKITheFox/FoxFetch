import {
  readBilibiliHistoryEdgeBinding,
  type BilibiliHistoryEdgeBinding,
} from './bilibili-history-edge-binding';
import type {
  BilibiliHistoryMainComparison,
  BilibiliHistoryMainSnapshot,
  ReadBilibiliHistoryMainInputs,
} from './bilibili-history-main-comparison';

/** Local, bounded producer diagnostics only. Never an origin/quiet credential. */
export interface BilibiliPrivateHistoryBatchObservation {
  readonly version: 1;
  readonly kind: 'history-batch-complete';
  readonly ownerEpoch: number;
  readonly generation: number;
  readonly batchId: number;
  readonly routeCallbacks: 1;
  readonly cachedReadyCallbacks: 0 | 1;
  readonly edge?: BilibiliHistoryEdgeBinding;
}

export type BilibiliPrivateHistoryObservationSink = (
  observation: BilibiliPrivateHistoryBatchObservation,
) => void;

/** Return true once the original public dispatch has been invoked. */
export type BilibiliPrivateHistoryNotificationDispatch = (
  event: Event,
  constructor: typeof CustomEvent,
  dispatch: (event: Event) => boolean,
  edge: BilibiliHistoryEdgeBinding,
  mainComparison?: BilibiliHistoryMainComparison,
) => boolean;

declare const tokenBrand: unique symbol;
export interface BilibiliPrivateHistoryBatchToken {
  readonly [tokenBrand]: true;
}

interface BeforeMainInputs {
  readonly ownerEpoch: number;
  readonly generation: number;
  readonly previousBatchId: number;
  readonly href: string;
  readonly snapshot: BilibiliHistoryMainSnapshot;
}

export interface BilibiliPrivateHistoryBatchOwner {
  isLive(): boolean;
  matchesSink(
    sink: BilibiliPrivateHistoryObservationSink,
    notificationDispatch?: BilibiliPrivateHistoryNotificationDispatch,
    mainInputs?: ReadBilibiliHistoryMainInputs,
  ): boolean;
  suspend(): void;
  commit(): void;
  captureBeforeMainInputs(href: string, urlArgument: unknown): BeforeMainInputs | undefined;
  begin(
    method: 'pushState' | 'replaceState',
    beforeHref: string,
    afterHref: string,
    edge?: BilibiliHistoryEdgeBinding,
    beforeMainInputs?: BeforeMainInputs,
  ): BilibiliPrivateHistoryBatchToken | undefined;
  dispatchOwnedNotification(
    token: BilibiliPrivateHistoryBatchToken,
    kind: 'route' | 'cached-ready',
    event: Event,
    constructor: typeof CustomEvent,
    dispatch: (event: Event) => boolean,
  ): boolean;
  append(token: BilibiliPrivateHistoryBatchToken, kind: 'route' | 'cached-ready'): boolean;
  complete(token: BilibiliPrivateHistoryBatchToken, check: () => boolean): void;
  interrupt(): void;
  retire(): void;
}

interface PrivateHistoryRuntime {
  readonly freeze: typeof Object.freeze;
  readonly apply: typeof Reflect.apply;
  readonly identical: typeof Object.is;
  readonly weakSetAdd: typeof WeakSet.prototype.add;
  readonly weakSetHas: typeof WeakSet.prototype.has;
  readonly observations: WeakSet<object>;
  readonly maxOwnerEpoch: number;
}

// Optional diagnostics must not query new globals or allocate private collections
// on import. The first explicit function sink captures these helpers. Only later
// replacements are excluded; this does not prove those first captures pristine.
let privateRuntimeState: 'cold' | 'initializing' | 'ready' | 'broken' = 'cold';
let privateRuntime: PrivateHistoryRuntime | undefined;

function initializePrivateRuntime(): PrivateHistoryRuntime | undefined {
  if (privateRuntimeState === 'ready') return privateRuntime;
  if (privateRuntimeState === 'broken') return undefined;
  if (privateRuntimeState === 'initializing') {
    privateRuntimeState = 'broken';
    return undefined;
  }
  privateRuntimeState = 'initializing';
  try {
    const freeze = Object.freeze;
    const apply = Reflect.apply;
    const identical = Object.is;
    const PrivateWeakSet = WeakSet;
    const weakSetAdd = PrivateWeakSet.prototype.add;
    const weakSetHas = PrivateWeakSet.prototype.has;
    const maxOwnerEpoch = Number.MAX_SAFE_INTEGER;
    if (
      typeof freeze !== 'function' ||
      typeof apply !== 'function' ||
      typeof identical !== 'function' ||
      typeof weakSetAdd !== 'function' ||
      typeof weakSetHas !== 'function' ||
      maxOwnerEpoch !== 9_007_199_254_740_991
    ) {
      privateRuntimeState = 'broken';
      return undefined;
    }
    const observations = new PrivateWeakSet<object>();
    // A property getter or constructor can synchronously reenter the factory.
    // Publish nothing if that happened, even if the outer reads all succeeded.
    if (privateRuntimeState !== 'initializing') {
      privateRuntimeState = 'broken';
      return undefined;
    }
    const runtime: PrivateHistoryRuntime = {
      freeze,
      apply,
      identical,
      weakSetAdd,
      weakSetHas,
      observations,
      maxOwnerEpoch,
    };
    privateRuntime = runtime;
    privateRuntimeState = 'ready';
    return runtime;
  } catch {
    privateRuntime = undefined;
    privateRuntimeState = 'broken';
    return undefined;
  }
}

let lastOwnerEpoch = 0;
const MAX_BATCHES = 4096;
const MAX_GENERATION = 65_536;
const MAX_HREF = 16_384;

/** Compare only complete MAIN observations of the same document and address. */
export function compareBilibiliHistoryMainInputs(
  before?: BilibiliHistoryMainSnapshot,
  after?: BilibiliHistoryMainSnapshot,
  identical: typeof Object.is = Object.is,
): BilibiliHistoryMainComparison {
  if (
    !before ||
    !after ||
    before.pageUrl !== after.pageUrl ||
    !identical(before.timeOrigin, after.timeOrigin)
  )
    return 'unknown';
  const left = before.certificate.values;
  const right = after.certificate.values;
  if (left.length !== right.length) return 'changed';
  for (let i = 0; i < left.length; i++) if (!identical(left[i], right[i])) return 'changed';
  return 'unchanged';
}

export function isBilibiliPrivateHistoryBatchObservation(
  value: unknown,
): value is BilibiliPrivateHistoryBatchObservation {
  const runtime = privateRuntimeState === 'ready' ? privateRuntime : undefined;
  if (!runtime || typeof value !== 'object' || value === null) return false;
  return runtime.apply(runtime.weakSetHas, runtime.observations, [value]);
}

/** One private owner per installed closure; no public install record holds it. */
export function createBilibiliPrivateHistoryBatchOwner(
  sink: BilibiliPrivateHistoryObservationSink,
  notificationDispatch?: BilibiliPrivateHistoryNotificationDispatch,
  mainInputs?: ReadBilibiliHistoryMainInputs,
): BilibiliPrivateHistoryBatchOwner | undefined {
  if (
    typeof sink !== 'function' ||
    (notificationDispatch !== undefined && typeof notificationDispatch !== 'function') ||
    (mainInputs !== undefined && (!notificationDispatch || typeof mainInputs !== 'function'))
  )
    return undefined;
  const runtime = initializePrivateRuntime();
  if (!runtime || lastOwnerEpoch >= runtime.maxOwnerEpoch) return undefined;
  const ownerEpoch = ++lastOwnerEpoch;
  let generation = 1;
  let batchId = 0;
  let live = true;
  let committed = false;
  let delivering = false;
  let completing = false;
  let dispatchingNotification = false;
  let readingMainInputs = false;
  let open:
    | {
        token: BilibiliPrivateHistoryBatchToken;
        generation: number;
        batchId: number;
        route: boolean;
        ready: boolean;
        edge?: BilibiliHistoryEdgeBinding;
        beforeMainInputs?: BeforeMainInputs;
        routeComparison?: BilibiliHistoryMainComparison;
      }
    | undefined;
  const retire = (): void => {
    live = false;
    committed = false;
    open = undefined;
  };
  const interrupt = (): void => {
    open = undefined;
    if (!live) return;
    if (generation >= MAX_GENERATION) retire();
    else generation++;
  };
  const current = (token: BilibiliPrivateHistoryBatchToken): boolean =>
    live &&
    committed &&
    !delivering &&
    open !== undefined &&
    open.token === token &&
    open.generation === generation;
  return runtime.freeze({
    isLive: () => live,
    matchesSink: (
      other: BilibiliPrivateHistoryObservationSink,
      otherDispatch?: BilibiliPrivateHistoryNotificationDispatch,
      otherMainInputs?: ReadBilibiliHistoryMainInputs,
    ) => sink === other && notificationDispatch === otherDispatch && mainInputs === otherMainInputs,
    suspend() {
      committed = false;
      interrupt();
    },
    commit() {
      if (live) committed = true;
    },
    captureBeforeMainInputs(href: string, urlArgument: unknown) {
      if (
        !mainInputs ||
        !live ||
        !committed ||
        delivering ||
        completing ||
        dispatchingNotification ||
        readingMainInputs ||
        open ||
        batchId >= MAX_BATCHES ||
        typeof href !== 'string' ||
        href.length === 0 ||
        href.length > MAX_HREF
      )
        return;
      const observedGeneration = generation;
      const previousBatchId = batchId;
      readingMainInputs = true;
      try {
        const snapshot = mainInputs(href, urlArgument);
        if (
          snapshot &&
          live &&
          committed &&
          !open &&
          observedGeneration === generation &&
          previousBatchId === batchId
        )
          return runtime.freeze({ ownerEpoch, generation, previousBatchId, href, snapshot });
      } catch {
        // Optional comparison must not change the native delegate or ordinary notifications.
      } finally {
        readingMainInputs = false;
      }
    },
    begin(
      method: 'pushState' | 'replaceState',
      beforeHref: string,
      afterHref: string,
      edge?: BilibiliHistoryEdgeBinding,
      beforeMainInputs?: BeforeMainInputs,
    ) {
      if (!live || !committed) return undefined;
      if (delivering || completing || readingMainInputs || dispatchingNotification || open) {
        interrupt();
        return undefined;
      }
      if (
        (method !== 'pushState' && method !== 'replaceState') ||
        typeof beforeHref !== 'string' ||
        typeof afterHref !== 'string' ||
        beforeHref.length === 0 ||
        afterHref.length === 0 ||
        beforeHref.length > MAX_HREF ||
        afterHref.length > MAX_HREF ||
        batchId >= MAX_BATCHES
      ) {
        retire();
        return undefined;
      }
      let binding: BilibiliHistoryEdgeBinding | undefined;
      if (edge !== undefined) {
        const observedGeneration = generation;
        completing = true;
        try {
          binding = readBilibiliHistoryEdgeBinding(edge);
        } finally {
          completing = false;
        }
        if (!live || !committed || observedGeneration !== generation) return undefined;
        if (
          !binding ||
          beforeHref !== afterHref ||
          binding.navigationType !== (method === 'pushState' ? 'push' : 'replace')
        ) {
          interrupt();
          return undefined;
        }
      }
      const token = runtime.freeze({}) as BilibiliPrivateHistoryBatchToken;
      open = {
        token,
        generation,
        batchId: ++batchId,
        route: false,
        ready: false,
        ...(binding ? { edge: binding } : {}),
        ...(binding &&
        beforeMainInputs?.ownerEpoch === ownerEpoch &&
        beforeMainInputs.generation === generation &&
        beforeMainInputs.previousBatchId === batchId - 1 &&
        beforeMainInputs.href === beforeHref
          ? { beforeMainInputs }
          : {}),
      };
      return token;
    },
    dispatchOwnedNotification(
      token: BilibiliPrivateHistoryBatchToken,
      kind: 'route' | 'cached-ready',
      event: Event,
      constructor: typeof CustomEvent,
      dispatch: (event: Event) => boolean,
    ) {
      if (!notificationDispatch || completing || dispatchingNotification || !current(token))
        return false;
      const record = open;
      if (!record?.edge || record.ready || kind !== (record.route ? 'cached-ready' : 'route'))
        return false;
      dispatchingNotification = true;
      try {
        if (!mainInputs)
          return notificationDispatch(event, constructor, dispatch, record.edge) === true;
        let comparison: BilibiliHistoryMainComparison = 'unknown';
        if (kind === 'cached-ready' && record.routeComparison !== 'unchanged') {
          comparison = record.routeComparison ?? 'unknown';
        } else if (record.beforeMainInputs) {
          try {
            const before = record.beforeMainInputs;
            const after = mainInputs(before.href);
            comparison = compareBilibiliHistoryMainInputs(
              before.snapshot,
              after,
              runtime.identical,
            );
          } catch {
            // A failed comparison is never evidence of unchanged inputs.
          }
        }
        if (!current(token)) return false;
        const dispatched =
          notificationDispatch(event, constructor, dispatch, record.edge, comparison) === true;
        if (kind === 'route')
          record.routeComparison =
            !dispatched && comparison === 'unchanged' ? 'unknown' : comparison;
        return dispatched;
      } finally {
        dispatchingNotification = false;
      }
    },
    append(token: BilibiliPrivateHistoryBatchToken, kind: 'route' | 'cached-ready') {
      if (completing || !current(token)) {
        interrupt();
        return false;
      }
      const record = open;
      if (!record) {
        interrupt();
        return false;
      }
      if (kind === 'route' && !record.route && !record.ready) record.route = true;
      else if (kind === 'cached-ready' && record.route && !record.ready) record.ready = true;
      else {
        interrupt();
        return false;
      }
      return true;
    },
    complete(token: BilibiliPrivateHistoryBatchToken, check: () => boolean) {
      if (completing || !current(token) || !open?.route) {
        interrupt();
        return;
      }
      const record = open;
      completing = true;
      try {
        if (!check() || !current(token) || !check() || !current(token)) {
          interrupt();
          return;
        }
      } catch {
        interrupt();
        return;
      } finally {
        completing = false;
      }
      // Consume before calling an arbitrary sink. Reentry cannot inherit it.
      open = undefined;
      const observation: BilibiliPrivateHistoryBatchObservation = runtime.freeze({
        version: 1,
        kind: 'history-batch-complete',
        ownerEpoch,
        generation: record.generation,
        batchId: record.batchId,
        routeCallbacks: 1,
        cachedReadyCallbacks: record.ready ? 1 : 0,
        ...(record.edge ? { edge: record.edge } : {}),
      });
      runtime.apply(runtime.weakSetAdd, runtime.observations, [observation]);
      delivering = true;
      try {
        sink(observation);
      } catch {
        // Private passive diagnostics must never alter a completed delegate.
      } finally {
        delivering = false;
      }
    },
    interrupt,
    retire,
  });
}
