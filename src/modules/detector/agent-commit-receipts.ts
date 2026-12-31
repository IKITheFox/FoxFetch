import type { AgentCommitReceipt } from '../../shared/agent-state-commit';
import type { TabMediaState } from '../../shared/types';
import {
  validTabCatalogAssets,
  validTabCatalogMetadata,
  validTabCatalogState,
} from '../storage/tab-catalog-validation';
import { validateTabCatalogRecords } from '../storage/tab-catalog-binding';
import type { PersistedTabStateIdentity } from '../storage/tab-state-persisted-proof';

export type { AgentCommitReceipt } from '../../shared/agent-state-commit';

export interface AgentCommitOwner {
  schema: 'foxfetch-agent-commit-owner';
  version: 1;
  tabId: number;
  frameId: 0;
  documentId: string;
  pageUrl: string;
  navigationEpoch: number;
  mediaEpoch: number;
  agentOwner: string;
  publicationId: string;
  sourceGeneration: number;
  routeGeneration: number;
}

export interface AgentCommitFrameBinding {
  frameId: number;
  documentId: string;
}

interface ReceiptOptions {
  /** Tests only. Production must use the random Worker incarnation. */
  workerId?: string;
  maxEntries?: number;
  maxBytes?: number;
  /** Tests only. Production must use crypto.randomUUID. */
  newId?: () => string;
}

type Plain = null | undefined | string | number | boolean | Plain[] | { [key: string]: Plain };
interface Snapshot {
  value: Plain;
  bytes: number;
}
interface Observation {
  source: object;
  prototype: object | null;
  keys: PropertyKey[];
  descriptors: PropertyDescriptor[];
}

const MAX_ENTRIES = 64;
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_STATE_BYTES = 512 * 1024;
const MAX_NODES = 50_000;
const MAX_DEPTH = 16;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const OWNER_KEYS = [
  'schema',
  'version',
  'tabId',
  'frameId',
  'documentId',
  'pageUrl',
  'navigationEpoch',
  'mediaEpoch',
  'agentOwner',
  'publicationId',
  'sourceGeneration',
  'routeGeneration',
];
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
];

const counter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const documentId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512;
const pageUrl = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 16_384;
const record = (value: Plain): value is { [key: string]: Plain } =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value: { [key: string]: Plain }, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

/** JSON-style encoded bytes, including escaping and lone UTF-16 surrogates.
 * Undefined is a distinct nine-byte private token, never JSON-normalized away. */
function stringBytes(value: string, available: number): number {
  let bytes = 2;
  for (let index = 0; index < value.length && bytes <= available; index++) {
    const code = value.charCodeAt(index);
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    )
      bytes += 2;
    else if (code < 32) bytes += 6;
    else if (code < 128) bytes++;
    else if (code < 2048) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 6;
    } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}

/** Copies only observed own plain data under shared traversal/encoded budgets.
 * Never invokes a getter, stringifies input, or clones the original object.
 * Native JS cannot distinguish a transparent Proxy from the data it presents.
 * The caller must supply native Chrome-serialized/private Worker data; this is
 * not a page-object provenance boundary. Traps that throw or visibly change an
 * observed descriptor/prototype fail closed. Enumeration allocation already
 * exists outside this encoded retention budget; Reflect.ownKeys is unavoidable
 * for rejecting symbols/nonenumerable properties without invoking getters.
 */
function snapshot(value: unknown, limit: number): Snapshot | undefined {
  let nodes = 0;
  let bytes = 0;
  const active = new WeakSet<object>();
  const observations: Observation[] = [];
  const spend = (amount: number) => {
    bytes += amount;
    if (bytes > limit) throw new Error('snapshot byte limit');
  };
  const visit = (current: unknown, depth: number): Plain => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new Error('snapshot traversal limit');
    if (current === null) {
      spend(4);
      return null;
    }
    if (current === undefined) {
      spend(9);
      return undefined;
    }
    if (typeof current === 'boolean') {
      spend(current ? 4 : 5);
      return current;
    }
    if (typeof current === 'string') {
      spend(stringBytes(current, limit - bytes));
      return current;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current) || Object.is(current, -0)) throw new Error('invalid number');
      spend(String(current).length);
      return current;
    }
    if (typeof current !== 'object' || active.has(current)) throw new Error('invalid data node');
    const array = Array.isArray(current);
    const prototype: object | null = Object.getPrototypeOf(current);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      throw new Error('non-plain data');
    const length = array ? Object.getOwnPropertyDescriptor(current, 'length') : undefined;
    if (
      array &&
      (!length ||
        !('value' in length) ||
        !counter(length.value) ||
        length.value > MAX_NODES - nodes)
    )
      throw new Error('array size limit');
    const keys = Reflect.ownKeys(current);
    if (keys.length > MAX_NODES - nodes || (array && keys.length !== (length!.value as number) + 1))
      throw new Error('own key limit');
    const descriptors: PropertyDescriptor[] = [];
    const output: Plain[] | { [key: string]: Plain } = array
      ? []
      : (Object.create(null) as { [key: string]: Plain });
    observations.push({ source: current, prototype, keys, descriptors });
    active.add(current);
    spend(2);
    let index = 0;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (typeof key !== 'string' || !descriptor || !('value' in descriptor))
        throw new Error('invalid descriptor');
      descriptors.push(descriptor);
      if (array && key === 'length') {
        if (descriptor.enumerable || !Object.is(descriptor.value, length!.value))
          throw new Error('invalid array length');
        continue;
      }
      if (!descriptor.enumerable || (array && key !== String(index)))
        throw new Error('noncanonical data key');
      if (index++) spend(1);
      if (!array) spend(stringBytes(key, limit - bytes) + 1);
      const copied = visit(descriptor.value, depth + 1);
      Object.defineProperty(output, key, {
        value: copied,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    active.delete(current);
    return output;
  };
  try {
    const copy = visit(value, 0);
    for (const observation of observations) {
      if (Object.getPrototypeOf(observation.source) !== observation.prototype) return undefined;
      const keys = Reflect.ownKeys(observation.source);
      if (keys.length !== observation.keys.length) return undefined;
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index]!;
        const before = observation.descriptors[index]!;
        const after = Object.getOwnPropertyDescriptor(observation.source, key);
        if (
          key !== observation.keys[index] ||
          !after ||
          !('value' in after) ||
          !Object.is(before.value, after.value) ||
          before.enumerable !== after.enumerable ||
          before.configurable !== after.configurable ||
          before.writable !== after.writable
        )
          return undefined;
      }
    }
    return { value: copy, bytes };
  } catch {
    return undefined;
  }
}

export function readAgentCommitOwner(value: unknown): AgentCommitOwner | undefined {
  const own = snapshot(value, 64 * 1024)?.value;
  if (
    !own ||
    !record(own) ||
    !exactKeys(own, OWNER_KEYS) ||
    own.schema !== 'foxfetch-agent-commit-owner' ||
    own.version !== 1 ||
    own.frameId !== 0 ||
    Object.is(own.frameId, -0) ||
    !counter(own.tabId) ||
    !documentId(own.documentId) ||
    !pageUrl(own.pageUrl) ||
    !counter(own.navigationEpoch) ||
    !counter(own.mediaEpoch) ||
    !counter(own.sourceGeneration) ||
    !counter(own.routeGeneration) ||
    !uuid(own.agentOwner) ||
    !uuid(own.publicationId)
  )
    return undefined;
  return own as unknown as AgentCommitOwner;
}

/** Syntactic admission only. Store.check alone proves current issuance. */
export function readAgentCommitReceipt(value: unknown): AgentCommitReceipt | undefined {
  const own = snapshot(value, 64 * 1024)?.value;
  if (
    !own ||
    !record(own) ||
    !exactKeys(own, RECEIPT_KEYS) ||
    own.schema !== 'foxfetch-agent-commit-receipt' ||
    own.version !== 1 ||
    !uuid(own.workerId) ||
    !uuid(own.receiptId) ||
    !uuid(own.publicationId) ||
    !uuid(own.agentOwner) ||
    !counter(own.tabId) ||
    !documentId(own.documentId) ||
    !pageUrl(own.pageUrl) ||
    !counter(own.navigationEpoch) ||
    !counter(own.mediaEpoch) ||
    !counter(own.sourceGeneration)
  )
    return undefined;
  return own as unknown as AgentCommitReceipt;
}

export function captureAgentCommittedState(
  value: unknown,
): { state: TabMediaState; bytes: number } | undefined {
  const captured = snapshot(value, MAX_STATE_BYTES);
  if (!captured || !validTabCatalogState(captured.value)) return undefined;
  return { state: captured.value, bytes: captured.bytes };
}

function readFrames(
  value: unknown,
  owner: AgentCommitOwner,
): { bindings: AgentCommitFrameBinding[]; bytes: number } | undefined {
  const captured = snapshot(value, MAX_STATE_BYTES);
  if (!captured || !Array.isArray(captured.value) || captured.value.length === 0) return undefined;
  let previous = -1;
  for (const binding of captured.value) {
    if (
      !record(binding) ||
      !exactKeys(binding, ['frameId', 'documentId']) ||
      !counter(binding.frameId) ||
      binding.frameId <= previous ||
      !documentId(binding.documentId)
    )
      return undefined;
    previous = binding.frameId;
  }
  const bindings = captured.value as unknown as AgentCommitFrameBinding[];
  if (bindings[0]!.frameId !== 0 || bindings[0]!.documentId !== owner.documentId) return undefined;
  return { bindings, bytes: captured.bytes };
}

/** Inputs to this comparison are bounded private copies. Object key order is
 * irrelevant, while array order, missing/undefined and every scalar are exact. */
function same(left: unknown, right: unknown): boolean {
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return Object.is(left, right);
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const first = left as Record<string, unknown>;
  const second = right as Record<string, unknown>;
  const keys = Object.keys(first);
  return (
    keys.length === Object.keys(second).length &&
    keys.every((key) => Object.hasOwn(second, key) && same(first[key], second[key]))
  );
}

function validPersistenceIdentity(
  value: Plain,
  state: TabMediaState,
  owner: AgentCommitOwner,
): value is Plain & PersistedTabStateIdentity {
  if (!record(value)) return false;
  if (value.format === 'legacy') return exactKeys(value, ['format']);
  if (
    value.format !== 'catalog' ||
    !exactKeys(value, ['format', 'head', 'catalogMetadata']) ||
    !record(value.head) ||
    !record(value.catalogMetadata) ||
    Object.hasOwn(value.catalogMetadata, 'assets')
  )
    return false;
  try {
    const { assets, ...metadata } = state;
    const validated = validateTabCatalogRecords(
      value.head,
      { ...value.catalogMetadata, assets },
      {
        tabId: owner.tabId,
        documentId: owner.documentId,
        pageUrl: owner.pageUrl,
        mediaEpoch: owner.mediaEpoch,
      },
      { state: validTabCatalogMetadata, assets: validTabCatalogAssets },
    );
    return same(validated.head.state, metadata);
  } catch {
    return false;
  }
}

/** Captures a bounded private candidate before any coordinator await. The
 * combined state/identity budget prevents large native proof objects from
 * escaping into a longer-lived publication candidate. */
export function captureAgentCommittedProof(
  stateValue: unknown,
  identityValue: unknown,
  ownerValue: unknown,
): { state: TabMediaState; identity: PersistedTabStateIdentity; bytes: number } | undefined {
  const owner = readAgentCommitOwner(ownerValue);
  if (!owner) return undefined;
  const captured = snapshot({ state: stateValue, identity: identityValue }, MAX_STATE_BYTES);
  if (
    !captured ||
    !record(captured.value) ||
    !validTabCatalogState(captured.value.state) ||
    captured.value.state.tabId !== owner.tabId ||
    captured.value.state.pageUrl !== owner.pageUrl ||
    captured.value.state.mediaEpoch !== owner.mediaEpoch ||
    !validPersistenceIdentity(captured.value.identity, captured.value.state, owner)
  )
    return undefined;
  return { state: captured.value.state, identity: captured.value.identity, bytes: captured.bytes };
}

interface Entry {
  receipt: AgentCommitReceipt;
  owner: AgentCommitOwner;
  state: TabMediaState;
  identity: PersistedTabStateIdentity;
  frames: AgentCommitFrameBinding[];
  bytes: number;
}

/** The retained state is a bounded, private data copy made by snapshot(). */
function freezeCommittedState(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const child of Object.values(value)) freezeCommittedState(child);
  Object.freeze(value);
}

/** Ephemeral optimization only: at most one latest top-frame receipt per tab.
 * Capacity rejects new issuance (no eviction); callers must use normal resync.
 * A failed new publication invalidates that tab's previous receipt. clear and
 * invalidateTab delete retained copies and release their encoded byte budget.
 * No hashes, truncated bodies, storage writes, clocks, logs or Chrome calls.
 */
export function createAgentCommitReceipts(options: ReceiptOptions = {}) {
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  if (
    !counter(maxEntries) ||
    maxEntries < 1 ||
    maxEntries > MAX_ENTRIES ||
    !counter(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_BYTES
  )
    throw new Error('Invalid receipt limits');
  const newId = options.newId ?? (() => crypto.randomUUID());
  const workerId = options.workerId ?? crypto.randomUUID();
  if (!uuid(workerId)) throw new Error('Invalid receipt Worker id');
  const entries = new Map<number, Entry>();
  let retainedBytes = 0;
  const invalidateTab = (tabId: number) => {
    const entry = entries.get(tabId);
    if (entry) {
      retainedBytes -= entry.bytes;
      entries.delete(tabId);
    }
  };
  const matching = (
    receiptValue: unknown,
    ownerValue: unknown,
    exactPersistedState: unknown,
    frameBindings: unknown,
    persistenceIdentity: unknown,
  ): Entry | undefined => {
    const receipt = readAgentCommitReceipt(receiptValue);
    const owner = readAgentCommitOwner(ownerValue);
    if (!receipt || !owner || receipt.workerId !== workerId) return;
    const entry = entries.get(owner.tabId);
    if (!entry || !same(entry.receipt, receipt) || !same(entry.owner, owner)) return;
    const captured = captureAgentCommittedProof(exactPersistedState, persistenceIdentity, owner);
    const frames = readFrames(frameBindings, owner);
    if (
      captured &&
      frames &&
      same(entry.state, captured.state) &&
      same(entry.identity, captured.identity) &&
      same(entry.frames, frames.bindings) &&
      entries.get(owner.tabId) === entry
    )
      return entry;
  };
  return {
    issue(
      ownerValue: unknown,
      exactCommittedState: unknown,
      frameBindings: unknown,
      persistenceIdentity: unknown,
      commitStillCurrent?: () => boolean,
    ): AgentCommitReceipt | undefined {
      // Read only a data descriptor so even failed admission cannot preserve an
      // old receipt for a syntactically identifiable unguarded publication.
      try {
        if (commitStillCurrent === undefined && ownerValue && typeof ownerValue === 'object') {
          const tab = Object.getOwnPropertyDescriptor(ownerValue, 'tabId');
          if (tab && 'value' in tab && counter(tab.value)) invalidateTab(tab.value);
        }
        const owner = readAgentCommitOwner(ownerValue);
        if (!owner) return undefined;
        const captured = captureAgentCommittedProof(
          exactCommittedState,
          persistenceIdentity,
          owner,
        );
        let suppliedFrames = frameBindings;
        if (commitStillCurrent !== undefined) {
          // The coordinator only attempts replacement after capturing an exact
          // private proof and rechecking the fence, then reading its frame view.
          if (typeof frameBindings !== 'function' || !captured || !commitStillCurrent())
            return undefined;
          suppliedFrames = frameBindings();
          invalidateTab(owner.tabId);
        }
        const frames = readFrames(suppliedFrames, owner);
        if (!captured || !frames || entries.size >= maxEntries) return undefined;
        const receiptId = newId();
        if (
          !uuid(receiptId) ||
          [...entries.values()].some((entry) => entry.receipt.receiptId === receiptId)
        )
          return undefined;
        const receipt: AgentCommitReceipt = {
          schema: 'foxfetch-agent-commit-receipt',
          version: 1,
          workerId,
          receiptId,
          publicationId: owner.publicationId,
          agentOwner: owner.agentOwner,
          tabId: owner.tabId,
          documentId: owner.documentId,
          pageUrl: owner.pageUrl,
          navigationEpoch: owner.navigationEpoch,
          mediaEpoch: owner.mediaEpoch,
          sourceGeneration: owner.sourceGeneration,
        };
        const bytes =
          captured.bytes +
          frames.bytes +
          snapshot(owner, 64 * 1024)!.bytes +
          snapshot(receipt, 64 * 1024)!.bytes;
        if (retainedBytes + bytes > maxBytes) return undefined;
        entries.set(owner.tabId, {
          receipt,
          owner,
          state: captured.state,
          identity: captured.identity,
          frames: frames.bindings,
          bytes,
        });
        retainedBytes += bytes;
        return { ...receipt };
      } catch {
        return undefined;
      }
    },
    check(
      receiptValue: unknown,
      ownerValue: unknown,
      exactPersistedState: unknown,
      frameBindings: unknown,
      persistenceIdentity: unknown,
    ): boolean {
      return !!matching(
        receiptValue,
        ownerValue,
        exactPersistedState,
        frameBindings,
        persistenceIdentity,
      );
    },
    /** The caller still owns native source reads and scope checks. Only the
     * identity of this exact, already compared in-memory receipt is reused. */
    captureReadWindow(
      receiptValue: unknown,
      ownerValue: unknown,
      exactPersistedState: unknown,
      frameBindings: unknown,
      persistenceIdentity: unknown,
    ): { state: TabMediaState; current(): boolean } | undefined {
      const entry = matching(
        receiptValue,
        ownerValue,
        exactPersistedState,
        frameBindings,
        persistenceIdentity,
      );
      if (!entry) return;
      freezeCommittedState(entry.state);
      const tabId = entry.owner.tabId;
      const current = () => entries.get(tabId) === entry;
      return current() ? Object.freeze({ state: entry.state, current }) : undefined;
    },
    invalidateTab,
    clear() {
      entries.clear();
      retainedBytes = 0;
    },
  };
}
