import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';

export type MergeJobHistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
/** Private local identity only. Never a wire authorization or serialized job. */
export type MergeJobHistoryObservation = object;
export interface MergeJobHistoryOwnership {
  historyKnown: boolean;
  historyGeneration: number;
  historyOperations: number;
  progressSnapshots: number;
  progressBytes: number;
  customOperations: number;
  customBytes: number;
}
interface Area {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  getKeys?(): Promise<string[]>;
  getNativeKeys?(): Promise<string[] | undefined>;
  inspect?(): unknown;
}
interface Proof {
  generation: number;
  data: ConsumerObservation;
  expiries: readonly number[];
  regions: readonly boolean[];
}
export function beginMergeJobHistoryWork(owner: MergeJobHistoryOwnership): boolean {
  if (!owner.historyKnown) return false;
  if (
    !Number.isSafeInteger(owner.historyGeneration) ||
    owner.historyGeneration >= Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(owner.historyOperations) ||
    owner.historyOperations >= 4096
  ) {
    owner.historyKnown = false;
    return false;
  }
  owner.historyGeneration++;
  owner.historyOperations++;
  return true;
}
export function endMergeJobHistoryWork(owner: MergeJobHistoryOwnership, ticket: boolean): void {
  if (!ticket) return;
  if (
    !Number.isSafeInteger(owner.historyOperations) ||
    owner.historyOperations <= 0 ||
    owner.historyGeneration >= Number.MAX_SAFE_INTEGER
  ) {
    owner.historyKnown = false;
    return;
  }
  owner.historyOperations--;
  owner.historyGeneration++;
}
export function captureMergeJobHistoryWork<T>(
  owner: MergeJobHistoryOwnership,
  operation: () => T,
): T {
  const ticket = beginMergeJobHistoryWork(owner);
  try {
    return operation();
  } finally {
    endMergeJobHistoryWork(owner, ticket);
  }
}

/** Optional reader construction performs no native read, global allocation or
 * asynchronous work. Any failure after explicit observation is unknown only.
 * Encoded budgets do not bound native IPC allocations or physical process RAM. */
export function createMergeJobHistoryObserver(options: {
  owner: MergeJobHistoryOwnership;
  local: Area;
  session: Area;
  localPrefix: string;
  sessionPrefix: string;
  now(): number;
  validate(local: Record<string, unknown>, session: Record<string, unknown>): number[] | undefined;
}) {
  let proofs: Map<object, Proof | undefined> | undefined;
  let nativePending = 0;
  let lastClock = -1;
  const queueIdle = () =>
    options.owner.historyKnown &&
    options.owner.historyOperations === 0 &&
    options.owner.progressSnapshots === 0 &&
    options.owner.progressBytes === 0 &&
    options.owner.customOperations === 0 &&
    options.owner.customBytes === 0;
  const areaIdle = (area: Area): boolean => {
    if (area.inspect === undefined) return true;
    if (typeof area.inspect !== 'function') return false;
    const raw = area.inspect(),
      builder = createConsumerObservationBuilder();
    builder.value('adapter-activity', raw);
    if (!builder.finish().complete || raw === null || typeof raw !== 'object' || Array.isArray(raw))
      return false;
    const fields = [
      'pendingWrites',
      'retainedBytesEstimate',
      'pendingOperations',
      'retainedOperationBytesEstimate',
      'observationOperations',
      'observationBytesEstimate',
    ];
    const value = raw as Record<string, unknown>;
    return (
      Reflect.ownKeys(value).length === 8 &&
      Object.keys(value).length === 8 &&
      value.active === false &&
      Number.isSafeInteger(value.admissionRejected) &&
      Number(value.admissionRejected) >= 0 &&
      fields.every((key) => Object.hasOwn(value, key) && Object.is(value[key], 0))
    );
  };
  const idle = () => {
    const generation = options.owner.historyGeneration;
    return (
      queueIdle() &&
      areaIdle(options.local) &&
      areaIdle(options.session) &&
      queueIdle() &&
      generation === options.owner.historyGeneration
    );
  };
  const clock = (): number | undefined => {
    let now: number;
    try {
      now = options.now();
    } catch {
      options.owner.historyKnown = false;
      return undefined;
    }
    if (!Number.isSafeInteger(now) || now < 0 || now < lastClock) {
      options.owner.historyKnown = false;
      return undefined;
    }
    lastClock = now;
    return now;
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
    read: MergeJobHistoryRead,
    operation: () => Promise<T>,
    stable: () => boolean,
  ): Promise<T | undefined> => {
    if (nativePending >= 16) return undefined;
    let claimed = false,
      invoked = false,
      fulfilled = false,
      invalid = false;
    let original: T | undefined;
    let open = true;
    try {
      const value = await read(() => {
        if (!open || claimed) {
          invalid = true;
          return Promise.resolve(undefined as T);
        }
        claimed = true;
        if (!stable() || nativePending >= 16) return Promise.resolve(undefined as T);
        invoked = true;
        nativePending++;
        try {
          // The caller's deadline is not settlement of this original promise.
          const result = operation();
          const tracked = Promise.resolve(result).then(
            (value) => {
              nativePending--;
              original = value;
              fulfilled = true;
              return value;
            },
            (error: unknown) => {
              nativePending--;
              throw error;
            },
          );
          // A deadline adapter can stop awaiting this view without stopping the
          // original native promise. Retain its slot and observe late rejection.
          void tracked.catch(() => undefined);
          return tracked;
        } catch (error) {
          nativePending--;
          throw error;
        }
      });
      return invoked && fulfilled && !invalid && Object.is(original, value) ? value : undefined;
    } finally {
      open = false;
    }
  };
  const keys = async (
    area: Area,
    prefix: string,
    read: MergeJobHistoryRead,
    stable: () => boolean,
  ): Promise<string[] | undefined> => {
    // Production budgetedSessionStorage.getKeys has a get(null) compatibility
    // fallback. Its explicit native-only method MUST win even when unavailable.
    const nativeKeys = area.getNativeKeys;
    const method = nativeKeys === undefined ? area.getKeys : nativeKeys;
    if (typeof method !== 'function') return undefined;
    const raw = await native(read, () => method.call(area), stable);
    if (!stable()) return undefined;
    const builder = createConsumerObservationBuilder();
    builder.value('native-keys', raw);
    if (
      !builder.finish().complete ||
      !Array.isArray(raw) ||
      raw.length > 8192 ||
      raw.some((key) => typeof key !== 'string' || key.length < 1 || key.length > 512) ||
      new Set(raw).size !== raw.length
    )
      return undefined;
    const selected = raw.filter((key) => key.startsWith(prefix)).sort();
    return selected.length <= 512 ? selected : undefined;
  };
  const values = async (
    area: Area,
    names: string[],
    read: MergeJobHistoryRead,
    stable: () => boolean,
  ): Promise<Record<string, unknown> | undefined> => {
    const result: Record<string, unknown> = {};
    for (let offset = 0; offset < names.length; offset += 8) {
      if (!stable()) return undefined;
      const selected = names.slice(offset, offset + 8);
      const raw = await native(read, () => area.get(selected), stable);
      if (!stable()) return undefined;
      const builder = createConsumerObservationBuilder();
      builder.value('native-selected', raw);
      if (
        !builder.finish().complete ||
        raw === null ||
        typeof raw !== 'object' ||
        Array.isArray(raw) ||
        Reflect.ownKeys(raw).length !== selected.length ||
        Object.keys(raw).length !== selected.length ||
        selected.some((key) => !Object.hasOwn(raw, key) || raw[key] === undefined) ||
        Object.keys(raw).some((key) => !selected.includes(key))
      )
        return undefined;
      for (const key of selected) result[key] = raw[key];
    }
    return result;
  };
  const sameKeys = (a: string[], b: string[]) =>
    a.length === b.length && a.every((key, index) => key === b[index]);
  const pass = async (
    read: MergeJobHistoryRead,
    stable: () => boolean,
  ): Promise<Pick<Proof, 'data' | 'expiries' | 'regions'> | undefined> => {
    const localKeys = await keys(options.local, options.localPrefix, read, stable);
    if (!localKeys || !stable()) return undefined;
    const sessionKeys = await keys(options.session, options.sessionPrefix, read, stable);
    if (!sessionKeys || !stable()) return undefined;
    const local = await values(options.local, localKeys, read, stable);
    if (!local || !stable()) return undefined;
    const session = await values(options.session, sessionKeys, read, stable);
    if (!session || !stable()) return undefined;
    const localAfter = await keys(options.local, options.localPrefix, read, stable);
    if (!localAfter || !stable() || !sameKeys(localKeys, localAfter)) return undefined;
    const sessionAfter = await keys(options.session, options.sessionPrefix, read, stable);
    if (!sessionAfter || !stable() || !sameKeys(sessionKeys, sessionAfter)) return undefined;
    // Encode the complete borrowed native graph before any model predicate.
    // Getter/proxy/shape uncertainty cannot be erased by a normalizing parser.
    const builder = createConsumerObservationBuilder();
    builder.value('local', local);
    builder.value('session', session);
    const data = builder.finish();
    if (!data.complete) return undefined;
    const expiries = options.validate(local, session);
    if (!expiries || expiries.some((n) => !Number.isSafeInteger(n) || n < 0)) return undefined;
    const afterValidation = createConsumerObservationBuilder();
    afterValidation.value('local', local);
    afterValidation.value('session', session);
    if (!equalConsumerObservations(data, afterValidation.finish())) return undefined;
    const now = clock();
    if (now === undefined || !stable()) return undefined;
    return { data, expiries, regions: expiries.map((expiry) => expiry > now) };
  };
  return {
    async observe(
      read: MergeJobHistoryRead,
      live: () => boolean = () => true,
    ): Promise<MergeJobHistoryObservation | undefined> {
      let handle: object | undefined;
      try {
        if (
          typeof read !== 'function' ||
          typeof live !== 'function' ||
          !idle() ||
          !live() ||
          nativePending >= 16
        )
          return undefined;
        proofs ??= new Map();
        if (proofs.size >= 16) return undefined;
        handle = Object.freeze(Object.create(null) as object);
        proofs.set(handle, undefined);
        const generation = options.owner.historyGeneration;
        const stable = () => idle() && live() && options.owner.historyGeneration === generation;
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
    /** Local entry/settlement + time-region check ONLY. Persisted comparison
     * requires a fresh independent observe and same; no cross-context lock. */
    current,
    same(a: MergeJobHistoryObservation, b: MergeJobHistoryObservation): boolean {
      try {
        const left = proofs?.get(a),
          right = proofs?.get(b);
        return (
          !!left &&
          !!right &&
          current(a) &&
          current(b) &&
          equalConsumerObservations(left.data, right.data) &&
          left.expiries.length === right.expiries.length &&
          left.expiries.every(
            (value, index) =>
              value === right.expiries[index] && left.regions[index] === right.regions[index],
          )
        );
      } catch {
        return false;
      }
    },
    release(handle: MergeJobHistoryObservation): void {
      try {
        proofs?.delete(handle);
      } catch {
        /* Unknown handle cannot affect ordinary work. */
      }
    },
  };
}
