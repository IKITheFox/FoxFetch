import { openDB, type DBSchema } from 'idb';

import type { AgentWorkerDomainProvider } from '../detector/agent-state-commit-coordinator';

export const DIRECTORY_HANDLE_DATABASE = 'foxfetch-download-targets';
export const DIRECTORY_HANDLE_DATABASE_VERSION = 2;
export const DIRECTORY_HANDLE_STORE = 'handles';
export const DIRECTORY_HANDLE_REVISION_STORE = 'ownership';
export const DIRECTORY_HANDLE_REVISION_KEY = 'revision';
export const directoryHandleStageKey = (handleId: string): string => `stage:${handleId}`;

interface DirectoryHandleRevisionDatabase extends DBSchema {
  handles: { key: string; value: unknown };
  ownership: { key: string; value: string };
}

const lockName = (database: string) => `foxfetch:directory-handle-store:${database}`;
let operationStamp = {};
let pendingOperations = 0;

/** Native locks coordinate the actual IDB operations of cooperating extension
 * pages and workers. Older platforms can still use the store normally. */
export async function withDirectoryHandleOperation<T>(
  database: string,
  operation: () => Promise<T>,
  mode: LockMode = 'exclusive',
): Promise<T> {
  pendingOperations++;
  operationStamp = {};
  try {
    // Announce admission, including time spent queued for the native lock.
    if (globalThis.location?.origin?.startsWith('chrome-extension://')) {
      try {
        const channel = new BroadcastChannel(lockName(database));
        try {
          channel.postMessage(null);
        } finally {
          channel.close();
        }
      } catch {
        // A fresh native read also checks the durable revision and lock.
      }
    }
    const locks = globalThis.navigator?.locks;
    if (typeof locks?.request !== 'function') return await operation();
    return await locks.request(lockName(database), { mode }, operation);
  } finally {
    pendingOperations--;
    operationStamp = {};
  }
}

interface Observation {
  channel: BroadcastChannel;
  stable(): boolean;
  revision: string | null;
}

const validRevision = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);

async function readDirectoryRevision(
  factory: IDBFactory,
  database: string,
  stable: () => boolean,
): Promise<string | null | undefined> {
  const databases = await factory.databases();
  if (!stable()) return;
  const named = databases.find((entry) => entry.name === database);
  if (!named) return null;
  if (named.version !== DIRECTORY_HANDLE_DATABASE_VERSION) return;
  const open = await openDB<DirectoryHandleRevisionDatabase>(
    database,
    DIRECTORY_HANDLE_DATABASE_VERSION,
    { upgrade: (_db, _oldVersion, _newVersion, transaction) => transaction.abort() },
  );
  try {
    if (!stable() || !open.objectStoreNames.contains(DIRECTORY_HANDLE_REVISION_STORE)) return;
    const transaction = open.transaction(
      [DIRECTORY_HANDLE_STORE, DIRECTORY_HANDLE_REVISION_STORE],
      'readonly',
    );
    const done = transaction.done;
    void done.catch(() => undefined);
    try {
      const ownership = transaction.objectStore(DIRECTORY_HANDLE_REVISION_STORE);
      const [revision, entries, legacyPending] = await Promise.all([
        ownership.get(DIRECTORY_HANDLE_REVISION_KEY),
        ownership.count(),
        // Builds before staged records existed could leave a Merge handoff
        // here. Count the reserved keys without reading any directory handle.
        transaction
          .objectStore(DIRECTORY_HANDLE_STORE)
          .count(IDBKeyRange.bound('pending-', 'pending.', false, true)),
      ]);
      await done;
      if (validRevision(revision) && entries === 1 && legacyPending === 0 && stable())
        return revision;
    } finally {
      await done.catch(() => undefined);
    }
  } finally {
    open.close();
  }
}

/** Transaction evidence for the shared handle database. The retained check
 * covers local admission and delivered notifications. A fresh check reads
 * the native lock and durable revision again, including across realms. */
export function createDirectoryHandleWorkerEvidence(
  database = DIRECTORY_HANDLE_DATABASE,
): AgentWorkerDomainProvider {
  const proofs = new WeakMap<object, Observation>();
  const name = lockName(database);
  return {
    async observe(_owner, read, live) {
      let channel: BroadcastChannel | undefined;
      let retained = false;
      let accepting = true;
      try {
        const origin = globalThis.location?.origin;
        const factory = globalThis.indexedDB;
        const locks = globalThis.navigator?.locks;
        const constructor = globalThis.BroadcastChannel;
        if (
          !origin?.startsWith('chrome-extension://') ||
          !factory ||
          typeof factory.databases !== 'function' ||
          !locks ||
          typeof locks.request !== 'function' ||
          typeof locks.query !== 'function' ||
          typeof constructor !== 'function' ||
          pendingOperations !== 0 ||
          !live()
        )
          return;
        const stamp = operationStamp;
        const { databases, open } = factory;
        const { request, query } = locks;
        let changed = false;
        channel = new constructor(name);
        channel.onmessage = channel.onmessageerror = () => {
          changed = true;
        };
        const current = () =>
          !changed &&
          pendingOperations === 0 &&
          stamp === operationStamp &&
          globalThis.indexedDB === factory &&
          factory.databases === databases &&
          factory.open === open &&
          globalThis.navigator?.locks === locks &&
          locks.request === request &&
          locks.query === query &&
          globalThis.location?.origin === origin &&
          globalThis.BroadcastChannel === constructor;
        const stable = () => accepting && live() && current();
        let invoked = false;
        let repeated = false;
        let actual: { revision: string | null } | undefined;
        const observed = await read(async () => {
          if (invoked) {
            repeated = true;
            return;
          }
          invoked = true;
          if (!stable()) return;
          actual = await locks.request(
            name,
            { mode: 'shared', ifAvailable: true },
            async (lock) => {
              if (!lock || lock.name !== name || lock.mode !== 'shared' || !stable()) return;
              const revision = await readDirectoryRevision(factory, database, stable);
              if (revision === undefined || !stable()) return;
              const { held, pending } = await query.call(locks);
              if (
                stable() &&
                Array.isArray(held) &&
                held.filter((entry) => entry.name === name).length === 1 &&
                Array.isArray(pending) &&
                !pending.some((entry) => entry.name === name)
              )
                return { revision };
            },
          );
          return actual;
        });
        if (!observed || observed !== actual || repeated || !stable()) return;
        const handle = Object.freeze({});
        proofs.set(handle, { channel, stable: current, revision: observed.revision });
        retained = true;
        return handle;
      } catch {
        return;
      } finally {
        accepting = false;
        if (!retained) channel?.close();
      }
    },
    current(handle) {
      return proofs.get(handle)?.stable() === true;
    },
    same(previous, fresh) {
      const before = proofs.get(previous);
      const after = proofs.get(fresh);
      return (
        previous !== fresh &&
        !!before &&
        !!after &&
        before.revision === after.revision &&
        before.stable() &&
        after.stable()
      );
    },
    release(handle) {
      const proof = proofs.get(handle);
      proofs.delete(handle);
      proof?.channel.close();
    },
  };
}
