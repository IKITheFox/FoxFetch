import type { AgentWorkerDomainProvider } from '../detector/agent-state-commit-coordinator';
import {
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import type { createCacheSessionCleanup } from './cache-session-cleanup';

type Registrations = ReturnType<typeof createCacheSessionCleanup>;
type ReadTree = (
  entries: readonly { sessionId: string; registeredAt: number; retiredAt?: number }[],
  live: () => boolean,
) => Promise<ConsumerObservation | undefined>;
type Proof = { registry: Registrations; registration: object; tree: ConsumerObservation };

/** Bind the physical cache snapshot to its active pre-registration. Browser
 * resource retirement and the rest of the Worker scope remain independent. */
export function createMseCacheWorkerEvidence(
  registrations: () => Registrations,
  readTree: ReadTree,
): AgentWorkerDomainProvider {
  let proofs: WeakMap<object, Proof> | undefined;
  let reading = false;
  let treePending = false;
  const current = (proof: Proof): boolean =>
    !reading &&
    !treePending &&
    registrations() === proof.registry &&
    proof.registry.isHistoryDomainCurrent(proof.registration);

  return {
    async observe(_owner, read, live) {
      if (reading || treePending) return;
      reading = true;
      let accepting = true;
      let registry: Registrations | undefined;
      let registration: object | undefined;
      let retained = false;
      try {
        if (!live()) return;
        registry = registrations();
        const owner = registry;
        const owned = () => accepting && live() && registrations() === owner;
        registration = await owner.observeHistoryDomain(read, owned);
        if (!registration || !owned()) return;
        const original = registration;
        const entries = owner.historyRegistrations(original);
        const stable = () => owned() && owner.isHistoryDomainCurrent(original);
        if (!entries || entries.some((entry) => entry.retiredAt !== undefined) || !stable()) return;
        let actual: ConsumerObservation | undefined;
        let invoked = false;
        let repeated = false;
        const tree = await read(async () => {
          if (!accepting || invoked) {
            repeated = true;
            return;
          }
          invoked = true;
          if (!stable()) return;
          treePending = true;
          try {
            actual = await readTree(entries, stable);
            return actual;
          } finally {
            treePending = false;
          }
        });
        if (!tree?.complete || tree !== actual || repeated || !stable()) return;
        const handle = Object.freeze({});
        (proofs ??= new WeakMap()).set(handle, { registry, registration, tree });
        retained = true;
        return handle;
      } catch {
        return;
      } finally {
        accepting = false;
        reading = false;
        if (registration && !retained) registry!.releaseHistoryDomain(registration);
      }
    },
    current(handle) {
      try {
        const proof = proofs?.get(handle);
        return !!proof && current(proof);
      } catch {
        return false;
      }
    },
    same(previous, fresh) {
      try {
        const before = proofs?.get(previous),
          after = proofs?.get(fresh);
        return (
          previous !== fresh &&
          !!before &&
          !!after &&
          before.registry === after.registry &&
          current(before) &&
          current(after) &&
          before.registry.sameHistoryDomain(before.registration, after.registration) &&
          equalConsumerObservations(before.tree, after.tree)
        );
      } catch {
        return false;
      }
    },
    release(handle) {
      const proof = proofs?.get(handle);
      if (proof) proof.registry.releaseHistoryDomain(proof.registration);
      proofs?.delete(handle);
    },
  };
}
