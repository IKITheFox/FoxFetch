import { readAgentCommitOwner, type AgentCommitOwner } from '../detector/agent-commit-receipts';
import type { AgentWorkerDomainProvider } from '../detector/agent-state-commit-coordinator';
import { SESSION_MUTATION_LOCK } from './session-mutation-lock';
import { sameSessionSnapshot } from './session-snapshot';
import {
  decodeWorkerTabSources,
  isWorkerTabSourcesLocallySettled,
  openWorkerTabSourcesRead,
} from './tab-state';

type SourceRead = NonNullable<ReturnType<typeof openWorkerTabSourcesRead>>;
type SourceSnapshot = NonNullable<ReturnType<typeof decodeWorkerTabSources>>;
interface SourceFence {
  owner: AgentCommitOwner;
  storage: SourceRead;
  locks: LockManager;
  request: LockManager['request'];
  query: LockManager['query'];
  clockEpoch: object;
}
interface Observation extends SourceFence {
  snapshot: SourceSnapshot;
}

/** Only the tab's persisted MAIN and pending-network sources. The lock is
 * held for the exact native read, never across the two Worker windows. */
export function createWorkerTabSourceEvidence({
  now = Date.now,
}: { now?: () => number } = {}): AgentWorkerDomainProvider {
  const observations = new WeakMap<object, Observation>();
  let highestTime: number | undefined;
  let clockEpoch = {};
  const time = (): number | undefined => {
    try {
      const value = now();
      if (
        Number.isSafeInteger(value) &&
        value >= 0 &&
        (highestTime === undefined || value >= highestTime)
      ) {
        highestTime = value;
        return value;
      }
    } catch {
      // A lost clock retires already sampled evidence.
    }
    clockEpoch = {};
    return undefined;
  };
  const fenceCurrent = (fence: SourceFence): boolean =>
    fence.clockEpoch === clockEpoch &&
    globalThis.navigator?.locks === fence.locks &&
    fence.locks.request === fence.request &&
    fence.locks.query === fence.query &&
    isWorkerTabSourcesLocallySettled(fence.owner.tabId) &&
    fence.storage.current();
  const observationCurrent = (observation: Observation): boolean => {
    const current = time();
    return (
      current !== undefined && current < observation.snapshot.expiresAt && fenceCurrent(observation)
    );
  };
  const equal = (left: unknown, right: unknown) =>
    sameSessionSnapshot(left, right, { ignoreObjectKeyOrder: true, allowUndefined: true });

  return {
    async observe(ownerValue, read, live) {
      let storage: SourceRead | undefined;
      let retained = false;
      try {
        const owner = readAgentCommitOwner(ownerValue);
        if (!owner || !live() || !isWorkerTabSourcesLocallySettled(owner.tabId)) return;
        const locks = globalThis.navigator?.locks;
        if (typeof locks?.request !== 'function' || typeof locks.query !== 'function') return;
        storage = openWorkerTabSourcesRead(owner.tabId);
        if (!storage) return;
        const fence: SourceFence = {
          owner,
          storage,
          locks,
          request: locks.request,
          query: locks.query,
          clockEpoch,
        };
        const current = () => live() && fenceCurrent(fence);
        if (!current()) return;
        const snapshot = await read(() =>
          locks.request(
            SESSION_MUTATION_LOCK,
            { mode: 'shared', ifAvailable: true },
            async (lock) => {
              if (
                !lock ||
                lock.name !== SESSION_MUTATION_LOCK ||
                lock.mode !== 'shared' ||
                !current()
              )
                return undefined;
              const raw = await fence.storage.read();
              if (!current()) return undefined;
              const now = time();
              if (now === undefined) return undefined;
              const value = decodeWorkerTabSources(owner, raw, now);
              if (!value || !current()) return undefined;
              const { pending } = await locks.query();
              if (
                !current() ||
                !Array.isArray(pending) ||
                pending.some(({ name }) => name === lock.name)
              )
                return undefined;
              return value;
            },
          ),
        );
        if (!snapshot || !live()) return;
        const observation = { ...fence, snapshot };
        if (!observationCurrent(observation)) return;
        const handle = Object.freeze({});
        observations.set(handle, observation);
        retained = true;
        return handle;
      } catch {
        return undefined;
      } finally {
        if (!retained) storage?.release();
      }
    },
    current(handle, owner) {
      try {
        const observation = observations.get(handle);
        return (
          !!observation &&
          equal(observation.owner, readAgentCommitOwner(owner)) &&
          observationCurrent(observation)
        );
      } catch {
        return false;
      }
    },
    same(previous, fresh) {
      try {
        const left = observations.get(previous);
        const right = observations.get(fresh);
        return (
          previous !== fresh &&
          !!left &&
          !!right &&
          observationCurrent(left) &&
          observationCurrent(right) &&
          equal(left.owner, right.owner) &&
          equal(left.snapshot.main, right.snapshot.main) &&
          equal(left.snapshot.pending, right.snapshot.pending)
        );
      } catch {
        return false;
      }
    },
    release(handle) {
      const observation = observations.get(handle);
      if (!observation) return;
      observations.delete(handle);
      observation.storage.release();
    },
  };
}
