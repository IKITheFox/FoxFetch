/** Worker-private only. These handles/owners and raw permission strings must
 * never be accepted from a wire sender, serialized, logged or stored. */
export type NativePermissionHistoryRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;
export interface NativePermissionHistoryObservation {
  readonly __nativePermissionHistory?: never;
}
export interface NativePermissionWorkTicket {
  readonly __nativePermissionWorkTicket?: never;
}
interface Source {
  chrome: object;
  permissions: object;
  getAll: (...args: never[]) => unknown;
}
interface Proof {
  epoch: number;
  source: Source;
  raw: string;
  webRequest: boolean;
  fullWebRequest: boolean;
}

function data(value: object, key: PropertyKey): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value'))
    throw new Error('Unknown permission data');
  return descriptor.value;
}
function currentSource(): Source | undefined {
  try {
    const chromeValue = data(globalThis, 'chrome');
    if (!chromeValue || typeof chromeValue !== 'object') return;
    const permissions = data(chromeValue, 'permissions');
    if (!permissions || typeof permissions !== 'object') return;
    const getAll = data(permissions, 'getAll');
    return typeof getAll === 'function'
      ? { chrome: chromeValue, permissions, getAll: getAll as Source['getAll'] }
      : undefined;
  } catch {
    return;
  }
}
const sameSource = (left: Source, right: Source | undefined) =>
  !!right &&
  left.chrome === right.chrome &&
  left.permissions === right.permissions &&
  left.getAll === right.getAll;

function rawSnapshot(value: unknown): Pick<Proof, 'raw' | 'webRequest' | 'fullWebRequest'> | undefined {
  try {
    if (!value || typeof value !== 'object') return;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== 2 || !keys.includes('permissions') || !keys.includes('origins')) return;
    let textUnits = 0;
    let webRequest = false, http = false, https = false;
    const fields: unknown[] = [];
    for (const key of keys) {
      if (key !== 'permissions' && key !== 'origins') return;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) return;
      const array: unknown = descriptor.value;
      if (!Array.isArray(array) || Object.getPrototypeOf(array) !== Array.prototype) return;
      const length = data(array, 'length');
      if (
        typeof length !== 'number' ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > (key === 'permissions' ? 512 : 4096)
      )
        return;
      const arrayKeys = Reflect.ownKeys(array);
      if (
        arrayKeys.length !== length + 1 ||
        arrayKeys.some(
          (name) =>
            typeof name !== 'string' ||
            (name !== 'length' && (!/^(?:0|[1-9]\d*)$/.test(name) || Number(name) >= length)),
        )
      )
        return;
      const items: unknown[] = [];
      for (const name of arrayKeys) {
        const item = Object.getOwnPropertyDescriptor(array, name);
        if (!item || !Object.hasOwn(item, 'value')) return;
        const content: unknown = item.value;
        if (name !== 'length') {
          if (
            typeof content !== 'string' ||
            !content ||
            content.length > (key === 'permissions' ? 256 : 16384)
          )
            return;
          textUnits += content.length;
          if (textUnits > 524288) return;
          if (key === 'permissions') webRequest ||= content === 'webRequest';
          else if (content === '<all_urls>') http = https = true;
          else {
            // Chrome ignores path restrictions in host permissions. An exact
            // port or a named host does not cover the whole protocol.
            const scheme = /^(https?|\*):\/\/\*(?::\*)?\//u.exec(content)?.[1];
            http ||= scheme === 'http' || scheme === '*';
            https ||= scheme === 'https' || scheme === '*';
          }
        }
        items.push([
          name,
          content,
          item.enumerable === true,
          item.writable === true,
          item.configurable === true,
        ]);
      }
      fields.push([
        key,
        descriptor.enumerable === true,
        descriptor.writable === true,
        descriptor.configurable === true,
        items,
      ]);
    }
    return {
      raw: JSON.stringify([prototype === null ? 'null' : 'object', fields]),
      webRequest,
      fullWebRequest: webRequest && http && https,
    };
  } catch {
    return;
  }
}

/** No provider argument and no chrome access or collection allocation during
 * import/construction. The owning Worker binds actual events and prompt sites. */
export function createNativePermissionHistoryObservation() {
  let known = true,
    epoch = 0,
    nativePending = 0;
  let work: Set<NativePermissionWorkTicket> | undefined;
  let proofs: Map<NativePermissionHistoryObservation, Proof> | undefined;
  const change = () => {
    if (epoch >= 9007199254740991) known = false;
    else epoch++;
  };
  const businessIdle = () => known && (work?.size ?? 0) === 0;
  const idle = () => businessIdle() && nativePending === 0;
  const beginWork = (): NativePermissionWorkTicket | undefined => {
    try {
      change();
      if (!known) return;
      work ??= new Set();
      if (work.size >= 64) {
        known = false;
        return;
      }
      const ticket = Object.freeze(Object.create(null)) as NativePermissionWorkTicket;
      work.add(ticket);
      return ticket;
    } catch {
      known = false;
      return;
    }
  };
  const endWork = (ticket: NativePermissionWorkTicket | undefined): void => {
    try {
      if (ticket === undefined) return;
      if (!work?.delete(ticket)) known = false;
      change();
    } catch {
      known = false;
    }
  };
  const issue = async (
    source: Source,
    read: NativePermissionHistoryRead,
    live: () => boolean,
  ): Promise<unknown> => {
    let closed = false,
      invoked = false,
      violated = false,
      completed = false,
      succeeded = false;
    let actual: unknown;
    try {
      const then = data(Promise.prototype, 'then');
      if (typeof then !== 'function') return;
      const result = await read(() => {
        const repeated = invoked;
        invoked = true;
        if (closed || repeated) {
          violated = true;
          change();
          return Promise.resolve(undefined);
        }
        if (!known || nativePending >= 16 || !live() || !sameSource(source, currentSource()))
          return Promise.resolve(undefined);
        nativePending++;
        const pending = (async () => {
          try {
            const original = Reflect.apply(source.getAll, source.permissions, []);
            // Native Promise brand probe; never reads a caller/native value's
            // own then getter and never assimilates an unverified thenable.
            const tracked = Reflect.apply(then, original, [
              (value: unknown) => value,
              (error: unknown) => {
                throw error;
              },
            ]);
            Reflect.apply(then, tracked, [undefined, () => undefined]);
            actual = await tracked;
            completed = true;
            succeeded = true;
            return actual;
          } catch (error) {
            completed = true;
            throw error;
          } finally {
            nativePending--;
          }
        })();
        Reflect.apply(then, pending, [undefined, () => undefined]);
        return pending;
      });
      return invoked &&
        !violated &&
        completed &&
        succeeded &&
        Object.is(result, actual) &&
        live() &&
        sameSource(source, currentSource())
        ? actual
        : undefined;
    } catch {
      return;
    } finally {
      closed = true;
    }
  };
  const current = (handle: NativePermissionHistoryObservation): boolean => {
    try {
      const proof = proofs?.get(handle);
      return (
        !!proof && idle() && proof.epoch === epoch && sameSource(proof.source, currentSource())
      );
    } catch {
      return false;
    }
  };
  const observeHistoryDomain = async (
    read: NativePermissionHistoryRead,
    live: () => boolean = () => true,
  ): Promise<NativePermissionHistoryObservation | undefined> => {
    let reserved: NativePermissionHistoryObservation | undefined;
    try {
      if (!businessIdle() || nativePending >= 16 || !live() || typeof read !== 'function') return;
      const source = currentSource(),
        beforeEpoch = epoch;
      if (!source) return;
      proofs ??= new Map();
      if (proofs.size >= 16) return;
      const handle = Object.freeze(Object.create(null)) as NativePermissionHistoryObservation;
      proofs.set(handle, { epoch: -1, source, raw: '', webRequest: false, fullWebRequest: false });
      reserved = handle;
      const stable = () =>
        idle() && live() && epoch === beforeEpoch && sameSource(source, currentSource());
      const first = rawSnapshot(await issue(source, read, live));
      if (!first || !stable()) return;
      const second = rawSnapshot(await issue(source, read, live));
      if (!second || second.raw !== first.raw || !stable()) return;
      proofs.set(handle, { epoch: beforeEpoch, source, ...second });
      reserved = undefined;
      return handle;
    } catch {
      return;
    } finally {
      if (reserved) proofs?.delete(reserved);
    }
  };
  const observeWebRequestGrant = async (
    mode: 'native' | 'absent',
    read: NativePermissionHistoryRead,
    live: () => boolean = () => true,
  ): Promise<(() => boolean) | undefined> => {
    const handle = await observeHistoryDomain(read, live);
    if (!handle) return;
    try {
      const observed = proofs?.get(handle);
      if (
        !observed ||
        !(mode === 'absent' ? observed.webRequest === false : observed.fullWebRequest) ||
        !current(handle) ||
        !live()
      ) return;
      const { epoch: observedEpoch, source } = observed;
      return () => idle() && epoch === observedEpoch && sameSource(source, currentSource());
    } catch {
      return;
    } finally {
      proofs?.delete(handle);
    }
  };
  return {
    noteChange(): void {
      change();
    },
    beginWork,
    endWork,
    /** Invoke synchronously and preserve both native Promise identity and the
     * original synchronous exception. Observation failures never deny work. */
    task<T>(operation: () => Promise<T>): Promise<T> {
      const ticket = beginWork();
      let pending: Promise<T>;
      try {
        pending = operation();
      } catch (error) {
        endWork(ticket);
        throw error;
      }
      try {
        const then = data(Promise.prototype, 'then');
        if (typeof then !== 'function') throw new Error('Unknown native Promise owner');
        Reflect.apply(then, pending, [() => endWork(ticket), () => endWork(ticket)]);
      } catch {
        known = false;
      }
      return pending;
    },
    observeHistoryDomain,
    /** A short-lived Worker-local check of grants, without retaining the raw snapshot. */
    observeWebRequestCoverage: (read: NativePermissionHistoryRead, live?: () => boolean) =>
      observeWebRequestGrant('native', read, live),
    /** Exact absence of the API grant, independent of host coverage. */
    observeWebRequestAbsence: (read: NativePermissionHistoryRead, live?: () => boolean) =>
      observeWebRequestGrant('absent', read, live),
    isHistoryDomainCurrent: current,
    sameHistoryDomain(
      left: NativePermissionHistoryObservation,
      right: NativePermissionHistoryObservation,
    ): boolean {
      try {
        const a = proofs?.get(left),
          b = proofs?.get(right);
        return (
          !!a &&
          !!b &&
          current(left) &&
          current(right) &&
          a.epoch === b.epoch &&
          sameSource(a.source, b.source) &&
          a.raw === b.raw
        );
      } catch {
        return false;
      }
    },
    releaseHistoryDomain(handle: NativePermissionHistoryObservation): void {
      try {
        proofs?.delete(handle);
      } catch {
        /* A proof never owns a native operation. */
      }
    },
  };
}
