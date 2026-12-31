/** Worker-private observations only. No record, token, URL or observation is a
 * message receipt, persisted job proof, or authority to suppress business work. */
export interface MergeDockGrantObservation {
  readonly __mergeDockGrantObservation?: never;
}
export type MergeDockGrantObservationRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;
interface State {
  readonly grants: Map<string, unknown>;
  readonly owners: Map<number, unknown>;
  readonly publications: Map<string, { pending: Set<symbol>; committed: boolean }>;
  readonly claims: Set<string>;
}
interface Storage {
  getKeys?(): Promise<string[]>;
  getNativeKeys?(): Promise<string[] | undefined>;
  get(keys: string[]): Promise<Record<string, unknown>>;
}
interface Snapshot {
  epoch: number;
  time: number;
  values: string;
  identities: unknown[];
  grants: Map<string, string>;
}
interface Witness {
  local: Snapshot;
  persisted?: string;
}
const TTL = 6 * 60 * 60 * 1000;
const PREFIX = 'foxfetch:merge-dock-grant:';
const FIELDS = [
  'token',
  'scope',
  'jobId',
  'tabId',
  'pageUrl',
  'mediaEpoch',
  'issuedAt',
  'expiresAt',
] as const;

/** Initialization is optional and guarded. A failure disables this broker's
 * observations, never its ordinary permission gesture / storage operations. */
export function createMergeDockGrantObservation(
  readState: () => State,
  now: () => number,
  readStorage: () => Storage,
) {
  try {
    const proofs = new Map<MergeDockGrantObservation, Witness>();
    const tickets = new Set<object>();
    const uncertain = new Set<string>();
    const then = Promise.prototype.then;
    const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, 'size')!.get!;
    const setSize = Object.getOwnPropertyDescriptor(Set.prototype, 'size')!.get!;
    const boundedMap = (value: unknown, bound: number): value is Map<unknown, unknown> =>
      !!value &&
      Object.getPrototypeOf(value) === Map.prototype &&
      Reflect.ownKeys(value).length === 0 &&
      mapSize.call(value) <= bound;
    const boundedSet = (value: unknown, bound: number): value is Set<unknown> =>
      !!value &&
      Object.getPrototypeOf(value) === Set.prototype &&
      Reflect.ownKeys(value).length === 0 &&
      setSize.call(value) <= bound;
    let known = true,
      epoch = 0;
    let nativePending = 0,
      reading = false;
    let lastObservationTime: number | undefined;
    const change = () => {
      if (epoch >= 9007199254740991) known = false;
      else epoch++;
    };
    const text = (value: unknown, max: number) =>
      typeof value === 'string' && value.length > 0 && value.length <= max;
    const integer = (value: unknown) =>
      typeof value === 'number' &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      !Object.is(value, -0);
    const record = (value: unknown, names: readonly string[]) => {
      if (
        !value ||
        typeof value !== 'object' ||
        Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).length !== names.length
      )
        throw new Error('Unknown local record');
      const result: Record<string, unknown> = {};
      for (const name of names) {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor || !Object.hasOwn(descriptor, 'value'))
          throw new Error('Unknown local field');
        result[name] = descriptor.value;
      }
      return result;
    };
    const grant = (value: unknown, token: string, time: number) => {
      const item = record(value, FIELDS);
      if (
        !text(item.token, 512) ||
        item.token !== token ||
        !['action', 'path'].includes(item.scope as string) ||
        !text(item.jobId, 512) ||
        !integer(item.tabId) ||
        !text(item.pageUrl, 16384) ||
        !integer(item.mediaEpoch) ||
        !integer(item.issuedAt) ||
        !integer(item.expiresAt) ||
        Number(item.issuedAt) > time ||
        Number(item.expiresAt) <= time ||
        Number(item.expiresAt) - Number(item.issuedAt) !== TTL
      )
        throw new Error('Unknown grant');
      return item;
    };
    const capture = (ownRead = false): Snapshot | undefined => {
      try {
        if (!known || tickets.size || uncertain.size || nativePending || (reading && !ownRead))
          return;
        const state = readState(),
          time = now();
        if (!integer(time)) return;
        if (lastObservationTime !== undefined && time < lastObservationTime) {
          known = false;
          return;
        }
        lastObservationTime = time;
        if (
          !boundedMap(state.grants, 256) ||
          !boundedMap(state.owners, 128) ||
          !boundedMap(state.publications, 128) ||
          !boundedSet(state.claims, 256) ||
          state.claims.size
        )
          return;
        const identities: unknown[] = [],
          rows: unknown[] = [],
          grants = new Map<string, string>(),
          pairs = new Map<
            string,
            { issuedAt: unknown; expiresAt: unknown; action: boolean; path: boolean }
          >();
        for (const [tabId, raw] of state.owners) {
          if (!integer(tabId)) return;
          const owner = record(raw, ['jobId', 'pageUrl', 'mediaEpoch', 'permissionEligible']);
          if (
            !text(owner.jobId, 512) ||
            !text(owner.pageUrl, 16384) ||
            !integer(owner.mediaEpoch) ||
            typeof owner.permissionEligible !== 'boolean'
          )
            return;
          identities.push(raw);
          rows.push(['owner', tabId, owner]);
        }
        for (const [token, raw] of state.grants) {
          const item = grant(raw, token, time),
            ownerRaw = state.owners.get(Number(item.tabId));
          const owner = record(ownerRaw, ['jobId', 'pageUrl', 'mediaEpoch', 'permissionEligible']);
          if (
            owner.jobId !== item.jobId ||
            owner.pageUrl !== item.pageUrl ||
            owner.mediaEpoch !== item.mediaEpoch
          )
            return;
          const pairKey = JSON.stringify([item.jobId, item.tabId, item.pageUrl, item.mediaEpoch]);
          let pair = pairs.get(pairKey);
          if (!pair) {
            pair = {
              issuedAt: item.issuedAt,
              expiresAt: item.expiresAt,
              action: false,
              path: false,
            };
            pairs.set(pairKey, pair);
          }
          const scope = item.scope as 'action' | 'path';
          if (pair[scope] || pair.issuedAt !== item.issuedAt || pair.expiresAt !== item.expiresAt)
            return;
          pair[scope] = true;
          const encoded = JSON.stringify(item);
          grants.set(token, encoded);
          identities.push(raw);
          rows.push(['grant', token, item]);
        }
        for (const pair of pairs.values()) if (!pair.action || !pair.path) return;
        for (const [token, raw] of state.publications) {
          const publication = record(raw, ['pending', 'committed']);
          if (
            !text(token, 512) ||
            !boundedSet(publication.pending, 64) ||
            publication.pending.size ||
            typeof publication.committed !== 'boolean'
          )
            return;
          identities.push(raw, publication.pending);
          rows.push(['publication', token, publication.committed]);
        }
        return { epoch, time, values: JSON.stringify(rows), identities, grants };
      } catch {
        return;
      }
    };
    const same = (first: Snapshot, second: Snapshot) =>
      first.epoch === second.epoch &&
      second.time >= first.time &&
      first.values === second.values &&
      first.identities.length === second.identities.length &&
      first.identities.every((value, index) => value === second.identities[index]);
    const retain = (witness: Witness) => {
      if (proofs.size >= 64) return;
      const observation = Object.freeze(Object.create(null)) as MergeDockGrantObservation;
      proofs.set(observation, witness);
      return observation;
    };
    const persisted = async (local: Snapshot, read: MergeDockGrantObservationRead) => {
      if (reading || nativePending) return;
      reading = true;
      try {
        const storage = readStorage();
        // The production adapter's generic enumeration may copy all bodies.
        // Explicit native-only capability must win even when unavailable.
        const nativeKeys = storage.getNativeKeys;
        const enumerate = nativeKeys === undefined ? storage.getKeys : nativeKeys;
        if (typeof enumerate !== 'function') return;
        const check = () => {
          const current = capture(true);
          if (!current || !same(local, current)) throw new Error('Unknown grant owner');
        };
        async function native<T>(operation: () => Promise<T>): Promise<T> {
          check();
          let invoked = false,
            fulfilled = false,
            invalid = false,
            original: T | undefined,
            accepting = true,
            value: T | undefined;
          try {
            value = await read(() => {
              if (!accepting || invoked || nativePending !== 0 || !reading) {
                invalid = true;
                throw new Error('Closed grant read');
              }
              invoked = true;
              check();
              nativePending++;
              let result: Promise<T>;
              try {
                result = operation();
              } catch (error) {
                nativePending--;
                throw error;
              }
              const actual = Promise.resolve(result).then((data) => {
                original = data;
                fulfilled = true;
                return data;
              }).finally(() => {
                nativePending--;
              });
              void actual.catch(() => undefined);
              return actual;
            });
          } finally {
            accepting = false;
          }
          if (!invoked || invalid || !fulfilled || !Object.is(value, original) ||
              nativePending !== 0 || value === undefined)
            throw new Error('Unknown grant read');
          check();
          return value;
        }
        const ownEnumerate = enumerate;
        const keys = async () => {
          const raw = await native(() => ownEnumerate.call(storage));
          if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype) return;
          const lengthDescriptor = Object.getOwnPropertyDescriptor(raw, 'length');
          const length: unknown = lengthDescriptor?.value;
          if (
            !integer(length) ||
            Number(length) > 8192 ||
            Reflect.ownKeys(raw).length !== Number(length) + 1
          )
            return;
          const all: string[] = [];
          for (let index = 0; index < Number(length); index++) {
            const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
            if (
              !descriptor ||
              !Object.hasOwn(descriptor, 'value') ||
              !text(descriptor.value, 16384)
            )
              return;
            all.push(descriptor.value as string);
          }
          const keys = all.filter((key) => key.startsWith(PREFIX));
          if (keys.length > 256 || new Set(keys).size !== keys.length) return;
          keys.sort();
          return keys;
        };
        const pass = async () => {
          const selectedKeys = await keys();
          if (!selectedKeys) return;
          const rows: unknown[] = [],
            selected = new Map<string, string>();
          for (let offset = 0; offset < selectedKeys.length; offset += 32) {
            const batch = selectedKeys.slice(offset, offset + 32),
              values = await native(() => storage.get(batch));
            const data = record(values, batch);
            for (const key of batch) {
              const token = key.slice(PREFIX.length),
                item = grant(data[key], token, local.time),
                encoded = JSON.stringify(item);
              selected.set(token, encoded);
              rows.push([key, item]);
            }
          }
          if (selected.size !== local.grants.size) return;
          for (const [token, value] of local.grants) if (selected.get(token) !== value) return;
          const ending = await keys();
          if (!ending || JSON.stringify(selectedKeys) !== JSON.stringify(ending)) return;
          check();
          return JSON.stringify(rows);
        };
        const first = await pass();
        if (first === undefined) return;
        const second = await pass();
        if (second === undefined || first !== second) return;
        check();
        return first;
      } catch {
        return;
      } finally {
        reading = false;
      }
    };
    return {
      begin(): object | undefined {
        try {
          change();
          if (!known || tickets.size >= 64) {
            known = false;
            return;
          }
          const ticket = Object.freeze({});
          tickets.add(ticket);
          return ticket;
        } catch {
          known = false;
          return;
        }
      },
      end(ticket: object | undefined) {
        try {
          if (ticket && !tickets.delete(ticket)) known = false;
          change();
        } catch {
          known = false;
        }
      },
      settle<T>(ticket: object | undefined, task: Promise<T>) {
        try {
          then.call(
            task,
            () => this.end(ticket),
            () => this.end(ticket),
          );
        } catch {
          known = false;
        }
      },
      uncertain(token: string) {
        try {
          change();
          if (uncertain.size >= 128) known = false;
          else uncertain.add(token);
        } catch {
          known = false;
        }
      },
      forget(token: string) {
        try {
          if (uncertain.delete(token)) change();
        } catch {
          known = false;
        }
      },
      removed<T>(task: Promise<T>, tokens: readonly string[]): Promise<T> {
        try {
          then.call(
            task,
            () => {
              for (const token of tokens) this.forget(token);
            },
            () => undefined,
          );
        } catch {
          known = false;
        }
        return task;
      },
      observe(): MergeDockGrantObservation | undefined {
        try {
          const local = capture();
          return local && retain({ local });
        } catch {
          return;
        }
      },
      current(observation: MergeDockGrantObservation | undefined): boolean {
        try {
          const proof = observation && proofs.get(observation),
            local = capture();
          return !!(proof && local && same(proof.local, local));
        } catch {
          return false;
        }
      },
      sameObservations(
        left: MergeDockGrantObservation | undefined,
        right: MergeDockGrantObservation | undefined,
      ): boolean {
        try {
          if (!left || !right || left === right) return false;
          const first = proofs.get(left),
            second = proofs.get(right),
            local = capture();
          return (
            !!first &&
            !!second &&
            first.persisted !== undefined &&
            second.persisted !== undefined &&
            !!local &&
            same(first.local, local) &&
            same(second.local, local) &&
            first.persisted === second.persisted
          );
        } catch {
          return false;
        }
      },
      async observeDomain(
        read: MergeDockGrantObservationRead,
      ): Promise<MergeDockGrantObservation | undefined> {
        const local = capture();
        if (!local) return;
        const value = await persisted(local, read);
        try {
          const after = capture();
          return value === undefined || !after || !same(local, after)
            ? undefined
            : retain({ local, persisted: value });
        } catch {
          return;
        }
      },
      async currentDomain(
        observation: MergeDockGrantObservation | undefined,
        read: MergeDockGrantObservationRead,
      ): Promise<boolean> {
        try {
          const proof = observation && proofs.get(observation),
            local = capture();
          if (!proof || proof.persisted === undefined || !local || !same(proof.local, local))
            return false;
          const value = await persisted(local, read),
            after = capture();
          return value === proof.persisted && !!after && same(local, after);
        } catch {
          return false;
        }
      },
      release(observation: MergeDockGrantObservation | undefined): void {
        try {
          if (observation) proofs.delete(observation);
        } catch {
          /* Optional observation only. */
        }
      },
    };
  } catch {
    return undefined;
  }
}
