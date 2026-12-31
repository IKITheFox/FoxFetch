import {
  CaptureObservationOverloadError,
  type CaptureFailureDelivery,
  type CaptureObservationHistory,
  type CaptureObservationOwnerClaim,
  type createCaptureObservationAdmission,
} from './capture-observation-admission';
import type { BlobCaptureSessionOwner } from './capture-session';

type Admission = ReturnType<typeof createCaptureObservationAdmission>;
type Fence = () => boolean;
type Failure = (owner: BlobCaptureSessionOwner) => Promise<CaptureFailureDelivery>;
type Outcome = 'committed' | 'aborted' | 'stale';

export interface CaptureObservationAdoption {
  /** Call after actual storage settlement proves the exact new owner was acknowledged. */
  commit(): boolean;
  /** Release an uncommitted claim after storage settles or the unsubmitted mutation is abandoned. */
  abort(): void;
}

interface Adoption {
  oldOwner: BlobCaptureSessionOwner;
  newOwner: BlobCaptureSessionOwner;
  claim: CaptureObservationOwnerClaim;
  fence: Fence;
  bytes: number;
  incomplete: boolean;
  retired: boolean;
  outcome?: Outcome;
  durable: Promise<Outcome>;
  resolve(outcome: Outcome): void;
  failure?: Promise<CaptureFailureDelivery> | undefined;
}

interface RoutingOptions {
  maxHandshakes?: number;
  maxBytes?: number;
}

/** Bounded document-adoption metadata, not another normal-work admission lane.
 * Unknown requests/documents never acquire a handshake. Native durability,
 * not a transport timeout or the whole parent operation, settles its claim.
 */
export function createCaptureObservationRouting(
  admission: Admission,
  options: RoutingOptions = {},
) {
  const maximum = limit(options.maxHandshakes, 8);
  const maximumBytes = limit(options.maxBytes, 1024 * 1024);
  const adoptions = new Set<Adoption>();
  let bytes = 0;
  let directFailures = 0;
  const historyOwner = {};
  let historyEpoch: object | undefined;

  function findOld(owner: BlobCaptureSessionOwner): Adoption | undefined {
    return [...adoptions].find((entry) => sameOwner(entry.oldOwner, owner));
  }

  function collect(entry: Adoption): void {
    if (entry.outcome && !entry.failure && adoptions.delete(entry)) bytes -= entry.bytes;
  }

  function settle(entry: Adoption, outcome: Outcome): void {
    entry.outcome = outcome;
    entry.resolve(outcome);
    collect(entry);
    historyEpoch = undefined;
  }

  return {
    run<T>(
      owner: BlobCaptureSessionOwner,
      documentId: string | undefined,
      inputBytes: number,
      fence: Fence,
      work: () => Promise<T>,
    ): Promise<T> {
      let started = false;
      const result = admission.run(owner, inputBytes, () => {
        started = true;
        return work();
      });
      if (!started && admission.isOverloaded(owner)) {
        const entry = findOld(owner);
        // Only an actually rejected input for this exact pending new document
        // can mark it incomplete. Old/stale events do not transfer a failure.
        if (
          entry &&
          !entry.outcome &&
          !entry.retired &&
          documentId === entry.newOwner.documentId &&
          current(fence) &&
          current(entry.fence)
        ) {
          if (!entry.incomplete) historyEpoch = undefined;
          entry.incomplete = true;
        }
      }
      return result;
    },
    beginAdoption(
      oldOwner: BlobCaptureSessionOwner,
      newOwner: BlobCaptureSessionOwner,
      fence: Fence,
    ): CaptureObservationAdoption {
      if (
        !sameBinding(oldOwner, newOwner) ||
        !newOwner.documentId ||
        oldOwner.documentId === newOwner.documentId ||
        !current(fence)
      )
        throw new Error('Capture document adoption is not current');
      if (findOld(oldOwner)) throw new Error('Capture document adoption is already owned');
      const estimate = ownerBytes(oldOwner) + ownerBytes(newOwner) + 512;
      if (
        adoptions.size >= maximum ||
        !Number.isSafeInteger(estimate) ||
        estimate > maximumBytes - bytes
      ) {
        admission.markOverloaded(oldOwner);
        throw new CaptureObservationOverloadError();
      }
      let claim: CaptureObservationOwnerClaim;
      try {
        claim = admission.claim(newOwner);
      } catch (error) {
        if (error instanceof CaptureObservationOverloadError) admission.markOverloaded(oldOwner);
        throw error;
      }
      let resolve!: (outcome: Outcome) => void;
      const durable = new Promise<Outcome>((done) => {
        resolve = done;
      });
      const entry: Adoption = {
        oldOwner: capture(oldOwner),
        newOwner: capture(newOwner),
        claim,
        fence,
        bytes: estimate,
        incomplete: false,
        retired: false,
        durable,
        resolve,
      };
      adoptions.add(entry);
      bytes += estimate;
      historyEpoch = undefined;
      return {
        commit(): boolean {
          if (entry.outcome) return entry.outcome === 'committed';
          if (entry.retired || !current(entry.fence)) {
            admission.retire(entry.newOwner);
            entry.claim.release();
            settle(entry, 'stale');
            return false;
          }
          if (!entry.claim.commit()) {
            settle(entry, 'stale');
            return false;
          }
          // Latch synchronously, before resolving durability or starting analysis.
          if (entry.incomplete) admission.markOverloaded(entry.newOwner);
          settle(entry, 'committed');
          return true;
        },
        abort(): void {
          if (entry.outcome) return;
          entry.claim.release();
          settle(entry, entry.retired ? 'stale' : 'aborted');
        },
      };
    },
    fail(owner: BlobCaptureSessionOwner, failExact: Failure): Promise<CaptureFailureDelivery> {
      const entry = findOld(owner);
      if (!entry?.incomplete) {
        directFailures++;
        historyEpoch = undefined;
        let pending: Promise<CaptureFailureDelivery>;
        try {
          pending = Promise.resolve(failExact(owner));
        } catch (error) {
          pending = Promise.reject(error);
        }
        return pending.finally(() => {
          directFailures--;
          historyEpoch = undefined;
        });
      }
      if (entry.failure) return entry.failure;
      const pending = (async () => {
        const outcome = await entry.durable;
        // A committed target owns its own controller failure. Never deliver an
        // old-owner failure as if it were proof of delivery to that new owner.
        if (outcome !== 'aborted' || entry.retired || !current(entry.fence))
          return 'stale' as const;
        return failExact(entry.oldOwner);
      })();
      entry.failure = pending;
      historyEpoch = undefined;
      void pending
        .finally(() => {
          if (entry.failure === pending) entry.failure = undefined;
          collect(entry);
          historyEpoch = undefined;
        })
        .catch(() => undefined);
      return pending;
    },
    retire(reference: BlobCaptureSessionOwner | string): void {
      admission.retire(reference);
      for (const entry of adoptions) {
        const matches =
          typeof reference === 'string'
            ? entry.oldOwner.id === reference
            : sameOwner(entry.oldOwner, reference) || sameOwner(entry.newOwner, reference);
        if (!matches) continue;
        if (!entry.retired) historyEpoch = undefined;
        entry.retired = true;
        admission.retire(entry.oldOwner);
        admission.retire(entry.newOwner);
        // No resolve/release here: pending native persistence still owns the claim.
      }
    },
    /** Ordinary routed ingress is accounted for by the companion admission owner. */
    readHistoryObservation(): CaptureObservationHistory {
      return {
        owner: historyOwner,
        epoch: (historyEpoch ??= {}),
        settled: adoptions.size === 0 && directFailures === 0,
      };
    },
    inspect: () => ({ handshakes: adoptions.size, bytes }),
  };
}

function limit(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && value! > 0 ? value! : fallback;
}

function current(fence: Fence): boolean {
  try {
    return fence();
  } catch {
    return false;
  }
}

function sameBinding(left: BlobCaptureSessionOwner, right: BlobCaptureSessionOwner): boolean {
  return (
    left.id === right.id &&
    left.binding.tabId === right.binding.tabId &&
    left.binding.frameId === right.binding.frameId &&
    left.binding.blobAssetId === right.binding.blobAssetId &&
    left.binding.elementId === right.binding.elementId
  );
}

function sameOwner(left: BlobCaptureSessionOwner, right: BlobCaptureSessionOwner): boolean {
  return sameBinding(left, right) && left.documentId === right.documentId;
}

function ownerBytes(owner: BlobCaptureSessionOwner): number {
  return (
    2 *
    (owner.id.length +
      (owner.documentId?.length ?? 0) +
      owner.binding.blobAssetId.length +
      (owner.binding.elementId?.length ?? 0))
  );
}

function capture(owner: BlobCaptureSessionOwner): BlobCaptureSessionOwner {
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
