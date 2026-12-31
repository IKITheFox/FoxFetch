import type { BlobCaptureSessionOwner } from './capture-session';
import type { NetworkMediaObservation } from '../network/media-observation';

export const CAPTURE_OVERLOAD_MESSAGE =
  '媒体来源捕获请求过多，当前捕获无法完整收集，请等待后重新开始。';
export const CAPTURE_PERSISTENCE_MESSAGE =
  '媒体来源捕获信息未能保存，当前捕获无法完整收集，请等待后重新开始。';
export type CaptureObservationFailureCause = 'overload' | 'persistence';

export class CaptureObservationOverloadError extends Error {
  constructor() {
    super(CAPTURE_OVERLOAD_MESSAGE);
    this.name = 'CaptureObservationOverloadError';
  }
}

export class CaptureObservationPersistenceError extends Error {
  constructor() {
    super(CAPTURE_PERSISTENCE_MESSAGE);
    this.name = 'CaptureObservationPersistenceError';
  }
}

/** Count known scalar fields without cloning/stringifying request payloads.
 * This is a UTF-16 retained-input estimate, not native/whole-process memory.
 */
export function captureObservationInputBytes(observation: NetworkMediaObservation): number {
  const text = (value: string | undefined) => (value?.length ?? 0) * 2;
  const headers = observation.requestHeaders;
  const redirect = observation.redirect;
  return (
    512 +
    text(observation.requestId) +
    text(observation.url) +
    text(observation.method) +
    text(observation.initiator) +
    text(observation.documentId) +
    text(observation.resourceType) +
    text(observation.mime) +
    text(headers?.referer) +
    text(headers?.origin) +
    text(headers?.authorization) +
    text(headers?.accept) +
    text(redirect?.fromUrl) +
    text(redirect?.toUrl)
  );
}

interface OwnedCapture {
  owner: BlobCaptureSessionOwner;
  ownerBytes: number;
  claims: number;
  registered: boolean;
  active: number;
  retired: boolean;
  overloaded: boolean;
  cause?: CaptureObservationFailureCause;
  failure?: Promise<void> | undefined;
  failureState?: 'pending' | 'committed' | 'failed' | 'stale';
}

export interface CaptureObservationOwnerClaim {
  commit(): boolean;
  release(): void;
}

/** Worker-local identities for comparing independent reads of the same owner. */
export interface CaptureObservationHistory {
  readonly owner: object;
  readonly epoch: object;
  readonly settled: boolean;
}

export type CaptureFailureDelivery = 'committed' | 'stale';
type OwnerReference = BlobCaptureSessionOwner | string;

interface CaptureAdmissionOptions {
  maxOperations?: number;
  maxBytes?: number;
  maxOwners?: number;
  maxOwnerBytes?: number;
}

/** One background source-capture domain; no slot is released by a timeout.
 * Register exact, durable owners before use. Retirement does not cancel work.
 * This intentionally does not budget observer sniff/asset consumers or reads.
 */
export function createCaptureObservationAdmission(
  failOwnedCapture: (
    owner: BlobCaptureSessionOwner,
    cause?: CaptureObservationFailureCause,
  ) => Promise<void | CaptureFailureDelivery>,
  options: CaptureAdmissionOptions = {},
) {
  const maxOperations = limit(options.maxOperations, 64);
  const maxBytes = limit(options.maxBytes, 1024 * 1024);
  const maxOwners = limit(options.maxOwners, 8);
  const maxOwnerBytes = limit(options.maxOwnerBytes, 1024 * 1024);
  // Bounded linear lookup avoids allocating serialized identity keys before admission.
  const owners = new Set<OwnedCapture>();
  let ownerBytes = 0;
  let claims = 0;
  let operations = 0;
  let bytes = 0;
  const historyOwner = {};
  let historyEpoch: object | undefined;

  function collect(entry: OwnedCapture): void {
    if (
      (entry.retired || !entry.registered) &&
      entry.claims === 0 &&
      entry.active === 0 &&
      !entry.failure &&
      owners.delete(entry)
    )
      ownerBytes -= entry.ownerBytes;
  }

  function find(reference: OwnerReference): OwnedCapture | undefined {
    if (typeof reference !== 'string')
      return [...owners].find((entry) => sameOwner(entry.owner, reference));
    // ID compatibility is only for unambiguous callers; production uses the exact DTO.
    const matching = [...owners].filter((entry) => entry.owner.id === reference);
    const current = matching.filter((entry) => !entry.retired);
    const selected = current.length ? current : matching;
    if (selected.length > 1) throw new Error('Capture admission requires exact owner');
    return selected[0];
  }

  function available(owner: BlobCaptureSessionOwner): boolean {
    const existing = find(owner);
    if (existing) return !existing.retired;
    if (owners.size >= maxOwners) return false;
    const estimate = captureOwnerBytes(owner);
    return Number.isSafeInteger(estimate) && estimate <= maxOwnerBytes - ownerBytes;
  }

  function ensure(owner: BlobCaptureSessionOwner): OwnedCapture {
    const existing = find(owner);
    if (existing) {
      if (existing.retired) throw new Error('Capture admission owner changed');
      return existing;
    }
    if (!available(owner)) throw new CaptureObservationOverloadError();
    const estimate = captureOwnerBytes(owner);
    const entry: OwnedCapture = {
      owner: captureOwner(owner),
      ownerBytes: estimate,
      claims: 0,
      registered: false,
      active: 0,
      retired: false,
      overloaded: false,
    };
    owners.add(entry);
    ownerBytes += estimate;
    return entry;
  }

  function startFailure(entry: OwnedCapture): Promise<void> {
    historyEpoch = undefined;
    entry.failureState = 'pending';
    const pending = Promise.resolve()
      .then(() =>
        entry.cause === 'persistence'
          ? failOwnedCapture(entry.owner, 'persistence')
          : failOwnedCapture(entry.owner),
      )
      .then(
        (delivery) => {
          entry.failureState = delivery ?? 'committed';
        },
        (error: unknown) => {
          entry.failureState = 'failed';
          throw error;
        },
      );
    entry.failure = pending;
    void pending
      .finally(() => {
        if (entry.failure === pending) entry.failure = undefined;
        collect(entry);
        historyEpoch = undefined;
      })
      .catch(() => undefined);
    return pending;
  }

  function fail(entry: OwnedCapture, cause: CaptureObservationFailureCause = 'overload'): void {
    if (entry.overloaded || entry.retired || !entry.registered) return;
    // Latch before queueing the bounded notification; admitted work must recheck it.
    entry.overloaded = true;
    entry.cause = cause;
    startFailure(entry);
  }

  return {
    register(owner: BlobCaptureSessionOwner): void {
      const entry = ensure(owner);
      if (entry.registered) return;
      entry.registered = true;
      historyEpoch = undefined;
    },
    canRegister(owner: BlobCaptureSessionOwner): boolean {
      return claims < maxOwners && available(owner);
    },
    /** Reserve before a new owner is persisted; commit only the durable result.
     * Claim tokens also have a count cap, including repeated claims of one tuple.
     */
    claim(owner: BlobCaptureSessionOwner): CaptureObservationOwnerClaim {
      if (claims >= maxOwners) throw new CaptureObservationOverloadError();
      const entry = ensure(owner);
      claims++;
      entry.claims++;
      historyEpoch = undefined;
      let settled = false;
      let committed = false;
      const release = () => {
        if (settled) return;
        settled = true;
        claims--;
        entry.claims--;
        collect(entry);
        historyEpoch = undefined;
      };
      return {
        commit(): boolean {
          if (settled) return committed;
          committed = !entry.retired;
          if (committed) entry.registered = true;
          release();
          return committed;
        },
        release,
      };
    },
    retire(reference: OwnerReference): void {
      for (const entry of owners) {
        if (
          typeof reference === 'string'
            ? entry.owner.id !== reference
            : !sameOwner(entry.owner, reference)
        )
          continue;
        if (!entry.retired) historyEpoch = undefined;
        entry.retired = true;
        collect(entry);
      }
    },
    isOverloaded(reference: OwnerReference): boolean {
      return find(reference)?.overloaded ?? false;
    },
    failureStatus(reference: OwnerReference): OwnedCapture['failureState'] {
      return find(reference)?.failureState;
    },
    markOverloaded(owner: BlobCaptureSessionOwner): void {
      const entry = find(owner);
      if (entry) fail(entry);
    },
    /** The first loss owns one fixed cause, not an Error or rejected input.
     * The same bounded latch prevents resolution until real terminal delivery.
     */
    markIncomplete(owner: BlobCaptureSessionOwner, cause: CaptureObservationFailureCause): void {
      const entry = find(owner);
      if (entry) fail(entry, cause);
    },
    /** No pending queue or producer call on rejection; failure metadata is
     * coalesced only for the same exact owner, never request/range/URL data.
     */
    run<T>(
      owner: BlobCaptureSessionOwner,
      inputBytes: number,
      operation: () => Promise<T>,
    ): Promise<T> {
      const entry = find(owner);
      if (!entry || !entry.registered || entry.retired)
        return Promise.reject(new Error('Capture admission owner is not current'));
      if (
        entry.overloaded ||
        !Number.isSafeInteger(inputBytes) ||
        inputBytes < 0 ||
        operations >= maxOperations ||
        inputBytes > maxBytes - bytes
      ) {
        fail(entry);
        return Promise.reject(
          entry.cause === 'persistence'
            ? new CaptureObservationPersistenceError()
            : new CaptureObservationOverloadError(),
        );
      }
      operations++;
      bytes += inputBytes;
      entry.active++;
      historyEpoch = undefined;
      let result: Promise<T>;
      try {
        result = operation();
      } catch (error) {
        result = Promise.reject(error);
      }
      return Promise.resolve(result).finally(() => {
        operations--;
        bytes -= inputBytes;
        entry.active--;
        collect(entry);
        historyEpoch = undefined;
      });
    },
    /** Explicit recovery uses the same owner after its earlier real operation
     * settled. Failed persistence is never counted as a delivered failure.
     */
    retryFailure(reference: OwnerReference): Promise<void> {
      const entry = find(reference);
      if (!entry || entry.retired || !entry.overloaded) return Promise.resolve();
      if (entry.failure) return entry.failure;
      if (entry.failureState !== 'failed') return Promise.resolve();
      return startFailure(entry).finally(() => {
        // startFailure's observer owns retirement; this view shares real settlement.
        collect(entry);
      });
    },
    readHistoryObservation(): CaptureObservationHistory {
      return {
        owner: historyOwner,
        epoch: (historyEpoch ??= {}),
        settled:
          operations === 0 &&
          claims === 0 &&
          [...owners].every(
            (entry) =>
              !entry.failure &&
              (!entry.overloaded ||
                entry.failureState === 'committed' ||
                entry.failureState === 'stale'),
          ),
      };
    },
    inspect: () => ({
      operations,
      bytes,
      owners: owners.size,
      failures: [...owners].filter((entry) => entry.failure).length,
    }),
    inspectMetadata: () => ({ bytes: ownerBytes, claims }),
  };
}

function limit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}

function captureOwnerBytes(owner: BlobCaptureSessionOwner): number {
  return (
    256 +
    2 *
      (owner.id.length +
        (owner.documentId?.length ?? 0) +
        owner.binding.blobAssetId.length +
        (owner.binding.elementId?.length ?? 0))
  );
}

/** Only known private registry scalars cross this boundary. No observation,
 * unknown field, JSON identity copy, or mutable producer object is retained.
 */
function captureOwner(owner: BlobCaptureSessionOwner): BlobCaptureSessionOwner {
  return Object.freeze({
    id: owner.id,
    state: owner.state,
    ...(owner.documentId === undefined ? {} : { documentId: owner.documentId }),
    binding: Object.freeze({
      tabId: owner.binding.tabId,
      frameId: owner.binding.frameId,
      blobAssetId: owner.binding.blobAssetId,
      ...(owner.binding.elementId === undefined ? {} : { elementId: owner.binding.elementId }),
    }),
  });
}

function sameOwner(left: BlobCaptureSessionOwner, right: BlobCaptureSessionOwner): boolean {
  return (
    left.id === right.id &&
    left.documentId === right.documentId &&
    left.binding.tabId === right.binding.tabId &&
    left.binding.frameId === right.binding.frameId &&
    left.binding.blobAssetId === right.binding.blobAssetId &&
    left.binding.elementId === right.binding.elementId
  );
}
