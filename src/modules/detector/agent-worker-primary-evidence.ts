import type { TabMediaState } from '../../shared/types';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import { readAgentCommitOwner, type AgentCommitOwner } from './agent-commit-receipts';
import type { AgentWorkerPrimaryDomainProvider } from './agent-state-commit-coordinator';

type Stamp = object | string | number | boolean | null;
type ReadStamps = () => readonly Stamp[] | undefined;
const MAX_STAMPS = 128;

function captureStamps(read: ReadStamps): Stamp[] | undefined {
  const source = read();
  if (!Array.isArray(source)) return;
  const length: unknown = Object.getOwnPropertyDescriptor(source, 'length')?.value;
  if (
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > MAX_STAMPS
  )
    return;
  const stamps: Stamp[] = [];
  for (let index = 0; index < length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(source, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return;
    const value: unknown = descriptor.value;
    if (
      typeof value !== 'object' &&
      typeof value !== 'string' &&
      typeof value !== 'boolean' &&
      (typeof value !== 'number' || !Number.isFinite(value))
    )
      return;
    stamps.push(value);
  }
  return stamps;
}

function sameStamps(left: readonly Stamp[], right: readonly Stamp[] | undefined): boolean {
  return (
    !!right && left.length === right.length && left.every((value, i) => Object.is(value, right[i]))
  );
}

function sameOwner(left: AgentCommitOwner, right: AgentCommitOwner | undefined): boolean {
  return !!right && sameSessionSnapshot(left, right, { ignoreObjectKeyOrder: true });
}

/** Bind the verified committed body to actual Background-local source identities.
 * Independent persisted and native sources remain owned by the coordinator. */
export function createAgentWorkerPrimaryEvidence(
  prepare: (
    owner: AgentCommitOwner,
    state: TabMediaState,
    dockPublicationId?: string,
  ) => ReadStamps | undefined,
): AgentWorkerPrimaryDomainProvider {
  const observations = new WeakMap<
    object,
    { owner: AgentCommitOwner; stamps: readonly Stamp[]; read: ReadStamps }
  >();

  return {
    async observe(ownerValue, _deadlineRead, live, committedState, dockPublicationId) {
      try {
        const owner = readAgentCommitOwner(ownerValue);
        if (
          !owner ||
          !committedState ||
          !Object.is(
            Object.getOwnPropertyDescriptor(committedState, 'tabId')?.value,
            owner.tabId,
          ) ||
          Object.getOwnPropertyDescriptor(committedState, 'pageUrl')?.value !== owner.pageUrl ||
          !Object.is(
            Object.getOwnPropertyDescriptor(committedState, 'mediaEpoch')?.value,
            owner.mediaEpoch,
          ) ||
          !live()
        )
          return;
        const read = dockPublicationId
          ? prepare(Object.freeze(owner), committedState, dockPublicationId)
          : prepare(Object.freeze(owner), committedState);
        if (!read || !live()) return;
        const stamps = captureStamps(read);
        if (!stamps || !live() || !sameStamps(stamps, captureStamps(read)) || !live()) return;
        const handle = Object.freeze({});
        observations.set(handle, { owner, stamps, read });
        return handle;
      } catch {
        return undefined;
      }
    },
    current(handle, ownerValue) {
      try {
        const observed = observations.get(handle);
        return (
          !!observed &&
          sameOwner(observed.owner, readAgentCommitOwner(ownerValue)) &&
          sameStamps(observed.stamps, captureStamps(observed.read))
        );
      } catch {
        return false;
      }
    },
    same(previous, fresh) {
      try {
        if (previous === fresh) return false;
        const before = observations.get(previous),
          after = observations.get(fresh);
        return (
          !!before &&
          !!after &&
          sameOwner(before.owner, after.owner) &&
          sameStamps(before.stamps, after.stamps) &&
          sameStamps(before.stamps, captureStamps(before.read)) &&
          sameStamps(after.stamps, captureStamps(after.read))
        );
      } catch {
        return false;
      }
    },
    release(handle) {
      observations.delete(handle);
    },
  };
}
