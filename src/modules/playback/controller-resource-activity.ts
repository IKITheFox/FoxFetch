/** Resource-local work only, never a complete Controller/domain certificate. */
export const CONTROLLER_RESOURCE_KINDS = ['request', 'download', 'render', 'dispatch'] as const;
export type ControllerResourceKind = (typeof CONTROLLER_RESOURCE_KINDS)[number];
const BOOLEAN_FACTS = [
  'destroyed',
  'requestPending',
  'activeRequest',
  'queuedRead',
  'queuedForce',
  'retryScheduled',
  'deferredPresentation',
  'renderScheduled',
  'downloadPending',
  'downloadingProduct',
  'productsStale',
  'snapshotLoading',
  'focusScheduled',
  'layoutScheduled',
  'launcherTaskScheduled',
  'actionError',
  'productsPresent',
  'qualityIntentPresent',
] as const;
const COUNTER_FACTS = [
  'requestSequence',
  'mutationSequence',
  'navigationEpoch',
  'mediaEpoch',
  'acceptedSequence',
  'menuSequence',
  'productsCount',
  'qualityIntentCount',
] as const;
export type ControllerResourceFacts = Readonly<
  Record<(typeof BOOLEAN_FACTS)[number], boolean> & Record<(typeof COUNTER_FACTS)[number], number>
>;
export interface ControllerResourceTicket {
  readonly __controllerResourceTicket?: never;
}
export interface ControllerResourceReadiness {
  readonly complete: false;
  readonly local: {
    readonly known: boolean;
    readonly settled: boolean;
    readonly active: Readonly<Record<ControllerResourceKind, number>>;
    readonly transitions: number;
    readonly facts: ControllerResourceFacts | undefined;
  };
  readonly controller: { readonly complete: false };
  readonly worker: { readonly complete: false };
}
// Importing an optional observer must not query/allocate new native primitives.
// Unknown records are fresh literals: a failed freeze cannot poison a shared
// fallback, and reading a disabled instance never retries initialization.
export const unknownControllerResourceReadiness = (): ControllerResourceReadiness => ({
  complete: false,
  local: {
    known: false,
    settled: false,
    active: { request: 0, download: 0, render: 0, dispatch: 0 },
    transitions: 0,
    facts: undefined,
  },
  controller: { complete: false },
  worker: { complete: false },
});
export interface ControllerResourceActivity {
  begin(kind: ControllerResourceKind): ControllerResourceTicket | undefined;
  end(ticket: ControllerResourceTicket | undefined): void;
  read(facts: unknown): ControllerResourceReadiness;
}
let owners: WeakSet<object> | undefined;
let ownerInitializationAttempted = false;
function activityOwners(): WeakSet<object> | undefined {
  if (!ownerInitializationAttempted) {
    ownerInitializationAttempted = true;
    try {
      owners = new WeakSet<object>();
    } catch {
      // Sticky module-local unknown; no retry after failed brand allocation.
    }
  }
  return owners;
}
function disabledActivity(): ControllerResourceActivity {
  return {
    begin() {
      return undefined;
    },
    end() {},
    read: unknownControllerResourceReadiness,
  };
}
export function isControllerResourceActivity(value: unknown): value is ControllerResourceActivity {
  try {
    return value !== null && typeof value === 'object' && owners?.has(value) === true;
  } catch {
    return false;
  }
}

/** Fixed retained ownership <=64. Overflow/failure only disables readiness;
 * native business work is never rejected, canceled or refunded by this helper.
 * Do not clear tickets during navigation/disposal: true finally owns release.
 */
export function createControllerResourceActivity(): ControllerResourceActivity {
  try {
    const own = activityOwners();
    if (!own) return disabledActivity();
    const tickets = new Map<ControllerResourceTicket, ControllerResourceKind>();
    const unknownDomain = Object.freeze({ complete: false as const });
    let known = true,
      transitions = 0;
    const changed = () => {
      if (transitions === Number.MAX_SAFE_INTEGER) known = false;
      else transitions++;
    };
    const activity = Object.freeze({
      begin(kind: ControllerResourceKind): ControllerResourceTicket | undefined {
        try {
          if (
            (kind !== 'request' &&
              kind !== 'download' &&
              kind !== 'render' &&
              kind !== 'dispatch') ||
            tickets.size >= 64
          ) {
            known = false;
            return undefined;
          }
          const ticket = Object.freeze({});
          tickets.set(ticket, kind);
          changed();
          return ticket;
        } catch {
          known = false;
          return undefined;
        }
      },
      end(ticket: ControllerResourceTicket | undefined): void {
        try {
          if (ticket === undefined) return;
          if (!tickets.delete(ticket)) known = false;
          else changed();
        } catch {
          known = false;
        }
      },
      read(facts: unknown): ControllerResourceReadiness {
        try {
          const active = { request: 0, download: 0, render: 0, dispatch: 0 };
          for (const kind of tickets.values()) active[kind]++;
          let snapshot: ControllerResourceFacts | undefined;
          try {
            if (
              !facts ||
              typeof facts !== 'object' ||
              Object.getPrototypeOf(facts) !== Object.prototype
            )
              throw new Error('Unknown resource facts');
            const keys = [...BOOLEAN_FACTS, ...COUNTER_FACTS];
            if (Reflect.ownKeys(facts).length !== keys.length)
              throw new Error('Unknown resource fact');
            const copy: Record<string, boolean | number> = {};
            for (const key of keys) {
              const descriptor = Object.getOwnPropertyDescriptor(facts, key);
              if (!descriptor || !Object.hasOwn(descriptor, 'value'))
                throw new Error('Accessor fact');
              const value: unknown = descriptor.value;
              if (
                BOOLEAN_FACTS.includes(key as (typeof BOOLEAN_FACTS)[number])
                  ? typeof value !== 'boolean'
                  : typeof value !== 'number' ||
                    !Number.isSafeInteger(value) ||
                    value < (key === 'acceptedSequence' ? -1 : 0) ||
                    Object.is(value, -0)
              )
                throw new Error('Invalid resource fact');
              copy[key] = value as boolean | number;
            }
            snapshot = Object.freeze(copy) as ControllerResourceFacts;
          } catch {
            /* Unknown observations do not mutate activity or business. */
          }
          const valid = known && snapshot !== undefined;
          return Object.freeze({
            complete: false,
            local: Object.freeze({
              known: valid,
              settled:
                valid &&
                tickets.size === 0 &&
                !BOOLEAN_FACTS.slice(0, 15).some((key) => snapshot![key]),
              active: Object.freeze(active),
              transitions,
              facts: snapshot,
            }),
            controller: unknownDomain,
            worker: unknownDomain,
          });
        } catch {
          return unknownControllerResourceReadiness();
        }
      },
    });
    own.add(activity);
    return activity;
  } catch {
    // This particular instance stays unbranded/unknown for its full lifetime.
    // Existing healthy instances retain all tickets until their true finally.
    return disabledActivity();
  }
}
