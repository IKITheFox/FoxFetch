import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import { cleanupLiveTabs } from '../storage/closed-tab-maintenance';

/** New sessions only. This ledger never adopts old, unbound cache directories. */
export const CACHE_SESSION_CLEANUP_KEY = 'foxfetch:cache-session-cleanup:v1';
const MAX_SESSIONS = 256;
const MAX_PENDING = 64;
const MISSING_GRACE_MS = 10_000;
interface RecordEntry {
  sessionId: string;
  tabId: number;
  registeredAt: number;
  retiredAt?: number;
}
interface Storage {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}
interface Dependencies {
  storage: () => Storage;
  tabs: () => Promise<number[]>;
  remove: (sessionId: string, notBefore: number) => Promise<'removed' | 'missing' | 'protected'>;
  now?: () => number;
}
type HistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
export type CacheHistoryRegistration = Pick<
  RecordEntry,
  'sessionId' | 'registeredAt' | 'retiredAt'
>;
type HistoryBinding = {
  tail: Promise<unknown>;
  getStorage: Dependencies['storage'];
  storage: Storage;
  get: Storage['get'];
};
interface HistorySnapshot {
  raw: ConsumerObservation;
  registrations: CacheHistoryRegistration[];
}

const validSession = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= 160 && !/[\0\r\n]/u.test(s);
const validTime = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function invalid(): Error {
  return new Error('无法确认缓存清理记录，请保留现有缓存并重试。');
}
function parse(value: unknown): RecordEntry[] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object') throw invalid();
  const record = value as { version?: unknown; entries?: unknown };
  if (
    record.version !== 1 ||
    !Array.isArray(record.entries) ||
    record.entries.length > MAX_SESSIONS
  )
    throw invalid();
  const seen = new Set<string>();
  return record.entries.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object') throw invalid();
    const r = raw as RecordEntry;
    if (
      !validSession(r.sessionId) ||
      !Number.isSafeInteger(r.tabId) ||
      r.tabId < 0 ||
      !validTime(r.registeredAt) ||
      (r.retiredAt !== undefined && !validTime(r.retiredAt)) ||
      seen.has(r.sessionId)
    )
      throw invalid();
    seen.add(r.sessionId);
    return {
      sessionId: r.sessionId,
      tabId: r.tabId,
      registeredAt: r.registeredAt,
      ...(r.retiredAt === undefined ? {} : { retiredAt: r.retiredAt }),
    };
  });
}

function captureHistory(raw: Record<string, unknown>): HistorySnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  if (Reflect.ownKeys(raw).some((key) => key !== CACHE_SESSION_CLEANUP_KEY)) return;
  const builder = createConsumerObservationBuilder();
  // Capture the complete browser response, including absence of the key and
  // optional fields that the business parser normalizes.
  builder.value('cache-session-cleanup', raw);
  const evidence = builder.finish();
  if (!evidence.complete) return;
  const entries = parse(Object.getOwnPropertyDescriptor(raw, CACHE_SESSION_CLEANUP_KEY)?.value);
  const registrations = entries.map(({ sessionId, registeredAt, retiredAt }) => ({
    sessionId,
    registeredAt,
    ...(retiredAt === undefined ? {} : { retiredAt }),
  }));
  return { raw: evidence, registrations };
}

export function createCacheSessionCleanup(deps: Dependencies) {
  const now = deps.now ?? Date.now;
  let tail: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let sweeping: Promise<boolean> | undefined;
  let historyReading = false;
  let historyNativePending = false;
  let historyProofs:
    WeakMap<object, { binding: HistoryBinding; snapshot: HistorySnapshot }> | undefined;
  const serial = <T>(action: () => Promise<T>): Promise<T> => {
    if (pending >= MAX_PENDING) return Promise.reject(new Error('缓存清理任务繁忙，请稍后重试。'));
    pending++;
    const operation = tail.then(action);
    tail = operation
      .catch(() => undefined)
      .finally(() => {
        pending--;
      });
    return operation;
  };
  const read = async () =>
    parse((await deps.storage().get(CACHE_SESSION_CLEANUP_KEY))[CACHE_SESSION_CLEANUP_KEY]);
  const write = (entries: RecordEntry[]) =>
    deps.storage().set({ [CACHE_SESSION_CLEANUP_KEY]: { version: 1, entries } });
  const bindingCurrent = (binding: HistoryBinding): boolean =>
    pending === 0 &&
    sweeping === undefined &&
    tail === binding.tail &&
    deps.storage === binding.getStorage &&
    binding.getStorage.call(deps) === binding.storage &&
    binding.storage.get === binding.get;

  const historyProof = (handle: object) => {
    try {
      const proof = historyProofs?.get(handle);
      if (proof && !historyReading && !historyNativePending && bindingCurrent(proof.binding))
        return proof;
    } catch {
      return;
    }
  };

  const readHistorySnapshot = async (
    read: HistoryRead,
    binding: HistoryBinding,
    stable: () => boolean,
  ): Promise<HistorySnapshot | undefined> => {
    let open = true;
    let called = false;
    let repeated = false;
    let actual: HistorySnapshot | undefined;
    try {
      const observed = await read(async () => {
        if (!open || called) {
          repeated = true;
          return;
        }
        called = true;
        if (!stable() || historyNativePending) return;
        historyNativePending = true;
        try {
          const raw = await binding.get.call(binding.storage, CACHE_SESSION_CLEANUP_KEY);
          if (open && stable()) actual = captureHistory(raw);
          return actual;
        } catch {
          return;
        } finally {
          // An abandoned deadline view does not settle the original get().
          historyNativePending = false;
        }
      });
      if (!repeated && observed === actual) return actual;
    } finally {
      open = false;
    }
  };

  return {
    /** Private read-only queue evidence. Fresh comparisons detect persisted
     * cross-context changes, not instantaneous storage transaction state. */
    async observeHistoryDomain(
      read: HistoryRead,
      live: () => boolean = () => true,
    ): Promise<object | undefined> {
      if (historyReading || historyNativePending || pending !== 0) return;
      historyReading = true;
      try {
        if (!live()) return;
        const queue = tail;
        const getStorage = deps.storage;
        const storage = getStorage.call(deps);
        const binding = { tail: queue, getStorage, storage, get: storage.get };
        const stable = () => live() && bindingCurrent(binding);
        if (!stable()) return;
        const first = await readHistorySnapshot(read, binding, stable);
        if (!first || !stable()) return;
        const second = await readHistorySnapshot(read, binding, stable);
        if (!second || !stable() || !equalConsumerObservations(first.raw, second.raw)) return;
        const handle = Object.freeze({});
        (historyProofs ??= new WeakMap()).set(handle, { binding, snapshot: second });
        return handle;
      } catch {
        return;
      } finally {
        historyReading = false;
      }
    },
    isHistoryDomainCurrent(handle: object): boolean {
      return !!historyProof(handle);
    },
    sameHistoryDomain(a: object, b: object): boolean {
      if (a === b) return false;
      const before = historyProof(a);
      const after = historyProof(b);
      return (
        !!before && !!after && equalConsumerObservations(before.snapshot.raw, after.snapshot.raw)
      );
    },
    releaseHistoryDomain(handle: object): void {
      historyProofs?.delete(handle);
    },
    historyRegistrations(handle: object): CacheHistoryRegistration[] | undefined {
      return historyProof(handle)?.snapshot.registrations.map((entry) => ({ ...entry }));
    },
    register(sessionId: string, tabId: number): Promise<void> {
      if (!validSession(sessionId) || !Number.isSafeInteger(tabId) || tabId < 0)
        return Promise.reject(invalid());
      return serial(async () => {
        const entries = await read();
        const existing = entries.find((e) => e.sessionId === sessionId);
        // A retired identity is never reactivated or retargeted by a late start.
        if (existing) {
          if (existing.tabId !== tabId || existing.retiredAt !== undefined) throw invalid();
          return;
        }
        if (entries.length >= MAX_SESSIONS)
          throw new Error('待清理缓存会话已达上限，请结束已有捕获后重试。');
        const registeredAt = now();
        if (!validTime(registeredAt)) throw invalid();
        // The top-level Agent owns one capture at a time. Keep old bindings as
        // retired until their independent writer/read/publication guards clear.
        for (const entry of entries)
          if (entry.tabId === tabId && entry.retiredAt === undefined)
            entry.retiredAt = registeredAt;
        await write([...entries, { sessionId, tabId, registeredAt }]);
      });
    },
    retireTab(tabId: number): Promise<void> {
      if (!Number.isSafeInteger(tabId) || tabId < 0) return Promise.reject(invalid());
      return serial(async () => {
        const entries = await read();
        const at = now();
        if (!validTime(at)) throw invalid();
        let changed = false;
        for (const e of entries)
          if (e.tabId === tabId && e.retiredAt === undefined) {
            e.retiredAt = at;
            changed = true;
          }
        if (changed) await write(entries);
      });
    },
    // Single flight; no interval or keepalive. tabs.query failure never means
    // absence. Persist retirement BEFORE attempting any destructive operation.
    sweep(): Promise<boolean> {
      if (sweeping) return sweeping;
      const run = serial(async () => {
        const entries = await read();
        if (!entries.length) return false;
        const at = now();
        if (!validTime(at)) throw invalid();
        const live = cleanupLiveTabs(await deps.tabs());
        let changed = false;
        for (const e of entries)
          if (!live.has(e.tabId) && e.retiredAt === undefined) {
            e.retiredAt = at;
            changed = true;
          }
        if (changed) await write(entries);
        const kept: RecordEntry[] = [];
        let failure: unknown;
        let hasFailure = false;
        for (const e of entries) {
          if (e.retiredAt === undefined) {
            kept.push(e);
            continue;
          }
          try {
            const result = await deps.remove(e.sessionId, e.registeredAt);
            if (!['removed', 'missing', 'protected'].includes(result)) throw invalid();
            if (
              result === 'protected' ||
              (result === 'missing' && at - e.retiredAt < MISSING_GRACE_MS)
            )
              kept.push(e);
          } catch (error) {
            kept.push(e);
            if (!hasFailure) {
              failure = error;
              hasFailure = true;
            }
          }
        }
        if (kept.length !== entries.length) await write(kept);
        if (hasFailure) throw failure;
        return kept.some((e) => e.retiredAt !== undefined);
      });
      sweeping = run;
      void run
        .finally(() => {
          if (sweeping === run) sweeping = undefined;
        })
        .catch(() => undefined);
      return run;
    },
    inspect: () => ({ pending, sweeping: Boolean(sweeping) }),
  };
}
