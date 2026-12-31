import { TAB_STATE_PREFIX } from '../../shared/constants';
import type { TabMediaState } from '../../shared/types';
import { budgetedSessionStorage } from './session-budget';
import {
  tabCatalogKeys,
  validateTabCatalogRecords,
  type TabCatalogHead,
  type TabCatalogOwner,
  type TabResourceCatalog,
} from './tab-catalog-binding';
import {
  validTabCatalogAssets,
  validTabCatalogMetadata,
  validTabCatalogState,
} from './tab-catalog-validation';
import { sameSessionSnapshot } from './session-snapshot';

export type PersistedTabStateIdentity =
  | { format: 'legacy' }
  | {
      format: 'catalog';
      head: TabCatalogHead;
      catalogMetadata: Omit<TabResourceCatalog, 'assets'>;
    };

export type PersistedTabStateProof =
  | { complete: true; state: TabMediaState; identity: PersistedTabStateIdentity }
  | { complete: false };

// Per native response and per retained proof: a defined encoding/work limit,
// not a physical RAM limit. Native get and own-key enumeration already allocate.
// At most two attempts perform at most six selective native reads in total.
const MAX_PROOF_ENCODING_BYTES = 8 * 1024 * 1024;
const MAX_PROOF_NODES = 50_000;
const MAX_PROOF_DEPTH = 16;

interface ObservedObject {
  source: object;
  prototype: object | null;
  keys: string[];
  descriptors: PropertyDescriptor[];
}

/** Capture storage-native data by value, never by JSON normalization or a deep
 * clone of the original. Undefined and -0 remain distinct data. A descriptor
 * trap that changes an earlier observation is refused by the final recheck.
 * This is not a detector for transparent, side-effect-free Proxy objects;
 * actual Chrome storage reads already cross its native serialization boundary.
 */
function boundedPlainSnapshot(value: unknown, capture = true): unknown {
  let nodes = 0;
  let encodedBytes = 0;
  const active = new WeakSet<object>();
  const observed: ObservedObject[] = [];
  const refuse = (): never => {
    throw new Error('Incomplete persisted tab state proof');
  };
  const spend = (bytes: number): void => {
    encodedBytes += bytes;
    if (encodedBytes > MAX_PROOF_ENCODING_BYTES) refuse();
  };
  // Strings: one type tag, a four-byte code-unit count, then UTF-16 units.
  const stringBytes = (text: string): number => 5 + text.length * 2;
  const visit = (current: unknown, depth: number): unknown => {
    if (++nodes > MAX_PROOF_NODES || depth > MAX_PROOF_DEPTH) return refuse();
    if (current === null || current === undefined || typeof current === 'boolean') {
      spend(1);
      return current;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return refuse();
      spend(9); // Type tag plus IEEE-754 binary64, including the sign of zero.
      return current;
    }
    if (typeof current === 'string') {
      spend(stringBytes(current));
      return current;
    }
    if (typeof current !== 'object' || active.has(current)) return refuse();
    const array = Array.isArray(current);
    const prototype = Object.getPrototypeOf(current) as object | null;
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      return refuse();
    const lengthDescriptor = array ? Object.getOwnPropertyDescriptor(current, 'length') : undefined;
    if (
      array &&
      (!lengthDescriptor ||
        !('value' in lengthDescriptor) ||
        !Number.isSafeInteger(lengthDescriptor.value) ||
        lengthDescriptor.value < 0 ||
        lengthDescriptor.value > MAX_PROOF_NODES - nodes)
    )
      return refuse();
    const keys = Reflect.ownKeys(current);
    if (keys.length > MAX_PROOF_NODES - nodes + (array ? 1 : 0)) return refuse();
    if (array && keys.length !== lengthDescriptor!.value + 1) return refuse();
    const descriptors: PropertyDescriptor[] = [];
    const record: ObservedObject = { source: current, prototype, keys: [], descriptors };
    observed.push(record);
    // Containers use one type tag and a four-byte property/element count.
    spend(5);
    active.add(current);
    const snapshot: object = capture ? (array ? [] : {}) : current;
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (typeof key !== 'string') return refuse();
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !('value' in descriptor)) return refuse();
      record.keys.push(key);
      descriptors.push(descriptor);
      if (array && key === 'length') {
        if (index !== keys.length - 1 || descriptor.enumerable) return refuse();
        continue;
      }
      if (!descriptor.enumerable || (array && key !== String(index))) return refuse();
      if (!array) spend(stringBytes(key));
      const child = visit(descriptor.value, depth + 1);
      if (capture)
        Object.defineProperty(snapshot, key, {
          value: child,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    active.delete(current);
    return snapshot;
  };
  const snapshot = visit(value, 0);
  for (const record of observed) {
    if (Object.getPrototypeOf(record.source) !== record.prototype) refuse();
    const keys = Reflect.ownKeys(record.source);
    if (keys.length !== record.keys.length) refuse();
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      if (key !== record.keys[index]) refuse();
      const before = record.descriptors[index]!;
      const after = Object.getOwnPropertyDescriptor(record.source, key);
      if (
        !after ||
        !('value' in after) ||
        !Object.is(before.value, after.value) ||
        before.enumerable !== after.enumerable ||
        before.configurable !== after.configurable ||
        before.writable !== after.writable
      )
        refuse();
    }
  }
  return snapshot;
}

function plainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function freshStoredValue(keys: string | string[], selectedKey: string): Promise<unknown> {
  // The adapter's get forwards to native session.get; it does not consult the
  // getTabState memory replica, migrate data, or populate either cache.
  const response = boundedPlainSnapshot(await budgetedSessionStorage.get(keys));
  if (!plainRecord(response)) throw new Error('Invalid native storage response');
  return Object.getOwnPropertyDescriptor(response, selectedKey)?.value;
}

function retainedProof(
  state: TabMediaState,
  identity: PersistedTabStateIdentity,
): PersistedTabStateProof {
  const result = { complete: true as const, state, identity };
  // Count the complete retained identity as well as the logical state. These
  // references are already private snapshots; do not copy the assets again.
  boundedPlainSnapshot(result, false);
  return result;
}

/** Read-only evidence of one stable persisted view. Complete does not establish
 * current document/player ownership or authorize restoring any download task.
 * Fail closed on malformed, unstable, over-budget or unavailable storage.
 */
export async function readPersistedTabStateProof(tabId: number): Promise<PersistedTabStateProof> {
  try {
    const slots = tabCatalogKeys(tabId);
    const headKey = `${TAB_STATE_PREFIX}${tabId}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const head = await freshStoredValue(headKey, headKey);
      if (!plainRecord(head)) return { complete: false };
      if (head.schema === 'foxfetch-tab-head') {
        const slot = head.catalogSlot;
        if (slot !== 0 && slot !== 1) return { complete: false };
        const catalog = await freshStoredValue([slots[slot]], slots[slot]);
        const latest = await freshStoredValue(headKey, headKey);
        if (
          !sameSessionSnapshot(head, latest, { allowUndefined: true, ignoreObjectKeyOrder: true })
        )
          continue;
        if (!plainRecord(head.owner) || head.owner.tabId !== tabId) return { complete: false };
        const pair = validateTabCatalogRecords(
          head,
          catalog,
          head.owner as unknown as TabCatalogOwner,
          {
            state: validTabCatalogMetadata,
            assets: validTabCatalogAssets,
          },
        );
        const { assets, ...catalogMetadata } = pair.catalog;
        return retainedProof(
          { ...pair.head.state, assets },
          { format: 'catalog', head: pair.head, catalogMetadata },
        );
      }
      const latest = await freshStoredValue(headKey, headKey);
      if (!sameSessionSnapshot(head, latest, { allowUndefined: true, ignoreObjectKeyOrder: true }))
        continue;
      if (!validTabCatalogState(head) || head.tabId !== tabId) return { complete: false };
      return retainedProof(head, { format: 'legacy' });
    }
  } catch {
    // Read/validation failures never repair, remove, migrate or remember state.
  }
  return { complete: false };
}
