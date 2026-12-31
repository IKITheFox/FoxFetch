import type {
  AgentCommitReceipt,
  AgentStateCommitCheckRequest,
  AgentStateCommitPublication,
} from '../../shared/agent-state-commit';
import { isCompleteConsumerObservation, type ConsumerObservation } from './consumer-observation';

export interface AgentCommitExpectedState {
  pageUrl: string;
  mediaEpoch: number;
}

export interface AgentStateCommitClientOptions {
  /** Deterministic tests only; production uses crypto.randomUUID. */
  randomUUID?: () => string;
}

type Wire = null | boolean | number | string | { [key: string]: Wire };
type WireRecord = { [key: string]: Wire };
interface Observation {
  source: object;
  prototype: object | null;
  keys: PropertyKey[];
  descriptors: PropertyDescriptor[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RECEIPT_KEYS = [
  'schema',
  'version',
  'workerId',
  'receiptId',
  'publicationId',
  'agentOwner',
  'tabId',
  'documentId',
  'pageUrl',
  'navigationEpoch',
  'mediaEpoch',
  'sourceGeneration',
] as const;
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const counter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const record = (value: Wire | undefined): value is WireRecord =>
  value !== null && typeof value === 'object';
const exact = (value: WireRecord, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function httpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16_384) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(value);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

/** Small own-data wire copies only: 96 nodes, depth 5, 16 keys per record,
 * 32,768 total UTF-16 text units. No original deep clone/stringification.
 * Native own-key enumeration is not a physical heap budget. This is not a
 * pristine-Proxy test: transparent proxies may present admissible data; no
 * proxy/reference is retained. Accessors and differences found by repeated
 * observations fail closed; arbitrary Proxy traps cannot form an atomic read.
 */
function copyWire(value: unknown): Wire | undefined {
  let nodes = 0,
    textUnits = 0;
  const active = new WeakSet<object>();
  const observations: Observation[] = [];
  const text = (value: string) => {
    textUnits += value.length;
    if (textUnits > 32_768) throw new Error('wire text limit');
  };
  const visit = (input: unknown, depth: number): Wire => {
    if (++nodes > 96 || depth > 5) throw new Error('wire traversal limit');
    if (input === null || typeof input === 'boolean') return input;
    if (typeof input === 'string') {
      text(input);
      return input;
    }
    if (typeof input === 'number' && Number.isFinite(input) && !Object.is(input, -0)) return input;
    if (!input || typeof input !== 'object' || Array.isArray(input) || active.has(input))
      throw new Error('invalid wire data');
    const prototype: object | null = Object.getPrototypeOf(input);
    if (prototype !== Object.prototype && prototype !== null)
      throw new Error('invalid wire prototype');
    const keys = Reflect.ownKeys(input);
    if (keys.length > 16) throw new Error('wire key limit');
    const descriptors: PropertyDescriptor[] = [];
    observations.push({ source: input, prototype, keys, descriptors });
    active.add(input);
    const result = Object.create(null) as WireRecord;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (
        typeof key !== 'string' ||
        !descriptor ||
        !Object.hasOwn(descriptor, 'value') ||
        !descriptor.enumerable
      )
        throw new Error('invalid wire descriptor');
      text(key);
      descriptors.push(descriptor);
      result[key] = visit(descriptor.value, depth + 1);
    }
    active.delete(input);
    return result;
  };
  try {
    const copied = visit(value, 0);
    for (const observed of observations) {
      if (Object.getPrototypeOf(observed.source) !== observed.prototype) return undefined;
      const keys = Reflect.ownKeys(observed.source);
      if (keys.length !== observed.keys.length) return undefined;
      for (let index = 0; index < keys.length; index++) {
        const before = observed.descriptors[index]!;
        const after = Object.getOwnPropertyDescriptor(observed.source, keys[index]!);
        if (
          keys[index] !== observed.keys[index] ||
          !after ||
          !Object.hasOwn(after, 'value') ||
          !Object.is(before.value, after.value) ||
          before.enumerable !== after.enumerable ||
          before.configurable !== after.configurable ||
          before.writable !== after.writable
        )
          return undefined;
      }
    }
    return copied;
  } catch {
    return undefined;
  }
}

function readExpected(value: unknown): AgentCommitExpectedState | undefined {
  const own = copyWire(value);
  if (
    !record(own) ||
    !exact(own, ['pageUrl', 'mediaEpoch']) ||
    !httpUrl(own.pageUrl) ||
    !counter(own.mediaEpoch)
  )
    return undefined;
  return { pageUrl: own.pageUrl, mediaEpoch: own.mediaEpoch };
}

function readReceipt(value: Wire | undefined): AgentCommitReceipt | undefined {
  if (
    !record(value) ||
    !exact(value, RECEIPT_KEYS) ||
    value.schema !== 'foxfetch-agent-commit-receipt' ||
    value.version !== 1 ||
    !uuid(value.workerId) ||
    !uuid(value.receiptId) ||
    !uuid(value.publicationId) ||
    !uuid(value.agentOwner) ||
    !counter(value.tabId) ||
    typeof value.documentId !== 'string' ||
    value.documentId.length === 0 ||
    value.documentId.length > 512 ||
    !httpUrl(value.pageUrl) ||
    !counter(value.navigationEpoch) ||
    !counter(value.mediaEpoch) ||
    !counter(value.sourceGeneration)
  )
    return undefined;
  return value as unknown as AgentCommitReceipt;
}

function readReply(
  response: unknown,
  status: 'committed' | 'current',
): { nonce: string; receipt: AgentCommitReceipt } | undefined {
  const outer = copyWire(response);
  if (!record(outer) || !exact(outer, ['ok', 'data']) || outer.ok !== true || !record(outer.data))
    return undefined;
  const data = outer.data;
  const key = status === 'committed' ? 'publicationId' : 'queryId';
  if (
    !exact(data, ['schema', 'version', 'status', key, 'receipt']) ||
    data.schema !== 'foxfetch-agent-state-commit-reply' ||
    data.version !== 1 ||
    data.status !== status ||
    !uuid(data[key])
  )
    return undefined;
  const receipt = readReceipt(data.receipt);
  return receipt ? { nonce: data[key], receipt } : undefined;
}

function sameReceipt(first: AgentCommitReceipt, second: AgentCommitReceipt): boolean {
  return RECEIPT_KEYS.every((key) => Object.is(first[key], second[key]));
}

// A matched generic resync has no deadline. An unmatched reply has no result.
function readMatchedAgentStateResync(
  response: unknown,
  publicationId: string,
): number | null | undefined {
  const outer = copyWire(response);
  if (!record(outer) || !exact(outer, ['ok', 'data']) || outer.ok !== true || !record(outer.data))
    return undefined;
  const data = outer.data;
  if (
    data.schema !== 'foxfetch-agent-state-commit-reply' ||
    data.version !== 1 ||
    data.status !== 'resync-required' ||
    !uuid(data.publicationId) ||
    data.publicationId !== publicationId
  )
    return undefined;
  if (exact(data, ['schema', 'version', 'status', 'publicationId'])) return null;
  if (
    exact(data, ['schema', 'version', 'status', 'publicationId', 'pairingRetryUntil']) &&
    counter(data.pairingRetryUntil)
  )
    return data.pairingRetryUntil;
  return undefined;
}

export function isMatchedAgentStateResync(response: unknown, publicationId: string): boolean {
  return readMatchedAgentStateResync(response, publicationId) !== undefined;
}

export function readAgentStatePairingRetryDeadline(
  response: unknown,
  publicationId: string,
): number | undefined {
  return readMatchedAgentStateResync(response, publicationId) ?? undefined;
}

interface Retained {
  publication: AgentStateCommitPublication;
  expected: AgentCommitExpectedState;
  receipt: AgentCommitReceipt;
}

/** Small copied source input only, never Worker/native/History authority. */
export interface AgentStateCommitClientCaptureView {
  readonly publication: Readonly<AgentStateCommitPublication>;
  readonly receipt: Readonly<AgentCommitReceipt>;
}
interface RegisteredCommitSource {
  read(): { retained: Retained; lifecycle: object } | undefined;
  readPayload(): ConsumerObservation | undefined;
  ownsPending(token: AgentStateCommitPublication): boolean;
  capture?: object | undefined;
  retained?: Retained | undefined;
  lifecycle?: object | undefined;
  capturing: boolean;
}
// Optional and lazy: failure must not change the original client factory or
// ordinary publication/check behavior. No caller-supplied reader is admitted.
let registeredCommitSources: WeakMap<object, RegisteredCommitSource> | undefined;
function registerCommitSource(
  client: object,
  read: RegisteredCommitSource['read'],
  readPayload: RegisteredCommitSource['readPayload'],
  ownsPending: RegisteredCommitSource['ownsPending'],
): void {
  try {
    registeredCommitSources ??= new WeakMap();
    registeredCommitSources.set(client, { read, readPayload, ownsPending, capturing: false });
  } catch {
    // Optional local evidence remains unavailable.
  }
}
function registeredCommitSource(client: unknown): RegisteredCommitSource | undefined {
  try {
    return client && typeof client === 'object' ? registeredCommitSources?.get(client) : undefined;
  } catch {
    return undefined;
  }
}
function clearCommitCapture(source: RegisteredCommitSource): void {
  source.capture = source.retained = source.lifecycle = undefined;
}

/** The local data offered for the currently acknowledged publication. */
export function readAgentStateCommittedPayload(client: unknown): ConsumerObservation | undefined {
  return registeredCommitSource(client)?.readPayload();
}

/** Compare only the local pending publication token. This is not a receipt. */
export function ownsPendingAgentStatePublication(client: unknown, token: AgentStateCommitPublication): boolean {
  return registeredCommitSource(client)?.ownsPending(token) === true;
}

/** One opaque local capture per actual constructed client. A fresh capture does
 * not rotate the ordinary lifecycle or start its state-check protocol. */
export function captureAgentStateCommitClient(client: unknown): object | undefined {
  const source = registeredCommitSource(client);
  if (!source || source.capturing) return undefined;
  source.capturing = true;
  try {
    const current = source.read();
    if (!current) {
      clearCommitCapture(source);
      return undefined;
    }
    if (source.capture) {
      if (source.retained === current.retained && source.lifecycle === current.lifecycle)
        return undefined;
      clearCommitCapture(source);
    }
    const capture = Object.freeze({});
    const latest = source.read();
    if (!latest || latest.retained !== current.retained || latest.lifecycle !== current.lifecycle)
      return undefined;
    source.capture = capture;
    source.retained = current.retained;
    source.lifecycle = current.lifecycle;
    return capture;
  } catch {
    return undefined;
  } finally {
    source.capturing = false;
  }
}

export function readAgentStateCommitClientCapture(
  client: unknown,
  capture: unknown,
): AgentStateCommitClientCaptureView | undefined {
  const source = registeredCommitSource(client);
  if (!source || !source.capture || capture !== source.capture || source.capturing)
    return undefined;
  source.capturing = true;
  try {
    const current = source.read();
    if (
      !current ||
      source.retained !== current.retained ||
      source.lifecycle !== current.lifecycle
    ) {
      clearCommitCapture(source);
      return undefined;
    }
    const view = Object.freeze({
      publication: Object.freeze({ ...current.retained.publication }),
      receipt: Object.freeze({ ...current.retained.receipt }),
    });
    const latest = source.read();
    if (
      source.capture !== capture ||
      !latest ||
      latest.retained !== current.retained ||
      latest.lifecycle !== current.lifecycle
    )
      return undefined;
    return view;
  } catch {
    return undefined;
  } finally {
    source.capturing = false;
  }
}

export function releaseAgentStateCommitClientCapture(client: unknown, capture: unknown): void {
  const source = registeredCommitSource(client);
  if (source?.capture && capture === source.capture) clearCommitCapture(source);
}

/** Transport-free evidence lifecycle. Callers pass the original frozen local
 * publication/query token back to accept; a serialized clone is not a token.
 * Cold/legacy/null/error evidence requires normal resync. A successful client
 * check alone NEVER authorizes a quiet History path: the Agent must separately
 * prove its unchanged local capture and current document/route ownership.
 * Retention is fixed: one pending publication, one retained receipt with an
 * optional bounded local payload, and one pending check. Frozen wire token
 * trees cannot acquire arbitrarily large caller-added object references.
 */
export function createAgentStateCommitClient(options: AgentStateCommitClientOptions = {}) {
  const randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
  const nextId = (): string | undefined => {
    try {
      const value = randomUUID();
      return uuid(value) ? value : undefined;
    } catch {
      return undefined;
    }
  };
  let owner = nextId();
  let destroyed = false;
  let lifecycle: object = {};
  let retained: Retained | undefined;
  // Stale exclusive captures retain small receipt metadata until release.
  // Keep their lifetime independent of the acknowledged local body.
  let retainedPayload: ConsumerObservation | undefined;
  let pendingPublication:
    | {
        token: AgentStateCommitPublication;
        publication: AgentStateCommitPublication;
        expected: AgentCommitExpectedState;
      }
    | undefined;
  let pendingCheck: { token: AgentStateCommitCheckRequest; retained: Retained } | undefined;
  const clear = () => {
    lifecycle = {};
    retained = undefined;
    retainedPayload = undefined;
    pendingPublication = undefined;
    pendingCheck = undefined;
  };
  const client = {
    beginPublication(
      expectedValue: AgentCommitExpectedState,
    ): AgentStateCommitPublication | undefined {
      clear();
      const fence = lifecycle;
      if (destroyed || !owner) return undefined;
      const expected = readExpected(expectedValue);
      const publicationId = expected ? nextId() : undefined;
      if (!expected || !publicationId || destroyed || lifecycle !== fence) return undefined;
      const publication: AgentStateCommitPublication = {
        schema: 'foxfetch-agent-state-publication',
        version: 1,
        agentOwner: owner,
        publicationId,
      };
      const token = Object.freeze({ ...publication });
      pendingPublication = { token, publication, expected };
      return token;
    },
    acceptCommitted(
      publication: unknown,
      response: unknown,
      payload?: ConsumerObservation,
    ): boolean {
      if (destroyed || !pendingPublication || publication !== pendingPublication.token)
        return false;
      const pending = pendingPublication;
      const fence = lifecycle;
      pendingPublication = undefined; // one admission attempt, including errors
      const reply = readReply(response, 'committed');
      if (destroyed || lifecycle !== fence) return false;
      if (
        !reply ||
        reply.nonce !== pending.publication.publicationId ||
        reply.receipt.publicationId !== pending.publication.publicationId ||
        reply.receipt.agentOwner !== pending.publication.agentOwner ||
        reply.receipt.pageUrl !== pending.expected.pageUrl ||
        reply.receipt.mediaEpoch !== pending.expected.mediaEpoch
      ) {
        clear();
        return false;
      }
      let observation: ConsumerObservation | undefined;
      try {
        if (payload && isCompleteConsumerObservation(payload) && payload.identities.length === 0)
          observation = payload;
      } catch {
        // Local evidence is optional even when the wire acknowledgement is valid.
      }
      if (destroyed || lifecycle !== fence) return false;
      retained = {
        publication: pending.publication,
        expected: pending.expected,
        receipt: reply.receipt,
      };
      retainedPayload = observation;
      lifecycle = {};
      return true;
    },
    beginCheck(): AgentStateCommitCheckRequest | undefined {
      if (destroyed || !retained) return undefined;
      lifecycle = {};
      const fence = lifecycle;
      const current = retained;
      pendingCheck = undefined;
      const queryId = nextId();
      if (destroyed || lifecycle !== fence) return undefined;
      if (!queryId) {
        clear();
        return undefined;
      }
      const token = Object.freeze({
        type: 'AGENT_STATE_COMMIT_CHECK' as const,
        version: 1 as const,
        queryId,
        publication: Object.freeze({ ...current.publication }),
        receipt: Object.freeze({ ...current.receipt }),
      });
      pendingCheck = { token, retained: current };
      return token;
    },
    acceptCurrent(query: unknown, response: unknown): boolean {
      if (destroyed || !pendingCheck || query !== pendingCheck.token) return false;
      const pending = pendingCheck;
      const fence = lifecycle;
      pendingCheck = undefined;
      const reply = readReply(response, 'current');
      if (destroyed || lifecycle !== fence || retained !== pending.retained) return false;
      if (
        !reply ||
        reply.nonce !== pending.token.queryId ||
        !sameReceipt(reply.receipt, pending.retained.receipt) ||
        reply.receipt.pageUrl !== pending.retained.expected.pageUrl ||
        reply.receipt.mediaEpoch !== pending.retained.expected.mediaEpoch
      ) {
        clear();
        return false;
      }
      lifecycle = {};
      return true;
    },
    invalidate: clear,
    clear,
    destroy() {
      clear();
      destroyed = true;
      owner = undefined;
    },
  };
  registerCommitSource(
    client,
    () => (!destroyed && retained ? { retained, lifecycle } : undefined),
    () => (!destroyed && retained ? retainedPayload : undefined),
    (token) => !destroyed && pendingPublication?.token === token,
  );
  return client;
}
