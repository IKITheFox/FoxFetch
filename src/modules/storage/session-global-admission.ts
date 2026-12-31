import {
  DEFAULT_SESSION_BUDGET_OPTIONS,
  SESSION_WRITE_BUSY_MESSAGE,
  type SessionWriteClass,
} from './session-budget';

const PREFIX = 'foxfetch-session-admission-v1:';
export const SESSION_ADMISSION_GUARD = `${PREFIX}guard`;
const TICKET = `${PREFIX}ticket:`;
const SLOT = `${PREFIX}slot:`;
type Locks = Pick<LockManager, 'request' | 'query'>;
export interface SessionAdmissionLease {
  run<T>(work: () => Promise<T>): Promise<T>;
  release(): Promise<void>;
}
const busy = () => new Error(SESSION_WRITE_BUSY_MESSAGE);

async function holdAvailableLock(
  locks: Locks,
  name: string,
): Promise<(() => Promise<void>) | undefined> {
  let announce!: (held: boolean) => void;
  let reject!: (error: unknown) => void;
  let finish!: () => void;
  const ready = new Promise<boolean>((resolve, fail) => {
    announce = resolve;
    reject = fail;
  });
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const operation = locks.request(name, { ifAvailable: true }, (lock) => {
    announce(Boolean(lock));
    if (lock) return held;
  });
  void operation.catch(reject);
  if (!(await ready)) {
    await operation;
    return undefined;
  }
  return async () => {
    finish();
    await operation;
  };
}

/** Finite origin-wide operation slots cover both guard wait and active lease.
 * Only scalar metadata exists here; payload preparation still follows admission.
 */
async function reserveGuardSlot(
  locks: Locks,
  writeClass: SessionWriteClass,
  cursor: number,
  localSlots: Set<string>,
) {
  const limits = DEFAULT_SESSION_BUDGET_OPTIONS;
  // Try the preferred slot atomically first. A snapshot cannot grant a slot;
  // query only after a native collision to skip other occupied slots.
  let occupied = new Set<string | undefined>();
  const count =
    writeClass === 'observation' ? limits.maxObservationOperations : limits.maxPendingOperations;
  const start = writeClass === 'observation' ? 0 : limits.maxObservationOperations;
  for (let offset = 0; offset < count; offset++) {
    const preferred =
      writeClass === 'observation'
        ? limits.maxObservationOperations
        : limits.maxPendingOperations - limits.maxObservationOperations;
    const index =
      offset < preferred
        ? start + ((cursor + offset) % preferred)
        : (cursor + offset - preferred) % limits.maxObservationOperations;
    const name = `${SLOT}${index}`;
    if (occupied.has(name) || localSlots.has(name)) continue;
    localSlots.add(name);
    let release;
    try {
      release = await holdAvailableLock(locks, name);
    } catch (error) {
      localSlots.delete(name);
      throw error;
    }
    if (release)
      return async () => {
        try {
          await release();
        } finally {
          localSlots.delete(name);
        }
      };
    localSlots.delete(name);
    occupied = new Set((await locks.query()).held?.map((lock) => lock.name));
  }
  throw busy();
}

/** Production queue entries reserve after local FIFO registration: prepared
 * writes before capture, legacy set/remove after synchronous local capture.
 * This is not a global pre-capture physical budget for legacy snapshots or
 * all upstream work.
 * Pre-capture callers must reserve before creating/retaining a payload snapshot;
 * this API receives metadata only.
 * Native locks release on context destruction; timeouts never release live work.
 */
export function createSessionGlobalAdmission(
  manager: () => Locks,
  identity: () => string = () => crypto.randomUUID(),
) {
  // Hints only: native ifAvailable remains the authority across documents.
  // Advance before the first await so a local burst starts at different slots.
  const cursors = { observation: 0, critical: 0 };
  const localSlots = new Set<string>();
  let admissionTail = Promise.resolve();
  const reserve = async (
    writeClass: SessionWriteClass,
    bytes: number,
    predecessor: Promise<void>,
  ): Promise<SessionAdmissionLease> => {
    if (
      (writeClass !== 'observation' && writeClass !== 'critical') ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    )
      throw new Error('Invalid session admission metadata');
    const limits = DEFAULT_SESSION_BUDGET_OPTIONS;
    if (
      bytes > limits.maxQueuedBytes ||
      (writeClass === 'observation' && bytes > limits.maxObservationBytes)
    )
      throw busy();
    const locks = manager();
    if (!locks?.request || !locks?.query) throw new Error('Session admission locks unavailable');
    const cursor = cursors[writeClass];
    cursors[writeClass] = (cursor + 1) % limits.maxPendingOperations;
    const releaseSlot = await reserveGuardSlot(locks, writeClass, cursor, localSlots);
    try {
      // Slots start in parallel, but collision retries cannot allow a later
      // request from this provider to consume its predecessor's byte budget.
      // Admission retires at lease acquisition, not after native work/release.
      await predecessor;
      const lease = await locks.request(
        SESSION_ADMISSION_GUARD,
        { mode: 'exclusive' },
        async () => {
          const snapshot = await locks.query();
          let count = 0,
            total = 0,
            observations = 0,
            observationBytes = 0;
          for (const lock of snapshot.held ?? []) {
            if (!lock.name?.startsWith(TICKET)) continue;
            const match = /^(observation|critical):(0|[1-9]\d*):([a-zA-Z0-9-]{1,64})$/.exec(
              lock.name.slice(TICKET.length),
            );
            if (!match || lock.mode !== 'exclusive')
              throw new Error('Invalid session admission ticket');
            const size = Number(match[2]);
            if (!Number.isSafeInteger(size) || size > limits.maxQueuedBytes)
              throw new Error('Invalid session admission ticket');
            count++;
            total += size;
            if (match[1] === 'observation') {
              observations++;
              observationBytes += size;
            }
          }
          if (
            count >= limits.maxPendingOperations ||
            total + bytes > limits.maxQueuedBytes ||
            (writeClass === 'observation' &&
              (observations >= limits.maxObservationOperations ||
                observationBytes + bytes > limits.maxObservationBytes))
          )
            throw busy();
          const id = identity();
          if (!/^[a-zA-Z0-9-]{1,64}$/.test(id))
            throw new Error('Invalid session admission identity');
          const name = `${TICKET}${writeClass}:${bytes}:${id}`;
          let finish!: () => void;
          const held = new Promise<void>((resolve) => {
            finish = resolve;
          });
          let entered!: () => void, fail!: (error: unknown) => void;
          const ready = new Promise<void>((resolve, reject) => {
            entered = resolve;
            fail = reject;
          });
          const operation = locks.request(name, { ifAvailable: true }, (lock) => {
            if (!lock) {
              fail(busy());
              return;
            }
            entered();
            return held;
          });
          void operation.catch(fail);
          await ready;
          let released = false;
          let running: Promise<unknown> | undefined;
          let releasing: Promise<void> | undefined;
          return {
            run<T>(work: () => Promise<T>): Promise<T> {
              if (released || running)
                return Promise.reject(new Error('Session admission lease already used'));
              const result = Promise.resolve().then(work);
              running = result;
              return result;
            },
            release() {
              if (releasing) return releasing;
              released = true;
              releasing = (async () => {
                try {
                  await running;
                } catch {
                  /* Preserve the work failure on its own promise. */
                }
                finish();
                await operation;
              })();
              return releasing;
            },
          };
        },
      );
      let releasing: Promise<void> | undefined;
      return {
        run: lease.run,
        release() {
          return (releasing ??= (async () => {
            try {
              await lease.release();
            } catch (error) {
              try {
                await releaseSlot();
              } catch (releaseError) {
                throw new AggregateError(
                  [error, releaseError],
                  'Session lease and slot release failed',
                  { cause: releaseError },
                );
              }
              throw error;
            }
            await releaseSlot();
          })());
        },
      } satisfies SessionAdmissionLease;
    } catch (error) {
      try {
        await releaseSlot();
      } catch (releaseError) {
        throw new AggregateError(
          [error, releaseError],
          'Session admission and slot release failed',
          { cause: releaseError },
        );
      }
      throw error;
    }
  };
  // Bound local callers before the first query/slot attempt, not only after a
  // native slot is held. Separate documents still arbitrate via native slots.
  let pending = 0;
  let observations = 0;
  return async (writeClass: SessionWriteClass, bytes: number): Promise<SessionAdmissionLease> => {
    if (
      (writeClass !== 'observation' && writeClass !== 'critical') ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    ) {
      throw new Error('Invalid session admission metadata');
    }
    const limits = DEFAULT_SESSION_BUDGET_OPTIONS;
    if (
      pending >= limits.maxPendingOperations ||
      (writeClass === 'observation' && observations >= limits.maxObservationOperations)
    )
      throw busy();
    pending++;
    if (writeClass === 'observation') observations++;
    // Register before reserve invokes any potentially reentrant native API.
    const predecessor = admissionTail;
    let retire!: () => void;
    admissionTail = new Promise<void>((resolve) => {
      retire = resolve;
    });
    const uncount = () => {
      pending--;
      if (writeClass === 'observation') observations--;
    };
    try {
      const lease = await reserve(writeClass, bytes, predecessor);
      let releasing: Promise<void> | undefined;
      return {
        run: lease.run,
        release() {
          return (releasing ??= (async () => {
            try {
              await lease.release();
            } finally {
              uncount();
            }
          })());
        },
      };
    } catch (error) {
      // Failed slot/native cleanup may settle ahead of a predecessor. Keep
      // both the ordering link and its local count until ordered retirement;
      // otherwise a failure breaks FIFO or leaves an uncounted pending chain.
      await predecessor;
      uncount();
      throw error;
    } finally {
      retire();
    }
  };
}
