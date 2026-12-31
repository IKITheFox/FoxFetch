import { MAX_ASSETS_PER_TAB, TAB_CATALOG_PREFIX } from '../../shared/constants';
import type { MediaAsset, TabMediaState } from '../../shared/types';

export function tabCatalogKeys(tabId: number): readonly [string, string] {
  if (!Number.isSafeInteger(tabId) || tabId < 0) throw new Error('Invalid tab catalog owner');
  return [`${TAB_CATALOG_PREFIX}${tabId}:0`, `${TAB_CATALOG_PREFIX}${tabId}:1`];
}
/** Only the two canonical slots may receive observation admission or cleanup. */
export function tabCatalogKeyOwner(key: string): number | undefined {
  const match = /^foxfetch:tab-catalog:(0|[1-9]\d*):[01]$/u.exec(key);
  if (!match) return undefined;
  const tabId = Number(match[1]);
  return Number.isSafeInteger(tabId) ? tabId : undefined;
}

export interface TabCatalogOwner {
  tabId: number;
  documentId: string;
  pageUrl: string;
  mediaEpoch: number;
}
export interface TabResourceCatalog {
  schema: 'foxfetch-tab-catalog';
  version: 1;
  owner: TabCatalogOwner;
  slot: 0 | 1;
  revision: string;
  assets: MediaAsset[];
}
export interface TabCatalogHead {
  schema: 'foxfetch-tab-head';
  version: 1;
  owner: TabCatalogOwner;
  revision: string;
  catalogSlot: 0 | 1;
  catalogRevision: string;
  state: Omit<TabMediaState, 'assets'>;
}
const revisionPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
function validOwner(owner: TabCatalogOwner): boolean {
  return (
    Number.isSafeInteger(owner?.tabId) &&
    owner.tabId >= 0 &&
    typeof owner.documentId === 'string' &&
    owner.documentId.length > 0 &&
    owner.documentId.length <= 512 &&
    typeof owner.pageUrl === 'string' &&
    owner.pageUrl.length > 0 &&
    Number.isSafeInteger(owner.mediaEpoch) &&
    owner.mediaEpoch >= 0
  );
}
function sameOwner(a: TabCatalogOwner, b: TabCatalogOwner): boolean {
  return (
    validOwner(a) &&
    validOwner(b) &&
    a.tabId === b.tabId &&
    a.documentId === b.documentId &&
    a.pageUrl === b.pageUrl &&
    a.mediaEpoch === b.mediaEpoch
  );
}
function stateOwned(state: Omit<TabMediaState, 'assets'>, owner: TabCatalogOwner): boolean {
  return (
    state?.tabId === owner.tabId &&
    state.pageUrl === owner.pageUrl &&
    (state.mediaEpoch ?? 0) === owner.mediaEpoch
  );
}

/** Trusted typed state only, after admission and image-body projection.
 * This is not a decoder/validator for arbitrary persisted input. Production
 * readers must validate that boundary before using these binding primitives.
 */
export function createTabCatalogRecords(
  state: TabMediaState,
  owner: TabCatalogOwner,
  slot: 0 | 1,
  headRevision: string,
  catalogRevision: string,
): { head: TabCatalogHead; catalog: TabResourceCatalog } {
  if (
    !validOwner(owner) ||
    !stateOwned(state, owner) ||
    (slot !== 0 && slot !== 1) ||
    !revisionPattern.test(headRevision) ||
    !revisionPattern.test(catalogRevision) ||
    !Array.isArray(state.assets) ||
    state.assets.length > MAX_ASSETS_PER_TAB ||
    state.assets.some((asset) => asset.kind === 'image' && /^data:/iu.test(asset.url))
  )
    throw new Error('Invalid owned tab catalog source');
  const captured = structuredClone({ state, owner });
  const { assets, ...metadata } = captured.state;
  return {
    head: {
      schema: 'foxfetch-tab-head',
      version: 1,
      owner: { ...captured.owner },
      revision: headRevision,
      catalogSlot: slot,
      catalogRevision,
      state: metadata,
    },
    catalog: {
      schema: 'foxfetch-tab-catalog',
      version: 1,
      owner: { ...captured.owner },
      slot,
      revision: catalogRevision,
      assets,
    },
  };
}

/** Match already-validated typed records to the caller's expected owner.
 * Returns an independent logical state; no storage read, migration or commit.
 */
export function joinTabCatalogRecords(
  head: TabCatalogHead,
  catalog: TabResourceCatalog,
  expectedOwner: TabCatalogOwner,
): TabMediaState {
  if (
    head?.schema !== 'foxfetch-tab-head' ||
    head.version !== 1 ||
    catalog?.schema !== 'foxfetch-tab-catalog' ||
    catalog.version !== 1 ||
    !revisionPattern.test(head.revision) ||
    !revisionPattern.test(head.catalogRevision) ||
    !sameOwner(head.owner, expectedOwner) ||
    !sameOwner(catalog.owner, expectedOwner) ||
    !stateOwned(head.state, expectedOwner) ||
    (head.catalogSlot !== 0 && head.catalogSlot !== 1) ||
    head.catalogSlot !== catalog.slot ||
    head.catalogRevision !== catalog.revision ||
    !Array.isArray(catalog.assets) ||
    catalog.assets.length > MAX_ASSETS_PER_TAB
  )
    throw new Error('Tab catalog binding mismatch');
  return structuredClone({ ...head.state, assets: catalog.assets });
}

/** Domain validators must validate every field consumed by their readers.
 * This boundary checks the envelope before invoking them; it deliberately
 * does not invent a second schema for provider/capture metadata.
 * Input is native storage data, not hostile proxies or live producer objects.
 */
export function validateTabCatalogRecords(
  headValue: unknown,
  catalogValue: unknown,
  expectedOwner: TabCatalogOwner,
  validators: {
    state: (value: unknown) => value is Omit<TabMediaState, 'assets'>;
    assets: (value: unknown) => value is MediaAsset[];
  },
): { head: TabCatalogHead; catalog: TabResourceCatalog } {
  function record(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    // No getter may run as part of decoding the envelope or its owner.
    for (const property of Reflect.ownKeys(value)) {
      if (typeof property !== 'string') return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, property);
      if (!descriptor || !('value' in descriptor)) return undefined;
    }
    return value as Record<string, unknown>;
  }
  function owner(value: unknown): TabCatalogOwner | undefined {
    const object = record(value);
    if (!object) return undefined;
    const candidate = object as unknown as TabCatalogOwner;
    return validOwner(candidate) ? candidate : undefined;
  }
  const head = record(headValue);
  const catalog = record(catalogValue);
  const headOwner = owner(head?.owner);
  const catalogOwner = owner(catalog?.owner);
  if (
    !head ||
    !catalog ||
    !headOwner ||
    !catalogOwner ||
    head.schema !== 'foxfetch-tab-head' ||
    head.version !== 1 ||
    catalog.schema !== 'foxfetch-tab-catalog' ||
    catalog.version !== 1 ||
    !sameOwner(headOwner, expectedOwner) ||
    !sameOwner(catalogOwner, expectedOwner) ||
    typeof head.revision !== 'string' ||
    !revisionPattern.test(head.revision) ||
    typeof head.catalogRevision !== 'string' ||
    !revisionPattern.test(head.catalogRevision) ||
    catalog.revision !== head.catalogRevision ||
    (head.catalogSlot !== 0 && head.catalogSlot !== 1) ||
    catalog.slot !== head.catalogSlot ||
    !record(head.state) ||
    Object.hasOwn(head.state as object, 'assets') ||
    !Array.isArray(catalog.assets) ||
    catalog.assets.length > MAX_ASSETS_PER_TAB
  )
    throw new Error('Invalid persisted tab catalog envelope');
  if (!validators.state(head.state) || !validators.assets(catalog.assets))
    throw new Error('Invalid persisted tab catalog payload');
  if (catalog.assets.some((asset) => asset.kind === 'image' && /^data:/iu.test(asset.url)))
    throw new Error('Inline image body in persisted tab catalog');
  if (!stateOwned(head.state, expectedOwner)) throw new Error('Tab catalog binding mismatch');
  // Borrowed native references: caller must own this input throughout use.
  // Never expose them as a logical state or keep them in an unbounded cache.
  return {
    head: head as unknown as TabCatalogHead,
    catalog: catalog as unknown as TabResourceCatalog,
  };
}

/** Public logical result always owns its independent snapshot. */
export function decodeTabCatalogRecords(
  headValue: unknown,
  catalogValue: unknown,
  expectedOwner: TabCatalogOwner,
  validators: {
    state: (value: unknown) => value is Omit<TabMediaState, 'assets'>;
    assets: (value: unknown) => value is MediaAsset[];
  },
): TabMediaState {
  const pair = validateTabCatalogRecords(headValue, catalogValue, expectedOwner, validators);
  return joinTabCatalogRecords(pair.head, pair.catalog, expectedOwner);
}
