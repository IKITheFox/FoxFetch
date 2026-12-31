/** Worker-private activity only. Never a complete Worker/permission/source
 * credential. Callers must compose all actual domains and fresh native reads. */
export interface BackgroundWorkflowTicket {
  readonly __backgroundWorkflowTicket?: never;
}
type TimerHandle = ReturnType<typeof globalThis.setTimeout>;
interface TimerRecord {
  ticket: BackgroundWorkflowTicket;
  handle: TimerHandle | undefined;
  fired: boolean;
}

export interface BackgroundTabStateTicket {
  readonly __backgroundTabStateTicket?: never;
}
interface TabStateEntry {
  tabId: number;
  readonly: boolean;
  active: boolean;
  completed: boolean;
}
export type BackgroundTabStateWindow =
  { kind: 'unknown' | 'ordinary' | 'busy' } | { kind: 'readonly'; proof: object };

interface WorkerReadSource {
  readonly owner: object;
  readonly epoch: object | number | null;
  readonly settled: boolean;
}
type WorkerReadStamp = Pick<WorkerReadSource, 'owner' | 'epoch'>;

/** No collection, native query or timer allocation at import/construction.
 * Optional accounting failure never rejects, cancels or retries ordinary work.
 * Retained tickets/timer entries are each <=512, not a physical memory bound. */
export function createBackgroundWorkflowActivity(
  readWorkerSources?: (tabId: number) => readonly (WorkerReadSource | undefined)[],
) {
  let known = true,
    epoch = 0,
    transitioning = 0;
  // false is an admission still awaiting source-owned classification. It is
  // busy like every other ticket, but a pure read can retire it without
  // invalidating its own business fence. Nothing supplied by a wire is a key.
  let tickets: Map<BackgroundWorkflowTicket, boolean> | undefined;
  let timers: Map<TimerHandle, TimerRecord> | undefined;
  const workflowsSettled = () => known && transitioning === 0 && !tickets?.size && !timers?.size;
  // These are the actual FIFO entries, not one Map tail per tab or a count
  // with one subtracted. Queued successors remain visible before they start.
  // Optional failure is sticky; none of these methods changes ordinary work.
  let queueKnown = true,
    queueEpoch = 0,
    queueBusinessEpoch = 0;
  let queueEntries: Map<BackgroundTabStateTicket, TabStateEntry> | undefined;
  let queueRunning: Map<number, BackgroundTabStateTicket> | undefined;
  let queueProofs: WeakMap<object, { ticket: BackgroundTabStateTicket; epoch: number }> | undefined;
  let queueScopes:
    | WeakMap<
        object,
        {
          ticket: BackgroundTabStateTicket;
          entry: TabStateEntry;
          epoch: number;
          businessEpoch: number;
          workflowEpoch: number;
          sources?: readonly WorkerReadStamp[];
        }
      >
    | undefined;
  let workerSourcesKnown = true;
  function readSettledWorkerSources(tabId: number): WorkerReadStamp[] | undefined;
  function readSettledWorkerSources(
    tabId: number,
    expected: readonly WorkerReadStamp[],
  ): boolean | undefined;
  function readSettledWorkerSources(
    tabId: number,
    expected?: readonly WorkerReadStamp[],
  ): WorkerReadStamp[] | boolean | undefined {
    if (!workerSourcesKnown) return;
    try {
      const sources = readWorkerSources?.(tabId);
      if (!sources) {
        workerSourcesKnown = false;
        return;
      }
      if (expected) {
        let index = 0;
        let matches = true;
        for (const source of sources) {
          if (source?.settled !== true) return;
          const { owner, epoch } = source;
          const previous = expected[index++];
          // Finish the original source read even when an earlier stamp differs.
          if (previous?.owner !== owner || previous?.epoch !== epoch) matches = false;
        }
        return matches && index === expected.length;
      }
      const stamps: WorkerReadStamp[] = [];
      for (const source of sources) {
        if (source?.settled !== true) return;
        stamps.push({ owner: source.owner, epoch: source.epoch });
      }
      return stamps;
    } catch {
      // A failed source observation must not disable ordinary tab receipts.
      workerSourcesKnown = false;
      return;
    }
  }
  const scopeCurrent = (scope: object, context?: object): boolean => {
    const observed = queueScopes?.get(scope);
    if (
      observed?.sources &&
      readSettledWorkerSources(observed.entry.tabId, observed.sources) !== true
    )
      return false;
    if (
      !queueKnown ||
      !observed ||
      observed.businessEpoch !== queueBusinessEpoch ||
      observed.workflowEpoch !== epoch ||
      !workflowsSettled()
    )
      return false;
    const entry = observed.entry;
    if (!entry.readonly) return false;
    if (entry.active) {
      return (
        (context === undefined || queueScopes?.get(context)?.ticket === observed.ticket) &&
        observed.epoch === queueEpoch &&
        queueEntries?.size === 1 &&
        queueRunning?.size === 1 &&
        queueEntries.get(observed.ticket) === entry &&
        queueRunning?.get(entry.tabId) === observed.ticket
      );
    }
    if (!entry.completed || queueEntries?.has(observed.ticket)) return false;
    if (context === undefined)
      return (queueEntries?.size ?? 0) === 0 && (queueRunning?.size ?? 0) === 0;
    const next = queueScopes?.get(context);
    return (
      !!next &&
      next.entry.tabId === entry.tabId &&
      next.businessEpoch === observed.businessEpoch &&
      scopeCurrent(context)
    );
  };
  const queueChange = (business: boolean) => {
    if (queueEpoch >= Number.MAX_SAFE_INTEGER) queueKnown = false;
    else queueEpoch++;
    if (business) {
      if (queueBusinessEpoch >= Number.MAX_SAFE_INTEGER) queueKnown = false;
      else queueBusinessEpoch++;
    }
  };
  const change = () => {
    if (epoch >= 9007199254740991) known = false;
    else epoch++;
  };
  const beginTicket = (business: boolean): BackgroundWorkflowTicket | undefined => {
    if (!known) return undefined;
    transitioning++;
    try {
      tickets ??= new Map();
      if (tickets.size >= 512) {
        known = false;
        return undefined;
      }
      const ticket: BackgroundWorkflowTicket = {};
      tickets.set(ticket, business);
      if (business) change();
      return ticket;
    } catch {
      known = false;
      return undefined;
    } finally {
      transitioning--;
    }
  };
  const begin = (): BackgroundWorkflowTicket | undefined => beginTicket(true);
  const end = (ticket: BackgroundWorkflowTicket | undefined): void => {
    if (ticket === undefined) return;
    transitioning++;
    try {
      if (!tickets?.delete(ticket)) known = false;
      else change();
    } catch {
      known = false;
    } finally {
      transitioning--;
    }
  };
  const track = <T>(
    ticket: BackgroundWorkflowTicket | undefined,
    actual: Promise<T>,
  ): Promise<T> => {
    if (ticket !== undefined)
      try {
        // Return the original promise, not this optional settlement view. A
        // caller's timeout/abandonment cannot retire the actual operation.
        void actual.then(
          () => end(ticket),
          () => end(ticket),
        );
      } catch {
        known = false;
      }
    return actual;
  };
  return {
    begin,
    end,
    beginTabStateEntry(tabId: number, readonly: boolean): BackgroundTabStateTicket | undefined {
      try {
        if (
          !queueKnown ||
          !Number.isSafeInteger(tabId) ||
          tabId < 0 ||
          Object.is(tabId, -0) ||
          typeof readonly !== 'boolean'
        ) {
          queueKnown = false;
          return undefined;
        }
        queueEntries ??= new Map();
        if (queueEntries.size >= 512) {
          queueKnown = false;
          return undefined;
        }
        const ticket: BackgroundTabStateTicket = {};
        queueEntries.set(ticket, { tabId, readonly, active: false, completed: false });
        queueChange(!readonly);
        return ticket;
      } catch {
        queueKnown = false;
        return undefined;
      }
    },
    enterTabStateEntry(ticket: BackgroundTabStateTicket | undefined): void {
      if (ticket === undefined) return;
      try {
        const entry = queueEntries?.get(ticket);
        if (!entry || entry.active || queueRunning?.has(entry.tabId)) {
          queueKnown = false;
          return;
        }
        queueRunning ??= new Map();
        queueRunning.set(entry.tabId, ticket);
        entry.active = true;
        queueChange(false);
      } catch {
        queueKnown = false;
      }
    },
    endTabStateEntry(ticket: BackgroundTabStateTicket | undefined): void {
      if (ticket === undefined) return;
      try {
        const entry = queueEntries?.get(ticket);
        if (!entry) {
          queueKnown = false;
          return;
        }
        if (entry.active) {
          if (queueRunning?.get(entry.tabId) === ticket) {
            queueRunning.delete(entry.tabId);
            entry.active = false;
            entry.completed = true;
          } else queueKnown = false;
        }
        if (!queueEntries?.delete(ticket)) queueKnown = false;
        queueChange(!entry.readonly);
      } catch {
        queueKnown = false;
      }
    },
    readTabStateWindow(tabId: number): BackgroundTabStateWindow {
      try {
        if (!queueKnown) return { kind: 'unknown' };
        const ticket = queueRunning?.get(tabId);
        const entry = ticket === undefined ? undefined : queueEntries?.get(ticket);
        // Mutation-owned receipt capture is not a quiet/Worker-domain read.
        // Do not reject its ordinary ACK merely because it owns a mutation.
        if (!entry?.readonly) return { kind: 'ordinary' };
        if (!entry.active || queueEntries?.size !== 1) return { kind: 'busy' };
        queueProofs ??= new WeakMap();
        const proof = {};
        queueProofs.set(proof, { ticket: ticket!, epoch: queueEpoch });
        return { kind: 'readonly', proof };
      } catch {
        queueKnown = false;
        return { kind: 'unknown' };
      }
    },
    isTabStateWindowCurrent(proof: object): boolean {
      try {
        const observed = queueProofs?.get(proof);
        if (!queueKnown || !observed || observed.epoch !== queueEpoch) return false;
        const entry = queueEntries?.get(observed.ticket);
        return (
          queueEntries?.size === 1 &&
          entry?.readonly === true &&
          entry.active &&
          queueRunning?.get(entry.tabId) === observed.ticket
        );
      } catch {
        queueKnown = false;
        return false;
      }
    },
    captureTabStateScope(tabId: number): object | undefined {
      try {
        if (
          !queueKnown ||
          !workflowsSettled() ||
          queueEntries?.size !== 1 ||
          queueRunning?.size !== 1
        )
          return;
        const ticket = queueRunning?.get(tabId);
        const entry = ticket === undefined ? undefined : queueEntries.get(ticket);
        if (!ticket || !entry?.readonly || !entry.active || entry.completed) return;
        const sources = readWorkerSources && readSettledWorkerSources(tabId);
        if (readWorkerSources && !sources) return;
        queueScopes ??= new WeakMap();
        const scope = {};
        queueScopes.set(scope, {
          ticket,
          entry,
          epoch: queueEpoch,
          businessEpoch: queueBusinessEpoch,
          workflowEpoch: epoch,
          ...(sources ? { sources } : {}),
        });
        return scope;
      } catch {
        queueKnown = false;
        return;
      }
    },
    isTabStateScopeCurrent(scope: object, context?: object): boolean {
      try {
        return scopeCurrent(scope, context);
      } catch {
        queueKnown = false;
        return false;
      }
    },
    sameTabStateScopes(previous: object, fresh: object): boolean {
      try {
        const before = queueScopes?.get(previous),
          after = queueScopes?.get(fresh);
        return (
          previous !== fresh &&
          !!before &&
          !!after &&
          before.ticket !== after.ticket &&
          before.entry.completed &&
          before.entry.tabId === after.entry.tabId &&
          before.businessEpoch === after.businessEpoch &&
          scopeCurrent(previous, fresh) &&
          scopeCurrent(fresh)
        );
      } catch {
        queueKnown = false;
        return false;
      }
    },
    releaseTabStateScope(scope: object): void {
      try {
        queueScopes?.delete(scope);
      } catch {
        queueKnown = false;
      }
    },
    readTabStateLocal() {
      try {
        return {
          complete: false as const,
          local: {
            known: queueKnown,
            epoch: queueEpoch,
            businessEpoch: queueBusinessEpoch,
            pending: queueEntries?.size ?? 0,
            running: queueRunning?.size ?? 0,
          },
        };
      } catch {
        queueKnown = false;
        return {
          complete: false as const,
          local: {
            known: false,
            epoch: queueEpoch,
            businessEpoch: queueBusinessEpoch,
            pending: 0,
            running: 0,
          },
        };
      }
    },
    beginAdmission(): BackgroundWorkflowTicket | undefined {
      return beginTicket(false);
    },
    endReadonlyAdmission(ticket: BackgroundWorkflowTicket | undefined): void {
      if (ticket === undefined) return;
      transitioning++;
      try {
        if (!tickets?.has(ticket) || tickets.get(ticket) !== false) {
          known = false;
          return;
        }
        if (!tickets.delete(ticket)) known = false;
      } catch {
        known = false;
      } finally {
        transitioning--;
      }
    },
    task<T>(operation: () => Promise<T>): Promise<T> {
      const ticket = begin();
      let actual: Promise<T>;
      try {
        // Deliberately synchronous: do not lose a native permission gesture.
        actual = operation();
      } catch (error) {
        end(ticket);
        throw error;
      }
      return track(ticket, actual);
    },
    async run<T>(operation: () => Promise<T>): Promise<T> {
      // Detached async entry points need their own public async promise. The
      // private settlement observer must not hide an ordinary unhandled error.
      return this.task(operation);
    },
    setTimeout(operation: () => unknown, delay?: number): TimerHandle {
      const ticket = begin();
      if (ticket === undefined) return globalThis.setTimeout(operation, delay);
      const record: TimerRecord = { ticket, handle: undefined, fired: false };
      const invoke = () => {
        record.fired = true;
        try {
          if (record.handle !== undefined && timers?.get(record.handle) === record)
            timers.delete(record.handle);
        } catch {
          known = false;
        }
        let result: unknown;
        try {
          result = operation();
        } catch (error) {
          end(ticket);
          throw error;
        }
        // Actual source callbacks are zero-argument void arrows/resolvers;
        // their asynchronous tails own a separate run/facade ticket. Inspecting
        // an arbitrary returned promise would either swallow an unhandled
        // rejection or create a new orphan for an already-handled rejection.
        // Never touch then or assimilate it: unexpected object results make
        // only this optional evidence unknown, preserving the native result.
        if (result !== null && (typeof result === 'object' || typeof result === 'function'))
          known = false;
        end(ticket);
        return result;
      };
      let handle: TimerHandle;
      try {
        handle = globalThis.setTimeout(invoke, delay);
      } catch (error) {
        end(ticket);
        throw error;
      }
      record.handle = handle;
      if (!record.fired)
        try {
          timers ??= new Map();
          if (timers.size >= 512) known = false;
          else timers.set(handle, record);
        } catch {
          // The native timer already exists. Never create a replacement timer
          // or pretend it was cancelled because optional registration failed.
          known = false;
        }
      return handle;
    },
    clearTimeout(handle: Parameters<typeof globalThis.clearTimeout>[0]): void {
      let record: TimerRecord | undefined;
      try {
        record = timers?.get(handle as TimerHandle);
      } catch {
        known = false;
      }
      // If the real cancellation throws, retain ownership of the live timer.
      globalThis.clearTimeout(handle);
      if (record && !record.fired) {
        try {
          if (timers?.get(handle as TimerHandle) === record) timers.delete(handle as TimerHandle);
        } catch {
          known = false;
        }
        end(record.ticket);
      }
    },
    read() {
      try {
        const pending = (tickets?.size ?? 0) + transitioning,
          queuedTimers = timers?.size ?? 0;
        return {
          complete: false as const,
          local: {
            known,
            settled: workflowsSettled(),
            epoch,
            pending,
            queuedTimers,
          },
        };
      } catch {
        known = false;
        return {
          complete: false as const,
          local: { known: false, settled: false, epoch, pending: 0, queuedTimers: 0 },
        };
      }
    },
  };
}
