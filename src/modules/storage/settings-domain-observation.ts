import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';

export type SettingsHistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
export interface SettingsHistoryObservation {
  readonly __settingsHistoryObservation?: never;
}
interface Proof {
  epoch: number;
  local: ConsumerObservation;
  persisted: ConsumerObservation;
}

/** Optional Worker-local accounting. Construction performs no collection or
 * native allocation. A deadline is never settlement of issued native work. */
export function createSettingsDomainActivity() {
  let known = true,
    active = 0,
    nativePending = 0,
    epoch = 0;
  let proofs: Map<SettingsHistoryObservation, Proof> | undefined;
  const change = () => {
    if (epoch >= 9007199254740991) known = false;
    else epoch++;
  };
  const begin = () => {
    change();
    if (!known || active >= 128) {
      known = false;
      return undefined;
    }
    active++;
    return epoch;
  };
  const end = (ticket: number | undefined) => {
    if (ticket === undefined) return;
    if (active <= 0) known = false;
    else {
      active--;
      change();
    }
  };
  const idle = () => known && active === 0 && nativePending === 0;
  return {
    begin,
    end,
    change,
    idle,
    facts: () => ({ known, active, nativePending, epoch }),
    capture<T>(operation: () => T): T {
      const ticket = begin();
      try {
        return operation();
      } finally {
        end(ticket);
      }
    },
    task<T>(ticket: number | undefined, task: Promise<T>): Promise<T> {
      try {
        void task.then(
          () => end(ticket),
          () => end(ticket),
        );
      } catch {
        known = false;
      }
      return task;
    },
    async native<T>(
      read: SettingsHistoryRead,
      live: () => boolean,
      operation: () => Promise<T>,
    ): Promise<T | undefined> {
      let closed = false,
        invoked = false,
        violated = false,
        completed = false,
        succeeded = false;
      let actual: T | undefined;
      try {
        if (!known || nativePending >= 16 || !live()) return;
        const result = await read(() => {
          const repeated = invoked;
          invoked = true;
          if (closed || repeated) {
            violated = true;
            change();
            return Promise.resolve(undefined);
          }
          if (!known || nativePending >= 16 || !live()) return Promise.resolve(undefined);
          nativePending++;
          const pending = (async () => {
            try {
              actual = await operation();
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
          // The bounded reader may stop awaiting before native IO ends. Own its
          // rejection immediately without changing the Promise returned to it.
          void pending.catch(() => undefined);
          return pending;
        });
        return invoked && !violated && completed && succeeded && Object.is(result, actual) && live()
          ? result
          : undefined;
      } catch {
        return;
      } finally {
        closed = true;
      }
    },
    async observe(
      read: SettingsHistoryRead,
      live: () => boolean,
      local: () => ConsumerObservation | undefined,
      persisted: (
        read: SettingsHistoryRead,
        live: () => boolean,
      ) => Promise<ConsumerObservation | undefined>,
    ): Promise<SettingsHistoryObservation | undefined> {
      let reserved: SettingsHistoryObservation | undefined;
      try {
        if (!idle() || !live()) return;
        const before = local(),
          capturedEpoch = epoch;
        if (!before?.complete) return;
        proofs ??= new Map();
        if (proofs.size >= 16) return;
        const handle = Object.freeze(Object.create(null)) as SettingsHistoryObservation;
        proofs.set(handle, {
          epoch: -1,
          local: { complete: false },
          persisted: { complete: false },
        });
        reserved = handle;
        const stable = () => {
          const latest = local();
          return (
            idle() &&
            live() &&
            epoch === capturedEpoch &&
            !!latest?.complete &&
            equalConsumerObservations(before, latest)
          );
        };
        const first = await persisted(read, live);
        if (!first?.complete || !stable()) return;
        const second = await persisted(read, live);
        if (!second?.complete || !stable() || !equalConsumerObservations(first, second)) return;
        proofs.set(handle, { epoch: capturedEpoch, local: before, persisted: second });
        reserved = undefined;
        return handle;
      } catch {
        return;
      } finally {
        if (reserved) proofs?.delete(reserved);
      }
    },
    current(
      handle: SettingsHistoryObservation,
      local: () => ConsumerObservation | undefined,
    ): boolean {
      try {
        const proof = proofs?.get(handle),
          latest = local();
        return !!(
          proof &&
          proof.epoch === epoch &&
          idle() &&
          latest?.complete &&
          equalConsumerObservations(proof.local, latest)
        );
      } catch {
        return false;
      }
    },
    same(
      left: SettingsHistoryObservation,
      right: SettingsHistoryObservation,
      local: () => ConsumerObservation | undefined,
    ): boolean {
      try {
        const a = proofs?.get(left),
          b = proofs?.get(right);
        return !!(
          a &&
          b &&
          this.current(left, local) &&
          this.current(right, local) &&
          a.epoch === b.epoch &&
          equalConsumerObservations(a.local, b.local) &&
          equalConsumerObservations(a.persisted, b.persisted)
        );
      } catch {
        return false;
      }
    },
    release(handle: SettingsHistoryObservation) {
      try {
        proofs?.delete(handle);
      } catch {
        /* Optional proof only. */
      }
    },
  };
}

export function settingsObservationData(
  value: unknown,
  identities: readonly object[] = [],
  parts: readonly ConsumerObservation[] = [],
): ConsumerObservation {
  const builder = createConsumerObservationBuilder();
  builder.value('settings-domain-data', value);
  for (const identity of identities) builder.node('private-owner', identity);
  for (const part of parts) {
    if (!part.complete) {
      builder.fail();
      break;
    }
    builder.value('local-domain', part.values);
    for (const identity of part.identities) builder.node('local-domain-owner', identity);
  }
  return builder.finish();
}
