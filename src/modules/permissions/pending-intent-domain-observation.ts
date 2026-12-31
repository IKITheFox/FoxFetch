import type { SessionStorageArea } from './pending-intents';

export interface PendingIntentDomainHandle {
  readonly __pendingIntentDomain?: never;
}
export type PendingIntentDomainRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
export interface PendingIntentDomainCoordination {
  historyGeneration: number;
  historyActive: number;
  historyKnown: boolean;
  historyNativePending: number;
  historyReading: boolean;
  historyRetained: number;
  historyClock: number;
  pendingStages: number;
  stagedBytesEstimate: number;
  executions: ReadonlyMap<string, Promise<unknown>>;
}
interface Proof {
  generation: number;
  at: number;
  until: number;
  raw: string;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    throw new Error();
  const result: Record<string, unknown> = Object.create(null);
  const names = Reflect.ownKeys(value);
  if (names.length > 128) throw new Error();
  for (const name of names) {
    if (typeof name !== 'string') throw new Error();
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (!field || !field.enumerable || !('value' in field)) throw new Error();
    result[name] = field.value;
  }
  return result;
}
function exact(value: unknown, required: readonly string[], optional: readonly string[] = []) {
  const row = record(value),
    names = Object.keys(row);
  if (
    required.some((name) => !Object.hasOwn(row, name)) ||
    names.some((name) => !required.includes(name) && !optional.includes(name))
  )
    throw new Error();
  return row;
}
function timeValue(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Object.is(value, -0) ||
    value < 0 ||
    value > 9007199254740991
  )
    throw new Error();
  return value;
}
function string(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) throw new Error();
  return value;
}

/** Lazy Worker-local observer. No database, authority, owner collection or native read at import. */
export function createPendingIntentDomainObserver(
  source: () => PendingIntentDomainCoordination,
  storage: SessionStorageArea,
  prefix: () => string,
  ttl: () => number,
  clock: () => number,
) {
  const proofs = new WeakMap<object, Proof>();
  let disabled = false;
  function guard(
    generation: number | undefined,
    at = 0,
    until = 9007199254740991,
    live: () => boolean,
    ownRead: boolean,
  ) {
    if (disabled) throw new Error();
    const start = source(),
      expected = start.historyGeneration;
    let now: number;
    try {
      now = timeValue(clock());
      if (now < start.historyClock) throw new Error();
      start.historyClock = now;
    } catch {
      start.historyKnown = false;
      disabled = true;
      throw new Error();
    }
    if (live() !== true) throw new Error();
    const current = source();
    if (
      !current.historyKnown ||
      !Number.isSafeInteger(expected) ||
      expected < 0 ||
      current.historyGeneration !== expected ||
      (generation !== undefined && expected !== generation) ||
      current.historyActive !== 0 ||
      current.pendingStages !== 0 ||
      current.stagedBytesEstimate !== 0 ||
      current.executions.size !== 0 ||
      current.historyNativePending !== 0 ||
      current.historyReading !== ownRead ||
      now < current.historyClock ||
      now < at ||
      now >= until
    )
      throw new Error();
    return { generation: expected, now };
  }
  async function native<T>(read: PendingIntentDomainRead, operation: () => Promise<T>) {
    const owner = source();
    let invoked = false;
    let accepting = true;
    let fulfilled = false;
    let invalid = false;
    let original: T | undefined;
    let value: T | undefined;
    try {
      value = await read(() => {
        if (!accepting || invoked || owner.historyNativePending !== 0) {
          invalid = true;
          throw new Error();
        }
        invoked = true;
        owner.historyNativePending++;
        let result: Promise<T>;
        try {
          result = operation();
        } catch (error) {
          owner.historyNativePending--;
          throw error;
        }
        const actual = Promise.resolve(result).then((data) => {
          original = data;
          fulfilled = true;
          return data;
        }).finally(() => {
          owner.historyNativePending--;
        });
        void actual.catch(() => undefined);
        return actual;
      });
    } finally {
      accepting = false;
    }
    if (!invoked || invalid || !fulfilled || !Object.is(value, original) ||
        owner.historyNativePending !== 0 || value === undefined) throw new Error();
    return value;
  }
  function jsonValue(value: unknown, budget: { nodes: number; chars: number }, depth = 0): unknown {
    if (++budget.nodes > 65536 || depth > 32) throw new Error();
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Object.is(value, -0)) throw new Error();
      return value;
    }
    if (typeof value === 'string') {
      budget.chars += value.length;
      if (value.length > 16384 || budget.chars > 1048576) throw new Error();
      return value;
    }
    if (!value || typeof value !== 'object') throw new Error();
    if (Array.isArray(value)) {
      if (
        value.length > 512 ||
        Object.getPrototypeOf(value) !== Array.prototype ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        throw new Error();
      const out: unknown[] = [];
      for (let index = 0; index < value.length; index++) {
        const field = Object.getOwnPropertyDescriptor(value, String(index));
        if (!field || !('value' in field)) throw new Error();
        out.push(jsonValue(field.value, budget, depth + 1));
      }
      return out;
    }
    const row = record(value),
      keys = Object.keys(row).sort();
    if (keys.length > 128) throw new Error();
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      budget.chars += key.length;
      if (key.length > 256 || budget.chars > 1048576) throw new Error();
      out[key] = jsonValue(row[key], budget, depth + 1);
    }
    return out;
  }
  function stored(
    value: unknown,
    id: string,
    now: number,
    ttlMs: number,
    budget: { nodes: number; chars: number },
    allowSourceDocument: boolean,
  ) {
    const row = exact(value, ['intent', 'state', 'expiresAt', 'updatedAt'], ['result', 'error']);
    const intent = exact(row.intent, ['id', 'action', 'createdAt'],
      allowSourceDocument ? ['permissions', 'sourceDocumentId'] : ['permissions']);
    if (Object.hasOwn(intent, 'sourceDocumentId')) string(intent.sourceDocumentId, 512);
    if (
      string(intent.id, 256) !== id ||
      typeof row.state !== 'string' ||
      !['pending', 'completed', 'failed', 'cancelled'].includes(row.state)
    )
      throw new Error();
    const created = timeValue(intent.createdAt),
      expiry = timeValue(row.expiresAt),
      updated = timeValue(row.updatedAt);
    if (
      created > now ||
      updated > now ||
      updated < created ||
      expiry <= created ||
      expiry > now + ttlMs
    )
      throw new Error();
    if (row.state === 'completed' && !Object.hasOwn(row, 'result')) throw new Error();
    if (Object.hasOwn(row, 'error') && typeof row.error !== 'string') throw new Error();
    if (Object.hasOwn(intent, 'permissions')) {
      const permissions = exact(intent.permissions, [], ['origins', 'permissions']);
      for (const bundle of Object.values(permissions)) {
        if (
          !Array.isArray(bundle) ||
          bundle.length > 128 ||
          Object.getPrototypeOf(bundle) !== Array.prototype ||
          Reflect.ownKeys(bundle).length !== bundle.length + 1
        )
          throw new Error();
        for (let index = 0; index < bundle.length; index++) {
          const value = Object.getOwnPropertyDescriptor(bundle, String(index));
          if (
            !value ||
            !('value' in value) ||
            typeof value.value !== 'string' ||
            value.value.length === 0 ||
            value.value.length > 4096
          )
            throw new Error();
        }
      }
    }
    return { value: jsonValue(value, budget), expiry, live: now < expiry };
  }
  async function raw(
    read: PendingIntentDomainRead,
    live: () => boolean,
    start: { generation: number; now: number },
  ) {
    const namespace = prefix(),
      ttlMs = timeValue(ttl());
    if (
      (namespace !== 'foxfetch:permission-intent:' &&
        namespace !== 'foxfetch:media-access-intent:') ||
      ttlMs < 1
    )
      throw new Error();
    const enumerate = storage.getNativeKeys ?? storage.getKeys;
    if (typeof enumerate !== 'function') throw new Error();
    const ownEnumerate = enumerate;
    const check = () => guard(start.generation, start.now, 9007199254740991, live, true);
    async function keys() {
      check();
      const result = await native(read, () => ownEnumerate.call(storage));
      check();
      if (
        !Array.isArray(result) ||
        result.length > 8192 ||
        Object.getPrototypeOf(result) !== Array.prototype ||
        Reflect.ownKeys(result).length !== result.length + 1
      )
        throw new Error();
      const unique = new Set<string>(),
        selected: string[] = [];
      for (let index = 0; index < result.length; index++) {
        const item = Object.getOwnPropertyDescriptor(result, String(index));
        if (!item || !('value' in item)) throw new Error();
        const key: unknown = item.value;
        if (typeof key !== 'string' || key.length > 1024 || unique.has(key)) throw new Error();
        unique.add(key);
        if (key.startsWith(namespace)) {
          string(key.slice(namespace.length), 256);
          if (selected.length >= 512) throw new Error();
          selected.push(key);
        }
      }
      return selected.sort();
    }
    const names = await keys(),
      rows: unknown[] = [];
    const budget = { nodes: 0, chars: 0 };
    let until = 9007199254740991;
    for (let offset = 0; offset < names.length; offset += 8) {
      check();
      const selected = names.slice(offset, offset + 8),
        values = record(await native(read, () => storage.get(selected)));
      check();
      if (
        Object.keys(values).length !== selected.length ||
        Object.keys(values).some((key) => !selected.includes(key))
      )
        throw new Error();
      for (const key of selected) {
        if (!Object.hasOwn(values, key)) throw new Error();
        const item = stored(values[key], key.slice(namespace.length), start.now, ttlMs, budget,
          namespace === 'foxfetch:permission-intent:');
        rows.push([key, item.value, item.live]);
        if (item.live) until = Math.min(until, item.expiry);
      }
    }
    if (JSON.stringify(names) !== JSON.stringify(await keys())) throw new Error();
    guard(start.generation, start.now, until, live, true);
    return { raw: JSON.stringify([namespace, ttlMs, rows]), until };
  }
  function current(handle: unknown) {
    if (!handle || typeof handle !== 'object') return false;
    const proof = proofs.get(handle);
    if (!proof) return false;
    guard(proof.generation, proof.at, proof.until, () => true, false);
    return true;
  }
  return {
    async observe(
      read: PendingIntentDomainRead,
      live: () => boolean,
    ): Promise<PendingIntentDomainHandle | undefined> {
      const owner = source();
      if (
        disabled ||
        owner.historyReading ||
        owner.historyNativePending !== 0 ||
        owner.historyRetained >= 16
      )
        return undefined;
      let acquired = false;
      try {
        const start = guard(undefined, 0, 9007199254740991, live, false);
        owner.historyReading = true;
        acquired = true;
        const first = await raw(read, live, start),
          second = await raw(read, live, start);
        if (first.raw !== second.raw || first.until !== second.until) return undefined;
        guard(start.generation, start.now, first.until, live, true);
        const handle = Object.freeze(Object.create(null)) as PendingIntentDomainHandle;
        proofs.set(handle, {
          generation: start.generation,
          at: start.now,
          until: first.until,
          raw: first.raw,
        });
        owner.historyRetained++;
        return handle;
      } catch {
        return undefined;
      } finally {
        if (acquired) owner.historyReading = false;
      }
    },
    current(handle: unknown) {
      try {
        return current(handle);
      } catch {
        return false;
      }
    },
    same(left: unknown, right: unknown) {
      try {
        if (!current(left) || !current(right)) return false;
        const a = proofs.get(left as object)!,
          b = proofs.get(right as object)!;
        return a.generation === b.generation && a.raw === b.raw && a.until === b.until;
      } catch {
        return false;
      }
    },
    release(handle: unknown) {
      try {
        if (handle && typeof handle === 'object' && proofs.delete(handle))
          source().historyRetained--;
      } catch {
        disabled = true;
      }
    },
  };
}
