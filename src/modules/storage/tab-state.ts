import {
  budgetedSessionStorage,
  compactManifestHistory,
  estimateSessionBytes,
  SESSION_QUOTA_MESSAGE,
  SESSION_WRITE_BUSY_MESSAGE,
  DEFAULT_SESSION_BUDGET_OPTIONS,
  SessionPreparedUpdateEnvelopeError,
} from './session-budget';
import { MAX_ASSETS_PER_TAB, TAB_STATE_PREFIX } from '../../shared/constants';
import type { AgentMainCertificateObservation } from '../../shared/agent-main-certificate';
import type {
  AgentSnapshot,
  MediaAsset,
  MediaElementInfo,
  TabMediaState,
} from '../../shared/types';
import { mergeMediaAssets, stableId } from '../../shared/utils';
import { isAllowedBilibiliMediaUrl } from '../detector/bilibili-media';
import {
  mainWorldPrimarySourceSlot,
  mergeValidatedMainWorldAssets,
} from '../detector/main-world-media';
import { siteMediaRouteKey } from '../detector/site-media';
import { isYouTubePage } from '../youtube/inspection';
import { validateBoundMediaArtwork } from '../media-products/media-artwork';
import { providerIdentityMatchesPage } from '../media-products/media-trust';
import { captureProtectedAssetIds, isExpiredNetworkAsset, NETWORK_ASSET_TTL_MS } from './network-retention';
import type { NetworkRequestContext } from '../network/observer';
import { pendingObservationIdentity } from './pending-network-identity';
import { runtimePerformance } from '../diagnostics/runtime-performance';
import {
  tabCatalogKeys,
  tabCatalogKeyOwner,
  decodeTabCatalogRecords,
  validateTabCatalogRecords,
  type TabCatalogOwner,
  type TabCatalogHead,
  type TabResourceCatalog,
} from './tab-catalog-binding';
import {
  validTabCatalogMetadata,
  validTabCatalogAssets,
  validTabCatalogState,
} from './tab-catalog-validation';
import { sameSessionSnapshot } from './session-snapshot';
import { SESSION_MUTATION_LOCK } from './session-mutation-lock';

const memoryCache = new Map<number, TabMediaState>();
const MEMORY_CACHE_BUDGET = 4 * 1024 * 1024;
const memoryCacheBytes = new Map<number, number>();
let cacheEvents: typeof chrome.storage.onChanged | undefined;
let cacheGeneration = 0;

function invalidateStoredTabCache(
  changes: Record<string, chrome.storage.StorageChange>,
  area: string,
): void {
  if (area !== 'session') return;
  for (const storageKey of Object.keys(changes)) {
    const match = /^foxfetch:tab:(0|[1-9]\d*)$/u.exec(storageKey);
    const tabId = match ? Number(match[1]) : tabCatalogKeyOwner(storageKey);
    if (tabId === undefined || !Number.isSafeInteger(tabId)) continue;
    cacheGeneration++;
    memoryCache.delete(tabId);
    memoryCacheBytes.delete(tabId);
  }
}

function hasCacheInvalidation(events: typeof chrome.storage.onChanged): boolean {
  try {
    return events.hasListener(invalidateStoredTabCache);
  } catch {
    return false;
  }
}

function removeCacheInvalidation(events: typeof chrome.storage.onChanged | undefined): void {
  try {
    events?.removeListener(invalidateStoredTabCache);
  } catch {
    // A retired provider can already be unavailable.
  }
}

/** Cache is optional: without a working invalidation subscription read native
 * state rather than keeping a replica that cannot observe another context.
 */
function ensureCacheInvalidation(): boolean {
  const events = globalThis.chrome?.storage?.onChanged;
  const canObserve = typeof events?.hasListener === 'function';
  if (canObserve && cacheEvents === events && hasCacheInvalidation(events)) return true;

  removeCacheInvalidation(cacheEvents);
  cacheEvents = undefined;
  cacheGeneration++;
  memoryCache.clear();
  memoryCacheBytes.clear();
  if (!canObserve) return false;
  try {
    events.addListener(invalidateStoredTabCache);
    if (hasCacheInvalidation(events)) {
      cacheEvents = events;
      return true;
    }
  } catch {
    // Registration can fail after attaching the callback.
  }
  removeCacheInvalidation(events);
  return false;
}

function rememberTabState(state: TabMediaState, observedGeneration: number): void {
  if (!ensureCacheInvalidation()) return;
  if (observedGeneration !== cacheGeneration) return;
  memoryCache.delete(state.tabId);
  memoryCacheBytes.delete(state.tabId);
  const bytes = estimateSessionBytes(state);
  // Session storage remains authoritative; large records need not be duplicated in memory.
  if (bytes > MEMORY_CACHE_BUDGET) return;
  let used = [...memoryCacheBytes.values()].reduce((sum, size) => sum + size, 0);
  for (const tabId of memoryCache.keys()) {
    if (used + bytes <= MEMORY_CACHE_BUDGET) break;
    used -= memoryCacheBytes.get(tabId) ?? 0;
    memoryCache.delete(tabId);
    memoryCacheBytes.delete(tabId);
  }
  memoryCache.set(state.tabId, structuredClone(state));
  memoryCacheBytes.set(state.tabId, bytes);
}
const MAIN_WORLD_SNAPSHOT_PREFIX = 'foxfetch:main-world-assets:';
const MAIN_WORLD_SNAPSHOT_STORE_VERSION = 2 as const;
const MAX_MAIN_WORLD_SNAPSHOTS_PER_TAB = 12;
const MAX_CONSUMED_MAIN_WORLD_ASSETS = 256;
const PENDING_NETWORK_ASSET_PREFIX = 'foxfetch:pending-network-assets:';
const PENDING_NETWORK_ASSET_STORE_VERSION = 1 as const;
const pendingNetworkAssetMutations = new Map<number, Promise<void>>();
const pendingNetworkAppendTabs = new Map<number, number>();
const PENDING_ENTRY_BYTES = 512 * 1024;
const MAX_WORKER_PENDING_NETWORK_ASSETS = 64;
const SOURCE_REVISION = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
// Bound owned append inputs before the per-tab queue and session adapter.
// This is runtime-local admission, not an origin-wide physical memory cap.
let pendingAppendCount = 0;
let pendingAppendBytes = 0;

export interface PersistedPendingNetworkAsset {
  asset: MediaAsset;
  /** Immutable ownership evidence captured when the request began. */
  context: NetworkRequestContext;
  expiresAt: number;
  /** Optional for legacy records; new observations always carry an ack revision. */
  firstSeen?: number;
  lastSeen?: number;
  observations?: number;
  revision?: string;
}

interface PersistedPendingNetworkAssetStore {
  version: typeof PENDING_NETWORK_ASSET_STORE_VERSION;
  entries: PersistedPendingNetworkAsset[];
}

interface PersistedMainWorldAssetSnapshot {
  pageUrl: string;
  routeKey?: string;
  mediaEpoch: number;
  documentId?: string;
  providerIdentity?: string;
  assets: MediaAsset[];
  validatedAt: number;
  consumedSource?: { revision: string; count: number; certified?: true };
}

interface PersistedMainWorldAssetSnapshotStore {
  version: typeof MAIN_WORLD_SNAPSHOT_STORE_VERSION;
  entries: PersistedMainWorldAssetSnapshot[];
  emptySource?: MainSourceBinding;
}

interface MainSourceBinding {
  pageUrl: string;
  documentId: string;
  mediaEpoch: number;
  providerIdentity: string;
  revision: string;
}

function key(tabId: number): string {
  return `${TAB_STATE_PREFIX}${tabId}`;
}

function mainWorldSnapshotKey(tabId: number): string {
  return `${MAIN_WORLD_SNAPSHOT_PREFIX}${tabId}`;
}

type SessionSourceObservation = 'unchanged' | 'changed' | 'unavailable';

function watchSessionSources(keys: string[]) {
  try {
    const storage = chrome.storage.session;
    const events = chrome.storage.onChanged;
    const read = storage.get;
    let attached = true, available = true, changed = false;
    const listener: Parameters<typeof events.addListener>[0] = (changes, area) => {
      if (area !== 'session') return;
      try {
        if (keys.some((key) => Object.hasOwn(changes, key))) changed = true;
      } catch {
        available = false;
      }
    };
    const release = () => {
      if (!attached) return;
      attached = false;
      try {
        events.removeListener(listener);
      } catch {
        // Losing the event provider cannot make a retired read current again.
      }
    };
    const state = (): SessionSourceObservation => {
      if (!attached || !available) return 'unavailable';
      try {
        available =
          chrome.storage.session === storage &&
          storage.get === read &&
          chrome.storage.onChanged === events &&
          events.hasListener(listener);
      } catch {
        available = false;
      }
      return !available ? 'unavailable' : changed ? 'changed' : 'unchanged';
    };
    const current = () => state() === 'unchanged';
    try {
      events.addListener(listener);
      if (current())
        return {
          async read(selection: readonly string[] = keys) {
            if (!current() || !selection.every((key) => keys.includes(key)))
              throw new Error('Session source observation retired or outside its key scope');
            return Reflect.apply(read, storage, [[...selection]]) as Promise<Record<string, unknown>>;
          },
          current,
          state,
          release,
        };
    } catch {
      // A partially registered listener still needs its exact cleanup.
    }
    release();
  } catch {
    return undefined;
  }
}

/** A change to the exact session key retires this read, even if the bytes return. */
export function watchConsumedMainWorldAssets(
  tabId: number,
): { current(): boolean; release(): void } | undefined {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return;
  return watchSessionSources([mainWorldSnapshotKey(tabId)]);
}

/** Holds the final Dock read current across its closing native tab query. */
export function watchTabCatalogContinuity(
  tabId: number,
): { current(): boolean; release(): void } | undefined {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return;
  return watchSessionSources([key(tabId), ...tabCatalogKeys(tabId)]);
}

function pendingNetworkAssetKey(tabId: number): string {
  return `${PENDING_NETWORK_ASSET_PREFIX}${tabId}`;
}

/** Bounded diagnostic across two reads. Retains no storage bodies. */
export function watchStoredNetworkContinuity(tabId: number, lifetime: AbortSignal) {
  if (lifetime.aborted || !Number.isSafeInteger(tabId) || tabId < 0) return;
  const watch = watchSessionSources([key(tabId), pendingNetworkAssetKey(tabId), ...tabCatalogKeys(tabId)]);
  if (!watch) return;
  const release = () => {
    lifetime.removeEventListener('abort', release);
    watch.release();
  };
  lifetime.addEventListener('abort', release, { once: true });
  if (lifetime.aborted) {
    release();
    return;
  }
  return { state: watch.state, release };
}

/** Read the two native keys in one operation. The observer owns the shared mutation lock. */
export function openWorkerTabSourcesRead(tabId: number): ReturnType<typeof watchSessionSources> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return;
  return watchSessionSources([mainWorldSnapshotKey(tabId), pendingNetworkAssetKey(tabId)]);
}

export function isWorkerTabSourcesLocallySettled(tabId: number): boolean {
  return (
    Number.isSafeInteger(tabId) &&
    tabId >= 0 &&
    !pendingNetworkAssetMutations.has(tabId) &&
    !pendingNetworkAppendTabs.has(tabId)
  );
}

function removePendingNetworkAssetStore(tabId: number): Promise<void> {
  const storageKey = pendingNetworkAssetKey(tabId);
  return budgetedSessionStorage.removePrepared(
    { writeClass: 'observation', maxBytes: estimateSessionBytes({ [storageKey]: true }) },
    () => [storageKey],
  );
}

function persistPendingNetworkAssetProjection(
  tabId: number,
  entries: readonly PersistedPendingNetworkAsset[],
): Promise<void> {
  const storageKey = pendingNetworkAssetKey(tabId);
  // The per-tab queue owns the native-read source and this reference-only
  // projection until commit. Defer the persistence snapshot to origin admission;
  // the earlier native read/filter/byte estimate is not a physical memory cap.
  return budgetedSessionStorage.setPrepared(
    {
      writeClass: 'observation',
      maxBytes: estimateSessionBytes({
        [storageKey]: { version: PENDING_NETWORK_ASSET_STORE_VERSION, entries },
      }),
    },
    () => ({
      [storageKey]: {
        version: PENDING_NETWORK_ASSET_STORE_VERSION,
        entries: [...entries],
      } satisfies PersistedPendingNetworkAssetStore,
    }),
  );
}

function isPendingNetworkAsset(value: unknown): value is PersistedPendingNetworkAsset {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PersistedPendingNetworkAsset>;
  const context = candidate.context as Partial<NetworkRequestContext> | undefined;
  const asset = candidate.asset as Partial<MediaAsset> | undefined;
  return Boolean(
    asset &&
    typeof asset.id === 'string' &&
    typeof asset.url === 'string' &&
    context &&
    Number.isInteger(context.frameId) &&
    Number.isInteger(context.mediaEpoch) &&
    (context.documentId === undefined || typeof context.documentId === 'string') &&
    (context.routeKey === undefined || typeof context.routeKey === 'string') &&
    Number.isFinite(candidate.expiresAt) &&
    (candidate.firstSeen === undefined || Number.isFinite(candidate.firstSeen)) &&
    (candidate.lastSeen === undefined || Number.isFinite(candidate.lastSeen)) &&
    (candidate.observations === undefined ||
      (Number.isSafeInteger(candidate.observations) && candidate.observations > 0)) &&
    (candidate.revision === undefined || typeof candidate.revision === 'string'),
  );
}

async function readPendingNetworkAssetStore(
  tabId: number,
): Promise<PersistedPendingNetworkAssetStore> {
  const storageKey = pendingNetworkAssetKey(tabId);
  const stored = (await budgetedSessionStorage.get(storageKey))[storageKey] as
    Partial<PersistedPendingNetworkAssetStore> | undefined;
  return stored?.version === PENDING_NETWORK_ASSET_STORE_VERSION &&
    Array.isArray(stored.entries) &&
    stored.entries.every(isPendingNetworkAsset)
    ? { version: PENDING_NETWORK_ASSET_STORE_VERSION, entries: stored.entries }
    : { version: PENDING_NETWORK_ASSET_STORE_VERSION, entries: [] };
}

async function serializePendingNetworkAssets<T>(
  tabId: number,
  operation: () => Promise<T> | T,
): Promise<T> {
  const previous = pendingNetworkAssetMutations.get(tabId) ?? Promise.resolve();
  let result!: T;
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      result = await operation();
    });
  pendingNetworkAssetMutations.set(tabId, current);
  try {
    await current;
    return result;
  } finally {
    if (pendingNetworkAssetMutations.get(tabId) === current) {
      pendingNetworkAssetMutations.delete(tabId);
    }
  }
}

async function mutatePendingNetworkAssets<T>(
  tabId: number,
  mutation: (entries: readonly PersistedPendingNetworkAsset[]) => Promise<T> | T,
): Promise<T> {
  return serializePendingNetworkAssets(tabId, async () => {
    const store = await readPendingNetworkAssetStore(tabId);
    // Native get already supplies a private snapshot. Mutations must treat
    // this source as immutable, rather than cloning every entry before lease
    // admission; projections are built by the prepared producer below.
    return mutation(store.entries);
  });
}

/** Preserve caller's logical time origin while counting asynchronous waiting.
 * Never renew persisted deadlines or observation timestamps after queue delay.
 */
function pendingOperationClock(now: number): () => number {
  const started = performance.now();
  if (!Number.isFinite(now) || !Number.isFinite(started)) throw new Error('Invalid pending clock');
  return () => {
    const elapsed = performance.now() - started;
    const current = now + Math.max(0, elapsed);
    if (!Number.isFinite(elapsed) || !Number.isFinite(current)) throw new Error('Invalid pending clock');
    return current;
  };
}

/** Keep the largest suffix fitting the same UTF-16 JSON budget. All rows are
 * private storage/structured-clone records. Each separating comma costs 2 bytes. */
function fitPendingEntries(entries: PersistedPendingNetworkAsset[]): PersistedPendingNetworkAsset[] {
  const size = (rows: PersistedPendingNetworkAsset[]) =>
    estimateSessionBytes({ version: PENDING_NETWORK_ASSET_STORE_VERSION, entries: rows });
  if (size(entries) <= PENDING_ENTRY_BYTES) return entries;
  let used = size([]);
  let start = entries.length;
  while (start > 0) {
    const separator = start === entries.length ? 0 : 2;
    const next = used + separator + estimateSessionBytes(entries[start - 1]);
    if (next > PENDING_ENTRY_BYTES) break;
    used = next;
    start--;
  }
  const suffix = entries.slice(start);
  if (!suffix.length || size(suffix) !== used) throw new Error(SESSION_QUOTA_MESSAGE);
  return suffix;
}

export async function appendPendingNetworkAsset(
  tabId: number,
  entry: PersistedPendingNetworkAsset,
  maxEntries: number,
  now = Date.now(),
  coordinate: (append: () => Promise<void>) => Promise<void> = (append) => append(),
): Promise<void> {
  const currentTime = pendingOperationClock(now);
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !isPendingNetworkAsset(entry)) {
    throw new Error('Invalid pending network observation');
  }
  if (entry.expiresAt <= now) return;
  const bytes = estimateSessionBytes({ version: 1, entries: [entry] });
  if (bytes > PENDING_ENTRY_BYTES) throw new Error(SESSION_QUOTA_MESSAGE);
  if (
    pendingAppendCount >= DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationOperations ||
    pendingAppendBytes + bytes > DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationBytes
  )
    throw new Error(SESSION_WRITE_BUSY_MESSAGE);
  pendingAppendCount++;
  pendingAppendBytes += bytes;
  pendingNetworkAppendTabs.set(tabId, (pendingNetworkAppendTabs.get(tabId) ?? 0) + 1);
  try {
    const snapshot = structuredClone(entry);
    await coordinate(() =>
      mutatePendingNetworkAssets(tabId, async (entries) => {
        if (snapshot.expiresAt <= currentTime()) return;
        const storageKey = pendingNetworkAssetKey(tabId);
        const expiredBeforeSubmission = new Error('Pending observation expired before submission');
        // The caller input has its existing runtime-local admission. The source
        // returned by native get is privately owned by this tab queue; no next
        // store or additional persistence snapshot is built before origin admission.
        // This is NOT a global physical budget for the earlier input/read stage.
        try {
          await budgetedSessionStorage.setPrepared(
            {
              writeClass: 'observation',
              // Upper estimate for source + input + fixed timestamp/count/UUID
              // metadata. Do not reserve a full 512KiB for every tiny observation.
              maxBytes:
                Math.min(
                  PENDING_ENTRY_BYTES,
                  estimateSessionBytes({ version: 1, entries }) + bytes + 1024,
                ) + estimateSessionBytes({ [storageKey]: {} }),
            },
            () => {
              const byteBudget = PENDING_ENTRY_BYTES;
              const mutationTime = currentTime();
              const live = entries.filter((candidate) => candidate.expiresAt > mutationTime);
              // Admission can outlast TTL. Preserve the existing no-write success
              // semantics; cleanup failure still propagates as a distinct/aggregate
              // error and must not be swallowed with this private no-op sentinel.
              if (snapshot.expiresAt <= mutationTime) {
                throw expiredBeforeSubmission;
              }
              const identity = pendingObservationIdentity(snapshot.asset, snapshot.context);
              const matches = live.filter(
                (candidate) =>
                  pendingObservationIdentity(candidate.asset, candidate.context) === identity,
              );
              const firstSeen = Math.min(
                now,
                ...matches.map((candidate) => candidate.firstSeen ?? now),
              );
              const retained: PersistedPendingNetworkAsset = {
                ...snapshot,
                expiresAt: Math.min(
                  snapshot.expiresAt,
                  ...matches.map((candidate) => candidate.expiresAt),
                ),
                firstSeen,
                lastSeen: Math.max(now, ...matches.map((candidate) => candidate.lastSeen ?? now)),
                observations: Math.min(
                  Number.MAX_SAFE_INTEGER,
                  1 + matches.reduce((sum, candidate) => sum + (candidate.observations ?? 1), 0),
                ),
                revision: crypto.randomUUID(),
              };
              if (estimateSessionBytes({ version: 1, entries: [retained] }) > byteBudget) {
                throw new Error(SESSION_QUOTA_MESSAGE);
              }
              // Collapse legacy duplicates lazily too, preserving the earliest deadline.
              const duplicates = new Set(matches);
              runtimePerformance.count('pending.append');
              runtimePerformance.count('pending.duplicate', matches.length);
              const next = fitPendingEntries([
                ...live.filter((candidate) => !duplicates.has(candidate)),
                retained,
              ].slice(-maxEntries));
              runtimePerformance.count(
                'pending.evicted',
                live.length - matches.length + 1 - next.length,
              );
              return {
                [storageKey]: {
                  version: PENDING_NETWORK_ASSET_STORE_VERSION,
                  entries: next,
                } satisfies PersistedPendingNetworkAssetStore,
              };
            },
          );
        } catch (error) {
          if (error !== expiredBeforeSubmission) throw error;
        }
      }),
    );
  } finally {
    pendingAppendCount--;
    pendingAppendBytes -= bytes;
    const remaining = pendingNetworkAppendTabs.get(tabId)! - 1;
    if (remaining === 0) pendingNetworkAppendTabs.delete(tabId);
    else pendingNetworkAppendTabs.set(tabId, remaining);
  }
}

/**
 * Returns live quarantine entries without claiming/removing them. A service
 * worker can therefore stop at any point and safely retry the same entries.
 */
export async function peekPendingNetworkAssets(
  tabId: number,
  now = Date.now(),
): Promise<PersistedPendingNetworkAsset[]> {
  const currentTime = pendingOperationClock(now);
  return mutatePendingNetworkAssets(tabId, async (entries) => {
    const mutationTime = currentTime();
    const live = entries.filter((candidate) => candidate.expiresAt > mutationTime);
    runtimePerformance.count('pending.expired', entries.length - live.length);
    if (live.length > 0 && live.length !== entries.length) {
      await persistPendingNetworkAssetProjection(tabId, live);
    } else if (live.length === 0 && entries.length > 0) {
      await removePendingNetworkAssetStore(tabId);
    }
    // Persistence itself can wait behind another session transaction.
    const returnTime = currentTime();
    return live.filter((candidate) => candidate.expiresAt > returnTime);
  });
}

function pendingNetworkAssetFingerprint(entry: PersistedPendingNetworkAsset): string {
  if (entry.revision) return entry.revision;
  return JSON.stringify([pendingObservationIdentity(entry.asset, entry.context), entry.expiresAt]);
}

/**
 * Acknowledge only entries that were conclusively merged or rejected. Entries
 * appended during processing and unhandled entries remain available for the
 * next convergence flight.
 */
export async function acknowledgePendingNetworkAssets(
  tabId: number,
  handled: readonly PersistedPendingNetworkAsset[],
  now = Date.now(),
): Promise<void> {
  if (handled.length === 0) return;
  const currentTime = pendingOperationClock(now);
  const fingerprints = new Set(handled.map(pendingNetworkAssetFingerprint));
  await mutatePendingNetworkAssets(tabId, async (entries) => {
    const mutationTime = currentTime();
    const next = entries.filter(
      (entry) =>
        entry.expiresAt > mutationTime && !fingerprints.has(pendingNetworkAssetFingerprint(entry)),
    );
    if (next.length === entries.length) return;
    if (next.length > 0) {
      await persistPendingNetworkAssetProjection(tabId, next);
    } else {
      await removePendingNetworkAssetStore(tabId);
    }
  });
}

export async function clearPendingNetworkAssets(tabId: number): Promise<void> {
  // Deletion needs only the known owned key, not a successful read or a copy
  // of its payload. Keep the same queue so earlier appends cannot resurrect it.
  await serializePendingNetworkAssets(tabId, async () => {
    await removePendingNetworkAssetStore(tabId);
  });
}

/** Worker startup/activity maintenance; never touches download tasks or retained outputs. */
export async function sweepExpiredPendingNetworkAssets(now = Date.now()): Promise<void> {
  const storage = chrome.storage.session as typeof chrome.storage.session & {
    getKeys?: () => Promise<string[]>;
  };
  // Newer browsers can enumerate only keys. The compatibility fallback runs
  // once per maintenance pass, never once per incoming network observation.
  const keys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
  const failures: unknown[] = [];
  for (const storageKey of keys) {
    if (!storageKey.startsWith(PENDING_NETWORK_ASSET_PREFIX)) continue;
    const suffix = storageKey.slice(PENDING_NETWORK_ASSET_PREFIX.length);
    if (!/^(0|[1-9]\d*)$/u.test(suffix)) continue;
    const tabId = Number(suffix);
    if (!Number.isSafeInteger(tabId)) continue;
    try {
      await peekPendingNetworkAssets(tabId, now);
    } catch (error) {
      failures.push(error);
    }
  }
  runtimePerformance.count('pending.sweep');
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Pending network cleanup failed');
}

function isPersistedMainWorldAssetSnapshot(
  value: unknown,
): value is PersistedMainWorldAssetSnapshot {
  if (!value || typeof value !== 'object') return false;
  const snapshot = value as Partial<PersistedMainWorldAssetSnapshot>;
  return (
    typeof snapshot.pageUrl === 'string' &&
    Number.isInteger(snapshot.mediaEpoch) &&
    (snapshot.documentId === undefined || typeof snapshot.documentId === 'string') &&
    Array.isArray(snapshot.assets) &&
    typeof snapshot.validatedAt === 'number'
  );
}

function isPersistedMainWorldAssetSnapshotStore(
  value: unknown,
): value is PersistedMainWorldAssetSnapshotStore {
  if (!value || typeof value !== 'object') return false;
  const store = value as Partial<PersistedMainWorldAssetSnapshotStore>;
  return (
    store.version === MAIN_WORLD_SNAPSHOT_STORE_VERSION &&
    Array.isArray(store.entries) &&
    store.entries.every(isPersistedMainWorldAssetSnapshot)
  );
}

function snapshotRouteKey(snapshot: PersistedMainWorldAssetSnapshot): string {
  return snapshot.routeKey ?? siteMediaRouteKey(snapshot.pageUrl);
}

function isBilibiliVideoRoute(pageUrl: string): boolean {
  try {
    const url = new URL(pageUrl);
    return (
      (url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com')) &&
      /\/video\/BV[0-9A-Za-z]+/u.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export interface MainWorldSnapshotEstimate {
  readonly tabId: number;
  readonly bytes: number;
  readonly bytesWithoutEmptySource: number;
}

async function getMainWorldSnapshotStore(
  tabId: number,
  observeEstimate?: (estimate: MainWorldSnapshotEstimate) => void,
  observeStored?: (stored: unknown) => void,
): Promise<PersistedMainWorldAssetSnapshotStore> {
  const storageKey = mainWorldSnapshotKey(tabId);
  const stored = (await budgetedSessionStorage.get(storageKey))[storageKey];
  const store = decodeMainWorldSnapshotStore(stored);
  if (observeEstimate) {
    try {
      const bytes = estimateSessionBytes({ [storageKey]: store });
      // The existing object has other fields, so an added member uses a
      // comma in place of the two braces of its standalone object.
      const emptyMemberBytes = store.emptySource
        ? estimateSessionBytes({ emptySource: store.emptySource }) - 2
        : 0;
      observeEstimate({ tabId, bytes, bytesWithoutEmptySource: bytes - emptyMemberBytes });
    } catch {
      // An estimate is optional and must not change the read result.
    }
  }
  if (observeStored) {
    try {
      observeStored(stored);
    } catch {
      // Optional comparison cannot change the ordinary asset lookup.
    }
  }
  return store;
}

function decodeMainWorldSnapshotStore(stored: unknown): PersistedMainWorldAssetSnapshotStore {
  return isPersistedMainWorldAssetSnapshotStore(stored)
    ? stored
    : isPersistedMainWorldAssetSnapshot(stored)
      ? { version: MAIN_WORLD_SNAPSHOT_STORE_VERSION, entries: [stored] }
      : { version: MAIN_WORLD_SNAPSHOT_STORE_VERSION, entries: [] };
}

function findMainWorldSnapshot(
  entries: readonly PersistedMainWorldAssetSnapshot[],
  pageUrl: string,
  documentId?: string,
  providerIdentity?: string,
): PersistedMainWorldAssetSnapshot | undefined {
  const routeKey = siteMediaRouteKey(pageUrl);
  const matching = entries
    .filter((snapshot) => {
      if (snapshotRouteKey(snapshot) !== routeKey) return false;
      if (documentId && snapshot.documentId && snapshot.documentId !== documentId) return false;
      if (
        providerIdentity &&
        snapshot.providerIdentity &&
        snapshot.providerIdentity !== providerIdentity
      ) {
        return false;
      }
      return true;
    })
    .sort((left, right) => right.validatedAt - left.validatedAt);
  if (providerIdentity) return matching[0];

  // A BVID route normally omits CID. Rebind only when the document/route has a
  // single provider identity; choosing the newest of several identities could
  // cross-wire parts or a prefetched recommendation.
  const identities = new Set(matching.map((snapshot) => snapshot.providerIdentity ?? ''));
  return identities.size <= 1 ? matching[0] : undefined;
}

/**
 * MAIN-world manifests are the only reliable source for many split A/V sites.
 * Keep the latest validated generation in session storage so an MV3 worker
 * restart cannot turn a complete product into a video-only product.
 */
export async function getMainWorldAssetSnapshot(
  tabId: number,
  pageUrl: string,
  mediaEpoch: number,
  documentId?: string,
  providerIdentity?: string,
  observeEstimate?: (estimate: MainWorldSnapshotEstimate) => void,
  predecessor?: MainWorldSnapshotPredecessor,
): Promise<MediaAsset[]> {
  const owner = predecessor && documentId ? { tabId, pageUrl, documentId, mediaEpoch } : undefined;
  const witnessed = predecessor && owner && matchesConsumedMainSourceWitness(owner, predecessor.witness);
  const store = await getMainWorldSnapshotStore(tabId, observeEstimate, predecessor && ((stored) => {
    predecessor.observe(witnessed && owner
      ? readWitnessedConsumedMainSource(owner, predecessor.witness, stored)
      : undefined);
  }));
  const snapshot = findMainWorldSnapshot(store.entries, pageUrl, documentId, providerIdentity);
  if (!snapshot) return [];
  // mediaEpoch is intentionally not part of the lookup. Bilibili reuses one
  // route/document while emitting multiple src/emptied/loadedmetadata cycles;
  // the validated BVID/CID-owned manifest remains authoritative across those
  // lifecycle-only generations.
  void mediaEpoch;
  return snapshot.assets.map((asset) => ({ ...asset }));
}

function previousMainWorldEstimate(tabId: number, estimate: MainWorldSnapshotEstimate | undefined) {
  if (estimate?.tabId === tabId && Number.isSafeInteger(estimate.bytes) &&
      Number.isSafeInteger(estimate.bytesWithoutEmptySource) && estimate.bytesWithoutEmptySource > 0 &&
      estimate.bytesWithoutEmptySource <= estimate.bytes) return estimate;
}

function retryMainWorldReservation(error: unknown, hinted: boolean, admitted: boolean): boolean {
  return error instanceof SessionPreparedUpdateEnvelopeError ||
    (hinted && !admitted && error instanceof Error && !(error instanceof AggregateError) &&
      error.message === SESSION_WRITE_BUSY_MESSAGE);
}

function consumedMainAssetUrls(
  pageUrl: string,
  providerIdentity: string | undefined,
  assets: readonly MediaAsset[],
): Map<string, string> | undefined {
  if (!providerIdentity || assets.length === 0 || assets.length > MAX_CONSUMED_MAIN_WORLD_ASSETS)
    return undefined;
  const provider = /^bilibili:(BV[A-Z0-9]+):([1-9]\d*)$/u.exec(providerIdentity);
  if (
    !provider ||
    !isBilibiliVideoRoute(pageUrl) ||
    !providerIdentityMatchesPage(pageUrl, providerIdentity)
  )
    return undefined;
  const [, bvid, cid] = provider;
  const sources = new Map<string, string>();
  for (const asset of assets) {
    const representation = asset.representation;
    if (
      asset.frameId !== 0 ||
      asset.pageUrl !== pageUrl ||
      (asset.kind !== 'video' && asset.kind !== 'audio') ||
      asset.downloadable !== true ||
      asset.detectedBy.length !== 1 ||
      asset.detectedBy[0] !== 'manifest' ||
      asset.requestHeaders !== undefined ||
      asset.inlineImage !== undefined ||
      asset.presentationRole !== undefined ||
      !asset.mime?.toLowerCase().startsWith(`${asset.kind}/`) ||
      !isAllowedBilibiliMediaUrl(asset.url) ||
      asset.id !== stableId(`${asset.kind}:${asset.url}`) ||
      sources.has(asset.id) ||
      representation?.provider !== 'bilibili' ||
      representation.bvid !== bvid ||
      representation.cid !== cid ||
      !representation.key
    )
      return undefined;
    sources.set(asset.id, asset.url);
  }
  return sources;
}

interface ConsumedMainOwner {
  tabId: number;
  pageUrl: string;
  mediaEpoch: number;
  documentId: string;
}

interface ConsumedMainSources {
  providerIdentity: string;
  revision: string;
  assets: MediaAsset[];
}

type MainCertificate = AgentMainCertificateObservation['main'];
type ConsumedMainSourcesWithCertificate = ConsumedMainSources & { certificate?: MainCertificate };

export type ConsumedMainSourceWitness = WeakRef<object>;

export interface MainWorldSnapshotPredecessor {
  witness: ConsumedMainSourceWitness;
  observe(source: ConsumedMainSourcesWithCertificate | undefined): void;
}

// Proof inputs are optional and Worker-local. Only the persisted source revision
// can authorize their use. The encoding bound is not a physical heap estimate.
const MAX_CONSUMED_MAIN_CERTIFICATES = 8;
const CONSUMED_MAIN_CERTIFICATE_BUDGET = 256 * 1024;
const consumedMainCertificates = new Map<
  number,
  MainSourceBinding & { certificate: MainCertificate; weight: number; empty?: true }
>();

export function captureConsumedMainSourceWitness(owner: ConsumedMainOwner): ConsumedMainSourceWitness | undefined {
  const retained = consumedMainCertificates.get(owner.tabId);
  if (validConsumedMainOwner(owner) && retained?.certificate.complete &&
      retained.pageUrl === owner.pageUrl && retained.documentId === owner.documentId &&
      retained.mediaEpoch === owner.mediaEpoch) return new WeakRef(retained);
}

function matchesConsumedMainSourceWitness(owner: ConsumedMainOwner, witness: ConsumedMainSourceWitness): boolean {
  const retained = consumedMainCertificates.get(owner.tabId);
  return retained !== undefined && retained === witness.deref() &&
    retained.pageUrl === owner.pageUrl && retained.documentId === owner.documentId &&
    retained.mediaEpoch === owner.mediaEpoch;
}

function readWitnessedConsumedMainSource(
  owner: ConsumedMainOwner, witness: ConsumedMainSourceWitness, stored: unknown,
): ConsumedMainSourcesWithCertificate | undefined {
  if (!matchesConsumedMainSourceWitness(owner, witness)) return;
  const source = decodeConsumedMainSources(owner, stored);
  const certificate = source && retainedMainCertificate(owner, source);
  if (source && certificate && matchesConsumedMainSourceWitness(owner, witness))
    return { ...source, certificate };
}

function rememberConsumedMainCertificate(
  tabId: number,
  snapshot: PersistedMainWorldAssetSnapshot | undefined,
  selected: PersistedMainWorldAssetSnapshot | undefined,
  certificate: MainCertificate | undefined,
): void {
  consumedMainCertificates.delete(tabId);
  const receipt = snapshot?.consumedSource;
  if (
    !snapshot ||
    !selected ||
    !certificate?.complete ||
    certificate.pageUrl !== snapshot.pageUrl ||
    !snapshot.documentId ||
    !snapshot.providerIdentity ||
    snapshot.documentId !== selected.documentId ||
    snapshot.mediaEpoch !== selected.mediaEpoch ||
    !receipt ||
    !SOURCE_REVISION.test(receipt.revision) ||
    receipt.revision !== selected.consumedSource?.revision ||
    receipt.count !== snapshot.assets.length
  )
    return;
  retainMainCertificate(
    tabId,
    {
      pageUrl: snapshot.pageUrl,
      documentId: snapshot.documentId,
      mediaEpoch: snapshot.mediaEpoch,
      providerIdentity: snapshot.providerIdentity,
      revision: receipt.revision,
    },
    certificate,
  );
}

function retainMainCertificate(
  tabId: number,
  binding: MainSourceBinding,
  certificate: MainCertificate,
  empty?: true,
): void {
  try {
    const entry = { ...binding, certificate, ...(empty && { empty }) };
    const weight = estimateSessionBytes(entry);
    if (weight > CONSUMED_MAIN_CERTIFICATE_BUDGET) return;
    const owned = structuredClone(certificate);
    Object.freeze(owned.certificate.values);
    Object.freeze(owned.certificate.operations);
    Object.freeze(owned.certificate);
    Object.freeze(owned);

    let used = 0;
    for (const retained of consumedMainCertificates.values()) used += retained.weight;
    for (const [oldTab, retained] of consumedMainCertificates) {
      if (
        consumedMainCertificates.size < MAX_CONSUMED_MAIN_CERTIFICATES &&
        used + weight <= CONSUMED_MAIN_CERTIFICATE_BUDGET
      )
        break;
      consumedMainCertificates.delete(oldTab);
      used -= retained.weight;
    }
    consumedMainCertificates.set(tabId, { ...entry, certificate: owned, weight });
  } catch {
    // Retaining optional proof cannot affect the accepted asset write.
  }
}

export function retireEmptyMainWorldSource(tabId: number): void {
  if (consumedMainCertificates.get(tabId)?.empty) consumedMainCertificates.delete(tabId);
}

function validConsumedMainOwner(owner: ConsumedMainOwner): boolean {
  return (
    Number.isSafeInteger(owner.tabId) &&
    owner.tabId >= 0 &&
    Boolean(owner.documentId) &&
    Number.isSafeInteger(owner.mediaEpoch) &&
    owner.mediaEpoch >= 0
  );
}

function sourceSnapshotMatches(
  entry: PersistedMainWorldAssetSnapshot,
  routeKey: string,
  documentId: string,
): boolean {
  return (
    snapshotRouteKey(entry) === routeKey &&
    (entry.documentId === undefined || entry.documentId === documentId)
  );
}

function validEmptyMainProvider(pageUrl: string, value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^bilibili:BV[A-Z0-9]+:[1-9]\d*$/u.test(value) &&
    isBilibiliVideoRoute(pageUrl) &&
    providerIdentityMatchesPage(pageUrl, value)
  );
}

function readEmptyMainBinding(
  owner: ConsumedMainOwner,
  value: unknown,
): MainSourceBinding | undefined {
  if (
    !hasSourceFields(value, [
      'pageUrl',
      'documentId',
      'mediaEpoch',
      'providerIdentity',
      'revision',
    ]) ||
    value.pageUrl !== owner.pageUrl ||
    value.documentId !== owner.documentId ||
    value.mediaEpoch !== owner.mediaEpoch ||
    !validEmptyMainProvider(owner.pageUrl, value.providerIdentity) ||
    typeof value.revision !== 'string' ||
    !SOURCE_REVISION.test(value.revision)
  )
    return;
  return {
    pageUrl: owner.pageUrl,
    documentId: owner.documentId,
    mediaEpoch: owner.mediaEpoch,
    providerIdentity: value.providerIdentity,
    revision: value.revision,
  };
}

function retainedMainCertificate(owner: ConsumedMainOwner, source: ConsumedMainSources) {
  const retained = consumedMainCertificates.get(owner.tabId);
  if (
    retained?.revision === source.revision &&
    retained.providerIdentity === source.providerIdentity &&
    retained.pageUrl === owner.pageUrl &&
    retained.documentId === owner.documentId &&
    retained.mediaEpoch === owner.mediaEpoch &&
    Boolean(retained.empty) === (source.assets.length === 0)
  )
    return retained.certificate;
}

function decodeConsumedMainSources(
  owner: ConsumedMainOwner,
  raw: unknown,
): ConsumedMainSources | undefined {
  const entries = (raw as Partial<PersistedMainWorldAssetSnapshotStore> | undefined)?.entries;
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_MAIN_WORLD_SNAPSHOTS_PER_TAB ||
    !isPersistedMainWorldAssetSnapshotStore(raw)
  )
    return;
  const routeKey = siteMediaRouteKey(owner.pageUrl);
  const relevant = raw.entries.filter((entry) =>
    sourceSnapshotMatches(entry, routeKey, owner.documentId),
  );
  if (relevant.length === 0) {
    const slot = Object.getOwnPropertyDescriptor(raw, 'emptySource');
    if (!slot?.enumerable || !Object.hasOwn(slot, 'value')) return;
    const binding = readEmptyMainBinding(owner, slot.value);
    if (!binding) return;
    const source = {
      providerIdentity: binding.providerIdentity,
      revision: binding.revision,
      assets: [],
    };
    return retainedMainCertificate(owner, source) ? source : undefined;
  }
  const selected = relevant[0];
  if (
    relevant.length !== 1 ||
    !selected ||
    selected.pageUrl !== owner.pageUrl ||
    selected.routeKey !== routeKey ||
    selected.documentId !== owner.documentId ||
    selected.mediaEpoch !== owner.mediaEpoch ||
    !Number.isFinite(selected.validatedAt) ||
    !selected.providerIdentity
  )
    return;
  const receipt = selected.consumedSource;
  if (
    !receipt ||
    typeof receipt.revision !== 'string' ||
    !SOURCE_REVISION.test(receipt.revision) ||
    receipt.count !== selected.assets.length ||
    receipt.count < 1 ||
    receipt.count > MAX_CONSUMED_MAIN_WORLD_ASSETS ||
    !validTabCatalogAssets(selected.assets) ||
    !consumedMainAssetUrls(owner.pageUrl, selected.providerIdentity, selected.assets)
  )
    return;
  return {
    providerIdentity: selected.providerIdentity,
    revision: receipt.revision,
    assets: selected.assets,
  };
}

/** Re-read the actual stored result for one fresh, complete MAIN source. */
export async function readConsumedMainWorldAssets(
  owner: ConsumedMainOwner,
): Promise<ConsumedMainSourcesWithCertificate | undefined> {
  try {
    if (!validConsumedMainOwner(owner)) return;
    const storageKey = mainWorldSnapshotKey(owner.tabId);
    const source = decodeConsumedMainSources(
      owner,
      (await budgetedSessionStorage.get(storageKey))[storageKey],
    );
    if (!source) return;
    const certificate = retainedMainCertificate(owner, source);
    return certificate ? { ...source, certificate } : source;
  } catch {
    return undefined;
  }
}

/** Catalog replays may reuse this source, but cannot replace a certified read. */
function mainWorldAssetsProtectedFromReplay(
  tabId: number,
  store: PersistedMainWorldAssetSnapshotStore,
  previous: PersistedMainWorldAssetSnapshot | undefined,
  target: { routeKey: string; mediaEpoch: number; documentId: string; providerIdentity?: string },
): readonly MediaAsset[] | undefined {
  const { routeKey, documentId, mediaEpoch, providerIdentity } = target;
  const binding = previous ?? store.emptySource;
  if (
    !binding ||
    binding.documentId !== documentId ||
    binding.mediaEpoch !== mediaEpoch ||
    siteMediaRouteKey(binding.pageUrl) !== routeKey ||
    (providerIdentity && providerIdentity !== binding.providerIdentity)
  )
    return;
  const owner = { tabId, pageUrl: binding.pageUrl, documentId, mediaEpoch };
  if (!previous) {
    if (
      !store.entries.some((entry) => sourceSnapshotMatches(entry, routeKey, documentId)) &&
      readEmptyMainBinding(owner, store.emptySource)
    )
      return [];
    return;
  }
  const source = decodeConsumedMainSources(owner, store);
  if (
    source &&
    (previous.consumedSource?.certified === true || retainedMainCertificate(owner, source))
  )
    return source.assets;
}

function hasSourceFields(
  value: unknown,
  fields: readonly string[],
): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
    })
  );
}

/** Strict evidence from the paired native read. Never rewrites or expires queued assets. */
export function decodeWorkerTabSources(
  owner: ConsumedMainOwner,
  raw: Record<string, unknown>,
  now: number,
):
  | {
      main: ConsumedMainSources;
      pending: readonly PersistedPendingNetworkAsset[] | undefined;
      expiresAt: number;
    }
  | undefined {
  try {
    if (!validConsumedMainOwner(owner) || !Number.isFinite(now) || now < 0) return;
    const mainSlot = Object.getOwnPropertyDescriptor(raw, mainWorldSnapshotKey(owner.tabId));
    if (!mainSlot?.enumerable || !Object.hasOwn(mainSlot, 'value')) return;
    const main = decodeConsumedMainSources(owner, mainSlot.value);
    if (!main) return;
    const pendingKey = pendingNetworkAssetKey(owner.tabId);
    const pendingSlot = Object.getOwnPropertyDescriptor(raw, pendingKey);
    if (!pendingSlot) return { main, pending: undefined, expiresAt: Infinity };
    if (!pendingSlot.enumerable || !Object.hasOwn(pendingSlot, 'value')) return;
    const store = pendingSlot.value;
    if (
      !hasSourceFields(store, ['version', 'entries']) ||
      store.version !== PENDING_NETWORK_ASSET_STORE_VERSION ||
      !Array.isArray(store.entries) ||
      store.entries.length > MAX_WORKER_PENDING_NETWORK_ASSETS ||
      Object.getPrototypeOf(store.entries) !== Array.prototype ||
      Reflect.ownKeys(store.entries).length !== store.entries.length + 1
    )
      return;
    const routeKey = siteMediaRouteKey(owner.pageUrl);
    const pending: PersistedPendingNetworkAsset[] = [];
    const revisions = new Set<string>();
    let expiresAt = Infinity;
    for (let index = 0; index < store.entries.length; index++) {
      const slot = Object.getOwnPropertyDescriptor(store.entries, index);
      if (!slot?.enumerable || !Object.hasOwn(slot, 'value')) return;
      const entry = slot.value;
      if (
        !hasSourceFields(entry, [
          'asset',
          'context',
          'firstSeen',
          'lastSeen',
          'observations',
          'revision',
          'expiresAt',
        ]) ||
        !hasSourceFields(entry.context, ['documentId', 'frameId', 'mediaEpoch', 'routeKey']) ||
        entry.context.documentId !== owner.documentId ||
        entry.context.frameId !== 0 ||
        entry.context.mediaEpoch !== owner.mediaEpoch ||
        entry.context.routeKey !== routeKey ||
        typeof entry.firstSeen !== 'number' ||
        typeof entry.lastSeen !== 'number' ||
        !Number.isFinite(entry.firstSeen) ||
        !Number.isFinite(entry.lastSeen) ||
        entry.firstSeen < 0 ||
        entry.firstSeen > entry.lastSeen ||
        entry.lastSeen > now ||
        typeof entry.observations !== 'number' ||
        !Number.isSafeInteger(entry.observations) ||
        entry.observations < 1 ||
        typeof entry.expiresAt !== 'number' ||
        !Number.isFinite(entry.expiresAt) ||
        entry.expiresAt <= now ||
        typeof entry.revision !== 'string' ||
        !SOURCE_REVISION.test(entry.revision) ||
        revisions.has(entry.revision)
      )
        return;
      pending.push(entry as unknown as PersistedPendingNetworkAsset);
      revisions.add(entry.revision);
      expiresAt = Math.min(expiresAt, entry.expiresAt);
    }
    const assets = pending.map(({ asset }) => asset);
    if (
      !validTabCatalogAssets(assets) ||
      assets.some(
        (asset) =>
          !asset.id || !asset.url || asset.pageUrl !== owner.pageUrl || asset.frameId !== 0,
      ) ||
      estimateSessionBytes(store) > PENDING_ENTRY_BYTES
    )
      return;
    return { main, pending, expiresAt };
  } catch {
    return undefined;
  }
}

/** Diagnostic endpoint evidence. Retains digests only, and neither drains nor
 * expires pending records. A registered observer still has to prove live traffic. */
export async function readStoredNetworkEvidence(
  owner: TabCatalogOwner, signal: AbortSignal, live: () => boolean,
  readCompletedState?: () => TabMediaState | undefined,
): Promise<{
  pending: string; catalog: string; observedAt: number; expiresAt: number;
  completedCatalog?: 'current' | 'changed' | 'pending';
} | undefined> {
  if (!validConsumedMainOwner(owner) || signal.aborted || !live() ||
      !isWorkerTabSourcesLocallySettled(owner.tabId)) return;
  const headKey = key(owner.tabId);
  const sourceKeys = [headKey, mainWorldSnapshotKey(owner.tabId), pendingNetworkAssetKey(owner.tabId)];
  const slots = tabCatalogKeys(owner.tabId);
  const locks = globalThis.navigator?.locks;
  if (typeof locks?.request !== 'function' || typeof locks.query !== 'function') return;
  const { request, query } = locks;
  const watch = watchSessionSources([...sourceKeys, ...slots]);
  if (!watch) return;
  const current = () => !signal.aborted && live() && globalThis.navigator?.locks === locks &&
    locks.request === request && locks.query === query && isWorkerTabSourcesLocallySettled(owner.tabId) && watch.current();
  const digest = async (value: unknown) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
      (byte) => byte.toString(16).padStart(2, '0')).join('');
  };
  try {
    signal.addEventListener('abort', watch.release, { once: true });
    if (!current()) return;
    const evidence = await locks.request(SESSION_MUTATION_LOCK, { mode: 'shared', ifAvailable: true }, async (lock) => {
      if (!lock || lock.name !== SESSION_MUTATION_LOCK || lock.mode !== 'shared' || !current()) return;
      const raw = await watch.read(sourceKeys);
      if (!current()) return;
      const now = Date.now();
      const paired = decodeWorkerTabSources(owner, raw, now);
      const headValue = raw[headKey];
      const slot: unknown = isCatalogHead(headValue) ? Object.getOwnPropertyDescriptor(headValue, 'catalogSlot')?.value : undefined;
      if (!paired || (slot !== 0 && slot !== 1)) return;
      const body = (await watch.read([slots[slot]]))[slots[slot]];
      if (!current()) return;
      const { head, catalog } = validateTabCatalogRecords(headValue, body, owner, {
        state: validTabCatalogMetadata, assets: validTabCatalogAssets,
      });
      const completed = readCompletedState?.();
      let completedCatalog: 'current' | 'changed' | 'pending' | undefined;
      if (completed) {
        const matches = sameSessionSnapshot(completed, { ...head.state, assets: catalog.assets }, {
          allowUndefined: true, ignoreObjectKeyOrder: true,
        });
        if (!matches) completedCatalog = 'changed';
        else completedCatalog = paired.pending?.length ? 'pending' : 'current';
      }
      const network = catalog.assets.filter((asset) => asset.detectedBy.includes('network'));
      const protectedAssets = captureProtectedAssetIds(head.state.sourceCapture);
      let expiresAt = paired.expiresAt;
      for (const asset of network) {
        if (protectedAssets.has(asset.id)) continue;
        // Reconciliation expires an item only after its full retention window.
        // A byte-identical catalog can cross that boundary without a write.
        const lastObservedAt = asset.lastObservedAt ?? asset.discoveredAt;
        const deadline = Math.floor(lastObservedAt + NETWORK_ASSET_TTL_MS) + 1;
        if (!Number.isSafeInteger(deadline)) return;
        expiresAt = Math.min(expiresAt, deadline);
      }
      if (now >= expiresAt || estimateSessionBytes(network) > PENDING_ENTRY_BYTES) return;
      const [pending, catalogDigest, queuedLocks] = await Promise.all([
        digest(paired.pending ?? null), digest(network), locks.query(),
      ]);
      const after = Date.now();
      if (!current() || !Number.isSafeInteger(after) || after < now || after >= expiresAt ||
          !Array.isArray(queuedLocks.pending) || queuedLocks.pending.some(({ name }) => name === lock.name)) return;
      return { pending, catalog: catalogDigest, observedAt: after, expiresAt,
        ...(completedCatalog && { completedCatalog }) };
    });
    const after = Date.now();
    if (evidence && current() && after >= evidence.observedAt && after < evidence.expiresAt) return evidence;
  } catch {
    return undefined;
  } finally {
    signal.removeEventListener('abort', watch.release);
    watch.release();
  }
}

/** Record a fresh, certified absence alongside the asset rows. Never use an
 * empty read to remove or hide a previously usable asset snapshot. */
export async function saveEmptyMainWorldSource(
  owner: ConsumedMainOwner,
  providerIdentity: string,
  certificate: MainCertificate,
  assertFreshManifestOwner: () => void,
  previousEstimate?: MainWorldSnapshotEstimate,
): Promise<void> {
  retireEmptyMainWorldSource(owner.tabId);
  if (
    !validConsumedMainOwner(owner) ||
    !validEmptyMainProvider(owner.pageUrl, providerIdentity) ||
    certificate.complete !== true ||
    certificate.pageUrl !== owner.pageUrl
  )
    return;
  const storageKey = mainWorldSnapshotKey(owner.tabId);
  const routeKey = siteMediaRouteKey(owner.pageUrl);
  const { pageUrl, documentId, mediaEpoch } = owner;
  const estimate = previousMainWorldEstimate(owner.tabId, previousEstimate);
  // An optional hinted reservation does not spend a fresh-read attempt.
  for (let attempt = estimate ? -1 : 0; attempt < 3; attempt++) {
    const hint = attempt < 0 ? estimate : undefined;
    let admitted = false;
    try {
      const expected = {
        pageUrl,
        documentId,
        mediaEpoch,
        providerIdentity,
        revision: crypto.randomUUID(),
      };
      const maxBytes = Math.min(
        DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationBytes,
        hint
          ? hint.bytesWithoutEmptySource + estimateSessionBytes({ emptySource: expected }) - 2
          : estimateSessionBytes({
              [storageKey]: { ...await getMainWorldSnapshotStore(owner.tabId), emptySource: expected },
            }),
      );
      const committed = await budgetedSessionStorage.updatePreparedWithSnapshot(
        { writeClass: 'observation', maxBytes },
        () => [storageKey],
        (current) => {
          const raw = current[storageKey];
          if (raw !== undefined && !isPersistedMainWorldAssetSnapshotStore(raw)) return;
          const entries = raw?.entries ?? [];
          if (
            entries.length > MAX_MAIN_WORLD_SNAPSHOTS_PER_TAB ||
            entries.some((entry) => sourceSnapshotMatches(entry, routeKey, documentId))
          )
            return;
          return {
            [storageKey]: {
              version: MAIN_WORLD_SNAPSHOT_STORE_VERSION,
              entries,
              emptySource: expected,
            },
          };
        },
        assertFreshManifestOwner,
        hint ? () => { admitted = true; } : undefined,
      );
      const stored = committed[storageKey];
      const binding = isPersistedMainWorldAssetSnapshotStore(stored)
        ? readEmptyMainBinding(owner, stored.emptySource)
        : undefined;
      if (binding?.revision === expected.revision && binding.providerIdentity === providerIdentity)
        retainMainCertificate(owner.tabId, binding, certificate, true);
      return;
    } catch (error) {
      // Optional source evidence must not block an ordinary scan or save.
      if (!retryMainWorldReservation(error, hint !== undefined, admitted)) return;
    }
  }
}

export async function saveMainWorldAssetSnapshot(
  tabId: number,
  pageUrl: string,
  mediaEpoch: number,
  assets: readonly MediaAsset[],
  documentId?: string,
  providerIdentity?: string,
  assertFreshManifestOwner?: () => void,
  certificate?: MainCertificate,
  previousEstimate?: MainWorldSnapshotEstimate,
): Promise<MediaAsset[]> {
  if (assets.length === 0) {
    return getMainWorldAssetSnapshot(tabId, pageUrl, mediaEpoch, documentId, providerIdentity);
  }
  const storageKey = mainWorldSnapshotKey(tabId);
  const metadata = {
    pageUrl,
    routeKey: siteMediaRouteKey(pageUrl),
    mediaEpoch,
    ...(documentId ? { documentId } : {}),
    ...(providerIdentity ? { providerIdentity } : {}),
  };
  const freshSources =
    assertFreshManifestOwner && documentId
      ? consumedMainAssetUrls(pageUrl, providerIdentity, assets)
      : undefined;
  // The caller owns the source until settlement. Preflight reads/estimates are
  // not a physical heap budget; no queued merged projection is created here.
  // A concurrent writer may enlarge the record before we acquire the mutation
  // lock. Retry only the rejected envelope, never an accepted native write.
  const estimate = previousMainWorldEstimate(tabId, previousEstimate);
  for (let attempt = estimate ? -1 : 0; attempt < 3; attempt++) {
    const hint = attempt < 0 ? estimate : undefined;
    const maxBytes = Math.min(
      DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationBytes,
      (hint?.bytes ?? estimateSessionBytes({ [storageKey]: await getMainWorldSnapshotStore(tabId) })) +
        estimateSessionBytes({ ...metadata, assets, validatedAt: Date.now() }) +
        512,
    );
    let selected: PersistedMainWorldAssetSnapshot | undefined;
    let preserved: readonly MediaAsset[] | undefined;
    let admitted = false;
    try {
      const committed = await budgetedSessionStorage.updatePreparedWithSnapshot(
        { writeClass: 'observation', maxBytes },
        () => [storageKey],
        (current) => {
          const store = decodeMainWorldSnapshotStore(current[storageKey]);
          const previous = findMainWorldSnapshot(
            store.entries,
            pageUrl,
            documentId,
            providerIdentity,
          );
          if (!assertFreshManifestOwner && documentId) {
            preserved = mainWorldAssetsProtectedFromReplay(tabId, store, previous, {
              routeKey: metadata.routeKey,
              documentId,
              mediaEpoch,
              ...(providerIdentity ? { providerIdentity } : {}),
            });
            if (preserved) return undefined;
          }
          let merged: MediaAsset[];
          if (assertFreshManifestOwner) {
            // Use only the fresh provider's sources for representations it covered.
            merged = mergeValidatedMainWorldAssets(previous?.assets ?? [], assets);
          } else {
            const assetMap = new Map((previous?.assets ?? []).map((asset) => [asset.id, asset]));
            for (const asset of assets) {
              const old = assetMap.get(asset.id);
              assetMap.set(asset.id, old ? mergeMediaAssets(old, asset) : { ...asset });
            }
            merged = [...assetMap.values()];
          }
          const effectiveProviderIdentity = providerIdentity ?? previous?.providerIdentity;
          const selectedAssets = merged
            .sort((left, right) => right.discoveredAt - left.discoveredAt)
            .slice(0, MAX_ASSETS_PER_TAB);
          const consumed =
            freshSources?.size === selectedAssets.length &&
            selectedAssets.every((asset) => freshSources.get(asset.id) === asset.url) &&
            consumedMainAssetUrls(pageUrl, providerIdentity, selectedAssets);
          let consumedRevision: string | undefined;
          if (consumed) {
            try {
              consumedRevision = crypto.randomUUID();
            } catch {
              // Optional evidence cannot block the ordinary snapshot write.
            }
          }
          selected = {
            ...metadata,
            ...(effectiveProviderIdentity ? { providerIdentity: effectiveProviderIdentity } : {}),
            assets: selectedAssets,
            validatedAt: Date.now(),
            ...(consumedRevision
              ? {
                  consumedSource: {
                    revision: consumedRevision,
                    count: selectedAssets.length,
                    ...(certificate?.complete && certificate.pageUrl === pageUrl && {
                      certified: true as const,
                    }),
                  },
                }
              : {}),
          };
          return {
            [storageKey]: {
              version: MAIN_WORLD_SNAPSHOT_STORE_VERSION,
              entries: compactManifestHistory(
                [selected, ...store.entries.filter((entry) => entry !== previous)].slice(
                  0,
                  MAX_MAIN_WORLD_SNAPSHOTS_PER_TAB,
                ),
              ),
            },
          };
        },
        assertFreshManifestOwner,
        hint ? () => { admitted = true; } : undefined,
      );
      if (preserved) return preserved.map((asset) => ({ ...asset }));
      // Return the actual committed projection, not a rejected/reduced proposal.
      const snapshot = decodeMainWorldSnapshotStore(committed[storageKey]).entries.find(
        (entry) =>
          entry.pageUrl === selected?.pageUrl &&
          entry.documentId === selected?.documentId &&
          entry.providerIdentity === selected?.providerIdentity &&
          entry.validatedAt === selected?.validatedAt,
      );
      rememberConsumedMainCertificate(tabId, snapshot, selected, certificate);
      return snapshot?.assets.map((asset) => ({ ...asset })) ?? [];
    } catch (error) {
      if (attempt === 2 || !retryMainWorldReservation(error, hint !== undefined, admitted)) throw error;
    }
  }
  throw new Error(SESSION_WRITE_BUSY_MESSAGE);
}

export async function clearMainWorldAssetSnapshot(tabId: number): Promise<void> {
  try {
    await budgetedSessionStorage.remove(mainWorldSnapshotKey(tabId));
  } finally {
    consumedMainCertificates.delete(tabId);
  }
}

export interface RouteTransitionStateOptions {
  preserveSourceCapture?: boolean;
  now?: number;
}

/**
 * Build the only state that may be shown while a document or SPA route is
 * changing. Route-scoped assets, media elements and errors must never leak into
 * the next video; a deliberately preserved reload capture is the sole exception.
 */
export function createRouteTransitionState(
  tabId: number,
  pageUrl: string,
  pageTitle: string,
  current?: TabMediaState,
  options: RouteTransitionStateOptions = {},
): TabMediaState {
  return {
    tabId,
    pageUrl,
    pageTitle,
    scannedAt: options.now ?? Date.now(),
    status: 'scanning',
    assets: [],
    mediaElements: [],
    ...(options.preserveSourceCapture && current?.sourceCapture
      ? { sourceCapture: current.sourceCapture }
      : {}),
  };
}

type TabCatalogDocument = Pick<TabCatalogOwner, 'documentId' | 'pageUrl'>;
type CatalogSlotSelection = TabCatalogDocument & { tabId: number; slot: 0 | 1 };

// A selection only chooses native read keys. It does not retain a catalog
// body or confer authority on the result of the next read.
const selectedCatalogSlots = new WeakMap<object, CatalogSlotSelection>();

function rememberCatalogSlot(state: TabMediaState, owner: TabCatalogOwner, slot: 0 | 1): void {
  selectedCatalogSlots.set(state, { tabId: owner.tabId, documentId: owner.documentId, pageUrl: owner.pageUrl, slot });
}

export function getTabState(
  tabId: number,
  expectedDocument?: TabCatalogDocument,
): Promise<TabMediaState | undefined> {
  return readTabState(tabId, expectedDocument);
}

/** Read from native storage even when an older legacy value is still cached.
 * Scoped catalog heads must match the document. Legacy records carry no owner. */
export function readTabStateForDockPublication(
  tabId: number,
  expectedDocument?: TabCatalogDocument,
  previous?: TabMediaState,
): Promise<TabMediaState | undefined> {
  const selection = previous && selectedCatalogSlots.get(previous);
  const slot = selection?.tabId === tabId && (!expectedDocument ||
    (selection.documentId === expectedDocument.documentId && selection.pageUrl === expectedDocument.pageUrl))
    ? selection.slot : undefined;
  return readTabState(tabId, expectedDocument, undefined, slot, true);
}

type TabStateWithCatalogOwner = {
  state: TabMediaState | undefined;
  owner?: TabCatalogOwner;
};

export async function getTabStateWithCatalogOwner(
  tabId: number,
  previous?: TabStateWithCatalogOwner,
): Promise<TabStateWithCatalogOwner> {
  const selection = previous && selectedCatalogSlots.get(previous);
  let owner: TabCatalogOwner | undefined;
  const state = await readTabState(tabId, undefined, (verified) => {
    owner = verified;
  }, selection?.tabId === tabId ? selection.slot : undefined);
  const observed = { state, ...(owner && { owner }) };
  const selected = state && selectedCatalogSlots.get(state);
  if (selected) selectedCatalogSlots.set(observed, selected);
  return observed;
}

async function readTabState(
  tabId: number,
  expectedDocument?: TabCatalogDocument,
  onOwner?: (owner: TabCatalogOwner) => void,
  slotHint?: 0 | 1,
  dockPublication = false,
): Promise<TabMediaState | undefined> {
  ensureCacheInvalidation();
  const cached = expectedDocument || dockPublication ? undefined : memoryCache.get(tabId);
  if (cached) return structuredClone(cached);
  const generation = cacheGeneration;
  const storageKey = key(tabId);
  const selected = slotHint === undefined ? undefined : { slot: slotHint, key: tabCatalogKeys(tabId)[slotHint] };
  const stored = await budgetedSessionStorage.get(selected ? [storageKey, selected.key] : storageKey);
  const head = stored[storageKey];
  if (isCatalogHead(head)) {
    return readCatalogTabState(tabId, head, expectedDocument, onOwner,
      selected && { slot: selected.slot, body: stored[selected.key] });
  }
  if (expectedDocument && !dockPublication) return undefined;
  if (
    !validTabCatalogState(head) ||
    head.tabId !== tabId ||
    (expectedDocument && head.pageUrl !== expectedDocument.pageUrl)
  ) return undefined;
  const state = { ...head, assets: head.assets.map(stripPersistedImageBody) };
  if (!dockPublication) rememberTabState(state, generation);
  return state;
}

function isCatalogHead(value: unknown): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    (value as Record<string, unknown>).schema === 'foxfetch-tab-head'
  );
}

/** A logical persisted view, not authorization to restore a task. The consuming
 * background operation must still check the current document/player owner.
 * Do not cache split records until cross-context invalidation is integrated.
 */
async function readCatalogTabState(
  tabId: number,
  initialHead: unknown,
  expectedDocument?: TabCatalogDocument,
  onOwner?: (owner: TabCatalogOwner) => void,
  initialPair?: { slot: 0 | 1; body: unknown },
): Promise<TabMediaState | undefined> {
  const storageKey = key(tabId);
  const slots = tabCatalogKeys(tabId);
  for (let attempt = 0; attempt < 2; attempt++) {
    const head =
      attempt === 0 ? initialHead : (await budgetedSessionStorage.get(storageKey))[storageKey];
    if (head === undefined) return undefined;
    // A concurrent legacy writer is supported without rewriting either format.
    if (!isCatalogHead(head)) {
      if (expectedDocument) return undefined;
      if (!validTabCatalogMetadata(head) || !validTabCatalogAssets((head as TabMediaState).assets))
        throw new Error('Invalid concurrent legacy tab state');
      const legacy = head as TabMediaState;
      if (legacy.tabId !== tabId) throw new Error('Tab state owner mismatch');
      return { ...legacy, assets: legacy.assets.map(stripPersistedImageBody) };
    }
    const owner = head.owner as TabCatalogOwner | undefined;
    if (
      expectedDocument &&
      (owner?.tabId !== tabId || owner.documentId !== expectedDocument.documentId ||
        owner.pageUrl !== expectedDocument.pageUrl)
    ) return undefined;
    const slot = head.catalogSlot;
    let body: unknown;
    if (attempt === 0 && initialPair && initialPair.slot === slot) {
      // The old read only chose the keys. Both records came from this read.
      body = initialPair.body;
    } else {
      // A later publication may have switched slots since the initial read.
      const selected = slot === 0 || slot === 1 ? slots[slot] : undefined;
      const current = await budgetedSessionStorage.get(selected ? [storageKey, selected] : storageKey);
      if (!sameSessionSnapshot(
        { value: head }, { value: current[storageKey] }, { allowUndefined: true, ignoreObjectKeyOrder: true },
      )) continue;
      body = selected && current[selected];
    }
    if (!owner || owner.tabId !== tabId) throw new Error('Tab catalog owner mismatch');
    if (slot !== 0 && slot !== 1) throw new Error('Invalid tab catalog slot');
    const state = decodeTabCatalogRecords(head, body, owner, {
      state: validTabCatalogMetadata,
      assets: validTabCatalogAssets,
    });
    rememberCatalogSlot(state, owner, slot);
    onOwner?.({ ...owner });
    return state;
  }
  throw new Error('Tab catalog changed while reading; retry resource detection');
}

/** Caller holds the tab mutation queue so migration cannot overwrite a fresh scan. */
export async function migrateTabInlineImages(tabId: number): Promise<void> {
  if (!Number.isSafeInteger(tabId) || tabId < 0) return;
  const stored = (await budgetedSessionStorage.get(key(tabId)))[key(tabId)] as
    TabMediaState | undefined;
  // setTabState derives the write key from the record. Never leave the locked tab.
  if (stored?.tabId !== tabId || !Array.isArray(stored.assets)) return;
  const assets = stored.assets.map(stripPersistedImageBody);
  if (assets.some((asset, index) => asset !== stored.assets[index])) {
    await setTabState({ ...stored, assets });
  }
}

function persistedTabAssets(state: TabMediaState): MediaAsset[] {
  let assets = state.assets.map((asset) => {
    const safe = stripPersistedImageBody(asset);
    return safe.inlineImage
      ? { ...safe, inlineImage: { ...safe.inlineImage, tabId: state.tabId } }
      : safe;
  });
  // v0.14.0 is a discovery release. Network-observed tracks are not proof of
  // complete YouTube downloads and must not bypass the candidate-only UI.
  if (isYouTubePage(state.pageUrl)) {
    assets = assets.map((asset) =>
      asset.kind === 'image' ? asset : { ...asset, downloadable: false },
    );
  }
  return assets;
}

/** Opt-in only for a private metadata source exclusively held by the caller's
 * tab mutation queue through settlement. Ordinary setTabState keeps its
 * synchronous caller snapshot contract. The earlier source/read/estimate is
 * not covered by the origin lease; projection and capture are covered.
 */
export async function setOwnedTabState(
  state: TabMediaState,
  assertOwner: () => void,
  assertAdmission?: () => void,
): Promise<TabMediaState> {
  ensureCacheInvalidation();
  const generation = cacheGeneration;
  const storageKey = key(state.tabId);
  const committed = await budgetedSessionStorage.setPreparedWithSnapshot(
    {
      writeClass: 'observation',
      // Allow bounded per-asset tabId/downloadable metadata added below.
      maxBytes: estimateSessionBytes({ [storageKey]: state }) + state.assets.length * 128 + 1024,
    },
    () => {
      assertOwner();
      return { [storageKey]: { ...state, assets: persistedTabAssets(state) } };
    },
    assertOwner,
    assertAdmission,
  );
  const saved = committed[storageKey] as TabMediaState;
  // Native storage.set cannot be cancelled once invoked. Recheck before
  // publishing its result/cache; the caller's queued navigation owns replacement.
  assertOwner();
  rememberTabState(saved, generation);
  runtimePerformance.count('tab.legacyCommitted');
  return saved;
}

export async function setTabState(state: TabMediaState): Promise<TabMediaState> {
  ensureCacheInvalidation();
  const generation = cacheGeneration;
  state.assets = persistedTabAssets(state);
  // The caller can mutate its object while the native write is pending. Keep
  // cache/return value identical to the owned snapshot submitted for persistence.
  // Strip image bodies above before copying to avoid cloning embedded payloads.
  const storageKey = key(state.tabId);
  const committed = await budgetedSessionStorage.setWithSnapshot({ [storageKey]: state });
  state = committed[storageKey] as TabMediaState;
  rememberTabState(state, generation);
  runtimePerformance.count('tab.legacyCommitted');
  return state;
}

/** Private source held by the caller's tab queue until settlement. Only a
 * caller with verified current document ownership may adopt this new format.
 * Legacy writers remain readable and may replace the head with full state.
 */
function sameAgentCatalogAtPreviousScanTime(
  previous: Omit<TabMediaState, 'assets'>,
  proposed: Omit<TabMediaState, 'assets'>,
): boolean {
  return previous.scannedAt <= proposed.scannedAt && sameSessionSnapshot(
    { ...proposed, scannedAt: previous.scannedAt },
    previous,
    { allowUndefined: true, ignoreObjectKeyOrder: true },
  );
}

/** Compare the proposed persisted body. The caller separately verifies the
 * catalog owner, the live document and the current storage revision. */
export function sameAgentCatalogProjection(previous: TabMediaState, proposed: TabMediaState): boolean {
  if (proposed.status !== 'ready') return false;
  const projected = { ...proposed, assets: persistedTabAssets(proposed) };
  return sameAgentCatalogAtPreviousScanTime(previous, projected);
}

/** A quota failure can still fit a small head update. Never replace a newer scan,
 * adopt an unverified owner or allocate a second catalog on this path. */
export async function settleCatalogScanQuotaError(
  pending: TabMediaState,
  documentId: string,
  assertOwner: () => void,
): Promise<TabMediaState> {
  const selected = selectedCatalogSlots.get(pending);
  if (
    pending.status !== 'scanning' || !pending.scanPendingId ||
    !selected || selected.tabId !== pending.tabId || selected.documentId !== documentId ||
    selected.pageUrl !== pending.pageUrl
  ) throw new Error('Unverified pending scan');
  const { tabId, pageUrl, mediaEpoch = 0 } = pending;
  const owner = { tabId, pageUrl, documentId, mediaEpoch };
  const headKey = key(tabId);
  const bodyKey = tabCatalogKeys(tabId)[selected.slot];
  const { assets, ...metadata } = pending;
  const next = { ...metadata, scannedAt: Date.now(), status: 'error' as const, error: SESSION_QUOTA_MESSAGE };
  delete next.scanPendingId;
  if (!validTabCatalogMetadata(next)) throw new Error('Invalid scan error metadata');
  let catalog: unknown;
  const validators = { state: validTabCatalogMetadata, assets: validTabCatalogAssets };
  const written = await budgetedSessionStorage.updatePreparedWithSnapshot(
    { writeClass: 'observation', maxBytes: estimateSessionBytes({ [headKey]: next, owner }) + 2048 },
    () => [headKey, bodyKey],
    (items) => {
      assertOwner();
      catalog = items[bodyKey];
      const { head, catalog: body } = validateTabCatalogRecords(items[headKey], catalog, owner, validators);
      const compare = { allowUndefined: true, ignoreObjectKeyOrder: true };
      if (
        head.catalogSlot !== selected.slot ||
        !sameSessionSnapshot(head.state, metadata, compare) ||
        !sameSessionSnapshot(body.assets, assets, compare)
      ) throw new Error('Pending scan changed');
      return { [headKey]: { ...head, revision: crypto.randomUUID(), state: next } };
    },
    assertOwner,
  );
  assertOwner();
  const result = decodeTabCatalogRecords(written[headKey], catalog, owner, validators);
  rememberCatalogSlot(result, owner, selected.slot);
  memoryCache.delete(tabId);
  memoryCacheBytes.delete(tabId);
  runtimePerformance.count('tab.catalogHeadCommitted');
  return result;
}


export async function setOwnedCatalogTabState(
  state: TabMediaState,
  owner: TabCatalogOwner,
  assertOwner: () => void,
  assertAdmission?: () => void,
  onUnchangedAgentState?: () => void,
): Promise<TabMediaState> {
  const storageKey = key(state.tabId);
  const slots = tabCatalogKeys(state.tabId);
  const ownedOwner = { ...owner };
  let selectedCatalog: TabResourceCatalog | undefined;
  let reusedHead = false;
  let bodyReason:
    | 'tab.catalogBodyInitial'
    | 'tab.catalogBodyLegacy'
    | 'tab.catalogBodyOwnerChanged'
    | 'tab.catalogBodyAssetsChanged' = 'tab.catalogBodyInitial';
  const committed = await budgetedSessionStorage.updatePreparedWithSnapshot(
    {
      writeClass: 'observation',
      maxBytes:
        estimateSessionBytes({ [storageKey]: state }) +
        estimateSessionBytes(ownedOwner) * 2 +
        state.assets.length * 128 +
        4096,
    },
    () => [storageKey, ...slots],
    (current) => {
      assertOwner();
      const projected = { ...state, assets: persistedTabAssets(state) };
      if (
        !validTabCatalogState(projected) ||
        ownedOwner.tabId !== projected.tabId ||
        ownedOwner.pageUrl !== projected.pageUrl ||
        ownedOwner.mediaEpoch !== (projected.mediaEpoch ?? 0) ||
        typeof ownedOwner.documentId !== 'string' ||
        !ownedOwner.documentId ||
        ownedOwner.documentId.length > 512 ||
        !Number.isSafeInteger(ownedOwner.mediaEpoch) ||
        ownedOwner.mediaEpoch < 0
      )
        throw new Error('Invalid owned catalog state');
      const { assets: projectedAssets, ...projectedMetadata } = projected;
      const previous = current[storageKey];
      bodyReason = previous == null ? 'tab.catalogBodyInitial' : 'tab.catalogBodyLegacy';
      let oldHead: TabCatalogHead | undefined;
      let oldCatalog: TabResourceCatalog | undefined;
      let unchanged = false;
      if (isCatalogHead(previous)) {
        oldHead = previous as unknown as TabCatalogHead;
        if (oldHead.catalogSlot !== 0 && oldHead.catalogSlot !== 1)
          throw new Error('Invalid previous catalog slot');
        oldCatalog = current[slots[oldHead.catalogSlot]] as TabResourceCatalog;
        const validated = validateTabCatalogRecords(oldHead, oldCatalog, oldHead.owner, {
          state: validTabCatalogMetadata,
          assets: validTabCatalogAssets,
        });
        if (oldHead.owner.tabId !== state.tabId)
          throw new Error('Previous tab catalog owner mismatch');
        const sameOwner = sameSessionSnapshot(oldHead.owner, ownedOwner, {
          ignoreObjectKeyOrder: true,
        });
        bodyReason = sameOwner ? 'tab.catalogBodyAssetsChanged' : 'tab.catalogBodyOwnerChanged';
        unchanged =
          sameOwner &&
          sameSessionSnapshot(validated.catalog.assets, projectedAssets, {
            allowUndefined: true,
            ignoreObjectKeyOrder: true,
          });
        if (onUnchangedAgentState && unchanged && projected.status === 'ready') {
          if (sameAgentCatalogAtPreviousScanTime(oldHead.state, projectedMetadata)) {
            // A repeated Agent snapshot is not a new scan. Keep the actual
            // stored head and return its data, so any receipt binds existing storage.
            selectedCatalog = oldCatalog;
            reusedHead = true;
            return undefined;
          }
        }
      }
      // An unchanged catalog is already validated and retained below. Capture
      // all metadata, but do not clone a resource array that would be discarded.
      // Metadata aliases to resources still receive their own required snapshot.
      const snapshot = structuredClone(unchanged ? { ...projectedMetadata, assets: [] } : projected);
      const { assets, ...metadata } = snapshot;
      const slot = unchanged ? oldHead!.catalogSlot : oldHead?.catalogSlot === 0 ? 1 : 0;
      const catalogRevision = unchanged ? oldHead!.catalogRevision : crypto.randomUUID();
      const head: TabCatalogHead = {
        schema: 'foxfetch-tab-head',
        version: 1,
        owner: { ...ownedOwner },
        revision: crypto.randomUUID(),
        catalogSlot: slot,
        catalogRevision,
        state: metadata,
      };
      selectedCatalog = unchanged
        ? oldCatalog
        : {
            schema: 'foxfetch-tab-catalog',
            version: 1,
            owner: { ...ownedOwner },
            slot,
            revision: catalogRevision,
            assets,
          };
      return unchanged
        ? { [storageKey]: head }
        : [{ [slots[slot]]: selectedCatalog }, { [storageKey]: head }];
    },
    assertOwner,
    assertAdmission,
    onUnchangedAgentState ? storageKey : undefined,
  );
  assertOwner();
  // Do not populate the legacy replica with a split-format state.
  memoryCache.delete(state.tabId);
  memoryCacheBytes.delete(state.tabId);
  const head = committed[storageKey];
  const result = decodeTabCatalogRecords(head, selectedCatalog, ownedOwner, {
    state: validTabCatalogMetadata,
    assets: validTabCatalogAssets,
  });
  rememberCatalogSlot(result, ownedOwner, (head as TabCatalogHead).catalogSlot);
  if (reusedHead) {
    runtimePerformance.count('tab.catalogHeadReused');
    onUnchangedAgentState?.();
    return result;
  }
  runtimePerformance.count('tab.catalogHeadCommitted');
  runtimePerformance.count(
    'tab.catalogBodyCommitted',
    Object.hasOwn(committed, slots[0]) || Object.hasOwn(committed, slots[1]) ? 1 : 0,
  );
  if (Object.hasOwn(committed, slots[0]) || Object.hasOwn(committed, slots[1]))
    runtimePerformance.count(bodyReason);
  if (runtimePerformance.isEnabled())
    runtimePerformance.count('tab.catalogWriteBytesEstimate', estimateSessionBytes(committed));
  return result;
}

export async function mergeAgentSnapshots(
  tabId: number,
  snapshots: Array<AgentSnapshot & { frameId: number }>,
  fallback: Pick<TabMediaState, 'pageUrl' | 'pageTitle'>,
  // A caller holding the tab queue can bind metadata against the same
  // persisted state used by the merge before committing once.
  commit: (state: TabMediaState, previous: TabMediaState | undefined) => Promise<TabMediaState> =
    setTabState,
  replacedMainSources?: ReadonlyMap<string, MediaAsset>,
): Promise<TabMediaState> {
  const topFrameSnapshot = snapshots.find((snapshot) => snapshot.frameId === 0);
  const topSnapshot = topFrameSnapshot ?? snapshots[0];
  const pageUrl = topSnapshot?.pageUrl || fallback.pageUrl;
  const current = await getTabState(tabId);
  const reconciledFrameIds = new Set(snapshots.map((snapshot) => snapshot.frameId));
  const currentSnapshotAssetIds = new Set(
    snapshots.flatMap((snapshot) => snapshot.assets.map((asset) => asset.id)),
  );
  const protectedAssetIds = captureProtectedAssetIds(current?.sourceCapture);
  const now = Date.now();
  if (
    current?.pageUrl === pageUrl &&
    current.mediaEpoch != null &&
    topFrameSnapshot != null &&
    topFrameSnapshot.mediaEpoch < current.mediaEpoch
  ) {
    // A scan may finish after a same-URL player switch. Keep the newer event
    // snapshot instead of allowing the old executeScript result to roll the
    // active player and its media list backwards.
    const stable: TabMediaState = { ...current };
    delete stable.error;
    return commit({ ...stable, scannedAt: now, status: 'ready' }, current);
  }
  const mediaEpochAdvanced =
    current?.pageUrl === pageUrl &&
    current.mediaEpoch != null &&
    topFrameSnapshot != null &&
    topFrameSnapshot.mediaEpoch > current.mediaEpoch;
  const preserveManifestAcrossLifecycle =
    current?.pageUrl === pageUrl && isBilibiliVideoRoute(pageUrl);
  const preservedAuthoritativeAssets =
    current?.pageUrl === pageUrl
      ? current.assets.filter((asset) => {
          if (
            asset.detectedBy.includes('manifest') &&
            (!mediaEpochAdvanced || preserveManifestAcrossLifecycle) &&
            reconciledFrameIds.has(asset.frameId)
          ) {
            const replaced = replacedMainSources?.get(asset.id);
            const slot = replaced && mainWorldPrimarySourceSlot(replaced);
            // Ordinary omissions keep the old source. Only retire the exact
            // manifest-only row proved replaced in this media generation.
            return !(
              replaced &&
              slot &&
              current.mediaEpoch === topFrameSnapshot?.mediaEpoch &&
              asset.frameId === 0 &&
              asset.pageUrl === replaced.pageUrl &&
              asset.url === replaced.url &&
              mainWorldPrimarySourceSlot(asset) === slot &&
              asset.detectedBy.length === 1 &&
              !protectedAssetIds.has(asset.id) &&
              !currentSnapshotAssetIds.has(asset.id)
            );
          }
          return (
            asset.detectedBy.includes('network') &&
            (!mediaEpochAdvanced ||
              !reconciledFrameIds.has(asset.frameId) ||
              currentSnapshotAssetIds.has(asset.id)) &&
            (!reconciledFrameIds.has(asset.frameId) ||
              currentSnapshotAssetIds.has(asset.id) ||
              protectedAssetIds.has(asset.id) ||
              !isExpiredNetworkAsset(asset, now))
          );
        })
      : [];
  const assetMap = new Map<string, MediaAsset>(
    preservedAuthoritativeAssets.map((asset) => [asset.id, asset]),
  );
  const elementMap = new Map<string, MediaElementInfo>();

  for (const snapshot of snapshots) {
    for (const asset of snapshot.assets) {
      const normalized = { ...asset, frameId: snapshot.frameId };
      const previous = assetMap.get(normalized.id);
      assetMap.set(normalized.id, previous ? mergeMediaAssets(previous, normalized) : normalized);
    }
    for (const element of snapshot.mediaElements) {
      elementMap.set(`${snapshot.frameId}:${element.elementId}`, {
        ...element,
        frameId: snapshot.frameId,
      });
    }
  }

  const state: TabMediaState = {
    tabId,
    pageUrl,
    pageTitle: topSnapshot?.pageTitle || fallback.pageTitle,
    scannedAt: now,
    status: 'ready',
    assets: [...assetMap.values()]
      .sort((a, b) => b.discoveredAt - a.discoveredAt)
      .slice(0, MAX_ASSETS_PER_TAB),
    mediaElements: [...elementMap.values()].sort(
      (a, b) => b.lastActiveAt - a.lastActiveAt || b.visibleArea - a.visibleArea,
    ),
    ...(topFrameSnapshot
      ? {
          mediaEpoch: topFrameSnapshot.mediaEpoch,
          ...(topFrameSnapshot.activeMedia ? { activeMedia: topFrameSnapshot.activeMedia } : {}),
        }
      : {
          ...(current?.mediaEpoch == null ? {} : { mediaEpoch: current.mediaEpoch }),
          ...(current?.activeMedia ? { activeMedia: current.activeMedia } : {}),
        }),
    ...(current?.sourceCapture ? { sourceCapture: current.sourceCapture } : {}),
  };
  const artwork = validateBoundMediaArtwork(
    topFrameSnapshot ? topFrameSnapshot.artwork : current?.artwork,
    {
      ...state,
      ...(current?.pageUrl === pageUrl && current.providerIdentity
        ? { providerIdentity: current.providerIdentity }
        : {}),
    },
  );
  if (artwork) state.artwork = artwork;
  return commit(state, current);
}

export async function clearTabState(tabId: number): Promise<void> {
  memoryCache.delete(tabId);
  memoryCacheBytes.delete(tabId);
  const failures: unknown[] = [];
  // Preserve ordering behind pending mutations, but a rejected quarantine
  // removal must not skip independent tab/snapshot cleanup.
  try {
    await clearPendingNetworkAssets(tabId);
  } catch (error) {
    failures.push(error);
  }
  try {
    // Validate the scalar owner before admission; retain no queued key array.
    tabCatalogKeys(tabId);
    await budgetedSessionStorage.removePrepared(
      // Four canonical names for a safe-integer tab ID fit this fixed envelope.
      { writeClass: 'observation', maxBytes: 1024 },
      () => [key(tabId), mainWorldSnapshotKey(tabId), ...tabCatalogKeys(tabId)],
    );
  } catch (error) {
    failures.push(error);
  } finally {
    consumedMainCertificates.delete(tabId);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Tab state cleanup failed');
}
import { stripPersistedImageBody } from '../detector/inline-images';
