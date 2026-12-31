import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import { isRequestRuleReference } from '../../shared/request-rule-lease';

export type PermissionAttemptDomainRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;
export type PermissionAttemptDomainHandle = object;
export interface PermissionAttemptDomainOwner {
  historyKnown: boolean;
  historyGeneration: number;
  historyActive: number;
  executions: ReadonlyMap<string, unknown>;
  retirementCursor?: string;
  retirement?: Promise<void>;
}
interface Area {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  getKeys?(): Promise<string[]>;
  getNativeKeys?(): Promise<string[] | undefined>;
  inspect?(): unknown;
}
export function beginPermissionAttemptWork(owner: PermissionAttemptDomainOwner): boolean {
  try {
    if (!owner.historyKnown) return false;
    if (
      !Number.isSafeInteger(owner.historyGeneration) ||
      owner.historyGeneration >= Number.MAX_SAFE_INTEGER ||
      !Number.isSafeInteger(owner.historyActive) ||
      owner.historyActive >= 4096
    ) {
      owner.historyKnown = false;
      return false;
    }
    owner.historyGeneration++;
    owner.historyActive++;
    return true;
  } catch {
    return false;
  }
}
export function endPermissionAttemptWork(
  owner: PermissionAttemptDomainOwner,
  ticket: boolean,
): void {
  try {
    if (!ticket) return;
    if (
      !Number.isSafeInteger(owner.historyActive) ||
      owner.historyActive <= 0 ||
      owner.historyGeneration >= Number.MAX_SAFE_INTEGER
    ) {
      owner.historyKnown = false;
      return;
    }
    owner.historyGeneration++;
    owner.historyActive--;
  } catch {
    /* Optional evidence cannot replace an ordinary outcome. */
  }
}
export function capturePermissionAttemptInput<T>(
  owner: PermissionAttemptDomainOwner,
  operation: () => T,
): T {
  const ticket = beginPermissionAttemptWork(owner);
  try {
    return operation();
  } finally {
    endPermissionAttemptWork(owner, ticket);
  }
}
export function settlePermissionAttemptWork<T>(
  owner: PermissionAttemptDomainOwner,
  ticket: boolean,
  result: Promise<T>,
): Promise<T> {
  try {
    void result.then(
      () => endPermissionAttemptWork(owner, ticket),
      () => endPermissionAttemptWork(owner, ticket),
    );
  } catch {
    // Failing to attach optional ownership evidence cannot replace an already
    // obtained ordinary result. Keep the domain unknown instead of refunding.
    try {
      owner.historyKnown = false;
    } catch {
      /* Ordinary result remains intact. */
    }
  }
  return result;
}
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const text = (v: unknown, max = 32768): v is string => typeof v === 'string' && v.length <= max;
function fields(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[],
): value is Record<string, unknown> {
  return (
    plain(value) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        allowed.includes(key) &&
        Object.getOwnPropertyDescriptor(value, key)?.enumerable === true,
    ) &&
    required.every((key) => Object.hasOwn(value, key) && value[key] !== undefined)
  );
}
function strictDownload(
  value: unknown,
  binding: Record<string, unknown>,
  createdAt: number,
): value is Record<string, unknown> {
  if (
    !fields(
      value,
      [
        'id',
        'assetId',
        'filename',
        'url',
        'kind',
        'state',
        'chromeDownloadId',
        'requestRuleId',
        'error',
        'createdAt',
        'updatedAt',
        'owner',
      ],
      ['id', 'assetId', 'filename', 'url', 'kind', 'state', 'createdAt', 'updatedAt'],
    ) ||
    !text(value.id, 512) ||
    !value.id ||
    value.assetId !== binding.id ||
    !text(value.filename, 16384) ||
    !text(value.url) ||
    !['image', 'video', 'audio', 'playlist'].includes(value.kind as string) ||
    !['queued', 'downloading', 'complete', 'interrupted'].includes(value.state as string) ||
    !finite(value.createdAt) ||
    value.createdAt < createdAt ||
    !finite(value.updatedAt) ||
    value.updatedAt < value.createdAt ||
    !(
      value.url === binding.url ||
      (typeof binding.url === 'string' &&
        binding.url.startsWith('data:image/') &&
        value.kind === 'image' &&
        value.url === '')
    ) ||
    (value.chromeDownloadId !== undefined && !integer(value.chromeDownloadId)) ||
    (value.error !== undefined && !text(value.error))
  )
    return false;
  const ref = value.requestRuleId;
  if (
    ref !== undefined &&
    (!isRequestRuleReference(ref) ||
      (typeof ref !== 'number' &&
        (!fields(
          ref,
          ['version', 'id', 'scope', 'ownerId', 'generation'],
          ['version', 'id', 'scope', 'ownerId', 'generation'],
        ) ||
          ref.scope !== 'download' ||
          ref.ownerId !== value.id)))
  )
    return false;
  const owner = value.owner;
  return (
    owner === undefined ||
    (fields(
      owner,
      ['tabId', 'pageIdentity', 'mediaEpoch', 'documentId'],
      ['tabId', 'pageIdentity', 'mediaEpoch'],
    ) &&
      integer(owner.tabId) &&
      text(owner.pageIdentity, 16384) &&
      owner.pageIdentity.trim().length > 0 &&
      integer(owner.mediaEpoch) &&
      (owner.documentId === undefined ||
        (text(owner.documentId, 512) && owner.documentId.trim().length > 0)))
  );
}
function strictAttempt(value: unknown, id: string, ttlMs: number): number | undefined {
  if (
    !fields(
      value,
      ['intentId', 'assets', 'state', 'createdAt', 'expiresAt', 'downloads'],
      ['intentId', 'assets', 'state', 'createdAt', 'expiresAt'],
    ) ||
    value.intentId !== id ||
    !id ||
    id.length > 512 ||
    !Array.isArray(value.assets) ||
    value.assets.length > 1024 ||
    !['started', 'completed'].includes(value.state as string) ||
    !finite(value.createdAt) ||
    !finite(value.expiresAt) ||
    value.expiresAt !== value.createdAt + ttlMs
  )
    return undefined;
  const ids = new Set<string>();
  for (const binding of value.assets as unknown[]) {
    if (
      !fields(binding, ['id', 'url'], ['id', 'url']) ||
      !text(binding.id, 512) ||
      !binding.id ||
      ids.has(binding.id) ||
      !text(binding.url, 1024 * 1024) ||
      !binding.url
    )
      return undefined;
    ids.add(binding.id);
  }
  if (value.state === 'started') return value.downloads === undefined ? value.expiresAt : undefined;
  if (!Array.isArray(value.downloads) || value.downloads.length !== value.assets.length)
    return undefined;
  const records = new Set<string>();
  for (let index = 0; index < value.assets.length; index++) {
    const download: unknown = value.downloads[index];
    if (
      !strictDownload(download, value.assets[index] as Record<string, unknown>, value.createdAt) ||
      records.has(download.id as string)
    )
      return undefined;
    records.add(download.id as string);
  }
  return value.expiresAt;
}
interface Proof {
  generation: number;
  data: ConsumerObservation;
  expiries: readonly number[];
  regions: readonly boolean[];
}
/** Pure optional construction; no native I/O or new collection at import. */
export function createPermissionAttemptDomainObserver(options: {
  owner: PermissionAttemptDomainOwner;
  area: Area;
  prefix: string;
  ttlMs: number;
  now(): number;
}) {
  let proofs: Map<object, Proof | undefined> | undefined,
    nativePending = 0,
    lastClock = -1;
  const clock = (): number | undefined => {
    try {
      const now = options.now();
      if (!finite(now) || now < lastClock) {
        options.owner.historyKnown = false;
        return undefined;
      }
      lastClock = now;
      return now;
    } catch {
      options.owner.historyKnown = false;
      return undefined;
    }
  };
  const adapterIdle = (): boolean => {
    const inspect = options.area.inspect;
    if (inspect === undefined) return true;
    if (typeof inspect !== 'function') return false;
    const raw = inspect.call(options.area),
      builder = createConsumerObservationBuilder();
    builder.value('adapter-activity', raw);
    if (
      !builder.finish().complete ||
      !plain(raw) ||
      Reflect.ownKeys(raw).length !== 8 ||
      Object.keys(raw).length !== 8 ||
      raw.active !== false ||
      !integer(raw.admissionRejected)
    )
      return false;
    return [
      'pendingWrites',
      'retainedBytesEstimate',
      'pendingOperations',
      'retainedOperationBytesEstimate',
      'observationOperations',
      'observationBytesEstimate',
    ].every((key) => Object.hasOwn(raw, key) && Object.is(raw[key], 0));
  };
  const idle = (): boolean => {
    const generation = options.owner.historyGeneration;
    return (
      options.owner.historyKnown &&
      options.owner.historyActive === 0 &&
      options.owner.executions.size === 0 &&
      options.owner.retirement === undefined &&
      adapterIdle() &&
      options.owner.historyKnown &&
      options.owner.historyActive === 0 &&
      options.owner.executions.size === 0 &&
      options.owner.retirement === undefined &&
      generation === options.owner.historyGeneration
    );
  };
  const cursor = () => {
    const descriptor = Object.getOwnPropertyDescriptor(options.owner, 'retirementCursor');
    if (
      descriptor &&
      (!Object.hasOwn(descriptor, 'value') ||
        (descriptor.value !== undefined &&
          (!text(descriptor.value, 512) || !descriptor.value.startsWith(options.prefix))))
    )
      throw new Error('Unknown retirement cursor');
    return { present: descriptor !== undefined, value: descriptor?.value as string | undefined };
  };
  const current = (handle: object): boolean => {
    try {
      const proof = proofs?.get(handle);
      if (
        !proof ||
        !idle() ||
        nativePending !== 0 ||
        proof.generation !== options.owner.historyGeneration
      )
        return false;
      const now = clock();
      return (
        now !== undefined &&
        proof.expiries.every((expiry, index) => expiry > now === proof.regions[index])
      );
    } catch {
      return false;
    }
  };
  const native = async <T>(
    read: PermissionAttemptDomainRead,
    operation: () => Promise<T>,
    stable: () => boolean,
  ): Promise<T | undefined> => {
    if (nativePending >= 16) return undefined;
    let accepting = true,
      claimed = false,
      started = false,
      fulfilled = false,
      invalid = false;
    let originalValue: T | undefined;
    try {
      const view = await read(() => {
        if (!accepting || claimed) {
          invalid = true;
          return Promise.resolve(undefined as T);
        }
        claimed = true;
        if (!stable() || nativePending >= 16) return Promise.resolve(undefined as T);
        started = true;
        nativePending++;
        let original: Promise<T>;
        try {
          original = operation();
        } catch (error) {
          nativePending--;
          throw error;
        }
        const tracked = Promise.resolve(original).then(
          (value) => {
            nativePending--;
            fulfilled = true;
            originalValue = value;
            return value;
          },
          (error: unknown) => {
            nativePending--;
            throw error;
          },
        );
        void tracked.catch(() => undefined);
        return tracked;
      });
      return started && fulfilled && !invalid && Object.is(view, originalValue) ? view : undefined;
    } finally {
      accepting = false;
    }
  };
  const names = async (
    read: PermissionAttemptDomainRead,
    stable: () => boolean,
  ): Promise<string[] | undefined> => {
    const nativeKeys = options.area.getNativeKeys,
      method = nativeKeys === undefined ? options.area.getKeys : nativeKeys;
    if (typeof method !== 'function' || !stable()) return undefined;
    const raw = await native(read, () => method.call(options.area), stable);
    if (!stable()) return undefined;
    const builder = createConsumerObservationBuilder();
    builder.value('native-keys', raw);
    if (
      !builder.finish().complete ||
      !Array.isArray(raw) ||
      raw.length > 8192 ||
      raw.some((key) => !text(key, 512) || !key) ||
      new Set(raw).size !== raw.length
    )
      return undefined;
    const selected = raw.filter((key) => key.startsWith(options.prefix)).sort();
    return selected.length <= 512 ? selected : undefined;
  };
  const pass = async (
    read: PermissionAttemptDomainRead,
    stable: () => boolean,
  ): Promise<Omit<Proof, 'generation'> | undefined> => {
    const before = await names(read, stable);
    if (!before || !stable()) return undefined;
    const raw: Record<string, unknown> = {};
    for (let offset = 0; offset < before.length; offset += 8) {
      if (!stable()) return undefined;
      const selected = before.slice(offset, offset + 8);
      const batch = await native(read, () => options.area.get(selected), stable);
      if (!stable()) return undefined;
      const builder = createConsumerObservationBuilder();
      builder.value('native-batch', batch);
      if (
        !builder.finish().complete ||
        !plain(batch) ||
        Reflect.ownKeys(batch).length !== selected.length ||
        Object.keys(batch).length !== selected.length ||
        selected.some((key) => !Object.hasOwn(batch, key) || batch[key] === undefined) ||
        Object.keys(batch).some((key) => !selected.includes(key))
      )
        return undefined;
      for (const key of selected) raw[key] = batch[key];
    }
    const after = await names(read, stable);
    if (
      !after ||
      !stable() ||
      before.length !== after.length ||
      before.some((key, index) => key !== after[index])
    )
      return undefined;
    const memory = cursor(),
      builder = createConsumerObservationBuilder();
    builder.value('raw-attempts', raw);
    builder.value('retirement-cursor', memory);
    const data = builder.finish();
    if (!data.complete) return undefined;
    const expiries: number[] = [];
    for (const key of before) {
      const expiry = strictAttempt(raw[key], key.slice(options.prefix.length), options.ttlMs);
      if (expiry === undefined) return undefined;
      expiries.push(expiry);
    }
    const check = createConsumerObservationBuilder();
    check.value('raw-attempts', raw);
    check.value('retirement-cursor', cursor());
    if (!equalConsumerObservations(data, check.finish()) || !stable()) return undefined;
    const now = clock();
    return now === undefined
      ? undefined
      : { data, expiries, regions: expiries.map((expiry) => expiry > now) };
  };
  return {
    async observe(
      read: PermissionAttemptDomainRead,
      live: () => boolean = () => true,
    ): Promise<PermissionAttemptDomainHandle | undefined> {
      let handle: object | undefined;
      try {
        if (
          typeof read !== 'function' ||
          typeof live !== 'function' ||
          !idle() ||
          !live() ||
          nativePending >= 16 ||
          clock() === undefined
        )
          return undefined;
        proofs ??= new Map();
        if (proofs.size >= 16) return undefined;
        handle = Object.freeze(Object.create(null) as object);
        proofs.set(handle, undefined);
        const generation = options.owner.historyGeneration,
          stable = () =>
            idle() &&
            live() &&
            generation === options.owner.historyGeneration &&
            clock() !== undefined;
        const first = await pass(read, stable);
        if (!first || !stable()) return undefined;
        const second = await pass(read, stable);
        if (
          !second ||
          !stable() ||
          !equalConsumerObservations(first.data, second.data) ||
          first.expiries.length !== second.expiries.length ||
          first.expiries.some(
            (expiry, index) =>
              expiry !== second.expiries[index] || first.regions[index] !== second.regions[index],
          )
        )
          return undefined;
        proofs.set(handle, { generation, ...second });
        if (!current(handle) || !stable()) return undefined;
        const accepted = handle;
        handle = undefined;
        return accepted;
      } catch {
        return undefined;
      } finally {
        if (handle) {
          try {
            proofs?.delete(handle);
          } catch {
            options.owner.historyKnown = false;
          }
        }
      }
    },
    current,
    same(a: object, b: object): boolean {
      try {
        const first = proofs?.get(a),
          second = proofs?.get(b);
        return (
          !!first &&
          !!second &&
          current(a) &&
          current(b) &&
          equalConsumerObservations(first.data, second.data) &&
          first.expiries.length === second.expiries.length &&
          first.expiries.every(
            (expiry, index) =>
              expiry === second.expiries[index] && first.regions[index] === second.regions[index],
          )
        );
      } catch {
        return false;
      }
    },
    release(handle: object): void {
      try {
        proofs?.delete(handle);
      } catch {
        /* Unknown proof never owns business work. */
      }
    },
  };
}
