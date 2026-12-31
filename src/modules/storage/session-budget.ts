import { stripPersistedImageBody } from '../detector/inline-images';
import { CAPTURE_RECOVERY_KEY, captureCanExpire } from '../resolver/capture-recovery';
import {
  DEFAULT_BLOB_CAPTURE_SESSION_LIMITS,
  validateSessionSnapshot,
  type BlobCaptureSession,
} from '../resolver/capture-session';
import { tabCatalogKeyOwner } from './tab-catalog-binding';
import type { MediaAsset } from '../../shared/types';
import { sameSessionSnapshot } from './session-snapshot';
import { runtimePerformance } from '../diagnostics/runtime-performance';
import { createSessionMutationLock } from './session-mutation-lock';
import {
  createSessionGlobalAdmission,
  type SessionAdmissionLease,
} from './session-global-admission';
import {
  writePreparedSessionSnapshot,
  assertPreparedSessionWriteDescriptor,
  type PreparedSessionWriteDescriptor,
} from './prepared-session-write';

/** Estimates are for proactive budgeting only, not Chrome's quota accounting. */
export function estimateSessionBytes(value: unknown): number {
  return JSON.stringify(value)?.length * 2 || 0;
}

const HIGH_WATER = 7 * 1024 * 1024;
const TARGET = 5 * 1024 * 1024;
const RECLAIM_BATCH_SIZE = 8;
export const SESSION_QUOTA_MESSAGE =
  'Temporary storage is full. Finish active downloads, close unused media tabs, then refresh resource detection. / 临时状态存储空间不足，请等待下载完成、关闭不使用的媒体页面后刷新资源识别。';
export const SESSION_WRITE_BUSY_MESSAGE =
  'Temporary storage work is busy. Wait for the current operation to finish, then retry. / 临时状态存储操作繁忙，请等待当前操作完成后重试。';

/** Only raised by prepared update validation before any native write. */
export class SessionPreparedUpdateEnvelopeError extends Error {
  constructor() {
    super('Prepared update exceeds its reserved envelope');
    this.name = 'SessionPreparedUpdateEnvelopeError';
  }
}

export type SessionWriteClass = 'observation' | 'critical';

export interface SessionBudgetOptions {
  /** Hard cap for queued set/remove operations in this runtime. */
  maxPendingOperations?: number;
  /** UTF-16 estimate cap for queued operation snapshots in this runtime. */
  maxQueuedBytes?: number;
  /** Lower lane cap for observations so task/finalization writes retain headroom. */
  maxObservationOperations?: number;
  /** Lower lane byte cap for observations so task/finalization writes retain headroom. */
  maxObservationBytes?: number;
}

interface PreparedSessionSetDescriptor extends PreparedSessionWriteDescriptor {
  /** Set by the capture store only for unchanged, previously acknowledged terminal rows. */
  captureTerminalCandidates?: () => ReadonlySet<string>;
}

function storedCaptureIds(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value) || value.length > DEFAULT_BLOB_CAPTURE_SESSION_LIMITS.maxSessions)
    return undefined;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!record(entry) || typeof entry.id !== 'string' || !entry.id.trim() || ids.has(entry.id))
      return undefined;
    ids.add(entry.id);
  }
  return ids;
}

export const DEFAULT_SESSION_BUDGET_OPTIONS: Required<SessionBudgetOptions> = {
  // These are admission limits, not Chrome's quota. The critical lane is still
  // bounded; it only has reserved headroom for task ownership and finalization.
  maxPendingOperations: 512,
  maxQueuedBytes: 16 * 1024 * 1024,
  maxObservationOperations: 128,
  maxObservationBytes: 4 * 1024 * 1024,
};

function sessionErrorMessage(error: unknown): string | undefined {
  try {
    const message: unknown = error instanceof Error ? error.message : String(error);
    return typeof message === 'string' ? message : undefined;
  } catch {
    // Classification cannot replace an arbitrary original native rejection.
    // Unknown message data is not quota/busy authority and never permits retry.
    return undefined;
  }
}

export function isSessionQuotaError(error: unknown): boolean {
  const message = sessionErrorMessage(error);
  return (
    message !== undefined &&
    (message === SESSION_QUOTA_MESSAGE ||
      /session storage quota|quota.*bytes.*exceeded/i.test(message))
  );
}

export function isSessionWriteBusyError(error: unknown): boolean {
  const message = sessionErrorMessage(error);
  return (
    message !== undefined &&
    (message === SESSION_WRITE_BUSY_MESSAGE || /session storage work is busy/i.test(message))
  );
}

const OBSERVATION_KEY =
  /^(?:foxfetch:tab:|foxfetch:pending-network-assets:|foxfetch:main-world-assets:|foxfetch:source-capture-sessions$|foxfetch:mse-download-fallbacks$|youtubeSelectionDraftsV1$)/u;

/**
 * Unknown keys use the critical lane by default. This prevents a new task or
 * recovery record from accidentally consuming the observation reservation.
 */
export function sessionWriteClass(keys: readonly string[]): SessionWriteClass {
  return keys.length > 0 &&
    keys.every((key) => OBSERVATION_KEY.test(key) || tabCatalogKeyOwner(key) !== undefined)
    ? 'observation'
    : 'critical';
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Keep whole ownership groups: never turn ambiguous BVID/CID history into a match. */
export function compactManifestHistory<
  T extends {
    pageUrl: string;
    routeKey?: string;
    documentId?: string;
    validatedAt: number;
  },
>(entries: T[], budget = 512 * 1024): T[] {
  const sorted = [...entries].sort((a, b) => b.validatedAt - a.validatedAt);
  // Legacy entries can omit documentId, so retain every identity on the route.
  const group = (entry: T) => entry.routeKey ?? entry.pageUrl;
  const ranks = new Map<string, number>();
  for (const entry of sorted) {
    const key = group(entry);
    if (!ranks.has(key)) ranks.set(key, ranks.size);
  }
  if (ranks.size <= 1 || !(estimateSessionBytes(sorted) > budget)) return sorted;
  const prefix = (count: number) => sorted.filter((entry) => ranks.get(group(entry))! < count);
  // Session snapshots are JSON data: removing complete groups monotonically
  // reduces their encoded size. Find the largest fitting prefix, rather than
  // serializing nearly the whole manifest again for every discarded route.
  // A sole newest group is indivisible even when it exceeds the budget.
  if (budget <= 0) return prefix(1);
  let best = 1;
  let low = 2;
  let high = ranks.size - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (estimateSessionBytes(prefix(middle)) > budget) high = middle - 1;
    else {
      best = middle;
      low = middle + 1;
    }
  }
  return prefix(best);
}

/** Conservative allowlist. Task contexts, grants and current A/V assets are never evicted. */
export function reclaimableSessionValue(
  key: string,
  value: unknown,
  now: number,
  captureMarkers?: unknown,
): unknown {
  if (!Number.isSafeInteger(now) || now < 0) return value;
  if (key.startsWith('foxfetch:tab:') && record(value) && Array.isArray(value.assets)) {
    const assets = value.assets.map((asset) =>
      record(asset) && typeof asset.url === 'string'
        ? stripPersistedImageBody(asset as unknown as MediaAsset)
        : asset,
    );
    return assets.some((asset, index) => asset !== (value.assets as unknown[])[index])
      ? { ...value, assets }
      : value;
  }
  const live = (entry: unknown) =>
    // Unknown timestamps do not authorize deletion. In particular NaN and
    // -Infinity must not fall through the comparison as an expired lease.
    !record(entry) ||
    typeof entry.expiresAt !== 'number' ||
    !Number.isFinite(entry.expiresAt) ||
    entry.expiresAt > now;
  if (key === 'foxfetch:source-capture-sessions' || key === 'foxfetch:mse-download-fallbacks') {
    if (!Array.isArray(value)) return value;
    const duplicateIds = new Set<string>();
    if (key === 'foxfetch:source-capture-sessions') {
      // The capture registry preserves every original with an ambiguous ID on
      // restore. An individually valid terminal copy cannot retire its siblings.
      const seenIds = new Set<string>();
      for (const entry of value) {
        if (!record(entry) || typeof entry.id !== 'string') continue;
        if (seenIds.has(entry.id)) duplicateIds.add(entry.id);
        seenIds.add(entry.id);
      }
    }
    const canRemoveCapture = (entry: unknown) => {
      const id = record(entry) ? entry.id : undefined;
      if (
        typeof id !== 'string' ||
        duplicateIds.has(id) ||
        !captureCanExpire(entry, captureMarkers)
      )
        return false;
      try {
        validateSessionSnapshot(entry as BlobCaptureSession, DEFAULT_BLOB_CAPTURE_SESSION_LIMITS);
        return true;
      } catch {
        return false;
      }
    };
    const next = value.filter(
      (entry) =>
        live(entry) || (key === 'foxfetch:source-capture-sessions' && !canRemoveCapture(entry)),
    );
    return next.length === value.length ? value : next;
  }
  if (
    key.startsWith('foxfetch:pending-network-assets:') &&
    record(value) &&
    Array.isArray(value.entries)
  ) {
    const next = value.entries.filter(live);
    return next.length === value.entries.length ? value : { ...value, entries: next };
  }
  if (
    key.startsWith('foxfetch:main-world-assets:') &&
    record(value) &&
    Array.isArray(value.entries) &&
    value.entries.every(
      (entry) =>
        record(entry) && typeof entry.pageUrl === 'string' &&
        typeof entry.validatedAt === 'number' && Number.isFinite(entry.validatedAt) &&
        entry.validatedAt >= 0 && entry.validatedAt <= now,
    )
  ) {
    const next = compactManifestHistory(value.entries, 0);
    return next.length === value.entries.length ? value : { ...value, entries: next };
  }
  return value;
}

export interface SessionArea {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  getKeys?(): Promise<string[]>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
  getBytesInUse?(keys?: string | string[] | null): Promise<number>;
}

function positiveLimit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}

/** Covers the entire read/reclaim/commit transaction, not just storage.set.
 * Admission is still local to each manager; this is not a global queue budget.
 */
export type SessionMutationCoordinator = <T>(work: () => Promise<T>) => Promise<T>;
export type SessionGlobalReservation = (
  writeClass: SessionWriteClass,
  bytes: number,
) => Promise<SessionAdmissionLease>;

export function createSessionBudget(
  area: () => SessionArea,
  options: SessionBudgetOptions = {},
  coordinateMutation: SessionMutationCoordinator = (work) => work(),
  reserveGlobal?: SessionGlobalReservation,
) {
  const limits: Required<SessionBudgetOptions> = {
    maxPendingOperations: positiveLimit(
      options.maxPendingOperations,
      DEFAULT_SESSION_BUDGET_OPTIONS.maxPendingOperations,
    ),
    maxQueuedBytes: positiveLimit(
      options.maxQueuedBytes,
      DEFAULT_SESSION_BUDGET_OPTIONS.maxQueuedBytes,
    ),
    maxObservationOperations: positiveLimit(
      options.maxObservationOperations,
      DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationOperations,
    ),
    maxObservationBytes: positiveLimit(
      options.maxObservationBytes,
      DEFAULT_SESSION_BUDGET_OPTIONS.maxObservationBytes,
    ),
  };
  let tail: Promise<void> = Promise.resolve();
  interface PendingSet {
    snapshot: Record<string, unknown>;
    promise: Promise<void>;
    committed: Promise<Record<string, unknown>>;
    sharedResult: boolean;
  }
  let lastPending: PendingSet | undefined;
  let pendingWrites = 0;
  let retainedBytesEstimate = 0;
  let pendingOperations = 0;
  let retainedOperationBytesEstimate = 0;
  let observationOperations = 0;
  let observationBytesEstimate = 0;
  let admissionRejected = 0;
  let active = false;
  function busyError(): Error {
    admissionRejected++;
    runtimePerformance.count('session.admissionRejected');
    return new Error(SESSION_WRITE_BUSY_MESSAGE);
  }
  function reserve(writeClass: SessionWriteClass, bytes: number): () => void {
    const overGlobalLimit =
      pendingOperations >= limits.maxPendingOperations ||
      retainedOperationBytesEstimate + bytes > limits.maxQueuedBytes;
    const overObservationLimit =
      writeClass === 'observation' &&
      (observationOperations >= limits.maxObservationOperations ||
        observationBytesEstimate + bytes > limits.maxObservationBytes);
    if (overGlobalLimit || overObservationLimit) {
      throw busyError();
    }
    pendingOperations++;
    retainedOperationBytesEstimate += bytes;
    if (writeClass === 'observation') {
      observationOperations++;
      observationBytesEstimate += bytes;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      pendingOperations--;
      retainedOperationBytesEstimate -= bytes;
      if (writeClass === 'observation') {
        observationOperations--;
        observationBytesEstimate -= bytes;
      }
    };
  }
  const reclaimableKey = (key: string) =>
    key.startsWith('foxfetch:tab:') ||
    key.startsWith('foxfetch:pending-network-assets:') ||
    key.startsWith('foxfetch:main-world-assets:') ||
    key === 'foxfetch:source-capture-sessions' ||
    key === 'foxfetch:mse-download-fallbacks';
  async function reclaim(excluded: Set<string>): Promise<void> {
    const storage = area();
    runtimePerformance.count('session.reclaim');
    // Chrome 120 compatibility: older areas lack getKeys. Never cache the fallback between passes.
    const fallback = storage.getKeys ? undefined : await storage.get(null);
    const keys = (storage.getKeys ? await storage.getKeys() : Object.keys(fallback!)).filter(
      (key) => !excluded.has(key) && reclaimableKey(key),
    );
    // Read only allowlisted values in small batches. Task/grant bodies are not copied just to inspect keys.
    for (let offset = 0; offset < keys.length; offset += RECLAIM_BATCH_SIZE) {
      const batch = keys.slice(offset, offset + RECLAIM_BATCH_SIZE);
      const items = fallback
        ? Object.fromEntries(batch.map((key) => [key, fallback[key]]))
        : await storage.get(batch);
      const captureMarkers = batch.includes('foxfetch:source-capture-sessions')
        ? (fallback ?? (await storage.get(CAPTURE_RECOVERY_KEY)))[CAPTURE_RECOVERY_KEY]
        : undefined;
      for (const [key, previous] of Object.entries(items)) {
        const next = reclaimableSessionValue(key, previous, Date.now(), captureMarkers);
        if (next === previous || estimateSessionBytes(next) >= estimateSessionBytes(previous))
          continue;
        try {
          await commit(storage, { [key]: next });
        } catch (error) {
          // Another extension context may fill the remaining quota concurrently.
          if (!isSessionQuotaError(error)) throw error;
        }
        if (storage.getBytesInUse && (await storage.getBytesInUse(null)) <= TARGET) return;
      }
    }
  }
  async function commit(
    storage: SessionArea,
    items: Record<string, unknown>,
    bytes = estimateSessionBytes(items),
    assertCurrent?: () => void,
  ) {
    // No await between the synchronous owner fence and invoking native set.
    assertCurrent?.();
    runtimePerformance.count('session.write');
    runtimePerformance.count('session.writeBytesEstimate', bytes);
    try {
      await storage.set(items);
    } catch (error) {
      runtimePerformance.count('session.failure');
      throw error;
    }
  }
  async function write(
    items: Record<string, unknown>,
    bytes: number,
    assertCurrent?: () => void,
  ): Promise<Record<string, unknown>> {
    assertCurrent?.();
    const storage = area();
    const keys = Object.keys(items);
    const excluded = new Set(keys);
    if (storage.getBytesInUse) {
      const used = await storage.getBytesInUse(null);
      // Replacing existing keys can only lower this upper bound. Keep the
      // native quota fallback below even when no proactive reclaim is needed.
      if (used + bytes > HIGH_WATER) {
        const replaced = await storage.getBytesInUse(keys);
        if (used - replaced + bytes > HIGH_WATER) await reclaim(excluded);
      }
    }
    try {
      await commit(storage, items, bytes, assertCurrent);
      return items;
    } catch (error) {
      if (!isSessionQuotaError(error)) throw error;
      assertCurrent?.();
      await reclaim(excluded);
      // Bounded retry, with only expired/history data removed from the incoming write.
      const captureMarkers = keys.includes('foxfetch:source-capture-sessions')
        ? (items[CAPTURE_RECOVERY_KEY] ??
          (await storage.get(CAPTURE_RECOVERY_KEY))[CAPTURE_RECOVERY_KEY])
        : undefined;
      const reduced = Object.fromEntries(
        Object.entries(items).map(([key, value]) => [
          key,
          reclaimableSessionValue(key, value, Date.now(), captureMarkers),
        ]),
      );
      try {
        await commit(storage, reduced, estimateSessionBytes(reduced), assertCurrent);
        return reduced;
      } catch (retryError) {
        if (!isSessionQuotaError(retryError)) throw retryError;
        throw new Error(SESSION_QUOTA_MESSAGE, { cause: retryError });
      }
    }
  }
  /** The legacy synchronous-snapshot API already owns its locally bounded
   * payload before global admission. This is not a pre-capture physical cap.
   */
  async function runAdmittedCommit<T>(
    writeClass: SessionWriteClass,
    bytes: number,
    work: () => Promise<T>,
    admitted?: Promise<SessionAdmissionLease>,
  ): Promise<T> {
    if (!reserveGlobal) return work();
    const lease = await (admitted ?? reserveGlobal(writeClass, bytes));
    let result!: T;
    let failed = false;
    let primary: unknown;
    try {
      result = await lease.run(work);
    } catch (error) {
      failed = true;
      primary = error;
    }
    try {
      await lease.release();
    } catch (cleanup) {
      if (failed)
        throw new AggregateError([primary, cleanup], 'Session commit and lease release failed', {
          cause: cleanup,
        });
      throw cleanup;
    }
    if (failed) throw primary;
    return result;
  }

  function queuedGlobalAdmission(writeClass: SessionWriteClass, bytes: number) {
    if (!reserveGlobal) return undefined;
    let grant!: (lease: SessionAdmissionLease) => void;
    let deny!: (error: unknown) => void;
    const admitted = new Promise<SessionAdmissionLease>((resolve, reject) => {
      grant = resolve;
      deny = reject;
    });
    return {
      admitted,
      // Call only after synchronously registering the operation in local FIFO.
      start() {
        try {
          void Promise.resolve(reserveGlobal!(writeClass, bytes)).then(grant, deny);
        } catch (error) {
          deny(error);
        }
      },
      observe<T>(result: Promise<T>): Promise<T> {
        // Reject a no-side-effect admission failure immediately. Its queued
        // node still owns the local reservation until retirement, preventing
        // uncounted retained snapshots/closures behind a hung predecessor.
        return new Promise<T>((resolve, reject) => {
          void result.then(resolve, reject);
          void admitted.catch(reject);
        });
      },
    };
  }

  function rejectedSet(error: unknown) {
    const committed = Promise.reject<Record<string, unknown>>(error);
    const completion = committed.then(() => undefined);
    // Either public entry point may be used; its unreturned void view must
    // not create an unhandled rejection of its own.
    void completion.catch(() => undefined);
    return { committed, completion, pending: undefined };
  }

  function enqueueSet(items: Record<string, unknown>) {
    let writeClass = sessionWriteClass(Object.keys(items));
    // An already-full operation lane cannot admit any new snapshot, regardless
    // of its bytes. Refuse before JSON estimation creates a transient string.
    // reserve below still rechecks both counts and bytes after estimation,
    // including any synchronous reentrant accessor/toJSON calls.
    if (
      pendingOperations >= limits.maxPendingOperations ||
      (writeClass === 'observation' && observationOperations >= limits.maxObservationOperations)
    )
      return rejectedSet(busyError());
    const estimatedBytes = estimateSessionBytes(items);
    let release: () => void;
    try {
      release = reserve(writeClass, estimatedBytes);
    } catch (error) {
      return rejectedSet(error);
    }
    let snapshot: Record<string, unknown>;
    let bytes: number;
    try {
      snapshot = structuredClone(items);
      bytes = estimateSessionBytes(snapshot);
      const ownedClass = sessionWriteClass(Object.keys(snapshot));
      if (bytes !== estimatedBytes || ownedClass !== writeClass) {
        release();
        writeClass = ownedClass;
        release = reserve(writeClass, bytes);
      }
    } catch (error) {
      release();
      throw error;
    }
    pendingWrites++;
    retainedBytesEstimate += bytes;
    const reservation = queuedGlobalAdmission(writeClass, bytes);
    const result = tail.then(async () => {
      if (lastPending?.snapshot === snapshot) lastPending = undefined;
      pendingWrites--;
      active = true;
      try {
        return await runAdmittedCommit(
          writeClass,
          bytes,
          () => coordinateMutation(() => write(snapshot, bytes)),
          reservation?.admitted,
        );
      } finally {
        retainedBytesEstimate -= bytes;
        active = false;
        release();
      }
    });
    // The internal tail must wait for actual FIFO/native/cleanup retirement,
    // not the public early admission-rejection view.
    tail = result.then(() => undefined).catch(() => undefined);
    const committed = reservation ? reservation.observe(result) : result;
    const completion = committed.then(() => undefined);
    void completion.catch(() => undefined);
    const pending: PendingSet = { snapshot, promise: completion, committed, sharedResult: false };
    lastPending = pending;
    reservation?.start();
    return { committed, completion, pending };
  }
  function enqueuePrepared(
    descriptor: PreparedSessionWriteDescriptor,
    produce: () => Record<string, unknown>,
    submit: (snapshot: Record<string, unknown>) => Promise<void>,
  ): Promise<void> {
    lastPending = undefined;
    const { writeClass, maxBytes, purpose } = descriptor;
    const ownedDescriptor = { writeClass, maxBytes, ...(purpose === undefined ? {} : { purpose }) };
    let release: () => void;
    try {
      assertPreparedSessionWriteDescriptor(ownedDescriptor);
      if (!reserveGlobal) throw new Error('Session global reservation unavailable');
      release = reserve(writeClass, maxBytes);
    } catch (error) {
      return Promise.reject(error);
    }
    // This is a reserved upper estimate; no producer payload exists yet.
    pendingWrites++;
    retainedBytesEstimate += maxBytes;
    const reservation = queuedGlobalAdmission(writeClass, maxBytes)!;
    // Register FIFO synchronously before invoking a possibly reentrant trusted
    // reservation provider. An acquired lease covers the entire queued wait.
    const result = tail.then(async () => {
      pendingWrites--;
      active = true;
      try {
        await writePreparedSessionSnapshot(
          () => reservation.admitted,
          ownedDescriptor,
          produce,
          (snapshot) => coordinateMutation(() => submit(snapshot)),
        );
      } finally {
        active = false;
        retainedBytesEstimate -= maxBytes;
        release();
      }
    });
    tail = result.catch(() => undefined);
    const completion = reservation.observe(result);
    reservation.start();
    return completion;
  }
  return {
    /** Read and decide under the same origin mutation lock, after admission.
     * Trusted producer owns its source until settlement. Keys are produced
     * after admission (maximum eight); update is synchronous and may return
     * undefined for a read-only no-op, or up to two ordered native writes.
     * Not a multi-key native atomicity promise. On stage failure, earlier native
     * writes remain accepted; the caller must use an orphan-safe protocol.
     * The read is not a physical heap cap; maxBytes covers cumulative payloads.
     */
    updatePreparedWithSnapshot: (
      descriptor: Omit<PreparedSessionWriteDescriptor, 'purpose'>,
      produceKeys: () => readonly string[],
      update: (
        current: Record<string, unknown>,
      ) => Record<string, unknown> | readonly Record<string, unknown>[] | undefined,
      assertCurrent?: () => void,
      /** Deadline applies until the first successful native stage, not to
       * publication/owner validation after an accepted write. */
      assertAdmission?: () => void,
      /** A read-only result may return just one of the keys already read. */
      unchangedResultKey?: string,
    ): Promise<Record<string, unknown>> => {
      if ('purpose' in descriptor)
        return Promise.reject(new Error('Invalid prepared update descriptor'));
      const envelope = { writeClass: descriptor.writeClass, maxBytes: descriptor.maxBytes };
      let committed: Record<string, unknown>;
      let nativeStageAccepted = false;
      const assertBeforeCommit = () => {
        assertCurrent?.();
        if (!nativeStageAccepted) assertAdmission?.();
      };
      return enqueuePrepared(
        envelope,
        () => {
          assertBeforeCommit();
          const keys = produceKeys();
          if (
            !Array.isArray(keys) ||
            keys.length < 1 ||
            keys.length > 8 ||
            keys.some((key) => typeof key !== 'string' || key.length < 1 || key.length > 512) ||
            new Set(keys).size !== keys.length
          )
            throw new Error('Invalid prepared update keys');
          return Object.fromEntries(keys.map((key) => [key, true]));
        },
        async (selected) => {
          assertBeforeCommit();
          const keys = Object.keys(selected);
          if (unchangedResultKey !== undefined && !keys.includes(unchangedResultKey))
            throw new Error('Unchanged snapshot key was not read');
          const current = await area().get(keys);
          assertBeforeCommit();
          const proposed = update(current);
          const stages =
            proposed === undefined
              ? [
                  unchangedResultKey === undefined
                    ? current
                    : Object.hasOwn(current, unchangedResultKey)
                      ? { [unchangedResultKey]: current[unchangedResultKey] }
                      : {},
                ]
              : Array.isArray(proposed)
                ? Array.from(proposed)
                : [proposed];
          if (stages.length < 1 || stages.length > 2)
            throw new Error('Invalid prepared update sequence');
          const validate = (values: readonly unknown[]) => {
            let bytes = 0;
            for (const value of values) {
              if (!record(value)) throw new Error('Invalid prepared update result');
              const names = Object.keys(value);
              if (
                names.some((key) => !keys.includes(key)) ||
                (names.length > 0 && sessionWriteClass(names) !== envelope.writeClass)
              )
                throw new SessionPreparedUpdateEnvelopeError();
              bytes += estimateSessionBytes(value);
              if (bytes > envelope.maxBytes) throw new SessionPreparedUpdateEnvelopeError();
            }
          };
          validate(stages);
          const snapshots = structuredClone(stages) as Record<string, unknown>[];
          validate(snapshots);
          assertBeforeCommit();
          if (proposed === undefined) committed = snapshots[0]!;
          else {
            committed = {};
            for (const snapshot of snapshots) {
              const actual = await write(
                snapshot,
                estimateSessionBytes(snapshot),
                assertBeforeCommit,
              );
              nativeStageAccepted = true;
              // A reduced predecessor cannot satisfy a prebuilt successor's
              // catalog/digest reference. Do not publish that successor blindly.
              if (snapshots.length > 1 && actual !== snapshot)
                throw new Error('Prepared update sequence was reduced; retry from current storage');
              Object.assign(committed, actual);
            }
          }
        },
      ).then(() => {
        // An accepted native write cannot be undone when ownership changes.
        // Do not publish a now-stale result after lease cleanup settles.
        assertCurrent?.();
        return committed;
      });
    },
    /** Producer owns its source until settlement; do not retain a prebuilt
     * queued copy. Encoded reservation is not total physical memory. */
    setPrepared: (
      descriptor: PreparedSessionSetDescriptor,
      produce: () => Record<string, unknown>,
      onCommit?: (reduced: boolean, retiredCaptures?: ReadonlySet<string>) => void,
    ): Promise<void> => {
      const captureTerminalCandidates = descriptor.captureTerminalCandidates;
      return enqueuePrepared(descriptor, produce, async (snapshot) => {
        let proposed = snapshot;
        let retiredCaptures: Set<string> | undefined;
        const candidates = captureTerminalCandidates?.();
        if (candidates?.size) {
          const key = 'foxfetch:source-capture-sessions';
          const rows = snapshot[key];
          if (Object.keys(snapshot).length !== 1 || !Array.isArray(rows))
            throw new Error('Invalid capture terminal reconciliation');
          // Reclaim in another context and this fresh read/write use the same
          // origin mutation lock. An absent key is not a reclaimed array.
          const present = storedCaptureIds((await area().get(key))[key]);
          if (present) {
            retiredCaptures = new Set([...candidates].filter((id) => !present.has(id)));
            if (retiredCaptures.size) {
              const retired = retiredCaptures;
              proposed = {
                [key]: rows.filter(
                  (row) => !record(row) || typeof row.id !== 'string' || !retired.has(row.id),
                ),
              };
            }
          }
        }
        const committed = await write(proposed, estimateSessionBytes(proposed));
        if (retiredCaptures?.size) onCommit?.(committed !== proposed, retiredCaptures);
        else onCommit?.(committed !== proposed);
      });
    },
    /** Explicit single-consumer result; no coalescing or completed-value cache.
     * Production and capture happen after admission. Publish only the actual
     * quota-retry commit and only after lease cleanup succeeds. Caller owns
     * producer source until settlement; returned storage snapshot is independent.
     */
    setPreparedWithSnapshot: (
      descriptor: PreparedSessionWriteDescriptor,
      produce: () => Record<string, unknown>,
      /** Optional synchronous owner fence after mutation-lock waits/accounting
       * and immediately before each native set, including quota retry.
       * Does not cancel or undo an already-invoked native write.
       */
      assertCurrent?: () => void,
      /** Admission-only deadline; no post-settlement deadline cancellation. */
      assertAdmission?: () => void,
    ): Promise<Record<string, unknown>> => {
      let committed: Record<string, unknown>;
      const assertBeforeCommit = () => {
        assertCurrent?.();
        assertAdmission?.();
      };
      return enqueuePrepared(
        descriptor,
        () => {
          assertAdmission?.();
          return produce();
        },
        async (snapshot) => {
          committed = await write(snapshot, estimateSessionBytes(snapshot), assertBeforeCommit);
        },
      ).then(() => committed);
    },
    /** Explicit owned-key producer, not a change to ordinary remove's
     * synchronous capture contract. Envelope counts the key->true record.
     * Caller owns immutable source until settlement; only known owned keys.
     */
    removePrepared: (
      descriptor: Omit<PreparedSessionWriteDescriptor, 'purpose'>,
      produce: () => readonly string[],
    ): Promise<void> => {
      if ('purpose' in descriptor)
        return Promise.reject(new Error('Invalid prepared removal descriptor'));
      return enqueuePrepared(
        descriptor,
        () => {
          const keys = produce();
          if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
            throw new Error('Invalid prepared removal keys');
          }
          return Object.fromEntries(keys.map((key) => [key, true]));
        },
        (snapshot) => {
          const keys = Object.keys(snapshot);
          return area().remove(keys.length === 1 ? keys[0]! : keys);
        },
      );
    },
    /** Conditional removal under the same mutation coordinator as the fresh
     * read. The envelope covers one key, not the physical size of its stored
     * value. Predicate is synchronous and must not retain the borrowed value.
     */
    removePreparedIf: (
      descriptor: Omit<PreparedSessionWriteDescriptor, 'purpose'>,
      produceKey: () => string,
      shouldRemove: (current: unknown) => boolean,
    ): Promise<boolean> => {
      if ('purpose' in descriptor)
        return Promise.reject(new Error('Invalid prepared conditional removal descriptor'));
      let removed = false;
      return enqueuePrepared(
        descriptor,
        () => {
          const key = produceKey();
          if (typeof key !== 'string' || key.length < 1 || key.length > 512)
            throw new Error('Invalid prepared conditional removal key');
          return { [key]: true };
        },
        async (snapshot) => {
          const key = Object.keys(snapshot)[0]!;
          const current = (await area().get(key))[key];
          const decision = shouldRemove(current);
          if (typeof decision !== 'boolean') {
            // An accidentally async trusted callback must not leak a rejected
            // Promise; it still cannot authorize deletion after this rejection.
            void Promise.resolve(decision).catch(() => undefined);
            throw new Error('Conditional removal predicate must be synchronous');
          }
          if (!decision) return;
          await area().remove(key);
          removed = true;
        },
      ).then(() => removed);
    },
    /** Read a target and bounded dependencies in the same mutation work before
     * removing only the target. Admission owns key-role metadata (not stored
     * bodies); producer runs after admission. Predicate is synchronous and must
     * not retain its borrowed values. Existing single-key removal is unchanged.
     */
    removePreparedIfWithDependencies: (
      descriptor: Omit<PreparedSessionWriteDescriptor, 'purpose'>,
      produce: () => { key: string; dependencies: readonly string[] },
      shouldRemove: (current: Record<string, unknown>) => boolean,
    ): Promise<boolean> => {
      if ('purpose' in descriptor)
        return Promise.reject(new Error('Invalid prepared dependency removal descriptor'));
      let removed = false;
      return enqueuePrepared(
        descriptor,
        () => {
          const selection = produce();
          if (!selection || typeof selection !== 'object' || Array.isArray(selection))
            throw new Error('Invalid prepared dependency removal keys');
          const { key, dependencies } = selection;
          if (!Array.isArray(dependencies) || dependencies.length > 7)
            throw new Error('Invalid prepared dependency removal keys');
          const keys = [key, ...dependencies];
          if (
            keys.length > 8 ||
            keys.some((key) => typeof key !== 'string' || key.length < 1 || key.length > 512) ||
            new Set(keys).size !== keys.length
          )
            throw new Error('Invalid prepared dependency removal keys');
          // Mark roles explicitly: numeric key names can reorder in a JSON object.
          return Object.fromEntries(
            keys.map((key, index) => [key, index === 0 ? 'remove' : 'read']),
          );
        },
        async (selected) => {
          const keys = Object.keys(selected);
          const target = keys.find((key) => selected[key] === 'remove')!;
          const current = await area().get(keys);
          if (!record(current) || Object.keys(current).some((key) => !keys.includes(key)))
            throw new Error('Invalid prepared dependency removal snapshot');
          if (!Object.hasOwn(current, target) || current[target] === undefined) return;
          const decision = shouldRemove(current);
          if (typeof decision !== 'boolean') {
            void Promise.resolve(decision).catch(() => undefined);
            throw new Error('Dependency removal predicate must be synchronous');
          }
          if (decision !== true) return;
          await area().remove(target);
          removed = true;
        },
      ).then(() => removed);
    },
    /** Optional native-only enumeration; unavailable is not authority to copy
     * all stored bodies. Capture once and keep the actual storage receiver. */
    getNativeKeys: async (): Promise<string[] | undefined> => {
      lastPending = undefined;
      const storage = area();
      const getKeys = storage.getKeys;
      return typeof getKeys === 'function' ? getKeys.call(storage) : undefined;
    },
    getKeys: () => {
      lastPending = undefined;
      const storage = area();
      // Preserve selective readers through this production adapter. Older
      // Chrome still uses a fresh full-read fallback, never a cached key list.
      return storage.getKeys ? storage.getKeys() : storage.get(null).then(Object.keys);
    },
    get: (keys?: string | string[] | null) => {
      lastPending = undefined;
      return area().get(keys);
    },
    remove: (keys: string | string[]) => {
      lastPending = undefined;
      // Reserve before owning a key-list copy, just as enqueueSet does for its
      // payload. A rejected burst must not allocate another removal snapshot.
      const targetList = Array.isArray(keys) ? keys : [keys];
      let writeClass = sessionWriteClass(targetList);
      // A full operation lane cannot accept even an empty key list. Avoid
      // allocating a JSON estimate for removals that must already be refused.
      // reserve still rechecks after serialization, including reentrant calls.
      if (
        pendingOperations >= limits.maxPendingOperations ||
        (writeClass === 'observation' && observationOperations >= limits.maxObservationOperations)
      )
        return Promise.reject(busyError());
      const estimatedBytes = estimateSessionBytes(targetList);
      let release: () => void;
      try {
        release = reserve(writeClass, estimatedBytes);
      } catch (error) {
        return Promise.reject(error);
      }
      let targets: string | string[];
      let bytes: number;
      try {
        targets = Array.isArray(keys) ? structuredClone(keys) : keys;
        const ownedList = Array.isArray(targets) ? targets : [targets];
        const ownedClass = sessionWriteClass(ownedList);
        bytes = estimateSessionBytes(ownedList);
        if (bytes !== estimatedBytes || ownedClass !== writeClass) {
          release();
          writeClass = ownedClass;
          release = reserve(writeClass, bytes);
        }
      } catch (error) {
        release();
        return Promise.reject(error);
      }
      const reservation = queuedGlobalAdmission(writeClass, bytes);
      const result = tail.then(async () => {
        try {
          await runAdmittedCommit(
            writeClass,
            bytes,
            () => coordinateMutation(() => area().remove(targets)),
            reservation?.admitted,
          );
        } finally {
          release();
        }
      });
      tail = result.catch(() => undefined);
      const completion = reservation ? reservation.observe(result) : result;
      reservation?.start();
      return completion;
    },
    set: (items: Record<string, unknown>) => {
      // Only the immediately preceding not-yet-started write can share a commit.
      // No completed-value cache: another context may have changed storage since then.
      if (lastPending && sameSessionSnapshot(lastPending.snapshot, items)) {
        runtimePerformance.count('session.coalesced');
        return lastPending.promise;
      }
      return enqueueSet(items).completion;
    },
    /** Own once after local admission and return only the actually committed
     * snapshot. Result consumers never share a mutable snapshot with each other.
     * Coalesced result consumers reserve separately and receive independent
     * copies of a private committed value, never another consumer's object.
     */
    setWithSnapshot: (items: Record<string, unknown>) => {
      if (lastPending && sameSessionSnapshot(lastPending.snapshot, items)) {
        const pending = lastPending;
        let release: () => void;
        try {
          release = reserve(
            sessionWriteClass(Object.keys(pending.snapshot)),
            estimateSessionBytes(pending.snapshot),
          );
        } catch (error) {
          return Promise.reject<Record<string, unknown>>(error);
        }
        // Set before the queued write starts: even its first result consumer
        // must get a copy, keeping the canonical committed value private.
        pending.sharedResult = true;
        runtimePerformance.count('session.coalesced');
        return pending.committed.then((value) => structuredClone(value)).finally(release);
      }
      const { committed, pending } = enqueueSet(items);
      return committed.then((value) => (pending?.sharedResult ? structuredClone(value) : value));
    },
    inspect: () => ({
      pendingWrites,
      retainedBytesEstimate,
      active,
      pendingOperations,
      retainedOperationBytesEstimate,
      observationOperations,
      observationBytesEstimate,
      admissionRejected,
    }),
  };
}

/** Production adapters serialize mutation/reclamation across extension contexts.
 * Legacy snapshots reserve globally at entry after synchronous local capture;
 * prepared envelopes reserve at entry before capture. Acquired leases cover FIFO,
 * native work and cleanup; rejected FIFO nodes retain their local reservations.
 * Neither the estimate nor this API bounds upstream physical memory.
 */
// Construction only allocates local queue state; Chrome is accessed lazily.
// Let UI/content bundles discard the unused singleton reached through barrels.
export const budgetedSessionStorage = /* @__PURE__ */ createSessionBudget(
  () => chrome.storage.session,
  {},
  /* @__PURE__ */ createSessionMutationLock(() => globalThis.navigator?.locks),
  /* @__PURE__ */ createSessionGlobalAdmission(() => globalThis.navigator?.locks),
);

/** An exact native lookup for ownership checks already holding their source lock. */
export function readNativeSessionKey(key: string): Promise<Record<string, unknown>> {
  return chrome.storage.session.get(key);
}

/** The capture observer holds the origin read lock. This native read leaves
 * the writer adapter's pending admission bookkeeping alone. */
export function openCaptureHistoryStorageObservation(
  listener: Parameters<typeof chrome.storage.onChanged.addListener>[0],
) {
  const area = chrome.storage.session;
  const events = chrome.storage.onChanged;
  const get = area.get;
  events.addListener(listener);
  return {
    current: () =>
      chrome.storage.session === area &&
      area.get === get &&
      chrome.storage.onChanged === events &&
      events.hasListener(listener),
    read: () =>
      Reflect.apply(get, area, [
        ['foxfetch:source-capture-sessions', CAPTURE_RECOVERY_KEY],
      ]) as Promise<Record<string, unknown>>,
  };
}

/** Explicit diagnostics contain category totals only, never URLs, titles or credentials. */
export async function sessionStorageUsage(): Promise<Record<string, number>> {
  const storage: SessionArea = chrome.storage.session;
  const keys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
  const totals: Record<string, number> = { total: await storage.getBytesInUse!(null) };
  const categories = new Map<string, string[]>();
  for (const key of keys) {
    const category =
      tabCatalogKeyOwner(key) !== undefined
        ? 'tab-catalog'
        : ([
            'tab',
            'main-world-assets',
            'pending-network-assets',
            'merge-context',
            'source-capture-sessions',
          ].find((name) => key === `foxfetch:${name}` || key.startsWith(`foxfetch:${name}:`)) ??
          'other');
    const group = categories.get(category) ?? [];
    group.push(key);
    categories.set(category, group);
  }
  for (const [category, group] of categories)
    totals[category] = await storage.getBytesInUse!(group);
  return totals;
}
