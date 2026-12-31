import type {
  MediaDockGrantStorage,
  MediaDockProductGrant,
  MediaDockProductGrantContext,
} from './media-dock-access';

/** These handles stay in the Worker. They are not messages or grant authority. */
export interface MediaDockGrantObservationHandle {
  readonly __mediaDockGrantObservation?: never;
}
export type MediaDockGrantObservationRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;

interface Source {
  generation: number;
  active: number;
  known: boolean;
  contexts: ReadonlyMap<number, MediaDockProductGrantContext>;
  grants: ReadonlyMap<string, MediaDockProductGrant>;
  claims: ReadonlySet<string>;
  consuming: ReadonlySet<string>;
  pending: ReadonlyMap<number, ReadonlySet<unknown>>;
  clearing: ReadonlyMap<number, Promise<void>>;
}
interface Snapshot {
  generation: number;
  memory: string;
  at: number;
  until: number;
  issued: readonly string[];
}
interface Proof extends Snapshot {
  tabId: number;
  persisted: string;
}
const PREFIX = 'foxfetch:media-dock-grant:';
const TTL = 90_000;
const MAX_KEYS = 8192;
const MAX_GRANTS = 4096;
const MAX_TAB_GRANTS = 64;
const MAX_HANDLES = 16;

function fields(value: unknown, names: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new Error();
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== names.length ||
    keys.some((key) => typeof key !== 'string' || !names.includes(key))
  )
    throw new Error();
  const result: Record<string, unknown> = Object.create(null);
  for (const name of names) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    if (!descriptor || !('value' in descriptor)) throw new Error();
    result[name] = descriptor.value;
  }
  return result;
}
function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new Error();
  return value;
}
function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error();
  return value;
}
function modes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 3 || Object.getPrototypeOf(value) !== Array.prototype)
    throw new Error();
  if (Reflect.ownKeys(value).length !== value.length + 1) throw new Error();
  const result: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !('value' in descriptor)) throw new Error();
    const mode: unknown = descriptor.value;
    if ((mode !== 'audio' && mode !== 'video' && mode !== 'complete') || result.includes(mode))
      throw new Error();
    result.push(mode);
  }
  return result;
}
function context(value: unknown) {
  const row = fields(value, [
    'tabId',
    'pageUrl',
    'mediaEpoch',
    'mediaIdentity',
    'snapshotRevision',
  ]);
  return [
    integer(row.tabId),
    text(row.pageUrl, 16384),
    integer(row.mediaEpoch),
    text(row.mediaIdentity, 4096),
    text(row.snapshotRevision, 4096),
  ] as const;
}
function grant(value: unknown, token: string, now: number) {
  if (!value || typeof value !== 'object') throw new Error();
  const quality = Object.getOwnPropertyDescriptor(value, 'qualityId');
  const row = fields(value, [
    'tabId',
    'pageUrl',
    'mediaEpoch',
    'mediaIdentity',
    'snapshotRevision',
    'productId',
    'allowedModes',
    'permissionModes',
    'token',
    'issuedAt',
    'expiresAt',
    ...(quality ? ['qualityId'] : []),
  ]);
  const identity = context({
    tabId: row.tabId,
    pageUrl: row.pageUrl,
    mediaEpoch: row.mediaEpoch,
    mediaIdentity: row.mediaIdentity,
    snapshotRevision: row.snapshotRevision,
  });
  const allowed = modes(row.allowedModes),
    permission = modes(row.permissionModes);
  if (
    allowed.length === 0 ||
    permission.some((mode) => !allowed.includes(mode)) ||
    text(row.token, 256) !== token
  )
    throw new Error();
  const issued = integer(row.issuedAt),
    expiry = integer(row.expiresAt);
  if (expiry - issued !== TTL || issued > now) throw new Error();
  return [
    ...identity,
    text(row.productId, 4096),
    quality ? text(row.qualityId, 4096) : null,
    allowed,
    permission,
    token,
    issued,
    expiry,
    now < expiry,
  ] as const;
}

/** Lazy optional observation state: importing this module allocates no owner or collection. */
export function createMediaDockGrantObservationOwner(
  source: () => Source,
  storage: MediaDockGrantStorage,
  clock: () => number,
) {
  const proofs = new WeakMap<object, Proof>();
  let retained = 0;
  let nativePending = 0;
  let reading = false;
  let disabled = false;
  let observedAt = -1;

  function time(): number {
    try {
      const at = integer(clock());
      if (at < observedAt) throw new Error();
      observedAt = at;
      return at;
    } catch {
      // Observation cannot reconstruct a monotonic lease window after rollback.
      // This disables evidence only, never the broker's original clock or work.
      disabled = true;
      throw new Error();
    }
  }

  function snapshot(tabId: number): Snapshot {
    const current = source();
    const at = time();
    if (
      !current.known ||
      !Number.isSafeInteger(current.generation) ||
      current.generation < 0 ||
      current.active !== 0 ||
      current.consuming.size !== 0 ||
      current.pending.size !== 0 ||
      current.clearing.size !== 0 ||
      current.contexts.size > MAX_GRANTS ||
      current.grants.size > MAX_GRANTS ||
      current.claims.size > MAX_GRANTS
    )
      throw new Error();
    const active = current.contexts.get(tabId);
    const activeContext = active ? context(active) : null;
    if (activeContext && activeContext[0] !== tabId) throw new Error();
    const grants: Array<ReturnType<typeof grant>> = [];
    let until = Number.MAX_SAFE_INTEGER;
    for (const [token, item] of current.grants) {
      if (typeof token !== 'string') throw new Error();
      // All claims must refer to the live private issued index, even on other tabs.
      if (integer(item.tabId) !== tabId) continue;
      if (grants.length >= MAX_TAB_GRANTS) throw new Error();
      const row = grant(item, token, at);
      if (!activeContext || JSON.stringify(row.slice(0, 5)) !== JSON.stringify(activeContext))
        throw new Error();
      grants.push(row);
      if (row[12]) until = Math.min(until, row[11]);
    }
    const claims: string[] = [];
    for (const token of current.claims) {
      const issued = current.grants.get(token);
      if (!issued) throw new Error();
      if (issued.tabId === tabId) claims.push(text(token, 256));
    }
    grants.sort((left, right) => left[9].localeCompare(right[9]));
    claims.sort();
    const after = source();
    if (!after.known || after.active !== 0 || after.generation !== current.generation)
      throw new Error();
    return {
      generation: current.generation,
      at,
      until,
      issued: grants.map((row) => JSON.stringify(row)),
      memory: JSON.stringify([activeContext, grants, claims, [], [], []]),
    };
  }
  function matching(tabId: number, previous: Snapshot): boolean {
    try {
      const next = snapshot(tabId);
      return (
        next.generation === previous.generation &&
        next.memory === previous.memory &&
        next.at >= previous.at &&
        next.at < previous.until
      );
    } catch {
      return false;
    }
  }
  async function native<T>(read: MediaDockGrantObservationRead, operation: () => Promise<T>) {
    let invoked = false;
    let accepting = true;
    let value: T | undefined;
    try {
      value = await read(() => {
        if (!accepting || invoked || nativePending !== 0) throw new Error();
        invoked = true;
        nativePending++;
        let result: Promise<T>;
        try {
          result = operation();
        } catch (error) {
          nativePending--;
          throw error;
        }
        const actual = Promise.resolve(result).finally(() => {
          nativePending--;
        });
        void actual.catch(() => undefined);
        return actual;
      });
    } finally {
      accepting = false;
    }
    if (!invoked || nativePending !== 0 || value === undefined) throw new Error();
    return value;
  }
  async function persisted(tabId: number, previous: Snapshot, read: MediaDockGrantObservationRead) {
    const getKeys = storage.getNativeKeys ?? storage.getKeys;
    if (typeof getKeys !== 'function' || !matching(tabId, previous)) throw new Error();
    function selectedKeys(allKeys: unknown): string[] {
      if (!matching(tabId, previous) || !Array.isArray(allKeys) || allKeys.length > MAX_KEYS)
        throw new Error();
      const names = new Set<string>();
      const selected: string[] = [];
      for (const key of allKeys) {
        if (typeof key !== 'string' || key.length > 1024 || names.has(key)) throw new Error();
        names.add(key);
        if (key.startsWith(PREFIX)) {
          text(key.slice(PREFIX.length), 256);
          if (selected.length >= MAX_GRANTS) throw new Error();
          selected.push(key);
        }
      }
      return selected.sort();
    }
    const keys = selectedKeys(await native(read, () => getKeys.call(storage)));
    const records: Array<ReturnType<typeof grant>> = [];
    for (let offset = 0; offset < keys.length; offset += 32) {
      const selected = keys.slice(offset, offset + 32);
      const values = await native(read, () => storage.get(selected));
      if (!matching(tabId, previous)) throw new Error();
      const rows = fields(values, selected);
      for (const key of selected) {
        const row = grant(rows[key], key.slice(PREFIX.length), previous.at);
        if (row[0] !== tabId) continue;
        if (records.length >= MAX_TAB_GRANTS) throw new Error();
        records.push(row);
      }
    }
    const endingKeys = selectedKeys(await native(read, () => getKeys.call(storage)));
    if (JSON.stringify(keys) !== JSON.stringify(endingKeys)) throw new Error();
    // Expiry must remain in the same predicate region throughout both reads.
    const at = time();
    let until = previous.until;
    for (const row of records) {
      if (row[12]) until = Math.min(until, row[11]);
    }
    const actual = new Set(records.map((row) => JSON.stringify(row)));
    if (previous.issued.some((row) => !actual.has(row))) throw new Error();
    if (at < previous.at || at >= until || !matching(tabId, previous)) throw new Error();
    return { value: JSON.stringify(records), until };
  }
  function current(handle: unknown): handle is MediaDockGrantObservationHandle {
    if (disabled || reading || nativePending !== 0 || !handle || typeof handle !== 'object')
      return false;
    const proof = proofs.get(handle);
    return !!proof && matching(proof.tabId, proof);
  }
  return {
    async observe(
      tabId: number,
      read: MediaDockGrantObservationRead,
    ): Promise<MediaDockGrantObservationHandle | undefined> {
      if (disabled || reading || nativePending !== 0 || retained >= MAX_HANDLES) return undefined;
      try {
        integer(tabId);
        if (typeof read !== 'function') return undefined;
        reading = true;
        const before = snapshot(tabId);
        const first = await persisted(tabId, before, read);
        const second = await persisted(tabId, before, read);
        if (
          first.value !== second.value ||
          first.until !== second.until ||
          !matching(tabId, before)
        )
          return undefined;
        const proof: Proof = { ...before, until: first.until, tabId, persisted: first.value };
        const handle = Object.freeze(Object.create(null)) as MediaDockGrantObservationHandle;
        proofs.set(handle, proof);
        retained++;
        return handle;
      } catch {
        return undefined;
      } finally {
        reading = false;
      }
    },
    current(handle: unknown) {
      try {
        return current(handle);
      } catch {
        disabled = true;
        return false;
      }
    },
    same(left: unknown, right: unknown) {
      try {
        if (!current(left) || !current(right)) return false;
        const a = proofs.get(left as object)!,
          b = proofs.get(right as object)!;
        return (
          a.tabId === b.tabId &&
          a.generation === b.generation &&
          a.memory === b.memory &&
          a.persisted === b.persisted &&
          a.until === b.until
        );
      } catch {
        disabled = true;
        return false;
      }
    },
    release(handle: unknown) {
      try {
        if (handle && typeof handle === 'object' && proofs.delete(handle)) retained--;
      } catch {
        disabled = true;
      }
    },
  };
}
