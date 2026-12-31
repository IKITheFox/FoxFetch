import { TAB_STATE_PREFIX } from '../../shared/constants';
import { tabCatalogKeyOwner } from './tab-catalog-binding';

function cleanupId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Incomplete cleanup tab snapshot');
  return value;
}

// A partial response cannot establish that an unaccounted-for tab is gone.
// Read indexed data only: filter/map skip holes and iterators may omit rows.
function snapshotItem(rows: readonly unknown[], index: number): unknown {
  const item = Object.getOwnPropertyDescriptor(rows, index);
  if (!item || !Object.hasOwn(item, 'value')) throw new Error('Missing cleanup tab entry');
  return item.value;
}

export async function queryCleanupTabIds(): Promise<number[]> {
  const tabs = await chrome.tabs.query({});
  if (!Array.isArray(tabs)) throw new Error('Invalid cleanup tab query');
  const ids: number[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = snapshotItem(tabs, i);
    if (!tab || typeof tab !== 'object') throw new Error('Invalid cleanup tab entry');
    ids.push(cleanupId(Object.getOwnPropertyDescriptor(tab, 'id')?.value));
  }
  return ids;
}

function visitLiveTabIds(ids: readonly number[], visit: (id: number) => void): void {
  if (!Array.isArray(ids)) throw new Error('Invalid cleanup tab snapshot');
  for (let i = 0; i < ids.length; i++) visit(cleanupId(snapshotItem(ids, i)));
}

export function cleanupLiveTabs(ids: readonly number[]): Set<number> {
  const live = new Set<number>();
  visitLiveTabIds(ids, (id) => live.add(id));
  return live;
}

interface ClosedTabMaintenanceDependencies {
  keys(): Promise<string[]>;
  liveTabIds(): Promise<readonly number[]>;
  serialize(tabId: number, operation: () => Promise<void>): Promise<void>;
  clear(tabId: number): Promise<void>;
}

/** Discover retries from persisted keys, not an ever-growing tombstone queue.
 * Only ephemeral tab-owned keys are eligible; saved tasks/files are excluded.
 */
export async function sweepClosedTabState(deps: ClosedTabMaintenanceDependencies): Promise<void> {
  const keys = await deps.keys();
  const live = cleanupLiveTabs(await deps.liveTabIds());
  const prefixes = [
    TAB_STATE_PREFIX,
    'foxfetch:main-world-assets:',
    'foxfetch:pending-network-assets:',
  ];
  const candidates = new Set<number>();
  for (const key of keys) {
    const catalogOwner = tabCatalogKeyOwner(key);
    if (catalogOwner !== undefined) {
      if (!live.has(catalogOwner)) candidates.add(catalogOwner);
      continue;
    }
    const prefix = prefixes.find((value) => key.startsWith(value));
    if (!prefix) continue;
    const suffix = key.slice(prefix.length);
    if (!/^(0|[1-9]\d*)$/u.test(suffix)) continue;
    const id = Number(suffix);
    if (Number.isSafeInteger(id) && !live.has(id)) candidates.add(id);
  }
  const failures: unknown[] = [];
  // One operation at a time: do not enqueue a Promise for every stored tab.
  for (const tabId of candidates) {
    try {
      await deps.serialize(tabId, async () => {
        // Revalidate AFTER waiting behind existing tab mutations. A failed tab
        // query is not evidence of absence and must never authorize deletion.
        let stillLive = false;
        visitLiveTabIds(await deps.liveTabIds(), (id) => {
          if (id === tabId) stillLive = true;
        });
        if (stillLive) return;
        await deps.clear(tabId);
      });
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Closed tab cleanup failed');
}
