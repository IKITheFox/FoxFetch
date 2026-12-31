import {
  MAX_UNDELIVERED_FORMATS,
  isAllowedBilibiliMediaUrl,
  normalizeBilibiliBvid,
  normalizeBilibiliNumericId,
  parseBilibiliMediaManifest,
  type BilibiliMediaCandidate,
  type BilibiliManifestDiagnostics,
} from './bilibili-media';
import {
  BILIBILI_HISTORY_CAUSE_EVENT,
  createBilibiliHistoryCausality,
  type BilibiliHistoryCause,
} from './bilibili-history-causality';
import {
  createBilibiliPrivateHistoryBatchOwner,
  type BilibiliPrivateHistoryBatchOwner,
  type BilibiliPrivateHistoryBatchToken,
  type BilibiliPrivateHistoryNotificationDispatch,
  type BilibiliPrivateHistoryObservationSink,
} from './bilibili-private-history-batch';
import { readBilibiliHistoryEdgeBinding } from './bilibili-history-edge-binding';
import type { ReadBilibiliHistoryMainInputs } from './bilibili-history-main-comparison';

export const BILIBILI_MANIFEST_CACHE_KEY = '__foxfetchBilibiliManifestCacheV1__';
export const BILIBILI_MANIFEST_READY_EVENT = 'foxfetch:bilibili-manifest-ready';
export const BILIBILI_MANIFEST_HOOK_STATUS_EVENT = 'foxfetch:bilibili-manifest-hook-status';
export const BILIBILI_ROUTE_CHANGED_EVENT = 'foxfetch:bilibili-route-changed';
export const BILIBILI_MANIFEST_HOOK_VERSION = 4 as const;

const CACHE_VERSION = 1 as const;
const LEGACY_INSTALL_STATE_VERSION = 2 as const;
const INSTALL_STATE_VERSION = BILIBILI_MANIFEST_HOOK_VERSION;
// Implementation upgrade marker only, never a credential or cause wire version.
const HISTORY_RECEIVER_BOUNDARY_VERSION = 1 as const;
const MAX_CAPTURE_BODY_CHARS = 8 * 1024 * 1024;
const MAX_ACTIVE_CAPTURE_READS = 2;
const MAX_ACTIVE_CAPTURE_CHARS = MAX_ACTIVE_CAPTURE_READS * MAX_CAPTURE_BODY_CHARS;
const CAPTURE_READ_DEADLINE_MS = 30_000;
// Bilibili can prefetch a fairly deep recommendation rail before the user
// chooses the next item. Six identities was small enough for the desired item
// to be evicted before its SPA route became current. Keep a wider, short-lived
// identity cache and additionally cap its estimated payload size below.
const MAX_CAPTURED_MANIFESTS = 32;
const MAX_CAPTURED_CANDIDATES = 256;
const CAPTURED_MANIFEST_TTL_MS = 10 * 60_000;
const MAX_CAPTURED_CACHE_WEIGHT = 2 * 1024 * 1024;
const MAX_PLAYURL_REQUEST_URL_CHARS = 32_768;
const MANIFEST_REPLAY_DEBOUNCE_MS = 250;
const RECENT_RESOURCE_WINDOW_MS = 30_000;
const RECENT_RESOURCE_REPLAY_LIMIT = 4;

let activeCaptureReads = 0;
let activeCaptureChars = 0;

function acquireCaptureLease(): (() => void) | undefined {
  if (
    activeCaptureReads >= MAX_ACTIVE_CAPTURE_READS ||
    activeCaptureChars + MAX_CAPTURE_BODY_CHARS > MAX_ACTIVE_CAPTURE_CHARS
  )
    return undefined;
  activeCaptureReads++;
  activeCaptureChars += MAX_CAPTURE_BODY_CHARS;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeCaptureReads--;
    activeCaptureChars -= MAX_CAPTURE_BODY_CHARS;
  };
}
const INSTALL_STATE_KEY = '__foxfetchBilibiliManifestCaptureStateV2__';

async function readCaptureChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  deadline: number,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Manifest capture read timed out');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Manifest capture read timed out')), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface BilibiliManifestRequestIdentity {
  readonly bvid: string;
  readonly cid: string;
}

export interface BilibiliManifestReadyDetail extends BilibiliManifestRequestIdentity {
  readonly revision: number;
}

export interface BilibiliRouteChangedDetail {
  readonly bvid: string;
  readonly cid?: string;
}

export interface BilibiliManifestHookStatusDetail {
  readonly version: typeof BILIBILI_MANIFEST_HOOK_VERSION;
  readonly checkRevision: number;
  readonly captureRevision: number;
  readonly fetch: boolean;
  readonly xhr: boolean;
  readonly routeBridgeBound: boolean;
}

export interface CapturedBilibiliManifest {
  version: typeof CACHE_VERSION;
  bvid: string;
  cid: string;
  /** Monotonic per-document revision assigned after a sanitized capture is committed. */
  revision: number;
  /** Validated API request retained only inside MAIN world; fragments are removed. */
  requestUrl?: string;
  requestCredentials?: RequestCredentials;
  /** Legacy cache entries may contain it; capture identity never depends on the current route part. */
  part?: number;
  capturedAt: number;
  candidates: BilibiliMediaCandidate[];
  diagnostics?: BilibiliManifestDiagnostics;
}

export interface BilibiliManifestCache {
  version: typeof CACHE_VERSION;
  /** Highest committed capture revision in this document. */
  revision: number;
  entries: CapturedBilibiliManifest[];
}

interface CaptureScope {
  location: Pick<Location, 'href'>;
  history?: Pick<History, 'pushState' | 'replaceState'>;
  fetch?: typeof fetch;
  XMLHttpRequest?: typeof XMLHttpRequest;
  CustomEvent?: typeof CustomEvent;
  dispatchEvent?: (event: Event) => boolean;
  addEventListener?: Window['addEventListener'];
  removeEventListener?: Window['removeEventListener'];
  performance?: Pick<Performance, 'getEntriesByType' | 'now'>;
  __INITIAL_STATE__?: unknown;
  __playinfo__?: unknown;
  [BILIBILI_MANIFEST_CACHE_KEY]?: BilibiliManifestCache;
}

interface XhrRequestMetadata {
  identity: BilibiliManifestRequestIdentity;
  requestUrl: string;
}

interface FetchCaptureBinding {
  source: typeof fetch;
  wrapped: typeof fetch;
  readRequestStarts?: (nonce: string, begin: boolean) => number | undefined;
  /** Retire observation only; saved page delegates still call the native source. */
  retire?: () => void;
}

interface XhrCaptureBinding {
  prototype: XMLHttpRequest;
  sourceOpen: XMLHttpRequest['open'];
  sourceSend: XMLHttpRequest['send'];
  open: XMLHttpRequest['open'];
  send: XMLHttpRequest['send'];
  readRequestStarts?: (nonce: string, begin: boolean) => number | undefined;
  /** Retire only our observers, never the page's original request. */
  retire?: () => void;
}

interface RouteBridgeBinding {
  history: Pick<History, 'pushState' | 'replaceState'>;
  sourcePushState: History['pushState'];
  sourceReplaceState: History['replaceState'];
  pushState: History['pushState'];
  replaceState: History['replaceState'];
  popstateListener: EventListener;
  popstateBound: boolean;
  receiverBoundaryVersion?: typeof HISTORY_RECEIVER_BOUNDARY_VERSION;
  historyCausality?: Pick<ReturnType<typeof createBilibiliHistoryCausality>, 'version' | 'read'>;
  /** A saved page wrapper may still delegate through this History proxy. */
  retire?: () => void;
}

interface CaptureInstallState {
  version: typeof LEGACY_INSTALL_STATE_VERSION | 3 | typeof INSTALL_STATE_VERSION;
  fetch?: FetchCaptureBinding;
  xhr?: XhrCaptureBinding;
  routeBridge?: RouteBridgeBinding;
  checkRevision?: number;
  replayAttempts?: Array<{ key: string; attemptedAt: number }>;
  lastReplayKey?: string;
  lastReplayAt?: number;
}

interface ManifestCacheWriteBoundary {
  value: BilibiliManifestCache | undefined;
}

// A legacy v3 callback can survive a same-document v4 install and attempt to
// redefine the public cache property after a later XHR completes. Keep the
// boundary per page object so only the new module can commit through the
// private value; the public getter remains available to existing consumers.
const manifestCacheWriteBoundaries = new WeakMap<object, ManifestCacheWriteBoundary>();

export interface BilibiliManifestCaptureInstallOptions {
  /** Private lexical diagnostics only; never copied into page install state. */
  readonly privateObservationSink?: BilibiliPrivateHistoryObservationSink;
  readonly privateNotificationDispatch?: BilibiliPrivateHistoryNotificationDispatch;
  readonly privateMainInputs?: ReadBilibiliHistoryMainInputs;
}

interface PrivateHistoryEmission {
  owner: BilibiliPrivateHistoryBatchOwner;
  token: BilibiliPrivateHistoryBatchToken;
}

interface PrivateHistoryOperations {
  apply: typeof Reflect.apply;
  descriptor: typeof Object.getOwnPropertyDescriptor;
  ownKeys: typeof Reflect.ownKeys;
  prototype: typeof Object.getPrototypeOf;
  hasOwn: typeof Object.hasOwn;
  plainPrototype: object;
  mapGet: typeof WeakMap.prototype.get;
  mapSet: typeof WeakMap.prototype.set;
  mapDelete: typeof WeakMap.prototype.delete;
}

// Only the static bootstrap's first explicit private opt-in initializes these,
// immediately before page code. Import/recovery without options queries none
// of the NEW private primitives and allocates no optional private collection.
let privateOperations: PrivateHistoryOperations | undefined;
let privateInitialization: 'cold' | 'initializing' | 'ready' | 'broken' = 'cold';
let privateHistoryOwners: WeakMap<object, BilibiliPrivateHistoryBatchOwner> | undefined;
let privateHistoryWrappers: WeakMap<object, BilibiliPrivateHistoryBatchOwner> | undefined;
let privateHistoryOwnerHistories: WeakMap<BilibiliPrivateHistoryBatchOwner, object> | undefined;
let privateHistoryEnabled = false;
let privateHistoryBroken = false;

function disablePrivateHistory(): void {
  privateHistoryEnabled = false;
  privateHistoryBroken = true;
  privateInitialization = 'broken';
}

function initializePrivateHistory(): boolean {
  if (privateInitialization === 'ready') return true;
  if (privateInitialization !== 'cold') {
    disablePrivateHistory();
    return false;
  }
  privateInitialization = 'initializing';
  try {
    const NativeWeakMap = WeakMap;
    const operations: PrivateHistoryOperations = {
      apply: Reflect.apply,
      descriptor: Object.getOwnPropertyDescriptor,
      ownKeys: Reflect.ownKeys,
      prototype: Object.getPrototypeOf,
      hasOwn: Object.hasOwn,
      plainPrototype: Object.prototype,
      mapGet: NativeWeakMap.prototype.get,
      mapSet: NativeWeakMap.prototype.set,
      mapDelete: NativeWeakMap.prototype.delete,
    };
    const owners = new NativeWeakMap<object, BilibiliPrivateHistoryBatchOwner>();
    const wrappers = new NativeWeakMap<object, BilibiliPrivateHistoryBatchOwner>();
    const histories = new NativeWeakMap<BilibiliPrivateHistoryBatchOwner, object>();
    if (privateHistoryBroken || privateInitialization !== 'initializing') return false;
    privateOperations = operations;
    privateHistoryOwners = owners;
    privateHistoryWrappers = wrappers;
    privateHistoryOwnerHistories = histories;
    privateInitialization = 'ready';
    return true;
  } catch {
    disablePrivateHistory();
    return false;
  }
}

function getPrivate<K extends object, V>(map: WeakMap<K, V> | undefined, key: K): V | undefined {
  const operations = privateOperations;
  if (!privateHistoryEnabled || privateHistoryBroken || !map || !operations) return undefined;
  try {
    const value = operations.apply(operations.mapGet, map, [key]) as V | undefined;
    return privateHistoryBroken ? undefined : value;
  } catch {
    disablePrivateHistory();
    return undefined;
  }
}

function setPrivate<K extends object, V>(map: WeakMap<K, V> | undefined, key: K, value: V): void {
  const operations = privateOperations;
  if (!privateHistoryEnabled || privateHistoryBroken || !map || !operations) return;
  try {
    operations.apply(operations.mapSet, map, [key, value]);
  } catch {
    disablePrivateHistory();
  }
}

function deletePrivate<K extends object, V>(map: WeakMap<K, V> | undefined, key: K): void {
  const operations = privateOperations;
  if (!privateHistoryEnabled || privateHistoryBroken || !map || !operations) return;
  try {
    operations.apply(operations.mapDelete, map, [key]);
  } catch {
    disablePrivateHistory();
  }
}

function interruptPrivateHistory(scope: CaptureScope): void {
  if (!privateHistoryEnabled || privateHistoryBroken) return;
  try {
    getPrivate(privateHistoryOwners, scope)?.interrupt();
  } catch {
    disablePrivateHistory();
  }
}

function preparePrivateHistoryOwner(
  scope: CaptureScope,
  options: BilibiliManifestCaptureInstallOptions | undefined,
): BilibiliPrivateHistoryBatchOwner | undefined {
  // A separately evaluated late recovery with no sink must not even invoke
  // its potentially page-replaced captured PRIVATE helpers.
  if (privateHistoryBroken || (!privateHistoryEnabled && options === undefined)) return undefined;
  if (!privateOperations && !initializePrivateHistory()) return undefined;
  const operations = privateOperations;
  if (!operations || privateHistoryBroken) return undefined;
  let previous: BilibiliPrivateHistoryBatchOwner | undefined;
  let created: BilibiliPrivateHistoryBatchOwner | undefined;
  let sink: BilibiliPrivateHistoryObservationSink | undefined;
  let notificationDispatch: BilibiliPrivateHistoryNotificationDispatch | undefined;
  let mainInputs: ReadBilibiliHistoryMainInputs | undefined;
  try {
    if (privateHistoryEnabled) {
      previous = getPrivate(privateHistoryOwners, scope);
      if (privateHistoryBroken) return undefined;
      previous?.suspend();
    }
    if (
      options &&
      operations.apply(operations.prototype, undefined, [options]) === operations.plainPrototype
    ) {
      const keys = operations.apply(operations.ownKeys, undefined, [options]);
      const field = operations.apply(operations.descriptor, undefined, [
        options,
        'privateObservationSink',
      ]);
      if (
        field &&
        operations.apply(operations.hasOwn, undefined, [field, 'value']) &&
        typeof field.value === 'function'
      ) {
        if (keys.length === 1 && keys[0] === 'privateObservationSink') {
          sink = field.value as BilibiliPrivateHistoryObservationSink;
        } else if (keys.length === 2 || keys.length === 3) {
          let hasSink = false;
          let hasDispatch = false;
          let hasMainInputs = false;
          for (let i = 0; i < keys.length; i++) {
            if (keys[i] === 'privateObservationSink') hasSink = true;
            else if (keys[i] === 'privateNotificationDispatch') hasDispatch = true;
            else if (keys[i] === 'privateMainInputs') hasMainInputs = true;
          }
          const ownFunction = (key: string) => {
            const descriptor = operations.apply(operations.descriptor, undefined, [options, key]);
            if (
              descriptor &&
              operations.apply(operations.hasOwn, undefined, [descriptor, 'value']) &&
              typeof descriptor.value === 'function'
            )
              return descriptor.value;
          };
          const dispatch = hasDispatch ? ownFunction('privateNotificationDispatch') : undefined;
          const readInputs = hasMainInputs ? ownFunction('privateMainInputs') : undefined;
          if (hasSink && dispatch && (keys.length === 2 || readInputs)) {
            sink = field.value as BilibiliPrivateHistoryObservationSink;
            notificationDispatch = dispatch as BilibiliPrivateHistoryNotificationDispatch;
            mainInputs = readInputs as ReadBilibiliHistoryMainInputs | undefined;
          }
        }
      }
    }
    if (!sink) {
      previous?.retire();
      deletePrivate(privateHistoryOwners, scope);
      return undefined;
    }
    if (!privateHistoryEnabled) {
      privateHistoryEnabled = true;
      previous = getPrivate(privateHistoryOwners, scope);
      if (privateHistoryBroken) return undefined;
      previous?.suspend();
    }
    if (previous?.isLive() && previous.matchesSink(sink, notificationDispatch, mainInputs)) {
      try {
        const history = scope.history;
        if (
          history &&
          getPrivate(privateHistoryOwnerHistories, previous) === history &&
          getPrivate(privateHistoryWrappers, history.pushState) === previous &&
          getPrivate(privateHistoryWrappers, history.replaceState) === previous
        )
          return previous;
      } catch {
        // A changed/unknown warm closure gets a distinct owner, never adoption.
      }
    }
    previous?.retire();
    if (privateHistoryBroken) return undefined;
    created = createBilibiliPrivateHistoryBatchOwner(sink, notificationDispatch, mainInputs);
    if (!created) {
      disablePrivateHistory();
      return undefined;
    }
    setPrivate(privateHistoryOwners, scope, created);
    if (privateHistoryBroken) {
      created?.retire();
      return undefined;
    }
    return created;
  } catch {
    disablePrivateHistory();
    try {
      previous?.retire();
    } catch {
      /* Unknown late helpers remain disabled. */
    }
    try {
      created?.retire();
    } catch {
      /* Never affect the ordinary install. */
    }
    return undefined;
  }
}

type JsonRecord = Record<string, unknown>;

interface CurrentRouteIdentity extends BilibiliRouteChangedDetail {
  readonly aid?: string;
}

function safeGet(value: unknown, key: PropertyKey): unknown {
  if ((typeof value !== 'object' || value == null) && typeof value !== 'function') return undefined;
  try {
    return Reflect.get(value, key);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function safeArray(value: unknown): unknown[] {
  try {
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function normalizedRecordBvid(record: JsonRecord | undefined): string | undefined {
  return normalizeBilibiliBvid(safeGet(record, 'bvid'));
}

/**
 * Resolve the route's CID only from data that proves ownership by the current
 * BVID. This deliberately rejects stale SPA globals and ambiguous multipart
 * entries instead of choosing the newest cached CID.
 */
function currentRouteIdentity(scope: CaptureScope): CurrentRouteIdentity | undefined {
  try {
    const page = new URL(scope.location.href);
    const bvid = normalizeBilibiliBvid(/\/video\/(BV[0-9A-Za-z]+)/iu.exec(page.pathname)?.[1]);
    if (!bvid) return undefined;
    const routeCid = normalizeBilibiliNumericId(page.searchParams.get('cid'));
    const part = normalizeBilibiliNumericId(page.searchParams.get('p')) ?? '1';

    const initialState = asRecord(safeGet(scope, '__INITIAL_STATE__'));
    const initialVideo =
      asRecord(safeGet(initialState, 'videoData')) ?? asRecord(safeGet(initialState, 'videoInfo'));
    const initialBvid = normalizedRecordBvid(initialState) ?? normalizedRecordBvid(initialVideo);
    const stateBelongsToRoute = initialBvid === bvid;
    const pages = stateBelongsToRoute ? safeArray(safeGet(initialVideo, 'pages')) : [];
    const selectedPage = pages
      .map(asRecord)
      .find((candidate) => normalizeBilibiliNumericId(safeGet(candidate, 'page')) === part);
    const selectedPageCid = normalizeBilibiliNumericId(safeGet(selectedPage, 'cid'));
    const initialCid = stateBelongsToRoute
      ? (selectedPageCid ??
        (pages.length === 0
          ? normalizeBilibiliNumericId(safeGet(initialVideo, 'cid') ?? safeGet(initialState, 'cid'))
          : undefined))
      : undefined;
    const initialAid = stateBelongsToRoute
      ? normalizeBilibiliNumericId(
          safeGet(initialVideo, 'aid') ??
            safeGet(initialVideo, 'avid') ??
            safeGet(initialState, 'aid') ??
            safeGet(initialState, 'avid'),
        )
      : undefined;

    const playInfo = asRecord(safeGet(scope, '__playinfo__'));
    const payload =
      asRecord(safeGet(playInfo, 'data')) ?? asRecord(safeGet(playInfo, 'result')) ?? playInfo;
    const videoInfo =
      asRecord(safeGet(payload, 'video_info')) ?? asRecord(safeGet(payload, 'videoInfo'));
    const playInfoBvid =
      normalizedRecordBvid(playInfo) ??
      normalizedRecordBvid(payload) ??
      normalizedRecordBvid(videoInfo);
    const playInfoCid =
      playInfoBvid === bvid
        ? normalizeBilibiliNumericId(
            safeGet(playInfo, 'cid') ?? safeGet(payload, 'cid') ?? safeGet(videoInfo, 'cid'),
          )
        : undefined;
    const playInfoAid =
      playInfoBvid === bvid
        ? normalizeBilibiliNumericId(
            safeGet(playInfo, 'aid') ??
              safeGet(playInfo, 'avid') ??
              safeGet(payload, 'aid') ??
              safeGet(payload, 'avid') ??
              safeGet(videoInfo, 'aid') ??
              safeGet(videoInfo, 'avid'),
          )
        : undefined;

    const cid = routeCid ?? initialCid ?? playInfoCid;
    const aid = initialAid ?? playInfoAid;
    return Object.freeze({ bvid, ...(cid ? { cid } : {}), ...(aid ? { aid } : {}) });
  } catch {
    return undefined;
  }
}

function isBilibiliPlayurlEndpoint(url: URL): boolean {
  return (
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    url.hostname.toLowerCase() === 'api.bilibili.com' &&
    /^\/x\/player\/(?:wbi\/)?playurl$/u.test(url.pathname)
  );
}

function requestIdentity(
  scope: CaptureScope,
  requestUrl: string,
): BilibiliManifestRequestIdentity | undefined {
  try {
    const url = new URL(requestUrl);
    if (!isBilibiliPlayurlEndpoint(url)) return undefined;
    const cid = normalizeBilibiliNumericId(url.searchParams.get('cid'));
    if (!cid) return undefined;

    const rawBvid = url.searchParams.get('bvid');
    if (rawBvid != null) {
      const bvid = normalizeBilibiliBvid(rawBvid);
      return bvid ? Object.freeze({ bvid, cid }) : undefined;
    }

    // aid/avid requests are safe only when the current page state proves the
    // exact AID, BVID and CID mapping. A next-video prefetch that cannot yet be
    // mapped remains intentionally uncaptured rather than being cross-wired.
    const aid = normalizeBilibiliNumericId(url.searchParams.get('avid'));
    const legacyAid = normalizeBilibiliNumericId(url.searchParams.get('aid'));
    if (aid && legacyAid && aid !== legacyAid) return undefined;
    const requestedAid = aid ?? legacyAid;
    const current = currentRouteIdentity(scope);
    if (!requestedAid || !current?.aid || !current.cid) return undefined;
    if (requestedAid !== current.aid || cid !== current.cid) return undefined;
    return Object.freeze({ bvid: current.bvid, cid });
  } catch {
    return undefined;
  }
}

function validatedRequestUrl(
  scope: CaptureScope,
  requestUrl: string,
  expected: BilibiliManifestRequestIdentity,
): string | undefined {
  if (!requestUrl || requestUrl.length > MAX_PLAYURL_REQUEST_URL_CHARS) return undefined;
  try {
    const url = new URL(requestUrl);
    if (!isBilibiliPlayurlEndpoint(url)) return undefined;
    const identity = requestIdentity(scope, url.href);
    if (!identity || identity.bvid !== expected.bvid || identity.cid !== expected.cid) {
      return undefined;
    }
    url.hash = '';
    const normalized = url.href;
    return normalized.length <= MAX_PLAYURL_REQUEST_URL_CHARS ? normalized : undefined;
  } catch {
    return undefined;
  }
}

function normalizedRequestCredentials(value: unknown): RequestCredentials | undefined {
  return value === 'omit' || value === 'same-origin' || value === 'include' ? value : undefined;
}

function requestCredentialsFromFetch(input: unknown, init: unknown): RequestCredentials {
  const initCredentials = normalizedRequestCredentials(safeGet(init, 'credentials'));
  if (initCredentials) return initCredentials;
  return normalizedRequestCredentials(safeGet(input, 'credentials')) ?? 'same-origin';
}

function nextCaptureRevision(cache: BilibiliManifestCache | undefined): number {
  let revision = normalizeCaptureRevision(safeGet(cache, 'revision')) ?? 0;
  for (const entry of Array.isArray(cache?.entries) ? cache.entries : []) {
    revision = Math.max(revision, normalizeCaptureRevision(safeGet(entry, 'revision')) ?? 0);
  }
  return revision < Number.MAX_SAFE_INTEGER ? revision + 1 : 1;
}

function normalizeCaptureRevision(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function cloneCandidate(candidate: BilibiliMediaCandidate): BilibiliMediaCandidate {
  return {
    ...candidate,
    ...(candidate.representation ? { representation: { ...candidate.representation } } : {}),
  };
}

function candidateRepresentationKey(candidate: BilibiliMediaCandidate): string {
  return candidate.representation?.key ?? `${candidate.kind}:url:${candidate.url}`;
}

/**
 * Responses for one BVID/CID are incremental. Replace signed URLs and mirrors
 * for representations present in the newest response, while retaining every
 * representation that only appeared in an earlier authorized response.
 */
function mergeManifestCandidates(
  previous: readonly BilibiliMediaCandidate[],
  incoming: readonly BilibiliMediaCandidate[],
): BilibiliMediaCandidate[] {
  const incomingKeys = new Set(incoming.map(candidateRepresentationKey));
  const merged = [
    ...incoming.map(cloneCandidate),
    ...previous
      .filter((candidate) => !incomingKeys.has(candidateRepresentationKey(candidate)))
      .map(cloneCandidate),
  ];
  const seenUrls = new Set<string>();
  return merged.filter((candidate) => {
    const key = `${candidate.kind}\u0000${candidate.url}`;
    if (seenUrls.has(key)) return false;
    seenUrls.add(key);
    return true;
  });
}

function mergeManifestDiagnostics(
  previous: BilibiliManifestDiagnostics | undefined,
  incoming: BilibiliManifestDiagnostics,
  candidates: readonly BilibiliMediaCandidate[],
): BilibiliManifestDiagnostics {
  const formats = new Map<number, BilibiliManifestDiagnostics['advertisedFormats'][number]>();
  const deliveredQns = new Set(
    candidates
      .filter((candidate) => candidate.kind === 'video')
      .map((candidate) => candidate.representation?.qn)
      .filter((qn): qn is number => qn != null),
  );
  let extra = 0;
  let truncated = previous?.advertisedFormatsTruncated || incoming.advertisedFormatsTruncated;
  // Current declarations win. A retained earlier rendition still gets a
  // dedicated slot even when incoming diagnostics consume the extra budget.
  for (const list of [incoming.advertisedFormats, previous?.advertisedFormats ?? []]) {
    for (const format of list) {
      if (formats.has(format.qn)) continue;
      if (!deliveredQns.has(format.qn)) {
        if (extra >= MAX_UNDELIVERED_FORMATS) {
          truncated = true;
          continue;
        }
        extra++;
      }
      formats.set(format.qn, format);
    }
  }
  return {
    ...(truncated ? { advertisedFormatsTruncated: true as const } : {}),
    advertisedFormats: [...formats.values()]
      .map((format) => ({
        ...format,
        capabilities: {
          ...format.capabilities,
          advertised: true,
          delivered: deliveredQns.has(format.qn),
        },
      }))
      .sort((left, right) => right.qn - left.qn),
    deliveredRepresentationKeys: [
      ...new Set(
        candidates
          .filter((candidate) => candidate.kind === 'video')
          .map((candidate) => candidate.representation?.key)
          .filter((key): key is string => Boolean(key)),
      ),
    ],
  };
}

function manifestWeight(entry: CapturedBilibiliManifest): number {
  let weight =
    72 +
    entry.bvid.length +
    entry.cid.length +
    (typeof entry.requestUrl === 'string' ? entry.requestUrl.length : 0);
  for (const candidate of entry.candidates) {
    weight +=
      96 +
      candidate.url.length +
      candidate.mime.length +
      (candidate.width == null ? 0 : 8) +
      (candidate.height == null ? 0 : 8) +
      (candidate.duration == null ? 0 : 8) +
      (candidate.size == null ? 0 : 8);
    if (candidate.representation) {
      weight += JSON.stringify(candidate.representation).length;
    }
  }
  if (entry.diagnostics) weight += JSON.stringify(entry.diagnostics).length;
  return weight;
}

function boundedManifestEntries(
  entries: readonly CapturedBilibiliManifest[],
  now: number,
): CapturedBilibiliManifest[] {
  const retained: CapturedBilibiliManifest[] = [];
  let weight = 0;
  for (const entry of entries) {
    if (
      entry == null ||
      entry.version !== CACHE_VERSION ||
      !normalizeBilibiliBvid(entry.bvid) ||
      !normalizeBilibiliNumericId(entry.cid) ||
      !Number.isFinite(entry.capturedAt) ||
      now - entry.capturedAt > CAPTURED_MANIFEST_TTL_MS ||
      !Array.isArray(entry.candidates)
    ) {
      continue;
    }
    const nextWeight = manifestWeight(entry);
    if (
      retained.length >= MAX_CAPTURED_MANIFESTS ||
      weight + nextWeight > MAX_CAPTURED_CACHE_WEIGHT
    ) {
      continue;
    }
    retained.push({
      ...entry,
      revision: normalizeCaptureRevision(safeGet(entry, 'revision')) ?? 0,
    });
    weight += nextWeight;
  }
  return retained;
}

function migrateLegacyCacheRevisions(scope: CaptureScope, now = Date.now()): void {
  const cache = readManifestCache(scope);
  if (cache?.version !== CACHE_VERSION || !Array.isArray(cache.entries)) return;
  const entries = boundedManifestEntries(cache.entries, now);
  const legacy = entries.filter((entry) => !normalizeCaptureRevision(entry.revision));
  if (legacy.length === 0 && normalizeCaptureRevision(safeGet(cache, 'revision'))) return;

  let revision = Math.max(
    normalizeCaptureRevision(safeGet(cache, 'revision')) ?? 0,
    ...entries.map((entry) => normalizeCaptureRevision(entry.revision) ?? 0),
  );
  const assigned = new Map<CapturedBilibiliManifest, number>();
  for (const entry of [...legacy].sort((left, right) => left.capturedAt - right.capturedAt)) {
    revision = revision < Number.MAX_SAFE_INTEGER ? revision + 1 : 1;
    assigned.set(entry, revision);
  }
  const migrated: BilibiliManifestCache = {
    version: CACHE_VERSION,
    revision,
    entries: entries.map((entry) => ({
      ...entry,
      revision: assigned.get(entry) ?? entry.revision,
    })),
  };
  writeManifestCache(scope, migrated);
}

interface ManifestCaptureRequest {
  url: string;
  credentials: RequestCredentials;
  capturedReplay: boolean;
}

function cacheManifest(
  scope: CaptureScope,
  identity: BilibiliManifestRequestIdentity,
  body: unknown,
  request?: ManifestCaptureRequest,
  captureIsCurrent?: () => boolean,
): number | undefined {
  const capturedAt = Date.now();
  if (captureIsCurrent && !captureIsCurrent()) return undefined;
  interruptPrivateHistory(scope);
  const parsed = parseBilibiliMediaManifest(body, identity);
  if (!parsed || parsed.identity.cid !== identity.cid) return undefined;
  const incomingCandidates = parsed.candidates
    .slice(0, MAX_CAPTURED_CANDIDATES)
    .map(cloneCandidate);
  if (incomingCandidates.length === 0) return undefined;

  const cache = readManifestCache(scope);
  const revision = nextCaptureRevision(cache);
  const previousEntries = boundedManifestEntries(
    cache?.version === CACHE_VERSION && Array.isArray(cache.entries) ? cache.entries : [],
    capturedAt,
  );
  const previous = previousEntries.find(
    (entry) => entry.bvid === identity.bvid && entry.cid === identity.cid,
  );
  const merged = mergeManifestCandidates(previous?.candidates ?? [], incomingCandidates);
  const candidates = merged.slice(0, MAX_CAPTURED_CANDIDATES);
  if (merged.length > candidates.length && !candidates.some(c => c.kind === 'audio')) {
    const audio = merged.find(c => c.kind === 'audio' &&
      typeof c.url === 'string' && isAllowedBilibiliMediaUrl(c.url) &&
      typeof c.mime === 'string' && c.mime.length <= 256 && /^audio\//iu.test(c.mime) &&
      !/[\r\n]/u.test(c.mime) &&
      (c.representation?.cid == null || c.representation.cid === identity.cid) &&
      (c.representation?.bvid == null || c.representation.bvid === identity.bvid));
    if (audio) {
      const keys = new Set<string>();
      let mirror = -1;
      for (const [i, c] of candidates.entries()) {
        const rep = c.representation;
        if (rep?.delivery !== 'dash' || !rep.key) continue;
        if (keys.has(rep.key) && (rep.sourceIndex ?? 0) >= 2) mirror = i;
        keys.add(rep.key);
      }
      if (mirror >= 0) {
        candidates.splice(mirror, 1);
        candidates.push(audio);
      }
    }
  }
  const next: CapturedBilibiliManifest = {
    version: CACHE_VERSION,
    ...identity,
    revision,
    ...(request == null
      ? previous?.requestUrl
        ? {
            requestUrl: previous.requestUrl,
            ...(previous.requestCredentials
              ? { requestCredentials: previous.requestCredentials }
              : {}),
          }
        : {}
      : (() => {
          const requestUrl = validatedRequestUrl(scope, request.url, identity);
          return requestUrl
            ? { requestUrl, requestCredentials: request.credentials }
            : previous?.requestUrl
              ? {
                  requestUrl: previous.requestUrl,
                  ...(previous.requestCredentials
                    ? { requestCredentials: previous.requestCredentials }
                    : {}),
                }
              : {};
        })()),
    capturedAt,
    candidates,
    diagnostics: mergeManifestDiagnostics(previous?.diagnostics, parsed.diagnostics, candidates),
  };
  const entries = boundedManifestEntries(
    [
      next,
      ...previousEntries.filter(
        (entry) => entry.bvid !== identity.bvid || entry.cid !== identity.cid,
      ),
    ],
    capturedAt,
  );
  const nextCache: BilibiliManifestCache = { version: CACHE_VERSION, revision, entries };
  // Page-owned response and cache fields can reenter installation or open()
  // during parsing. Retired work must not commit or signal a fresh revision.
  if (captureIsCurrent && !captureIsCurrent()) return undefined;
  writeManifestCache(scope, nextCache);
  if (captureIsCurrent && !captureIsCurrent()) return undefined;
  // A ready listener can reenter replay synchronously. Charge only this
  // commit, using the live installation even if hooks changed during fetch.
  if (request?.capturedReplay) {
    const live = readCaptureInstallState(scope);
    if (live?.version === INSTALL_STATE_VERSION) {
      claimReplayAttempt(live, `captured:${identity.bvid}:${identity.cid}:${revision}`, capturedAt);
    }
  }
  notifyManifestReady(scope, { ...identity, revision });
  return revision;
}

function notifyManifestReady(
  scope: CaptureScope,
  identity: BilibiliManifestReadyDetail,
  privateEmission?: PrivateHistoryEmission,
): void {
  if (!privateEmission) interruptPrivateHistory(scope);
  if (typeof scope.dispatchEvent !== 'function' || typeof scope.CustomEvent !== 'function') {
    privateEmission?.owner.interrupt();
    return;
  }
  try {
    const detail: BilibiliManifestReadyDetail = Object.freeze({
      bvid: identity.bvid,
      cid: identity.cid,
      revision: identity.revision,
    });
    const EventConstructor = scope.CustomEvent;
    const event = new EventConstructor(BILIBILI_MANIFEST_READY_EVENT, { detail });
    const dispatch = scope.dispatchEvent;
    if (
      !privateEmission?.owner.dispatchOwnedNotification(
        privateEmission.token,
        'cached-ready',
        event,
        EventConstructor,
        dispatch,
      )
    )
      Reflect.apply(dispatch, scope, [event]);
    privateEmission?.owner.append(privateEmission.token, 'cached-ready');
  } catch {
    privateEmission?.owner.interrupt();
    // A page can replace DOM constructors or event methods; cache capture must remain passive.
  }
}

function notifyRouteChanged(
  scope: CaptureScope,
  privateEmission?: PrivateHistoryEmission,
): BilibiliRouteChangedDetail | undefined {
  if (!privateEmission) interruptPrivateHistory(scope);
  const current = currentRouteIdentity(scope);
  if (!current) return undefined;
  const detail: BilibiliRouteChangedDetail = Object.freeze({
    bvid: current.bvid,
    ...(current.cid ? { cid: current.cid } : {}),
  });
  if (typeof scope.dispatchEvent !== 'function' || typeof scope.CustomEvent !== 'function') {
    return detail;
  }
  try {
    const EventConstructor = scope.CustomEvent;
    const event = new EventConstructor(BILIBILI_ROUTE_CHANGED_EVENT, { detail });
    const dispatch = scope.dispatchEvent;
    if (
      !privateEmission?.owner.dispatchOwnedNotification(
        privateEmission.token,
        'route',
        event,
        EventConstructor,
        dispatch,
      )
    )
      Reflect.apply(dispatch, scope, [event]);
    privateEmission?.owner.append(privateEmission.token, 'route');
  } catch {
    privateEmission?.owner.interrupt();
    // Route observation must not alter History or popstate semantics.
  }
  return detail;
}

function bindPopstateListener(scope: CaptureScope, listener: EventListener): boolean {
  if (
    typeof scope.addEventListener !== 'function' ||
    typeof scope.removeEventListener !== 'function'
  ) {
    return false;
  }
  try {
    Reflect.apply(scope.removeEventListener, scope, ['popstate', listener]);
    Reflect.apply(scope.addEventListener, scope, ['popstate', listener]);
    return true;
  } catch {
    return false;
  }
}

function unbindPopstateListener(
  scope: CaptureScope,
  binding: RouteBridgeBinding | undefined,
): void {
  if (!binding?.popstateBound || typeof scope.removeEventListener !== 'function') return;
  try {
    Reflect.apply(scope.removeEventListener, scope, ['popstate', binding.popstateListener]);
  } catch {
    // A page can replace EventTarget methods; History wrapping remains passive.
  }
}

function afterBilibiliRouteTransition(
  scope: CaptureScope,
  privateEmission?: PrivateHistoryEmission,
): void {
  try {
    notifyRouteChanged(scope, privateEmission);
    replayCachedBilibiliManifestReady(scope, privateEmission);
  } catch {
    privateEmission?.owner.interrupt();
    // Observation of page-owned state must not change native navigation semantics.
  }
}

interface HistoryEntryStamp {
  url: string;
  key: string;
  id: string;
  index: number;
}

function sameHistoryEntry(left?: HistoryEntryStamp, right?: HistoryEntryStamp): boolean {
  return (
    !!left &&
    !!right &&
    left.url === right.url &&
    left.key === right.key &&
    left.id === right.id &&
    left.index === right.index
  );
}

/** Capture once in the optional static owner. Legacy recovery needs no Navigation API. */
function captureHistoryEntryReader(
  scope: CaptureScope,
): (() => HistoryEntryStamp | undefined) | undefined {
  try {
    const view = scope as unknown as Window & typeof globalThis;
    const { document, navigation, location } = view;
    if (!document || !navigation || document.defaultView !== view || view.top !== view) return;
    const apply = Reflect.apply;
    const descriptor = Object.getOwnPropertyDescriptor;
    const current = descriptor(view.Navigation.prototype, 'currentEntry')?.get;
    const prototype = view.NavigationHistoryEntry.prototype;
    const url = descriptor(prototype, 'url')?.get;
    const key = descriptor(prototype, 'key')?.get;
    const id = descriptor(prototype, 'id')?.get;
    const index = descriptor(prototype, 'index')?.get;
    const sameDocument = descriptor(prototype, 'sameDocument')?.get;
    if (!current || !url || !key || !id || !index || !sameDocument) return;
    return () => {
      try {
        if (
          view.document !== document ||
          document.defaultView !== view ||
          view.navigation !== navigation ||
          view.location !== location
        )
          return;
        const entry: unknown = apply(current, navigation, []);
        if (!entry || apply(sameDocument, entry, []) !== true) return;
        const entryUrl: unknown = apply(url, entry, []);
        const entryKey: unknown = apply(key, entry, []);
        const entryId: unknown = apply(id, entry, []);
        const entryIndex: unknown = apply(index, entry, []);
        if (
          typeof entryUrl !== 'string' ||
          !entryUrl ||
          entryUrl.length > 16_384 ||
          entryUrl !== document.URL ||
          entryUrl !== location.href ||
          typeof entryKey !== 'string' ||
          !entryKey ||
          entryKey.length > 128 ||
          typeof entryId !== 'string' ||
          !entryId ||
          entryId.length > 128 ||
          typeof entryIndex !== 'number' ||
          entryIndex < 0 ||
          !Number.isSafeInteger(entryIndex)
        )
          return;
        return { url: entryUrl, key: entryKey, id: entryId, index: entryIndex };
      } catch {
        return undefined;
      }
    };
  } catch {
    return undefined;
  }
}

function bindHistoryEntries(
  method: 'pushState' | 'replaceState',
  before: HistoryEntryStamp,
  after: HistoryEntryStamp,
) {
  if (
    before.url !== after.url ||
    (method === 'pushState'
      ? before.key === after.key || after.index !== before.index + 1
      : before.key !== after.key || after.index !== before.index)
  )
    return;
  return readBilibiliHistoryEdgeBinding({
    navigationType: method === 'pushState' ? 'push' : 'replace',
    fromId: before.id,
    toId: after.id,
  });
}

function installRouteBridge(
  scope: CaptureScope,
  previous?: RouteBridgeBinding,
  reuseHealthyBinding = true,
  privateOwner?: BilibiliPrivateHistoryBatchOwner,
): RouteBridgeBinding | undefined {
  const history = scope.history;
  if (
    !history ||
    typeof history.pushState !== 'function' ||
    typeof history.replaceState !== 'function'
  ) {
    previous?.retire?.();
    unbindPopstateListener(scope, previous);
    return undefined;
  }

  const healthyPrevious =
    previous?.history === history &&
    history.pushState === previous.pushState &&
    history.replaceState === previous.replaceState &&
    previous.historyCausality?.version === 1 &&
    previous.receiverBoundaryVersion === HISTORY_RECEIVER_BOUNDARY_VERSION;
  if (
    healthyPrevious &&
    reuseHealthyBinding &&
    (!privateOwner ||
      (getPrivate(privateHistoryWrappers, previous.pushState) === privateOwner &&
        getPrivate(privateHistoryWrappers, previous.replaceState) === privateOwner))
  ) {
    const popstateBound = bindPopstateListener(scope, previous.popstateListener);
    return { ...previous, popstateBound };
  }

  const sourcePushState =
    previous?.history === history && history.pushState === previous.pushState
      ? previous.sourcePushState
      : history.pushState;
  const sourceReplaceState =
    previous?.history === history && history.replaceState === previous.replaceState
      ? previous.sourceReplaceState
      : history.replaceState;
  let active = true;
  const historyCausality = createBilibiliHistoryCausality();
  const readHistoryEntry = privateOwner ? captureHistoryEntryReader(scope) : undefined;
  let delegateDepth = 0,
    delegateReentry = false;
  let observationDepth = 0,
    observationReentry = false;
  const observedHref = (): string | undefined => {
    try {
      const value = scope.location.href;
      return typeof value === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  };
  const hasRetainedHistory = (): boolean => {
    try {
      return scope.history === history;
    } catch {
      return false;
    }
  };
  const readOwnedHistoryEntry = (): HistoryEntryStamp | undefined => {
    try {
      if (
        readHistoryEntry &&
        active &&
        hasRetainedHistory() &&
        history.pushState === pushState &&
        history.replaceState === replaceState
      )
        return readHistoryEntry();
    } catch {
      return undefined;
    }
  };
  const notifyCause = (phase: 'begin' | 'end', cause: BilibiliHistoryCause): void => {
    try {
      if (typeof scope.dispatchEvent === 'function' && typeof scope.CustomEvent === 'function')
        Reflect.apply(scope.dispatchEvent, scope, [
          new scope.CustomEvent(BILIBILI_HISTORY_CAUSE_EVENT, {
            detail: Object.freeze({ phase, cause }),
          }),
        ]);
    } catch {
      /* Observation must not alter native History semantics. */
    }
  };
  const routeChanged = (
    method?: 'pushState' | 'replaceState',
    beforeHref?: string,
    allowPrivate = false,
    beforeEntry?: HistoryEntryStamp,
    beforeMainInputs?: ReturnType<BilibiliPrivateHistoryBatchOwner['captureBeforeMainInputs']>,
  ): void => {
    if (!active) return;
    const afterHref = observedHref();
    const afterEntry =
      method && allowPrivate && beforeEntry && beforeEntry.url === beforeHref
        ? readOwnedHistoryEntry()
        : undefined;
    const edgeBinding =
      method && beforeEntry && afterEntry && afterEntry.url === afterHref
        ? bindHistoryEntries(method, beforeEntry, afterEntry)
        : undefined;
    const cause =
      method && beforeHref !== undefined && afterHref !== undefined
        ? historyCausality.begin(method, beforeHref, afterHref)
        : undefined;
    const token =
      cause && allowPrivate && privateHistoryEnabled && !privateHistoryBroken
        ? privateOwner?.begin(
            cause.method,
            cause.beforeHref,
            cause.afterHref,
            edgeBinding,
            beforeMainInputs,
          )
        : undefined;
    const privateEmission = token && privateOwner ? { owner: privateOwner, token } : undefined;
    if (cause) notifyCause('begin', cause);
    try {
      afterBilibiliRouteTransition(scope, privateEmission);
    } finally {
      if (cause) {
        if (!hasRetainedHistory()) historyCausality.invalidate();
        historyCausality.finish(cause);
        notifyCause('end', cause);
        if (!hasRetainedHistory()) historyCausality.invalidate();
        if (privateEmission && (!privateHistoryEnabled || privateHistoryBroken))
          privateEmission.owner.retire();
        else if (privateEmission)
          privateOwner?.complete(privateEmission.token, () => {
            const observed = historyCausality.read();
            const currentEntry = edgeBinding ? readOwnedHistoryEntry() : undefined;
            return (
              privateHistoryEnabled &&
              !privateHistoryBroken &&
              active &&
              observationDepth === 1 &&
              !observationReentry &&
              getPrivate(privateHistoryOwners, scope) === privateOwner &&
              hasRetainedHistory() &&
              history.pushState === pushState &&
              history.replaceState === replaceState &&
              observedHref() === cause.afterHref &&
              hasRetainedHistory() &&
              observed.complete &&
              observed.cause?.owner === cause.owner &&
              observed.cause.sequence === cause.sequence &&
              observed.cause.eventId === cause.eventId &&
              (!edgeBinding || sameHistoryEntry(currentEntry, afterEntry))
            );
          });
      }
    }
  };
  const transition = (
    method: 'pushState' | 'replaceState',
    target: History['pushState'],
    thisArgument: unknown,
    argumentsList: unknown[],
  ): unknown => {
    if (observationDepth === 0) observationReentry = false;
    else {
      observationReentry = true;
      privateOwner?.interrupt();
    }
    observationDepth++;
    try {
      const beforeHref = observedHref();
      const ownReceiver = thisArgument === history && hasRetainedHistory();
      const beforeEntry =
        ownReceiver && observationDepth === 1 && privateHistoryEnabled && !privateHistoryBroken
          ? readOwnedHistoryEntry()
          : undefined;
      const beforeMainInputs =
        beforeEntry && beforeEntry.url === beforeHref && !observationReentry
          ? privateOwner?.captureBeforeMainInputs(beforeEntry.url, argumentsList[2])
          : undefined;
      const currentBeforeMainInputs =
        beforeMainInputs &&
        sameHistoryEntry(readOwnedHistoryEntry(), beforeEntry) &&
        !observationReentry
          ? beforeMainInputs
          : undefined;
      // Borrowed delegates retain their exact native behavior and legacy
      // notifications, but cannot attest a transition in this installation.
      // Retire any open/old cause even if that foreign delegate then throws.
      if (!ownReceiver) {
        historyCausality.invalidate();
        interruptPrivateHistory(scope);
      }
      if (delegateDepth === 0) delegateReentry = false;
      else delegateReentry = true;
      delegateDepth++;
      let result: unknown;
      try {
        result = Reflect.apply(target, thisArgument, argumentsList);
      } finally {
        delegateDepth--;
      }
      try {
        if (!ownReceiver || !hasRetainedHistory()) {
          historyCausality.invalidate();
          routeChanged();
        } else if (delegateReentry) {
          // Reentry can happen inside the delegate, before observation begins.
          // Preserve both legacy notifications but never attest that nesting.
          historyCausality.retire();
          routeChanged();
        } else
          routeChanged(
            method,
            beforeHref,
            observationDepth === 1 && !observationReentry,
            beforeEntry,
            currentBeforeMainInputs,
          );
      } catch {
        /* A completed delegate must not fail because observation did. */
      }
      return result;
    } finally {
      observationDepth--;
    }
  };
  const pushState = new Proxy(sourcePushState, {
    apply: (target, thisArgument, argumentsList) =>
      transition('pushState', target, thisArgument, argumentsList),
  });
  const replaceState = new Proxy(sourceReplaceState, {
    apply: (target, thisArgument, argumentsList) =>
      transition('replaceState', target, thisArgument, argumentsList),
  });
  const popstateListener: EventListener = () => {
    interruptPrivateHistory(scope);
    // A popstate is not proof that our native push/replace delegate ran.
    historyCausality.invalidate();
    routeChanged();
  };
  unbindPopstateListener(scope, previous);

  const currentPushState = history.pushState;
  const currentReplaceState = history.replaceState;
  try {
    history.pushState = pushState;
    history.replaceState = replaceState;
    if (history.pushState !== pushState || history.replaceState !== replaceState) {
      throw new Error('History methods are not writable');
    }
  } catch {
    active = false;
    historyCausality.retire();
    previous?.retire?.();
    try {
      if (history.pushState === pushState) history.pushState = currentPushState;
      if (history.replaceState === replaceState) history.replaceState = currentReplaceState;
    } catch {
      // Best effort rollback only; the wrappers preserve native semantics.
    }
    return undefined;
  }

  previous?.retire?.();
  const popstateBound = bindPopstateListener(scope, popstateListener);
  if (privateOwner) {
    setPrivate(privateHistoryWrappers, pushState, privateOwner);
    setPrivate(privateHistoryWrappers, replaceState, privateOwner);
  }
  return {
    history,
    sourcePushState,
    sourceReplaceState,
    pushState,
    replaceState,
    popstateListener,
    popstateBound,
    receiverBoundaryVersion: HISTORY_RECEIVER_BOUNDARY_VERSION,
    // Page-visible install metadata is read-only observation, not a way to
    // manufacture a transition by calling the private begin/finish controls.
    historyCausality: Object.freeze({
      version: historyCausality.version,
      read: historyCausality.read,
    }),
    retire: () => {
      active = false;
      historyCausality.retire();
      privateOwner?.retire();
    },
  };
}

function cachedManifestForCurrentRoute(
  scope: CaptureScope,
  now = Date.now(),
): CapturedBilibiliManifest | undefined {
  const current = currentRouteIdentity(scope);
  const cache = readManifestCache(scope);
  if (!current || cache?.version !== CACHE_VERSION || !Array.isArray(cache.entries)) {
    return undefined;
  }
  const entries = boundedManifestEntries(cache.entries, now).filter(
    (entry) => normalizeBilibiliBvid(entry.bvid) === current.bvid,
  );
  if (entries.length === 0) return undefined;
  const entry = current.cid
    ? entries.find((candidate) => normalizeBilibiliNumericId(candidate.cid) === current.cid)
    : new Set(entries.map((candidate) => normalizeBilibiliNumericId(candidate.cid))).size === 1
      ? entries[0]
      : undefined;
  return entry && normalizeCaptureRevision(entry.revision) ? entry : undefined;
}

/**
 * Re-emit an identity-only notification for a manifest captured before its SPA
 * route became current. No URLs or response data cross into the isolated world.
 */
export function replayCachedBilibiliManifestReadyForCurrentRoute(
  providedScope?: CaptureScope,
): boolean {
  const scope = providedScope ?? (window as unknown as CaptureScope);
  interruptPrivateHistory(scope);
  return replayCachedBilibiliManifestReady(scope);
}

function replayCachedBilibiliManifestReady(
  scope: CaptureScope,
  privateEmission?: PrivateHistoryEmission,
): boolean {
  const entry = cachedManifestForCurrentRoute(scope);
  if (!entry) return false;
  notifyManifestReady(
    scope,
    {
      bvid: entry.bvid,
      cid: entry.cid,
      revision: entry.revision,
    },
    privateEmission,
  );
  return true;
}

/** Consume only an owned replay response or the passive observer's cloned branch. */
async function captureResponse(
  scope: CaptureScope,
  identity: BilibiliManifestRequestIdentity,
  response: Response,
  request?: ManifestCaptureRequest,
  captureIsCurrent?: () => boolean,
  reservedLease?: () => void,
): Promise<number | undefined> {
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let releaseLease = reservedLease;
  let ended = false;
  const parts: string[] = [];
  const block: string[] = [];
  try {
    body = response.body;
    interruptPrivateHistory(scope);
    if (captureIsCurrent && !captureIsCurrent()) return undefined;
    const contentLength = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(contentLength) && contentLength > MAX_CAPTURE_BODY_CHARS) return undefined;
    if (!body || typeof body.getReader !== 'function') return undefined;
    releaseLease ??= acquireCaptureLease();
    if (!releaseLease) return undefined; // finally cancels the owned replay once.
    reader = body.getReader();
    const deadline = Date.now() + CAPTURE_READ_DEADLINE_MS;
    const decoder = new TextDecoder();
    let chars = 0;
    let blockChars = 0;
    const append = (text: string): void => {
      chars += text.length;
      if (chars > MAX_CAPTURE_BODY_CHARS) throw new Error('Manifest body exceeds capture limit');
      if (text) {
        block.push(text);
        blockChars += text.length;
        // A source can deliver one byte per read. Compact those fragments so
        // retained array entries/ropes do not grow with the number of reads.
        if (blockChars >= 64 * 1024) {
          parts.push(block.join(''));
          block.length = 0;
          blockChars = 0;
        }
      }
    };
    for (;;) {
      const { done, value } = await readCaptureChunk(reader, deadline);
      if (captureIsCurrent && !captureIsCurrent()) return undefined;
      if (done) {
        ended = true;
        break;
      }
      // Response bodies may originate in another realm. Limit each decode too:
      // a page adapter can supply a single chunk larger than the whole allowance.
      if (
        !ArrayBuffer.isView(value) ||
        Object.prototype.toString.call(value) !== '[object Uint8Array]'
      )
        return undefined;
      for (let offset = 0; offset < value.byteLength; offset += 64 * 1024)
        append(decoder.decode(value.subarray(offset, offset + 64 * 1024), { stream: true }));
    }
    append(decoder.decode());
    if (chars === 0) return undefined;
    if (block.length) parts.push(block.join(''));
    const text = parts.join('');
    if (captureIsCurrent && !captureIsCurrent()) return undefined;
    return cacheManifest(scope, identity, JSON.parse(text) as unknown, request, captureIsCurrent);
  } catch {
    // Network bodies, clones, and JSON parsing are page-owned and optional.
    return undefined;
  } finally {
    parts.length = 0;
    block.length = 0;
    if (reader) {
      if (!ended) {
        try {
          // Canceling one tee branch may wait for the page's branch indefinitely.
          // Do not retain our reader/continuation while waiting for that promise.
          void Promise.resolve(reader.cancel()).catch(() => undefined);
        } catch {
          /* A page adapter may throw synchronously. */
        }
      }
      try {
        reader.releaseLock();
      } catch {
        /* Best effort for page-owned adapters. */
      }
    } else if (body) {
      try {
        if (!body.locked) void Promise.resolve(body.cancel()).catch(() => undefined);
      } catch {
        /* Only the passed owned branch may be canceled. */
      }
    }
    releaseLease?.();
  }
}

function readCaptureInstallState(scope: CaptureScope): CaptureInstallState | undefined {
  const marked = safeGet(scope, INSTALL_STATE_KEY);
  if (marked == null || typeof marked !== 'object') return undefined;
  const version = safeGet(marked, 'version');
  return version === LEGACY_INSTALL_STATE_VERSION ||
    version === 3 ||
    version === INSTALL_STATE_VERSION
    ? (marked as CaptureInstallState)
    : undefined;
}

function readManifestCache(scope: CaptureScope): BilibiliManifestCache | undefined {
  const boundary = manifestCacheWriteBoundaries.get(scope as object);
  return boundary ? boundary.value : scope[BILIBILI_MANIFEST_CACHE_KEY];
}

function writeManifestCache(scope: CaptureScope, value: BilibiliManifestCache): void {
  const boundary = manifestCacheWriteBoundaries.get(scope as object);
  if (boundary) {
    boundary.value = value;
    return;
  }
  try {
    Object.defineProperty(scope, BILIBILI_MANIFEST_CACHE_KEY, {
      configurable: true,
      enumerable: false,
      writable: true,
      value,
    });
  } catch {
    scope[BILIBILI_MANIFEST_CACHE_KEY] = value;
  }
}

function installLegacyManifestCacheBoundary(
  scope: CaptureScope,
  previous: CaptureInstallState | undefined,
): void {
  if (!previous || previous.version === INSTALL_STATE_VERSION) return;
  if (manifestCacheWriteBoundaries.has(scope as object)) return;
  const descriptor = Object.getOwnPropertyDescriptor(scope, BILIBILI_MANIFEST_CACHE_KEY);
  if (descriptor?.configurable === false) return;
  const boundary: ManifestCacheWriteBoundary = {
    value: scope[BILIBILI_MANIFEST_CACHE_KEY],
  };
  try {
    Object.defineProperty(scope, BILIBILI_MANIFEST_CACHE_KEY, {
      configurable: false,
      enumerable: false,
      get: () => boundary.value,
      // Legacy v3 writes are intentionally ignored. v4 writes through the
      // WeakMap-backed helper above, so existing cache readers still observe
      // the latest trusted value.
      set: () => undefined,
    });
    manifestCacheWriteBoundaries.set(scope as object, boundary);
  } catch {
    // If the page made the property non-configurable or otherwise exotic,
    // retain normal behavior and leave the upgrade explicitly unprotected.
  }
}

function claimReplayAttempt(
  state: CaptureInstallState,
  key: string,
  now: number,
): boolean {
  // The shared bounded history contains both kinds of attempt. A short-lived
  // resource probe must not expire another route's captured revision.
  const retained = (state.replayAttempts ?? []).filter(
    (attempt) =>
      attempt != null &&
      typeof attempt.key === 'string' &&
      Number.isFinite(attempt.attemptedAt) &&
      now - attempt.attemptedAt <= (attempt.key.startsWith('resource:')
        ? RECENT_RESOURCE_WINDOW_MS : CAPTURED_MANIFEST_TTL_MS),
  );
  if (retained.some((attempt) => attempt.key === key)) {
    state.replayAttempts = retained;
    return false;
  }
  state.replayAttempts = [{ key, attemptedAt: now }, ...retained].slice(0, 64);
  return true;
}

async function fetchAndCaptureManifest(
  scope: CaptureScope,
  state: CaptureInstallState,
  identity: BilibiliManifestRequestIdentity,
  requestUrl: string,
  credentials: RequestCredentials,
  origin: 'captured' | 'resource',
): Promise<boolean> {
  interruptPrivateHistory(scope);
  const validatedUrl = validatedRequestUrl(scope, requestUrl, identity);
  if (!validatedUrl) return false;
  const fetchSource = state.fetch?.source ?? scope.fetch;
  if (typeof fetchSource !== 'function') return false;
  try {
    const response = (await Reflect.apply(fetchSource, scope, [validatedUrl, { credentials }])) as
      Response | undefined;
    if (!response) return false;
    return (
      (await captureResponse(scope, identity, response, {
        url: validatedUrl,
        credentials,
        capturedReplay: origin === 'captured',
      })) != null
    );
  } catch {
    return false;
  }
}

/**
 * Refresh a previously captured current-route manifest at most once for each
 * BVID/CID/capture revision. The validated request URL never leaves MAIN world.
 */
export async function replayCapturedBilibiliManifestRequestForCurrentRoute(
  providedScope?: CaptureScope,
): Promise<boolean> {
  const scope = providedScope ?? (window as unknown as CaptureScope);
  interruptPrivateHistory(scope);
  const current = currentRouteIdentity(scope);
  const entry = cachedManifestForCurrentRoute(scope);
  if (!current?.cid || !entry?.requestUrl || current.cid !== entry.cid) return false;
  const state = readCaptureInstallState(scope);
  if (!state || state.version !== INSTALL_STATE_VERSION) return false;
  const key = `captured:${entry.bvid}:${entry.cid}:${entry.revision}`;
  if (!claimReplayAttempt(state, key, Date.now())) return false;
  return fetchAndCaptureManifest(
    scope,
    state,
    { bvid: entry.bvid, cid: entry.cid },
    entry.requestUrl,
    entry.requestCredentials ?? 'same-origin',
    'captured',
  );
}

async function recoverRecentCurrentRouteManifest(
  scope: CaptureScope,
  state: CaptureInstallState,
): Promise<boolean> {
  interruptPrivateHistory(scope);
  const current = currentRouteIdentity(scope);
  if (!current?.cid || cachedManifestForCurrentRoute(scope)) return false;
  const performance = scope.performance;
  if (!performance || typeof performance.getEntriesByType !== 'function') return false;

  let entries: PerformanceEntry[];
  let performanceNow: number;
  try {
    entries = performance.getEntriesByType('resource');
    performanceNow = typeof performance.now === 'function' ? performance.now() : Number.NaN;
  } catch {
    return false;
  }
  if (!Array.isArray(entries) || !Number.isFinite(performanceNow)) return false;

  const requests = entries
    .slice(-64)
    .reverse()
    .flatMap((entry) => {
      const name = typeof safeGet(entry, 'name') === 'string' ? String(safeGet(entry, 'name')) : '';
      const end = Number(safeGet(entry, 'responseEnd') ?? safeGet(entry, 'startTime'));
      if (!name || !Number.isFinite(end) || performanceNow - end > RECENT_RESOURCE_WINDOW_MS) {
        return [];
      }
      const identity = requestIdentity(scope, name);
      if (!identity || identity.bvid !== current.bvid || identity.cid !== current.cid) return [];
      const requestUrl = validatedRequestUrl(scope, name, identity);
      return requestUrl ? [{ identity, requestUrl }] : [];
    })
    .slice(0, RECENT_RESOURCE_REPLAY_LIMIT);

  for (const request of requests) {
    const key = `resource:${request.identity.bvid}:${request.identity.cid}:${request.requestUrl}`;
    if (!claimReplayAttempt(state, key, Date.now())) continue;
    // Resource Timing cannot expose the original credentials mode. Bilibili's
    // authenticated playurl API is same-site but cross-origin, so `include` is
    // the only bounded recovery mode that preserves the page's signed-in view.
    if (
      await fetchAndCaptureManifest(scope, state, request.identity, request.requestUrl, 'include', 'resource')
    ) {
      return true;
    }
  }
  return false;
}

function requestUrlFromFetch(input: unknown, baseUrl: string): string | undefined {
  try {
    let rawUrl: string | undefined;
    if (typeof input === 'string') rawUrl = input;
    if (typeof URL !== 'undefined' && input instanceof URL) rawUrl = input.href;
    const reflectedUrl = safeGet(input, 'url');
    if (typeof reflectedUrl === 'string') rawUrl = reflectedUrl;
    if (!rawUrl) return undefined;
    return new URL(rawUrl, baseUrl).href;
  } catch {
    return undefined;
  }
}

function requestMethodFromFetch(input: unknown, init: unknown): string {
  const initMethod = safeGet(init, 'method');
  if (typeof initMethod === 'string' && initMethod.trim()) return initMethod.trim().toUpperCase();
  const inputMethod = safeGet(input, 'method');
  if (typeof inputMethod === 'string' && inputMethod.trim())
    return inputMethod.trim().toUpperCase();
  return 'GET';
}

/** Optional admission signal only. Never joins a page's promise or reads a request body. */
function createRequestStartObservation(scope: CaptureScope) {
  let observation: { nonce: string; startedAt: number; count: number } | undefined;
  const time = () => {
    try {
      const now = scope.performance?.now();
      if (typeof now === 'number' && Number.isFinite(now) && now >= 0) return now;
    } catch { /* Optional signal. */ }
  };
  const current = () => {
    if (!observation) return undefined;
    const now = time();
    if (now === undefined || now < observation.startedAt || now - observation.startedAt >= 2_000)
      observation = undefined;
    return observation;
  };
  return {
    note() {
      const entry = current();
      if (!entry) return;
      if (entry.count >= Number.MAX_SAFE_INTEGER) observation = undefined;
      else entry.count++;
    },
    read(nonce: string, begin: boolean) {
      if (typeof nonce !== 'string' || !/^[0-9a-f-]{36}$/u.test(nonce)) return;
      if (begin) {
        const now = time();
        observation = now === undefined ? undefined : { nonce, startedAt: now, count: 0 };
        return observation?.count;
      }
      const entry = current();
      if (entry?.nonce !== nonce) return;
      observation = undefined;
      return entry.count;
    },
    retire() { observation = undefined; },
  };
}

function installFetchCapture(
  scope: CaptureScope,
  previous?: FetchCaptureBinding,
  reuseHealthyBinding = true,
): FetchCaptureBinding | undefined {
  const current = scope.fetch;
  if (typeof current !== 'function') {
    previous?.retire?.();
    return undefined;
  }
  if (previous && current === previous.wrapped && reuseHealthyBinding) return previous;
  const source = previous && current === previous.wrapped ? previous.source : current;
  let active = true;
  const activity = createRequestStartObservation(scope);
  const wrapped = new Proxy(source, {
    apply(target, thisArgument, argumentsList) {
      interruptPrivateHistory(scope);
      const result = Reflect.apply(target, thisArgument, argumentsList) as ReturnType<typeof fetch>;
      if (!active) return result;
      activity.note();
      try {
        const requestUrl = requestUrlFromFetch(argumentsList[0], scope.location.href);
        const identity =
          requestUrl && requestMethodFromFetch(argumentsList[0], argumentsList[1]) === 'GET'
            ? requestIdentity(scope, requestUrl)
            : undefined;
        if (identity && requestUrl) {
          const capturedRequestUrl = requestUrl;
          const credentials = requestCredentialsFromFetch(argumentsList[0], argumentsList[1]);
          void Promise.resolve(result)
            .then((response) => {
              if (!active) return;
              const contentLength = Number(response.headers?.get?.('content-length'));
              if (Number.isFinite(contentLength) && contentLength > MAX_CAPTURE_BODY_CHARS) return;
              // Reserve before teeing the page stream. Refusing an optional
              // observation must not create a branch that also needs cleanup.
              const release = acquireCaptureLease();
              if (!release) return;
              let transferred = false;
              try {
                const clone = response.clone();
                if (clone === response || (clone.body != null && clone.body === response.body))
                  return;
                const work = captureResponse(
                  scope,
                  identity,
                  clone,
                  { url: capturedRequestUrl, credentials, capturedReplay: false },
                  () => active,
                  release,
                );
                transferred = true;
                return work;
              } finally {
                if (!transferred) release();
              }
            })
            .catch(() => undefined);
        }
      } catch {
        // Native fetch has already started; return its exact original promise.
      }
      return result;
    },
  });
  try {
    scope.fetch = wrapped;
    if (scope.fetch !== wrapped) {
      active = false;
      previous?.retire?.();
      return undefined;
    }
    previous?.retire?.();
    return {
      source,
      wrapped,
      readRequestStarts: (nonce, begin) => active ? activity.read(nonce, begin) : undefined,
      retire: () => {
        active = false;
        activity.retire();
      },
    };
  } catch {
    active = false;
    previous?.retire?.();
    return undefined;
  }
}

function installXhrCapture(
  scope: CaptureScope,
  previous?: XhrCaptureBinding,
  reuseHealthyBinding = true,
): XhrCaptureBinding | undefined {
  const Xhr = scope.XMLHttpRequest;
  const prototype = Xhr?.prototype;
  if (!prototype || typeof prototype.open !== 'function' || typeof prototype.send !== 'function') {
    previous?.retire?.();
    return undefined;
  }
  if (previous && previous.prototype === prototype) {
    if (
      reuseHealthyBinding &&
      prototype.open === previous.open &&
      prototype.send === previous.send
    ) {
      return previous;
    }
  }
  // Beyond the healthy reuse branch the old installation is no longer the
  // observer, even if installing the replacement fails or reenters through
  // a setter. Its saved proxies continue to delegate native operations.
  previous?.retire?.();
  const requests = new WeakMap<object, XhrRequestMetadata>();
  const pending = new WeakMap<object, { dispose: () => void }>();
  let active = true;
  const activity = createRequestStartObservation(scope);
  const sourceOpen =
    previous?.prototype === prototype && prototype.open === previous.open
      ? previous.sourceOpen
      : prototype.open;
  const sourceSend =
    previous?.prototype === prototype && prototype.send === previous.send
      ? previous.sourceSend
      : prototype.send;
  const open = new Proxy(sourceOpen, {
    apply(target, thisArgument, argumentsList) {
      interruptPrivateHistory(scope);
      const result = Reflect.apply(target, thisArgument, argumentsList);
      if (!active) return result;
      try {
        if (
          thisArgument == null ||
          (typeof thisArgument !== 'object' && typeof thisArgument !== 'function')
        )
          return result;
        // Native open succeeded. Retire any observer from the prior use even if
        // the page's implementation omitted abort/loadend notifications.
        pending.get(thisArgument)?.dispose();
        requests.delete(thisArgument);
        const method = typeof argumentsList[0] === 'string' ? argumentsList[0].toUpperCase() : '';
        const rawUrl = argumentsList[1];
        let url: string | undefined;
        try {
          url = new URL(String(rawUrl), scope.location.href).href;
        } catch {
          // Invalid XHR URLs are handled by the native method.
        }
        if (
          thisArgument != null &&
          (typeof thisArgument === 'object' || typeof thisArgument === 'function')
        ) {
          const identity = method === 'GET' && url ? requestIdentity(scope, url) : undefined;
          if (identity) {
            requests.set(thisArgument as object, { identity, requestUrl: url! });
          } else {
            requests.delete(thisArgument as object);
          }
        }
      } catch {
        // Metadata inspection is passive; native open's result takes precedence.
      }
      return result;
    },
  });
  const send = new Proxy(sourceSend, {
    apply(target, thisArgument, argumentsList) {
      interruptPrivateHistory(scope);
      if (!active) return Reflect.apply(target, thisArgument, argumentsList);
      let cleanup: (() => void) | undefined;
      try {
        const metadata =
          thisArgument != null &&
          (typeof thisArgument === 'object' || typeof thisArgument === 'function')
            ? requests.get(thisArgument as object)
            : undefined;
        const add = safeGet(thisArgument, 'addEventListener');
        const remove = safeGet(thisArgument, 'removeEventListener');
        // A duplicate send must not replace the observer of the request that is
        // already running. Native send still gets to throw its own exact error.
        if (
          metadata &&
          !pending.has(thisArgument) &&
          typeof add === 'function' &&
          typeof remove === 'function'
        ) {
          let listening = true;
          const attempt = {
            dispose: () => {
              if (!listening) return;
              listening = false;
              if (pending.get(thisArgument) === attempt) pending.delete(thisArgument);
              for (const [type, listener] of [
                ['load', onLoad],
                ['loadend', onEnd],
              ] as const) {
                try {
                  Reflect.apply(remove, thisArgument, [type, listener]);
                } catch {
                  // A page can block removal; the generation guard stays inactive.
                }
              }
            },
          };
          const onLoad = (): void => {
            interruptPrivateHistory(scope);
            const current =
              active &&
              listening &&
              pending.get(thisArgument) === attempt &&
              requests.get(thisArgument) === metadata;
            attempt.dispose();
            if (!current) return;
            const stillCurrent = () => active && requests.get(thisArgument) === metadata;
            try {
              const status = Number(Reflect.get(thisArgument, 'status'));
              if (status < 200 || status >= 300) return;
              const responseType = String(Reflect.get(thisArgument, 'responseType') ?? '');
              const response = Reflect.get(thisArgument, 'response');
              const credentials: RequestCredentials = Reflect.get(thisArgument, 'withCredentials')
                ? 'include'
                : 'same-origin';
              const request = {
                url: metadata.requestUrl,
                credentials,
                capturedReplay: false,
              };
              if (responseType === 'json' && response != null) {
                cacheManifest(scope, metadata.identity, response, request, stillCurrent);
                return;
              }
              const text = String(Reflect.get(thisArgument, 'responseText') ?? '');
              if (!text || text.length > MAX_CAPTURE_BODY_CHARS) return;
              cacheManifest(scope, metadata.identity, JSON.parse(text) as unknown, request, stillCurrent);
            } catch {
              // Access to an XHR response can fail for unsupported response types.
            }
          };
          const onEnd = (): void => {
            interruptPrivateHistory(scope);
            attempt.dispose();
          };
          cleanup = attempt.dispose;
          pending.set(thisArgument, attempt);
          Reflect.apply(add, thisArgument, ['load', onLoad, { once: true }]);
          Reflect.apply(add, thisArgument, ['loadend', onEnd, { once: true }]);
        }
      } catch {
        cleanup?.();
        cleanup = undefined;
      }
      try {
        const result = Reflect.apply(target, thisArgument, argumentsList);
        if (active) activity.note();
        return result;
      } catch (error) {
        cleanup?.();
        throw error;
      }
    },
  });
  const currentOpen = prototype.open;
  const currentSend = prototype.send;
  try {
    prototype.open = open;
    prototype.send = send;
    if (prototype.open !== open || prototype.send !== send)
      throw new Error('XHR methods are not writable');
    return {
      prototype,
      sourceOpen,
      sourceSend,
      open,
      send,
      readRequestStarts: (nonce, begin) => active ? activity.read(nonce, begin) : undefined,
      retire: () => {
        active = false;
        activity.retire();
      },
    };
  } catch {
    active = false;
    try {
      if (prototype.open === open) prototype.open = currentOpen;
      if (prototype.send === send) prototype.send = currentSend;
    } catch {
      // Any wrapper that could not be restored is inert and only calls native code.
    }
    return undefined;
  }
}

export interface BilibiliManifestCaptureInstallResult extends BilibiliManifestHookStatusDetail {
  alreadyInstalled: boolean;
}

/** Install passive, non-consuming playurl response capture in the page's MAIN world. */
export function installBilibiliManifestCaptureMainWorld(
  providedScope?: CaptureScope,
  options?: BilibiliManifestCaptureInstallOptions,
): BilibiliManifestCaptureInstallResult {
  const scope = providedScope ?? (window as unknown as CaptureScope);
  const privateOwner = preparePrivateHistoryOwner(scope, options);
  let privateCommitted = false;
  try {
    const previous = readCaptureInstallState(scope);
    installLegacyManifestCacheBoundary(scope, previous);
    const reuseHealthyBinding = previous?.version === INSTALL_STATE_VERSION;
    const fetchBinding = installFetchCapture(scope, previous?.fetch, reuseHealthyBinding);
    const xhrBinding = installXhrCapture(scope, previous?.xhr, reuseHealthyBinding);
    const routeBridge = installRouteBridge(
      scope,
      previous?.routeBridge,
      reuseHealthyBinding,
      privateOwner,
    );
    const checkRevision =
      reuseHealthyBinding &&
      typeof previous.checkRevision === 'number' &&
      Number.isSafeInteger(previous.checkRevision) &&
      previous.checkRevision > 0 &&
      previous.checkRevision < Number.MAX_SAFE_INTEGER
        ? previous.checkRevision + 1
        : 1;
    const state: CaptureInstallState = {
      version: INSTALL_STATE_VERSION,
      ...(fetchBinding ? { fetch: fetchBinding } : {}),
      ...(xhrBinding ? { xhr: xhrBinding } : {}),
      ...(routeBridge ? { routeBridge } : {}),
      checkRevision,
      ...(previous?.replayAttempts ? { replayAttempts: previous.replayAttempts } : {}),
      ...(previous?.lastReplayKey ? { lastReplayKey: previous.lastReplayKey } : {}),
      ...(previous?.lastReplayAt == null ? {} : { lastReplayAt: previous.lastReplayAt }),
    };
    try {
      Object.defineProperty(scope, INSTALL_STATE_KEY, {
        configurable: true,
        enumerable: false,
        writable: true,
        value: state,
      });
    } catch {
      Reflect.set(scope, INSTALL_STATE_KEY, state);
    }
    migrateLegacyCacheRevisions(scope);
    const cache = readManifestCache(scope);
    const captureRevision = Math.max(
      normalizeCaptureRevision(safeGet(cache, 'revision')) ?? 0,
      ...(Array.isArray(cache?.entries)
        ? cache.entries.map((entry) => normalizeCaptureRevision(safeGet(entry, 'revision')) ?? 0)
        : [0]),
    );
    const result: BilibiliManifestCaptureInstallResult = Object.freeze({
      version: BILIBILI_MANIFEST_HOOK_VERSION,
      checkRevision,
      captureRevision,
      fetch: fetchBinding != null,
      xhr: xhrBinding != null,
      routeBridgeBound: routeBridge?.popstateBound === true,
      alreadyInstalled: previous != null,
    });
    const replayEntry = cachedManifestForCurrentRoute(scope);
    const replayKey = replayEntry
      ? `${replayEntry.bvid}:${replayEntry.cid}:${replayEntry.revision}`
      : undefined;
    const now = Date.now();
    if (
      replayKey &&
      (state.lastReplayKey !== replayKey ||
        state.lastReplayAt == null ||
        now - state.lastReplayAt >= MANIFEST_REPLAY_DEBOUNCE_MS) &&
      replayCachedBilibiliManifestReadyForCurrentRoute(scope)
    ) {
      state.lastReplayKey = replayKey;
      state.lastReplayAt = now;
    }
    void recoverRecentCurrentRouteManifest(scope, state);
    if (privateOwner) {
      try {
        privateCommitted =
          privateHistoryEnabled &&
          !privateHistoryBroken &&
          getPrivate(privateHistoryOwners, scope) === privateOwner &&
          routeBridge?.popstateBound === true &&
          scope.history === routeBridge.history &&
          routeBridge.history.pushState === routeBridge.pushState &&
          routeBridge.history.replaceState === routeBridge.replaceState &&
          getPrivate(privateHistoryWrappers, routeBridge.pushState) === privateOwner &&
          getPrivate(privateHistoryWrappers, routeBridge.replaceState) === privateOwner &&
          getPrivate(privateHistoryOwners, scope) === privateOwner &&
          privateOwner.isLive();
        if (privateCommitted && routeBridge)
          setPrivate(privateHistoryOwnerHistories, privateOwner, routeBridge.history);
      } catch {
        // Additional private checks cannot change the ordinary install result.
      }
    }
    return result;
  } finally {
    if (privateOwner) {
      if (privateCommitted && privateHistoryEnabled && !privateHistoryBroken) privateOwner.commit();
      else {
        privateOwner.retire();
        if (getPrivate(privateHistoryOwners, scope) === privateOwner)
          deletePrivate(privateHistoryOwners, scope);
      }
    }
  }
}
