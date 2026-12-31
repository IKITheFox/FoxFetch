/** Local readiness only. This is not a consumer snapshot, receipt or permission
 * certificate, and its result must not be sent through extension messages. */
export const AGENT_WORKFLOW_KINDS = Object.freeze([
  'settings',
  'state',
  'navigation',
  'ready',
  'manifest',
  'resources',
  'integrity',
] as const);
export type AgentWorkflowKind = (typeof AGENT_WORKFLOW_KINDS)[number];
const BOOLEAN_FACTS = [
  'destroyed',
  'settingsPending',
  'statePending',
  'stateDirty',
  'stateTimer',
  'navigationSending',
  'pendingNavigation',
  'readyPending',
  'pendingReadyPage',
  'manifestTimer',
  'manifestPublicationPending',
  'latestManifestPending',
  'latestManifestStatePresent',
  'integrityTimer',
  'integrityPending',
  'integrityReplay',
  'restartSeekTimer',
  'awaitingPlayer',
  'selectedElementPresent',
  'activeMediaPresent',
  'activeMediaIdentityPresent',
  'artworkDocumentPresent',
  'artworkProviderPresent',
  'resourceSnapshotKnown',
  'lastResourcePushKnown',
  'controllerPresent',
] as const;
const COUNTER_FACTS = [
  'cancelReplyWaiters',
  'mediaEpoch',
  'navigationEpoch',
  'lastResetMediaEpoch',
  'restartSeekGeneration',
  'resourceSnapshotSequence',
] as const;
export type AgentWorkflowFacts = Readonly<
  Record<(typeof BOOLEAN_FACTS)[number], boolean> & Record<(typeof COUNTER_FACTS)[number], number>
>;
const BUSY_FACTS: readonly (typeof BOOLEAN_FACTS)[number][] = BOOLEAN_FACTS.slice(0, 18);
export interface AgentWorkflowTicket {
  readonly __agentWorkflowTicket?: never;
}
export interface AgentHistoryWorkflowReadiness {
  readonly complete: false;
  readonly local: {
    readonly known: boolean;
    readonly settled: boolean;
    readonly active: Readonly<Record<AgentWorkflowKind, number>>;
    readonly transitions: number;
    readonly facts: AgentWorkflowFacts | undefined;
  };
  readonly controller: { readonly complete: false };
  readonly worker: { readonly complete: false };
}
const UNKNOWN_DOMAIN = Object.freeze({ complete: false as const });

/** At most 64 retained tickets. Overflow/invalid settlement disables readiness
 * for this Agent lifetime but never rejects or cancels ordinary business work.
 * Destruction must not clear tickets: only their original true finally ends IO.
 */
export function createAgentWorkflowActivity() {
  const tickets = new Map<AgentWorkflowTicket, AgentWorkflowKind>();
  let known = true,
    transitions = 0;
  const changed = () => {
    if (transitions === Number.MAX_SAFE_INTEGER) known = false;
    else transitions++;
  };
  return {
    begin(kind: AgentWorkflowKind): AgentWorkflowTicket | undefined {
      try {
        if (!AGENT_WORKFLOW_KINDS.includes(kind) || tickets.size >= 64) {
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
    end(ticket: AgentWorkflowTicket | undefined): void {
      try {
        if (ticket === undefined) return;
        if (!tickets.delete(ticket)) known = false;
        else changed();
      } catch {
        known = false;
      }
    },
    read(facts: AgentWorkflowFacts): AgentHistoryWorkflowReadiness {
      const active = Object.fromEntries(AGENT_WORKFLOW_KINDS.map((kind) => [kind, 0])) as Record<
        AgentWorkflowKind,
        number
      >;
      for (const kind of tickets.values()) active[kind]++;
      let snapshot: AgentWorkflowFacts | undefined;
      try {
        const keys = [...BOOLEAN_FACTS, ...COUNTER_FACTS];
        if (
          Object.getPrototypeOf(facts) !== Object.prototype ||
          Reflect.ownKeys(facts).length !== keys.length
        )
          throw new Error('Unknown workflow facts');
        const copy: Record<string, boolean | number> = {};
        for (const key of keys) {
          const descriptor = Object.getOwnPropertyDescriptor(facts, key);
          if (!descriptor || !Object.hasOwn(descriptor, 'value'))
            throw new Error('Unknown workflow fact');
          const value: unknown = descriptor.value;
          if (
            BOOLEAN_FACTS.includes(key as (typeof BOOLEAN_FACTS)[number])
              ? typeof value !== 'boolean'
              : typeof value !== 'number' ||
                !Number.isSafeInteger(value) ||
                value < 0 ||
                Object.is(value, -0)
          )
            throw new Error('Invalid workflow fact');
          copy[key] = value as boolean | number;
        }
        snapshot = Object.freeze(copy) as AgentWorkflowFacts;
      } catch {
        // Unknown input affects this observation only; reads do not mutate work.
      }
      const valid = known && snapshot !== undefined;
      return Object.freeze({
        complete: false,
        local: Object.freeze({
          known: valid,
          settled:
            valid &&
            tickets.size === 0 &&
            !BUSY_FACTS.some((key) => snapshot![key]) &&
            snapshot!.cancelReplyWaiters === 0 &&
            snapshot!.lastResetMediaEpoch === snapshot!.mediaEpoch,
          active: Object.freeze(active),
          transitions,
          facts: snapshot,
        }),
        controller: UNKNOWN_DOMAIN,
        worker: UNKNOWN_DOMAIN,
      });
    },
  };
}
