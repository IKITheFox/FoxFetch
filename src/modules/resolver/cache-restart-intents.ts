import { CACHE_RESTART_PREFIX } from '../../shared/constants';
import { sameSessionSnapshot } from '../storage/session-snapshot';

export const CACHE_RESTART_TTL_MS = 60_000;
export const CACHE_RESTART_RETRY_MESSAGE =
  '缓存重启请求已失效或无法确认页面归属，请重新点击“刷新并重新捕获”；已保存文件和下载任务不受影响。';

export interface CacheRestartIntent {
  schemaVersion: 2;
  requestId: string;
  workerId: string;
  sourceDocumentId: string;
  targetDocumentId?: string;
  phase: 'prepared' | 'reloading' | 'starting' | 'retry-required';
  tabId: number;
  frameId: 0;
  pageUrl: string;
  pageTitle: string;
  createdAt: number;
  expiresAt: number;
  attempts: 1;
  maxAttempts: 1;
}

interface Storage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export function cacheRestartKey(tabId: number): string {
  return `${CACHE_RESTART_PREFIX}v2:${tabId}`;
}

function parse(value: unknown, tabId: number): CacheRestartIntent | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const item = value as Partial<CacheRestartIntent>;
  if (
    item.schemaVersion !== 2 ||
    item.tabId !== tabId ||
    !Number.isSafeInteger(tabId) ||
    tabId < 0 ||
    item.frameId !== 0 ||
    item.attempts !== 1 ||
    item.maxAttempts !== 1 ||
    typeof item.requestId !== 'string' ||
    !item.requestId ||
    item.requestId.length > 128 ||
    typeof item.workerId !== 'string' ||
    !item.workerId ||
    item.workerId.length > 128 ||
    typeof item.sourceDocumentId !== 'string' ||
    !item.sourceDocumentId ||
    item.sourceDocumentId.length > 128 ||
    (item.targetDocumentId !== undefined &&
      (typeof item.targetDocumentId !== 'string' ||
        !item.targetDocumentId ||
        item.targetDocumentId.length > 128)) ||
    typeof item.pageUrl !== 'string' ||
    !/^https?:\/\//u.test(item.pageUrl) ||
    typeof item.pageTitle !== 'string' ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt) ||
    item.createdAt < 0 ||
    typeof item.expiresAt !== 'number' ||
    !Number.isFinite(item.expiresAt) ||
    item.expiresAt - item.createdAt !== CACHE_RESTART_TTL_MS ||
    !['prepared', 'reloading', 'starting', 'retry-required'].includes(item.phase ?? '') ||
    (item.phase === 'starting' &&
      (!item.targetDocumentId || item.targetDocumentId === item.sourceDocumentId))
  )
    return;
  return {
    schemaVersion: 2,
    requestId: item.requestId,
    workerId: item.workerId,
    sourceDocumentId: item.sourceDocumentId,
    ...(item.targetDocumentId ? { targetDocumentId: item.targetDocumentId } : {}),
    phase: item.phase!,
    tabId,
    frameId: 0,
    pageUrl: item.pageUrl,
    pageTitle: item.pageTitle,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt,
    attempts: 1,
    maxAttempts: 1,
  };
}

function withinLifetime(record: CacheRestartIntent, time: number): boolean {
  return record.createdAt <= time && record.expiresAt > time;
}

/** Only the background owns this keyspace. The queue covers read/compare/write,
 * not just writes. It is NOT a storage CAS shared with arbitrary contexts.
 * Persisted phases make an interrupted side effect non-replayable after wake. */
export function createCacheRestartIntentStore(storage: Storage, now = Date.now) {
  const tails = new Map<number, Promise<unknown>>();
  const queueOwner = {};
  let queueEpoch = 0;

  function serial<T>(tabId: number, action: () => Promise<T>): Promise<T> {
    const previous = tails.get(tabId) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(action);
    tails.set(tabId, pending);
    if (queueEpoch < Number.MAX_SAFE_INTEGER) queueEpoch++;
    void pending
      .finally(() => {
        if (tails.get(tabId) === pending) tails.delete(tabId);
      })
      .catch(() => undefined);
    return pending;
  }
  async function read(tabId: number): Promise<CacheRestartIntent | undefined> {
    const key = cacheRestartKey(tabId);
    const record = parse((await storage.get(key))[key], tabId);
    // Reads never delete: their snapshots can be stale before they return.
    return record && withinLifetime(record, now()) ? record : undefined;
  }
  async function needsRetry(tabId: number, pageUrl?: string): Promise<boolean> {
    const key = cacheRestartKey(tabId);
    let value = (await storage.get(key))[key];
    if (value === undefined) {
      const legacyKey = `${CACHE_RESTART_PREFIX}${tabId}`;
      const legacy = (await storage.get(legacyKey))[legacyKey];
      if (legacy === undefined) return false;
      // A reset may have written V2 during the legacy lookup.
      value = (await storage.get(key))[key];
      if (value === undefined) {
        return pageUrl === undefined || (legacy != null && typeof legacy === 'object' &&
          Object.getOwnPropertyDescriptor(legacy, 'pageUrl')?.value === pageUrl);
      }
    }
    const current = parse(value, tabId);
    if (pageUrl !== undefined && current?.pageUrl !== pageUrl) return false;
    return !current || !withinLifetime(current, now()) || current.phase === 'retry-required';
  }
  return {
    read,
    needsRetry,
    async dispatchRetryNotice(
      tabId: number,
      expected: CacheRestartIntent | undefined,
      dispatch: () => Promise<unknown>,
      pageUrl: string,
    ): Promise<void> {
      const owner = expected && parse(expected, tabId);
      const delivery = await serial(tabId, async () => {
        if (expected) {
          const key = cacheRestartKey(tabId);
          const current = parse((await storage.get(key))[key], tabId);
          if (!owner || !current || current.pageUrl !== pageUrl || !sameSessionSnapshot(current, owner)) return;
        } else if (!(await needsRetry(tabId, pageUrl))) return;
        // Initiate delivery inside the ownership window. The Agent response
        // may be delayed and must not block a later reset or tab cleanup.
        return { pending: dispatch() };
      });
      await delivery?.pending;
    },
    put: (record: CacheRestartIntent) => {
      const snapshot = structuredClone(record);
      return serial(snapshot.tabId, async () => {
        if (!parse(snapshot, snapshot.tabId) || snapshot.expiresAt <= now())
          throw new Error('Invalid restart intent');
        await storage.set({ [cacheRestartKey(snapshot.tabId)]: snapshot });
        // Only after the v2 commit. Interrupted migration is safe to repeat.
        await storage.remove(`${CACHE_RESTART_PREFIX}${snapshot.tabId}`);
      });
    },
    replace: (expected: CacheRestartIntent, next?: CacheRestartIntent) => {
      // Canonicalize both snapshots to compare all supported persisted fields.
      const owner = parse(expected, expected.tabId);
      if (!owner) return Promise.resolve(false);
      const snapshot = next ? structuredClone(next) : undefined;
      return serial(owner.tabId, async () => {
        const key = cacheRestartKey(owner.tabId);
        const current = parse((await storage.get(key))[key], owner.tabId);
        if (!current || !sameSessionSnapshot(current, owner)) return false;
        if (snapshot) {
          const allowed =
            current.phase === 'prepared'
              ? ['reloading', 'retry-required']
              : current.phase === 'reloading'
                ? ['starting', 'retry-required']
                : ['retry-required'];
          if (
            !parse(snapshot, owner.tabId) ||
            !allowed.includes(snapshot.phase) ||
            snapshot.requestId !== owner.requestId ||
            snapshot.createdAt !== current.createdAt ||
            snapshot.expiresAt !== current.expiresAt ||
            snapshot.sourceDocumentId !== current.sourceDocumentId ||
            snapshot.workerId !== current.workerId ||
            snapshot.pageUrl !== current.pageUrl ||
            (current.targetDocumentId && snapshot.targetDocumentId !== current.targetDocumentId)
          )
            throw new Error('Invalid restart transition');
          if (snapshot.phase === 'reloading' || snapshot.phase === 'starting') {
            if (!withinLifetime(current, now())) return false;
          }
          await storage.set({ [key]: snapshot });
        } else await storage.remove(key);
        return true;
      });
    },
    clearTab: (tabId: number) =>
      serial(tabId, () =>
        storage.remove([cacheRestartKey(tabId), `${CACHE_RESTART_PREFIX}${tabId}`]),
      ),
    // This stamp covers only local queued transactions. Persisted intent ownership is separate.
    readWorkerScope() {
      if (queueEpoch === Number.MAX_SAFE_INTEGER) return undefined;
      return { owner: queueOwner, epoch: queueEpoch, settled: tails.size === 0 };
    },
    inspect: () => ({ queues: tails.size }),
  };
}
