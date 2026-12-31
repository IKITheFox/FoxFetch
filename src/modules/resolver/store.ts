import {
  budgetedSessionStorage,
  estimateSessionBytes,
  openCaptureHistoryStorageObservation,
} from '../storage/session-budget';
import { createSessionMutationLock, SESSION_MUTATION_LOCK } from '../storage/session-mutation-lock';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import {
  BlobCaptureSessionRegistry,
  type BlobCaptureSession,
  type BlobCaptureSessionOwner,
  DEFAULT_BLOB_CAPTURE_SESSION_LIMITS,
  isTerminalBlobCaptureState,
  validateSessionSnapshot,
} from './capture-session';
import {
  CAPTURE_RECOVERY_KEY,
  MAX_CAPTURE_RECOVERY_BYTES,
  CAPTURE_RECOVERY_CAPACITY_MESSAGE,
  CaptureRecoveryRequiredError,
  captureSafety,
  captureWorkerId,
  captureClosedProof,
  matchesCaptureProof,
  recoveryEnvelope,
  type CaptureOpenProof,
} from './capture-recovery';

const CAPTURE_SESSIONS_KEY = 'foxfetch:source-capture-sessions';
const withNativeCaptureRead = createSessionMutationLock(() => globalThis.navigator?.locks);

let registryPromise: Promise<BlobCaptureSessionRegistry> | undefined;
const idleMutationTail = Promise.resolve();
let mutationTail = idleMutationTail;
let committedRevision: object | undefined;
let committedObservationRevision: object | undefined;
let ownerIndex: ReadonlyMap<number, BlobCaptureSessionOwner> | undefined;
let indexedRevision: object | undefined;
let ownerInitialization: { tail: Promise<void>; result: Promise<void> } | undefined;
let retireOwner: ((owner: BlobCaptureSessionOwner) => void) | undefined;
// One borrowed native read, not a second persistent observation-body backup.
// These originals never enter the mutable resolver registry.
let preservedOriginals: unknown[] = [];
let recoveryViews: BlobCaptureSession[] = [];
let durableBodyIds = new Set<string>();
let durableTerminalRevisions = new Map<string, object>();
let recoveryStorageBlocked = false;
let acknowledgedMarkers: ReadonlyMap<string, CaptureOpenProof> | undefined;
interface LegacyTerminalOriginal {
  original: BlobCaptureSession;
  revision: object;
  extraBytes: number;
}
// Same native slots, not another persistent body backup or recovery authority.
let legacyTerminalOriginals = new Map<string, LegacyTerminalOriginal>();

let captureHistoryEpoch = {};
let captureHistoryStorage: ReturnType<typeof openCaptureHistoryStorageObservation> | undefined;
let readingCaptureHistory = false;
let captureHistoryWallTime = 0;

interface CaptureHistoryFence {
  storage: NonNullable<typeof captureHistoryStorage>;
  locks: LockManager;
  epoch: object;
  source: Promise<BlobCaptureSessionRegistry>;
  registry: BlobCaptureSessionRegistry;
}

export interface CaptureSessionHistoryObservation {
  readonly __captureSessionHistoryObservation?: never;
}

interface CaptureHistorySnapshot {
  bodyIds: string[] | undefined;
  markerIds: string[] | undefined;
  expiresAt: number;
}

const captureHistoryObservations = new WeakMap<
  CaptureSessionHistoryObservation,
  { fence: CaptureHistoryFence; snapshot: CaptureHistorySnapshot; readAt: number }
>();

function freezeLegacyOriginal(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  const seen = new WeakSet<object>();
  const pending: object[] = [value];
  while (pending.length) {
    const current = pending.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    Object.freeze(current);
    for (const key in current) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
      const child = (current as Record<string, unknown>)[key];
      if (child && typeof child === 'object' && !seen.has(child)) pending.push(child);
    }
  }
}

function recoveryBlocksOwner(value: BlobCaptureSessionRegistry, tabId: number): boolean {
  return (
    !value.getOwnerForTab(tabId) && recoveryViews.some((entry) => entry.binding.tabId === tabId)
  );
}

function selectedCapture(
  value: BlobCaptureSessionRegistry,
  tabId: number,
): BlobCaptureSession | undefined {
  return (
    value.getForTab(tabId) ??
    recoveryViews
      .filter((entry) => entry.binding.tabId === tabId)
      .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))[0]
  );
}

function recoveryView(snapshot: unknown): BlobCaptureSession | undefined {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return undefined;
  const original = snapshot as BlobCaptureSession;
  // Validate the historical body independently of an unknown version header;
  // the stripped value is never committed, adopted, or given to a resolver.
  const base = { ...original };
  delete base.captureSafety;
  try {
    validateSessionSnapshot(base, DEFAULT_BLOB_CAPTURE_SESSION_LIMITS);
  } catch {
    return undefined;
  }
  if (
    [base.id, base.binding.blobAssetId, base.binding.elementId, base.documentId].some(
      (value) => value !== undefined && value.length > 256,
    )
  )
    return undefined;
  return {
    id: base.id,
    binding: {
      tabId: base.binding.tabId,
      frameId: base.binding.frameId,
      blobAssetId: base.binding.blobAssetId,
      ...(base.binding.elementId === undefined ? {} : { elementId: base.binding.elementId }),
    },
    state: base.state,
    ...(base.documentId === undefined ? {} : { documentId: base.documentId }),
    documentEpoch: base.documentEpoch,
    ...(base.documentBoundAt === undefined ? {} : { documentBoundAt: base.documentBoundAt }),
    retiredDocumentIds: [],
    candidateOrigins: [],
    observations: [],
    resolvedAssetIds: [],
    droppedObservationCount: base.droppedObservationCount,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
    expiresAt: base.expiresAt,
    recoveryRequired: { observationCount: base.observations.length },
  };
}

function pruneRegistry(value: BlobCaptureSessionRegistry): void {
  const clean = committedRevision === value.persistenceRevision;
  const observationsClean = committedObservationRevision === value.observationRevision;
  let quarantined = false;
  for (const id of value.expiredIncompleteIds()) {
    const original = value.get(id)!;
    preservedOriginals.push(original);
    const view = recoveryView(original);
    if (view) recoveryViews.push(view);
    value.remove(id);
    quarantined = true;
  }
  // Moving an expired, already durable original into the read-only partition
  // changes RAM authority only; it never acknowledges a native terminal write.
  if (clean) committedRevision = value.persistenceRevision;
  if (observationsClean) committedObservationRevision = value.observationRevision;
  if (clean && quarantined) refreshOwnerIndex(value);
  value.pruneExpired();
}

/** One worker-local retirement sink, not an observer list or mutation authority. */
export function setCaptureSessionOwnerRetirementHandler(
  handler: (owner: BlobCaptureSessionOwner) => void,
): void {
  retireOwner = handler;
}

function installOwnerIndex(owners: readonly BlobCaptureSessionOwner[], revision: object): void {
  if (indexedRevision === revision) return;
  const next = new Map<number, BlobCaptureSessionOwner>();
  for (const owner of owners) {
    next.set(
      owner.binding.tabId,
      Object.freeze({
        ...owner,
        binding: Object.freeze({ ...owner.binding }),
      }),
    );
  }
  const previous = ownerIndex;
  ownerIndex = next;
  indexedRevision = revision;
  for (const owner of previous?.values() ?? []) {
    const current = next.get(owner.binding.tabId);
    if (
      !current ||
      !sameCaptureOwner(owner, current) ||
      current.state === 'resolved' ||
      current.state === 'failed' ||
      current.state === 'cancelled'
    ) {
      try {
        retireOwner?.(owner);
      } catch {
        // Optional worker bookkeeping cannot undo an acknowledged native write.
        // Retaining a slot is safer than pretending an in-flight owner is free.
      }
    }
  }
}

function sameCaptureOwner(left: BlobCaptureSessionOwner, right: BlobCaptureSessionOwner): boolean {
  return (
    left.id === right.id &&
    left.documentId === right.documentId &&
    left.binding.tabId === right.binding.tabId &&
    left.binding.frameId === right.binding.frameId &&
    left.binding.blobAssetId === right.binding.blobAssetId &&
    left.binding.elementId === right.binding.elementId
  );
}

function refreshOwnerIndex(value: BlobCaptureSessionRegistry): void {
  if (indexedRevision !== value.persistenceRevision)
    installOwnerIndex(projectedOwners(value), value.persistenceRevision);
}

function projectedOwners(value: BlobCaptureSessionRegistry): BlobCaptureSessionOwner[] {
  return value
    .getOwnersForTabs()
    .filter((owner) => !recoveryBlocksOwner(value, owner.binding.tabId));
}

function serializeAccess<T>(operation: () => Promise<T>): Promise<T> {
  captureHistoryEpoch = {};
  const result = mutationTail.then(operation);
  const settle = () => {
    if (mutationTail === tail) mutationTail = idleMutationTail;
  };
  const tail = result.then(settle, settle);
  mutationTail = tail;
  return result;
}

async function loadRegistry(): Promise<BlobCaptureSessionRegistry> {
  const registry = new BlobCaptureSessionRegistry();
  const stored = await budgetedSessionStorage.get([CAPTURE_SESSIONS_KEY, CAPTURE_RECOVERY_KEY]);
  const snapshots = stored[CAPTURE_SESSIONS_KEY];
  const markers = recoveryEnvelope(stored[CAPTURE_RECOVERY_KEY]);
  acknowledgedMarkers = markers
    ? new Map(markers.entries.map((entry) => [entry.captureId, entry]))
    : stored[CAPTURE_RECOVERY_KEY] === undefined
      ? new Map()
      : undefined;
  preservedOriginals = [];
  recoveryViews = [];
  durableBodyIds = new Set();
  durableTerminalRevisions = new Map();
  legacyTerminalOriginals = new Map();
  recoveryStorageBlocked = snapshots !== undefined && !Array.isArray(snapshots);
  if (!Array.isArray(snapshots)) {
    committedRevision = snapshots === undefined ? registry.persistenceRevision : undefined;
    committedObservationRevision =
      snapshots === undefined ? registry.observationRevision : undefined;
    refreshOwnerIndex(registry);
    return registry;
  }

  let clean = true;
  recoveryStorageBlocked = snapshots.length > registry.limits.maxSessions;
  const seenIds = new Set<string>();
  const duplicates = new Set<string>();
  for (const snapshot of snapshots) {
    if (snapshot && typeof snapshot === 'object' && typeof snapshot.id === 'string') {
      if (seenIds.has(snapshot.id)) duplicates.add(snapshot.id);
      seenIds.add(snapshot.id);
      durableBodyIds.add(snapshot.id);
    }
  }
  for (const snapshot of snapshots) {
    try {
      validateSessionSnapshot(snapshot as BlobCaptureSession, registry.limits);
      const session = snapshot as BlobCaptureSession;
      const safety = captureSafety(session.captureSafety);
      const proof = markers?.entries.find((entry) => entry.captureId === session.id);
      const terminal = isTerminalBlobCaptureState(session.state);
      const trusted =
        !duplicates.has(session.id) &&
        (session.captureSafety === undefined
          ? terminal
          : matchesCaptureProof(session, proof) &&
            (captureClosedProof(session) ||
              safety?.workerId === captureWorkerId() ||
              (safety?.started === false &&
                session.observations.length === 0 &&
                (session.state === 'permission_required' || session.state === 'reload_required'))));
      if (!trusted || recoveryStorageBlocked) throw new CaptureRecoveryRequiredError();
      if (session.captureSafety === undefined && terminal) freezeLegacyOriginal(session);
      const restored = registry.restore(snapshot as BlobCaptureSession);
      const unchanged = sameSessionSnapshot(restored, snapshot, { ignoreObjectKeyOrder: true });
      if (session.captureSafety === undefined && terminal) {
        // The historical FIFO read projection keeps the confirmed state/IDs.
        // Its native original remains authoritative; never sign a V2 proof or
        // acknowledge the normalized projection as if that body were committed.
        legacyTerminalOriginals.set(session.id, {
          original: session,
          revision: registry.snapshotRevision(session.id)!,
          extraBytes: Math.max(0, estimateSessionBytes(session) - estimateSessionBytes(restored)),
        });
      } else if (!unchanged) {
        registry.remove(restored.id);
        throw new CaptureRecoveryRequiredError();
      }
      if (terminal && (session.captureSafety === undefined || captureClosedProof(session)))
        durableTerminalRevisions.set(session.id, registry.snapshotRevision(session.id)!);
    } catch {
      // Preserve unknown/open originals verbatim. A metadata-only derived view
      // is not a durable failed terminal acknowledgement or a download source.
      preservedOriginals.push(snapshot);
      const view = recoveryView(snapshot);
      if (view && recoveryViews.length < registry.limits.maxSessions) recoveryViews.push(view);
      clean = false;
    }
  }
  // Duplicate/capacity normalization and subsequent expiration are changes,
  // not an acknowledgement that the normalized registry is already durable.
  committedRevision =
    clean || registry.size + preservedOriginals.length === snapshots.length
      ? registry.persistenceRevision
      : undefined;
  committedObservationRevision =
    clean || registry.size + preservedOriginals.length === snapshots.length
      ? registry.observationRevision
      : undefined;
  pruneRegistry(registry);
  refreshOwnerIndex(registry);
  return registry;
}

async function registry(): Promise<BlobCaptureSessionRegistry> {
  registryPromise ??= loadRegistry().catch((error) => {
    registryPromise = undefined;
    committedRevision = undefined;
    committedObservationRevision = undefined;
    throw error;
  });
  return registryPromise;
}

async function persist(value: BlobCaptureSessionRegistry): Promise<void> {
  if (committedRevision === value.persistenceRevision) return;
  if (recoveryStorageBlocked || value.size + preservedOriginals.length > value.limits.maxSessions)
    throw new Error(CAPTURE_RECOVERY_CAPACITY_MESSAGE);
  const desired = value.getCaptureProofs();
  const newVersionedIds = new Set(desired.map((entry) => entry.captureId));
  let legacyExtraBytes = 0;
  for (const [id, original] of legacyTerminalOriginals) {
    const revision = value.snapshotRevision(id);
    if (revision === original.revision) legacyExtraBytes += original.extraBytes;
    else if (revision && !newVersionedIds.has(id)) throw new CaptureRecoveryRequiredError();
  }
  if (
    desired.some((entry) =>
      preservedOriginals.some(
        (raw) => raw && typeof raw === 'object' && (raw as { id?: unknown }).id === entry.captureId,
      ),
    )
  )
    throw new CaptureRecoveryRequiredError();
  // Marker ACK precedes the capture body ACK. Its small ordered native write
  // never claims completeness. Terminal closure lives in that same body value.
  if (
    desired.some((proof) => !sameSessionSnapshot(acknowledgedMarkers?.get(proof.captureId), proof))
  ) {
    const acknowledged = await budgetedSessionStorage.updatePreparedWithSnapshot(
      { writeClass: 'critical', maxBytes: MAX_CAPTURE_RECOVERY_BYTES + 256 },
      () => [CAPTURE_RECOVERY_KEY],
      (current) => {
        const previous =
          current[CAPTURE_RECOVERY_KEY] === undefined
            ? { version: 2 as const, entries: [] }
            : recoveryEnvelope(current[CAPTURE_RECOVERY_KEY]);
        if (!previous) throw new CaptureRecoveryRequiredError();
        // Only previously ACKed bodies with no unknown originals authorize
        // removal of an unreferenced orphan marker. Never clean on failure.
        const entries = new Map<string, CaptureOpenProof>(
          previous.entries
            .filter((entry) => preservedOriginals.length > 0 || durableBodyIds.has(entry.captureId))
            .map((entry) => [entry.captureId, entry]),
        );
        for (const proof of desired) entries.set(proof.captureId, proof);
        const next = recoveryEnvelope({ version: 2, entries: [...entries.values()] });
        if (!next) throw new Error(CAPTURE_RECOVERY_CAPACITY_MESSAGE);
        return sameSessionSnapshot(previous, next, { ignoreObjectKeyOrder: true })
          ? undefined
          : { [CAPTURE_RECOVERY_KEY]: next };
      },
    );
    const markers = recoveryEnvelope(acknowledged[CAPTURE_RECOVERY_KEY]);
    if (!markers) throw new CaptureRecoveryRequiredError();
    acknowledgedMarkers = new Map(markers.entries.map((entry) => [entry.captureId, entry]));
  }
  // serializeAccess keeps the registry exclusively owned across admission.
  // Do not materialize another observation list while waiting for capacity.
  let submittedRevision: object | undefined;
  let submittedObservationRevision: object | undefined;
  let submittedOwners: BlobCaptureSessionOwner[] | undefined;
  let submittedIds: Set<string> | undefined;
  const submittedTerminalRevisions = new Map<string, object>();
  const terminalCandidates = new Set<string>();
  let reduced: boolean | undefined;
  const acknowledgeSubmittedBody = () => {
    if (submittedIds) durableBodyIds = submittedIds;
    durableTerminalRevisions = submittedTerminalRevisions;
    if (submittedOwners && submittedRevision) installOwnerIndex(submittedOwners, submittedRevision);
  };
  const finalization = committedObservationRevision === value.observationRevision;
  const commit = budgetedSessionStorage.setPrepared(
    {
      writeClass: finalization ? 'critical' : 'observation',
      ...(finalization ? { purpose: 'capture-finalization' as const } : {}),
      maxBytes:
        value.estimatePersistenceBytes(CAPTURE_SESSIONS_KEY) +
        legacyExtraBytes +
        preservedOriginals.reduce<number>((bytes, raw) => bytes + estimateSessionBytes(raw) + 2, 0),
      ...(durableTerminalRevisions.size
        ? { captureTerminalCandidates: () => terminalCandidates }
        : {}),
    },
    () => {
      // A retained registry reference must not sneak new observations into an
      // already reserved terminal lane while native admission was pending.
      if (finalization && committedObservationRevision !== value.observationRevision) {
        throw new Error('Capture finalization changed before submission');
      }
      const producedProofs = value.getCaptureProofs();
      if (
        producedProofs.some(
          (proof) => !sameSessionSnapshot(proof, acknowledgedMarkers?.get(proof.captureId)),
        )
      )
        throw new CaptureRecoveryRequiredError();
      const producedVersionedIds = new Set(producedProofs.map((proof) => proof.captureId));
      for (const [id, original] of legacyTerminalOriginals) {
        const revision = value.snapshotRevision(id);
        if (revision && revision !== original.revision && !producedVersionedIds.has(id))
          throw new CaptureRecoveryRequiredError();
      }
      const snapshots = [
        ...value.list().map((snapshot) => {
          if (
            snapshot.captureSafety !== undefined &&
            !matchesCaptureProof(snapshot, acknowledgedMarkers?.get(snapshot.id))
          )
            throw new CaptureRecoveryRequiredError();
          const revision = value.snapshotRevision(snapshot.id);
          if (
            revision &&
            isTerminalBlobCaptureState(snapshot.state) &&
            (snapshot.captureSafety === undefined || captureClosedProof(snapshot))
          ) {
            submittedTerminalRevisions.set(snapshot.id, revision);
            if (durableTerminalRevisions.get(snapshot.id) === revision)
              terminalCandidates.add(snapshot.id);
          }
          const original = legacyTerminalOriginals.get(snapshot.id);
          if (!original) return snapshot;
          if (revision !== original.revision) {
            if (snapshot.captureSafety === undefined) throw new CaptureRecoveryRequiredError();
            return snapshot;
          }
          if (
            snapshot.captureSafety !== undefined ||
            !value.matchesSnapshotRevision(snapshot, original.revision)
          )
            throw new CaptureRecoveryRequiredError();
          return original.original;
        }),
        ...preservedOriginals,
      ];
      submittedRevision = value.persistenceRevision;
      submittedObservationRevision = value.observationRevision;
      submittedOwners = projectedOwners(value);
      submittedIds = new Set(
        snapshots.flatMap((raw) =>
          raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string'
            ? [(raw as { id: string }).id]
            : [],
        ),
      );
      return { [CAPTURE_SESSIONS_KEY]: snapshots };
    },
    (actualReduced, retiredCaptures) => {
      reduced = actualReduced;
      if (actualReduced || !retiredCaptures?.size) return;
      if (value.persistenceRevision !== submittedRevision) {
        reduced = true;
        return;
      }
      // Only the exact unchanged proposal can acknowledge the native subset.
      for (const id of retiredCaptures) {
        value.remove(id);
        submittedIds?.delete(id);
        submittedTerminalRevisions.delete(id);
      }
      submittedRevision = value.persistenceRevision;
      submittedOwners = projectedOwners(value);
    },
  );
  try {
    await commit;
  } catch (error) {
    if (reduced === false) {
      // The body ACK can precede a failed lease release. Keep the routing
      // projection at that exact native commit while the caller still sees
      // the original error and the next full read reloads from storage.
      acknowledgeSubmittedBody();
    }
    throw error;
  }
  if (reduced || value.persistenceRevision !== submittedRevision) {
    if (!reduced) {
      // Drift cannot undo the exact submitted body and ownership that native ACKed.
      acknowledgeSubmittedBody();
    }
    // Quota reclamation or a retained registry alias may change the live set
    // during save I/O. Reload the acknowledged native body before another read
    // or publication; never clean original associations using unsubmitted tokens.
    registryPromise = undefined;
    committedRevision = undefined;
    committedObservationRevision = undefined;
    return;
  }
  // Capture the producer revision, not a revision changed during commit I/O.
  committedRevision = submittedRevision;
  committedObservationRevision = submittedObservationRevision;
  for (const [id, original] of legacyTerminalOriginals) {
    if (value.snapshotRevision(id) !== original.revision) legacyTerminalOriginals.delete(id);
  }
  // Never expose an in-memory owner change while its native write is pending.
  // On failure keep the last durable projection until a fresh restore succeeds.
  acknowledgeSubmittedBody();
}

/** A Worker epoch cannot use an old routing projection after a failed or
 * still-pending persistence handoff. Requests at the same FIFO tail share one
 * restore without retaining network payloads. */
export function initializeCaptureSessionOwners(): Promise<void> {
  if (ownerIndex && registryPromise && mutationTail === idleMutationTail) return idleMutationTail;
  if (ownerInitialization?.tail === mutationTail) return ownerInitialization.result;
  const result = serializeAccess(async () => {
    const value = await registry();
    pruneRegistry(value);
    refreshOwnerIndex(value);
  }).finally(() => {
    if (ownerInitialization?.result === result) ownerInitialization = undefined;
  });
  ownerInitialization = { tail: mutationTail, result };
  return result;
}

/** Private last-durable ownership metadata, not a general read or source body.
 * It authorizes only a later exact-owner check, never a write by itself.
 */
export function peekCaptureSessionOwnerForTab(tabId: number): BlobCaptureSessionOwner | undefined {
  return ownerIndex?.get(tabId);
}

function captureHistoryFenceCurrent(fence: CaptureHistoryFence): boolean {
  return (
    captureHistoryStorage === fence.storage &&
    fence.storage.current() &&
    navigator.locks === fence.locks &&
    captureHistoryEpoch === fence.epoch &&
    registryPromise === fence.source &&
    mutationTail === idleMutationTail &&
    !ownerInitialization &&
    indexedRevision === committedRevision &&
    committedRevision === fence.registry.persistenceRevision &&
    committedObservationRevision === fence.registry.observationRevision &&
    !recoveryStorageBlocked &&
    preservedOriginals.length === 0 &&
    recoveryViews.length === 0
  );
}

function readCaptureHistoryWallTime(): number | undefined {
  const now = Date.now();
  if (!Number.isFinite(now) || now < captureHistoryWallTime) {
    // A backward or invalid clock cannot resurrect an expired observation.
    captureHistoryEpoch = {};
    return;
  }
  captureHistoryWallTime = now;
  return now;
}

function captureHistorySnapshot(
  value: BlobCaptureSessionRegistry,
  stored: Record<string, unknown>,
  now: number,
): CaptureHistorySnapshot | undefined {
  const raw = stored[CAPTURE_SESSIONS_KEY];
  const rawMarkers = stored[CAPTURE_RECOVERY_KEY];
  const envelope =
    rawMarkers === undefined ? { entries: [] as CaptureOpenProof[] } : recoveryEnvelope(rawMarkers);
  const rows = raw === undefined ? [] : raw;
  if (
    !Number.isFinite(now) ||
    now < 0 ||
    !Array.isArray(rows) ||
    rows.length !== value.size ||
    rows.length > value.limits.maxSessions ||
    !envelope ||
    !acknowledgedMarkers ||
    envelope.entries.length !== acknowledgedMarkers.size ||
    (rawMarkers !== undefined &&
      !sameSessionSnapshot(rawMarkers, envelope, { ignoreObjectKeyOrder: true }))
  )
    return;

  const markers = new Map(envelope.entries.map((entry) => [entry.captureId, entry]));
  const bodyIds = new Set<string>();
  let expiresAt = Infinity;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || bodyIds.has(row.id))
      return;
    const session = row as BlobCaptureSession;
    const revision = value.snapshotRevision(session.id);
    if (!revision || !durableBodyIds.has(session.id)) return;
    const legacy = legacyTerminalOriginals.get(session.id);
    const exact =
      legacy?.revision === revision
        ? sameSessionSnapshot(session, legacy.original, { ignoreObjectKeyOrder: true })
        : value.matchesSnapshotRevision(session, revision, { ignoreObjectKeyOrder: true });
    if (!exact || session.expiresAt <= now) return;

    const marker = markers.get(session.id);
    if (session.captureSafety === undefined) {
      if (marker || durableTerminalRevisions.get(session.id) !== revision) return;
    } else {
      if (
        !matchesCaptureProof(session, marker) ||
        !sameSessionSnapshot(marker, acknowledgedMarkers.get(session.id), {
          ignoreObjectKeyOrder: true,
        }) ||
        durableTerminalRevisions.get(session.id) !== revision ||
        !captureClosedProof(session)
      )
        return;
      markers.delete(session.id);
    }
    bodyIds.add(session.id);
    expiresAt = Math.min(expiresAt, session.expiresAt);
  }
  if (markers.size !== 0) return;
  return {
    bodyIds: raw === undefined ? undefined : [...bodyIds],
    markerIds:
      rawMarkers === undefined ? undefined : envelope.entries.map((entry) => entry.captureId),
    expiresAt,
  };
}

/** A capture-store observation only. The caller must keep the entire Promise
 * within its deadline read, while routing and other owners prove their own work. */
export async function observeCaptureSessionHistory(
  live: () => boolean,
): Promise<CaptureSessionHistoryObservation | undefined> {
  const source = registryPromise;
  if (readingCaptureHistory || !source || mutationTail !== idleMutationTail) return;
  readingCaptureHistory = true;
  try {
    if (!live()) return;
    const storage = (captureHistoryStorage ??= openCaptureHistoryStorageObservation(
      (changes, area) => {
        if (
          area === 'session' &&
          (Object.hasOwn(changes, CAPTURE_SESSIONS_KEY) ||
            Object.hasOwn(changes, CAPTURE_RECOVERY_KEY))
        )
          captureHistoryEpoch = {};
      },
    ));
    const epoch = captureHistoryEpoch;
    const locks = navigator.locks;
    const registry = await source;
    const fence = { storage, source, locks, registry, epoch };
    const current = () => live() && captureHistoryFenceCurrent(fence);
    if (!current()) return;
    const observed = await locks.request(
      SESSION_MUTATION_LOCK,
      { mode: 'shared', ifAvailable: true },
      async (lock) => {
        if (!lock || lock.name !== SESSION_MUTATION_LOCK || lock.mode !== 'shared' || !current())
          return;
        const readAt = readCaptureHistoryWallTime();
        if (readAt === undefined) return;
        const stored = await storage.read();
        if (!current()) return;
        const snapshot = captureHistorySnapshot(registry, stored, readAt);
        if (!snapshot || !current()) return;
        const { pending } = await locks.query();
        if (!current() || !Array.isArray(pending) || pending.some(({ name }) => name === lock.name))
          return;
        return { fence, snapshot, readAt };
      },
    );
    if (!observed || !current()) return;
    const now = readCaptureHistoryWallTime();
    if (now === undefined || now >= observed.snapshot.expiresAt) return;
    const handle: CaptureSessionHistoryObservation = Object.freeze({});
    captureHistoryObservations.set(handle, observed);
    return handle;
  } catch {
    return undefined;
  } finally {
    readingCaptureHistory = false;
  }
}

export function isCaptureSessionHistoryCurrent(handle: CaptureSessionHistoryObservation): boolean {
  try {
    const observed = captureHistoryObservations.get(handle);
    if (!observed || !captureHistoryFenceCurrent(observed.fence)) return false;
    const now = readCaptureHistoryWallTime();
    return now !== undefined && now < observed.snapshot.expiresAt;
  } catch {
    return false;
  }
}

export function sameCaptureSessionHistory(
  previous: CaptureSessionHistoryObservation,
  fresh: CaptureSessionHistoryObservation,
): boolean {
  if (
    previous === fresh ||
    !isCaptureSessionHistoryCurrent(previous) ||
    !isCaptureSessionHistoryCurrent(fresh)
  )
    return false;
  const left = captureHistoryObservations.get(previous)!;
  const right = captureHistoryObservations.get(fresh)!;
  const exact = { allowUndefined: true };
  return (
    left.fence.epoch === right.fence.epoch &&
    left.fence.registry === right.fence.registry &&
    left.readAt <= right.readAt &&
    sameSessionSnapshot(left.snapshot.bodyIds, right.snapshot.bodyIds, exact) &&
    sameSessionSnapshot(left.snapshot.markerIds, right.snapshot.markerIds, exact)
  );
}

export function releaseCaptureSessionHistory(handle: CaptureSessionHistoryObservation): void {
  captureHistoryObservations.delete(handle);
}

export async function readCaptureSessions(): Promise<BlobCaptureSession[]> {
  // Readers must not observe a mutation while its operation/persistence is pending.
  return serializeAccess(async () => {
    const value = await registry();
    pruneRegistry(value);
    return [...value.list(), ...structuredClone(recoveryViews)].sort(
      (left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id),
    );
  });
}

/** Another context may already have reclaimed this terminal while the local
 * registry still owns its last ACK. Read both keys under the origin mutation
 * lock, then release it before dispatching an effect that may use the lock. */
async function matchesDurableTerminal(
  value: BlobCaptureSessionRegistry,
  expected: BlobCaptureSession,
): Promise<boolean> {
  const revision = value.snapshotRevision(expected.id);
  if (!revision || durableTerminalRevisions.get(expected.id) !== revision) return false;
  const legacy = legacyTerminalOriginals.get(expected.id);
  const original = legacy?.revision === revision ? legacy.original : expected;
  const stored = await withNativeCaptureRead(() =>
    budgetedSessionStorage.get([CAPTURE_SESSIONS_KEY, CAPTURE_RECOVERY_KEY]),
  );
  const rows = stored[CAPTURE_SESSIONS_KEY];
  if (!Array.isArray(rows) || rows.length > value.limits.maxSessions) return false;
  const matching = rows.filter(
    (row) => row && typeof row === 'object' && !Array.isArray(row) && row.id === original.id,
  );
  if (
    matching.length !== 1 ||
    !sameSessionSnapshot(matching[0], original, { ignoreObjectKeyOrder: true }) ||
    expected.expiresAt <= Date.now() ||
    value.snapshotRevision(expected.id) !== revision
  )
    return false;
  if (original.captureSafety === undefined) return true;
  const marker = recoveryEnvelope(stored[CAPTURE_RECOVERY_KEY])?.entries.find(
    (entry) => entry.captureId === original.id,
  );
  return captureClosedProof(original) && matchesCaptureProof(original, marker);
}

export async function readCaptureSessionForTab(
  tabId: number,
): Promise<BlobCaptureSession | undefined> {
  return serializeAccess(async () => {
    const value = await registry();
    pruneRegistry(value);
    const selected = selectedCapture(value, tabId);
    if (
      selected &&
      !selected.recoveryRequired &&
      isTerminalBlobCaptureState(selected.state) &&
      !(await matchesDurableTerminal(value, selected))
    )
      return undefined;
    return selected ? structuredClone(selected) : undefined;
  });
}

export async function readCaptureSessionOwnerForTab(
  tabId: number,
): Promise<BlobCaptureSessionOwner | undefined> {
  return serializeAccess(async () => {
    const value = await registry();
    pruneRegistry(value);
    return recoveryBlocksOwner(value, tabId) ? undefined : value.getOwnerForTab(tabId);
  });
}

/** Guarded effects own the registry until settled; callbacks must not reenter this store. */
export function withCurrentCaptureSession<T>(
  expected: BlobCaptureSession,
  operation: () => T | Promise<T>,
): Promise<T | undefined> {
  return serializeAccess(async () => {
    const value = await registry();
    pruneRegistry(value);
    if (expected.recoveryRequired || recoveryBlocksOwner(value, expected.binding.tabId))
      return undefined;
    if (committedRevision !== value.persistenceRevision) return undefined;
    if (!value.matchesCurrentForTab(expected)) return undefined;
    if (
      isTerminalBlobCaptureState(expected.state) &&
      (!(await matchesDurableTerminal(value, expected)) ||
        committedRevision !== value.persistenceRevision ||
        !value.matchesCurrentForTab(expected))
    )
      return undefined;
    // Retire/replacement mutations cannot overtake the accepted operation. This
    // read-only guard must not persist snapshots or reenter the registry store.
    return operation();
  });
}

/** Only a metadata UI effect may use this guard. It does not expose original
 * media to a resolver/download and never persists a fake capture terminal. */
export function withRecoveryCaptureView<T>(
  expected: BlobCaptureSession,
  operation: () => T | Promise<T>,
): Promise<T | undefined> {
  return serializeAccess(async () => {
    const value = await registry();
    if (
      !expected.recoveryRequired ||
      !sameSessionSnapshot(selectedCapture(value, expected.binding.tabId), expected)
    )
      return undefined;
    return operation();
  });
}

/** Operations own the registry until committed. Callbacks must not reenter this
 * store or mutate a retained registry after the callback settles. */
export function mutateCaptureSessions<T>(
  operation: (value: BlobCaptureSessionRegistry) => T | Promise<T>,
): Promise<T> {
  return serializeAccess(async () => {
    const value = await registry();
    try {
      if (recoveryStorageBlocked) throw new Error(CAPTURE_RECOVERY_CAPACITY_MESSAGE);
      pruneRegistry(value);
      const output = await operation(value);
      await persist(value);
      return output;
    } catch (error) {
      // Both callback and storage failures must discard uncommitted mutations.
      registryPromise = undefined;
      committedRevision = undefined;
      committedObservationRevision = undefined;
      throw error;
    }
  });
}

export async function removeCaptureSessionsForTab(tabId: number, assertOwner?: () => void): Promise<void> {
  await mutateCaptureSessions((value) => {
    assertOwner?.();
    value.removeForTab(tabId);
  });
}
