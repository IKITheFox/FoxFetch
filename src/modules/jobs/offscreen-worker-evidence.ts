import type { AgentWorkerDomainProvider } from '../detector/agent-state-commit-coordinator';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import { OWNED_MSE_CACHE_ROOT } from '../resolver/mse-cache-ownership';
import type { OffscreenActivityObservation } from './offscreen-activity-probe';

interface LocalActivity {
  known: boolean;
  settled: boolean;
  epoch: number;
}
type WorkerRead = Parameters<AgentWorkerDomainProvider['observe']>[1];
type OutputRoot = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};
const EMPTY_CONTAINERS = new Set([
  'foxfetch-private-merge-v1',
  'foxfetch-mse-cache-v1',
  'foxfetch-mse-cache-v2',
]);

function rootEntries(handle: FileSystemHandle) {
  if (handle.kind !== 'directory') return;
  const directory = handle as OutputRoot;
  if (typeof directory.entries === 'function') return directory.entries();
}

/** Temporary outputs must have left the origin root. The current capture
 * subtree has separate owners, and retained legacy containers must be empty. */
export function createOffscreenOutputRootProbe(
  readStorage: () => Pick<StorageManager, 'getDirectory'> | undefined = () =>
    globalThis.navigator?.storage,
) {
  let reading = false;
  return async (live: () => boolean): Promise<string[] | undefined> => {
    if (reading) return;
    reading = true;
    try {
      const storage = readStorage();
      const getDirectory = storage?.getDirectory;
      if (!storage || typeof getDirectory !== 'function') return;
      const stable = () =>
        live() && readStorage() === storage && storage.getDirectory === getDirectory;
      if (!stable()) return;
      const root = await getDirectory.call(storage);
      if (!stable()) return;
      const entries = rootEntries(root);
      if (!entries) return;
      const known = new Set<string>();
      for await (const [name, handle] of entries) {
        if (!stable() || known.has(name) || handle.kind !== 'directory') return;
        if (name !== OWNED_MSE_CACHE_ROOT) {
          if (!EMPTY_CONTAINERS.has(name)) return;
          const children = rootEntries(handle);
          if (!children) return;
          if (!(await children.next()).done) {
            await children.return?.();
            return;
          }
          if (!stable()) return;
        }
        known.add(name);
      }
      if (stable()) return [...known].sort();
    } catch {
      return;
    } finally {
      reading = false;
    }
  };
}

async function guardedObservation<T>(
  read: WorkerRead,
  operation: (live: () => boolean) => Promise<T | undefined>,
  stable: () => boolean,
): Promise<T | undefined> {
  let accepting = true;
  let invoked = false;
  let repeated = false;
  let actual: T | undefined;
  const live = () => accepting && stable();
  try {
    const observed = await read(async () => {
      if (!accepting || invoked) {
        repeated = true;
        return;
      }
      invoked = true;
      if (live()) actual = await operation(live);
      return actual;
    });
    if (!repeated && observed === actual && live()) return actual;
  } finally {
    accepting = false;
  }
}

/** The live Offscreen document is one read-only source. Its absence or idle
 * activity cannot establish retirement of durable files and save journals. */
export function createOffscreenWorkerEvidence(
  probe: (live: () => boolean) => Promise<OffscreenActivityObservation | undefined>,
  readLocal: () => LocalActivity,
  outputRoot?: ReturnType<typeof createOffscreenOutputRootProbe>,
  directoryHandles?: AgentWorkerDomainProvider,
): AgentWorkerDomainProvider {
  let proofs:
    WeakMap<object, { epoch: number; data: ConsumerObservation; directory?: object }> | undefined;
  const current = (epoch: number): boolean => {
    const now = readLocal();
    return now.known && now.settled && now.epoch === epoch;
  };

  return {
    async observe(owner, read, live) {
      let directory: object | undefined;
      let retained = false;
      try {
        const before = readLocal();
        if (!before.known || !before.settled || !live()) return;
        const epoch = before.epoch;
        const stable = () => live() && current(epoch);
        const observed = await guardedObservation(read, probe, stable);
        if (!observed || (observed.document !== null && !observed.activity.settled)) return;
        const builder = createConsumerObservationBuilder();
        builder.value('offscreen-local-activity', observed);
        if (outputRoot) {
          const folders = await guardedObservation(read, outputRoot, stable);
          if (!folders) return;
          builder.value('offscreen-output-root', folders);
        }
        if (directoryHandles) {
          directory = await directoryHandles.observe(owner, read, stable);
          if (!directory || !directoryHandles.current(directory, owner)) return;
        }
        const data = builder.finish();
        if (!data.complete || !stable()) return;
        const handle = Object.freeze({});
        (proofs ??= new WeakMap()).set(handle, {
          epoch,
          data,
          ...(directory ? { directory } : {}),
        });
        retained = true;
        return handle;
      } catch {
        return;
      } finally {
        if (!retained && directory) directoryHandles?.release(directory);
      }
    },
    current(handle, owner) {
      try {
        const proof = proofs?.get(handle);
        return (
          !!proof &&
          current(proof.epoch) &&
          (!directoryHandles ||
            (!!proof.directory && directoryHandles.current(proof.directory, owner)))
        );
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
          before.epoch === after.epoch &&
          equalConsumerObservations(before.data, after.data) &&
          (!directoryHandles ||
            (!!before.directory &&
              !!after.directory &&
              directoryHandles.same(before.directory, after.directory))) &&
          current(before.epoch)
        );
      } catch {
        return false;
      }
    },
    release(handle) {
      const proof = proofs?.get(handle);
      proofs?.delete(handle);
      if (proof?.directory) directoryHandles?.release(proof.directory);
    },
  };
}
