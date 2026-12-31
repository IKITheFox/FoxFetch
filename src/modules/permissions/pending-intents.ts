import {
  budgetedSessionStorage,
  estimateSessionBytes,
  SESSION_WRITE_BUSY_MESSAGE,
} from '../storage/session-budget';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import { PermissionDownloadRecoveryUncertainError } from './download-recovery-error';
import {
  createPendingIntentDomainObserver,
  type PendingIntentDomainCoordination,
  type PendingIntentDomainHandle,
  type PendingIntentDomainRead,
} from './pending-intent-domain-observation';
import type {
  MediaAccessIntent,
  MediaAccessIntentAction,
  MediaAccessIntentResult,
} from '../../shared/types';

export type { PermissionGatedMediaAction, PermissionGatedMediaIntent } from '../../shared/types';

const MEDIA_ACCESS_STORAGE_PREFIX = 'foxfetch:media-access-intent:';
const GENERAL_PERMISSION_STORAGE_PREFIX = 'foxfetch:permission-intent:';

export const MEDIA_ACCESS_INTENT_TTL_MS = 2 * 60_000;
export const PERMISSION_INTENT_TTL_MS = 5 * 60_000;

export type PendingPermissionIntentState = 'pending' | 'completed' | 'failed' | 'cancelled';
export type PendingMediaAccessIntentState = PendingPermissionIntentState;

export interface PermissionIntent<TAction = unknown> {
  id: string;
  action: TAction;
  createdAt: number;
  /** Exact optional permission bundle requested for this operation. */
  permissions?: chrome.permissions.Permissions;
}

export interface PendingPermissionIntent<
  TIntent extends PermissionIntent = PermissionIntent,
  TResult = unknown,
> {
  intent: TIntent;
  state: PendingPermissionIntentState;
  expiresAt: number;
  updatedAt: number;
  result?: TResult;
  error?: string;
}

export type PendingMediaAccessIntent = PendingPermissionIntent<
  MediaAccessIntent,
  MediaAccessIntentResult
>;

export interface SessionStorageArea {
  getNativeKeys?(): Promise<string[] | undefined>;
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  getKeys?(): Promise<string[]>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

interface IntentCoordination extends PendingIntentDomainCoordination {
  tail: Promise<void>;
  executions: Map<string, Promise<unknown>>;
  pendingStages: number;
  stagedBytesEstimate: number;
}
const MAX_PENDING_STAGES = 128;
const MAX_STAGED_BYTES_ESTIMATE = 4 * 1024 * 1024;
const MAX_PENDING_EXECUTIONS = 128;
const RESUME_BATCH_SIZE = 8;
// Stage/expiry/supersession must have one order even when two helpers wrap the
// same area. This is a realm-local fence, not a cross-worker transaction.
const intentCoordinators = new WeakMap<SessionStorageArea, Map<string, IntentCoordination>>();
function coordinationFor(storage: SessionStorageArea, prefix: string): IntentCoordination {
  let prefixes = intentCoordinators.get(storage);
  if (!prefixes) {
    prefixes = new Map();
    intentCoordinators.set(storage, prefixes);
  }
  let coordination = prefixes.get(prefix);
  if (!coordination) {
    coordination = {
      tail: Promise.resolve(),
      executions: new Map(),
      pendingStages: 0,
      stagedBytesEstimate: 0,
      historyGeneration: 0,
      historyActive: 0,
      historyKnown: true,
      historyNativePending: 0,
      historyReading: false,
      historyRetained: 0,
      historyClock: -1,
    };
    prefixes.set(prefix, coordination);
  }
  return coordination;
}

export interface PendingPermissionIntentStoreOptions {
  storagePrefix?: string;
  ttlMs?: number;
}

function isStoredIntent(value: unknown): value is PendingPermissionIntent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<PendingPermissionIntent>;
  return (
    record.intent != null &&
    typeof record.intent === 'object' &&
    !Array.isArray(record.intent) &&
    typeof record.intent.id === 'string' &&
    Number.isFinite(record.intent.createdAt) &&
    'action' in record.intent &&
    Number.isFinite(record.expiresAt) &&
    Number.isFinite(record.updatedAt) &&
    ['pending', 'completed', 'failed', 'cancelled'].includes(record.state ?? '')
  );
}

// createdAt belongs to the initiating action. The TTL starts when staging
// actually runs, which can be later if another mutation owns the queue.
function validIntentTimes(record: PendingPermissionIntent, now: number, ttl: number): boolean {
  const { updatedAt, expiresAt, intent: { createdAt } } = record;
  return Number.isSafeInteger(now) && now >= 0 &&
    Number.isSafeInteger(createdAt) && createdAt >= 0 &&
    Number.isSafeInteger(updatedAt) && createdAt <= updatedAt && updatedAt <= now &&
    Number.isSafeInteger(expiresAt) && expiresAt > createdAt && expiresAt - updatedAt <= ttl;
}

/**
 * Session-scoped storage for operations that must survive a popup closing while
 * Chrome owns a native permission prompt. It deliberately does not survive a
 * browser restart; callers must revalidate tab and media identity before commit.
 */
export class PendingPermissionIntentStore<
  TIntent extends PermissionIntent = PermissionIntent,
  TResult = unknown,
> {
  private readonly storagePrefix: string;
  private readonly ttlMs: number;
  private readonly coordination: IntentCoordination;
  private historyObservationAttempted = false;
  private historyObserver: ReturnType<typeof createPendingIntentDomainObserver> | undefined;

  constructor(
    private readonly storage: SessionStorageArea = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
    options: PendingPermissionIntentStoreOptions = {},
  ) {
    this.storagePrefix = options.storagePrefix ?? GENERAL_PERMISSION_STORAGE_PREFIX;
    this.ttlMs = Math.max(1, options.ttlMs ?? PERMISSION_INTENT_TTL_MS);
    if (!Number.isFinite(this.ttlMs)) throw new RangeError('Invalid permission intent TTL');
    this.coordination = coordinationFor(storage, this.storagePrefix);
  }

  /** Existing Worker-local store only; no cleanup, prompt, hydration or authority creation. */
  async observeHistoryDomain(
    read: PendingIntentDomainRead,
    live: () => boolean = () => true,
  ): Promise<PendingIntentDomainHandle | undefined> {
    try {
      if (!this.historyObservationAttempted) {
        this.historyObservationAttempted = true;
        this.historyObserver = createPendingIntentDomainObserver(
          () => this.coordination,
          this.storage,
          () => this.storagePrefix,
          () => this.ttlMs,
          () => this.now(),
        );
      }
      return await this.historyObserver?.observe(read, live);
    } catch {
      return undefined;
    }
  }
  isHistoryDomainCurrent(handle: unknown): boolean {
    return this.historyObserver?.current(handle) ?? false;
  }
  sameHistoryDomain(left: unknown, right: unknown): boolean {
    return this.historyObserver?.same(left, right) ?? false;
  }
  releaseHistoryDomain(handle: unknown): void {
    this.historyObserver?.release(handle);
  }
  private beginHistoryOperation(): boolean {
    try {
      const owner = this.coordination;
      if (
        !owner.historyKnown ||
        owner.historyActive >= 512 ||
        owner.historyGeneration >= 9007199254740990
      ) {
        owner.historyKnown = false;
        return false;
      }
      owner.historyGeneration++;
      owner.historyActive++;
      return true;
    } catch {
      return false;
    }
  }
  private endHistoryOperation(charged: boolean): void {
    try {
      const owner = this.coordination;
      if (!charged || !owner.historyKnown) return;
      if (owner.historyActive <= 0 || owner.historyGeneration >= 9007199254740990) {
        owner.historyKnown = false;
        return;
      }
      owner.historyGeneration++;
      owner.historyActive--;
    } catch {
      /* Evidence must not replace ordinary outcomes. */
    }
  }

  private key(intentId: string): string {
    return `${this.storagePrefix}${intentId}`;
  }

  async stage(intent: TIntent): Promise<PendingPermissionIntent<TIntent, TResult>> {
    return this.stageSnapshot(
      intent,
      async (snapshot) => (await this.stageRecord(snapshot)).record,
    );
  }

  /** Bound owned staging copies before queueing. Same-area/prefix helpers share
   * admission; terminal operations are not rejected by a staging burst. These
   * are serialized JSON estimates, not cross-realm or physical heap limits.
   */
  protected stageSnapshot<T>(
    intent: TIntent,
    operation: (snapshot: TIntent) => Promise<T>,
  ): Promise<T> {
    const historyObservation = this.beginHistoryOperation();
    const coordination = this.coordination;
    if (coordination.pendingStages >= MAX_PENDING_STAGES) {
      this.endHistoryOperation(historyObservation);
      return Promise.reject(new Error(SESSION_WRITE_BUSY_MESSAGE));
    }
    coordination.pendingStages++;
    let reserved = 0;
    const release = () => {
      coordination.pendingStages--;
      coordination.stagedBytesEstimate -= reserved;
      this.endHistoryOperation(historyObservation);
    };
    try {
      const estimated = estimateSessionBytes(intent);
      if (coordination.stagedBytesEstimate + estimated > MAX_STAGED_BYTES_ESTIMATE)
        throw new Error(SESSION_WRITE_BUSY_MESSAGE);
      reserved = estimated;
      coordination.stagedBytesEstimate += reserved;
      const snapshot = structuredClone(intent);
      // Dynamic getters can change the value captured by structuredClone.
      const actual = estimateSessionBytes(snapshot);
      if (coordination.stagedBytesEstimate - reserved + actual > MAX_STAGED_BYTES_ESTIMATE)
        throw new Error(SESSION_WRITE_BUSY_MESSAGE);
      coordination.stagedBytesEstimate += actual - reserved;
      reserved = actual;
      return this.serialize(() => operation(snapshot)).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  protected async stageRecord(intent: TIntent): Promise<{
    record: PendingPermissionIntent<TIntent, TResult>;
    created: boolean;
  }> {
    const existing = await this.readRecord(intent.id, true);
    if (existing) {
      if (!sameSessionSnapshot(existing.intent, intent, { ignoreObjectKeyOrder: true })) {
        throw new Error('权限待办标识已被其他操作占用');
      }
      return { record: existing, created: false };
    }

    const currentTime = this.now();
    const record: PendingPermissionIntent<TIntent, TResult> = {
      intent,
      state: 'pending',
      expiresAt: currentTime + this.ttlMs,
      updatedAt: currentTime,
    };
    if (!validIntentTimes(record, currentTime, this.ttlMs))
      throw new Error('权限待办时间无效，请重新发起操作');
    await this.storage.set({ [this.key(intent.id)]: record });
    const settled = this.now();
    if (!validIntentTimes(record, settled, this.ttlMs) || settled >= record.expiresAt)
      throw new Error('权限待办已失效，请重新发起操作');
    return { record, created: true };
  }

  async read(intentId: string): Promise<PendingPermissionIntent<TIntent, TResult> | undefined> {
    return this.serialize(() => this.readRecord(intentId));
  }

  protected async readRecord(
    intentId: string,
    staging = false,
  ): Promise<PendingPermissionIntent<TIntent, TResult> | undefined> {
    const storageKey = this.key(intentId);
    const value = (await this.storage.get(storageKey))[storageKey];
    const now = this.now();
    if (!isStoredIntent(value) || value.intent.id !== intentId ||
        !validIntentTimes(value, now, this.ttlMs)) {
      if (staging && value !== undefined) throw new Error('权限待办记录无效，请重新发起操作');
      return undefined;
    }
    if (value.expiresAt <= now) {
      await this.storage.remove(storageKey);
      return undefined;
    }
    return value as PendingPermissionIntent<TIntent, TResult>;
  }

  async listPending(): Promise<Array<PendingPermissionIntent<TIntent, TResult>>> {
    return this.serialize(() => this.listPendingRecords());
  }

  protected async listPendingRecords(): Promise<Array<PendingPermissionIntent<TIntent, TResult>>> {
    // Do not copy tab assets or download bodies just to resume permission prompts.
    const values: Record<string, unknown> = {};
    if (this.storage.getKeys) {
      const keys = (await this.storage.getKeys()).filter((key) =>
        key.startsWith(this.storagePrefix),
      );
      for (let index = 0; index < keys.length; index += 8)
        Object.assign(values, await this.storage.get(keys.slice(index, index + 8)));
    } else Object.assign(values, await this.storage.get(null));
    const pending: Array<PendingPermissionIntent<TIntent, TResult>> = [];
    const expired: string[] = [];
    const now = this.now();
    for (const [storageKey, value] of Object.entries(values)) {
      if (
        !storageKey.startsWith(this.storagePrefix) ||
        !isStoredIntent(value) ||
        value.intent.id !== storageKey.slice(this.storagePrefix.length)
      )
        continue;
      if (!validIntentTimes(value, now, this.ttlMs)) continue;
      if (value.expiresAt <= now) {
        expired.push(storageKey);
      } else if (value.state === 'pending') {
        pending.push(value as PendingPermissionIntent<TIntent, TResult>);
      }
    }
    if (!expired.length) return pending;
    await this.storage.remove(expired);
    const settled = this.now();
    if (settled < now) return [];
    return pending.filter(record =>
      validIntentTimes(record, settled, this.ttlMs) && record.expiresAt > settled);
  }

  async complete(intentId: string, result: TResult, expectedIntent?: TIntent): Promise<void> {
    const historyObservation = this.beginHistoryOperation();
    try {
      const snapshot = structuredClone(result);
      const expected = expectedIntent === undefined ? undefined : structuredClone(expectedIntent);
      return this.serialize(async () => {
        const current = await this.readRecord(intentId);
        if (!current) return;
        if (
          expected &&
          !sameSessionSnapshot(current.intent, expected, { ignoreObjectKeyOrder: true })
        )
          return;
        await this.storage.set({
          [this.key(intentId)]: {
            ...current,
            state: 'completed',
            result: snapshot,
            updatedAt: this.now(),
          } satisfies PendingPermissionIntent<TIntent, TResult>,
        });
      });
    } finally {
      this.endHistoryOperation(historyObservation);
    }
  }

  async fail(intentId: string, error: unknown, expectedIntent?: TIntent): Promise<void> {
    const historyObservation = this.beginHistoryOperation();
    try {
      const message = error instanceof Error ? error.message : String(error);
      const expected = expectedIntent === undefined ? undefined : structuredClone(expectedIntent);
      return this.serialize(async () => {
        const current = await this.readRecord(intentId);
        if (!current || current.state === 'completed' || current.state === 'cancelled') return;
        if (
          expected &&
          !sameSessionSnapshot(current.intent, expected, { ignoreObjectKeyOrder: true })
        )
          return;
        await this.storage.set({
          [this.key(intentId)]: {
            ...current,
            state: 'failed',
            error: message,
            updatedAt: this.now(),
          } satisfies PendingPermissionIntent<TIntent, TResult>,
        });
      });
    } finally {
      this.endHistoryOperation(historyObservation);
    }
  }

  async cancel(intentId: string): Promise<void> {
    return this.serialize(() => this.cancelRecord(intentId));
  }

  protected async cancelRecord(intentId: string): Promise<void> {
    const current = await this.readRecord(intentId);
    if (!current || current.state !== 'pending') return;
    await this.storage.set({
      [this.key(intentId)]: {
        ...current,
        state: 'cancelled',
        updatedAt: this.now(),
      } satisfies PendingPermissionIntent<TIntent, TResult>,
    });
  }

  /** Invoke the handoff synchronously after the final ordered read. Wrapping
   * its promise releases the storage queue while external work is running. */
  inspectForExecution<T>(
    intentId: string,
    inspect: (record: PendingPermissionIntent<TIntent, TResult> | undefined) => {
      execution: Promise<T>;
    },
  ): Promise<{ execution: Promise<T> }> {
    return this.serialize(async () => inspect(await this.readRecord(intentId)));
  }

  /** Share a whole commit (including result persistence) across same-area
   * brokers. Entries disappear on either fulfillment or rejection. */
  coalesceExecution<T>(intentId: string, operation: () => Promise<T>): Promise<T> {
    const historyObservation = this.beginHistoryOperation();
    try {
      const existing = this.coordination.executions.get(intentId);
      if (existing) {
        this.endHistoryOperation(historyObservation);
        return existing as Promise<T>;
      }
      if (this.coordination.executions.size >= MAX_PENDING_EXECUTIONS) {
        this.endHistoryOperation(historyObservation);
        return Promise.reject(new Error(SESSION_WRITE_BUSY_MESSAGE));
      }
      const execution = Promise.resolve().then(operation);
      this.coordination.executions.set(intentId, execution);
      void execution
        .finally(() => {
          try {
            if (this.coordination.executions.get(intentId) === execution)
              this.coordination.executions.delete(intentId);
          } finally {
            this.endHistoryOperation(historyObservation);
          }
        })
        .catch(() => undefined);
      return execution;
    } catch (error) {
      this.endHistoryOperation(historyObservation);
      throw error;
    }
  }

  protected serialize<T>(operation: () => Promise<T>): Promise<T> {
    const historyObservation = this.beginHistoryOperation();
    try {
      const result = this.coordination.tail.then(operation, operation);
      this.coordination.tail = result.then(
        () => {
          this.endHistoryOperation(historyObservation);
          return undefined;
        },
        () => {
          this.endHistoryOperation(historyObservation);
          return undefined;
        },
      );
      return result;
    } catch (error) {
      this.endHistoryOperation(historyObservation);
      throw error;
    }
  }
}

export interface PermissionIntentBrokerMessages {
  expired: string;
  failed: string;
  cancelled: string;
  permissionRequired: string;
}

const DEFAULT_BROKER_MESSAGES: PermissionIntentBrokerMessages = {
  expired: '权限确认已过期，请重新点击下载',
  failed: '下载任务创建失败',
  cancelled: '已取消下载',
  permissionRequired: '需要先授予所选媒体来源权限',
};

export type PermissionIntentOperation<TIntent extends PermissionIntent, TResult> = (
  intentId: string,
  action: TIntent['action'],
  intent: TIntent,
) => Promise<TResult>;

export type PermissionIntentAccessCheck<TIntent extends PermissionIntent> = (
  intent: TIntent,
) => Promise<boolean>;

/**
 * Coordinates a foreground continuation and permissions.onAdded without
 * duplicates. The operation should also use intentId as its durable idempotency
 * key so an interrupted Service Worker cannot duplicate an external side effect.
 */
export class PermissionIntentBroker<
  TIntent extends PermissionIntent = PermissionIntent,
  TResult = unknown,
> {
  private readonly messages: PermissionIntentBrokerMessages;

  constructor(
    private readonly store: PendingPermissionIntentStore<TIntent, TResult>,
    private readonly hasAccess: PermissionIntentAccessCheck<TIntent>,
    private readonly execute: PermissionIntentOperation<TIntent, TResult>,
    messages: Partial<PermissionIntentBrokerMessages> = {},
  ) {
    this.messages = { ...DEFAULT_BROKER_MESSAGES, ...messages };
  }

  commit(intentId: string): Promise<TResult> {
    return this.store.coalesceExecution(intentId, () => this.executeOnce(intentId));
  }

  async resumePending(): Promise<void> {
    const pending = await this.store.listPending();
    // Preserve every durable intent while avoiding a full-list execution fanout.
    // Concurrent brokers still share the store's execution admission/coalescing.
    for (let index = 0; index < pending.length; index += RESUME_BATCH_SIZE)
      await Promise.allSettled(
        pending
          .slice(index, index + RESUME_BATCH_SIZE)
          .map((record) => this.commit(record.intent.id)),
      );
  }

  private async executeOnce(intentId: string): Promise<TResult> {
    const record = await this.store.read(intentId);
    this.assertExecutable(record);
    if (record.state === 'completed') return record.result as TResult;
    // The access checker is not given ownership of the record used at handoff.
    if (!(await this.hasAccess(structuredClone(record.intent))))
      throw new Error(this.messages.permissionRequired);

    const { execution } = await this.store.inspectForExecution(intentId, (current) => {
      this.assertExecutable(current);
      if (!sameSessionSnapshot(current.intent, record.intent, { ignoreObjectKeyOrder: true }))
        throw new Error('权限待办已变化，请重新确认');
      try {
        return {
          execution:
            current.state === 'completed'
              ? Promise.resolve(current.result as TResult)
              : this.execute(intentId, current.intent.action, current.intent),
        };
      } catch (error) {
        // A callback typed to return Promise may still throw synchronously;
        // route it through the same failure persistence as an async rejection.
        return { execution: Promise.reject<TResult>(error) };
      }
    });

    try {
      const result = await execution;
      await this.store.complete(intentId, result, record.intent);
      return result;
    } catch (error) {
      if (error instanceof PermissionDownloadRecoveryUncertainError) throw error;
      try {
        await this.store.fail(intentId, error, record.intent);
      } catch (persistenceError) {
        throw new AggregateError(
          [error, persistenceError],
          'Permission intent execution and failure persistence failed',
          { cause: persistenceError },
        );
      }
      throw error;
    }
  }

  private assertExecutable(
    record: PendingPermissionIntent<TIntent, TResult> | undefined,
  ): asserts record is PendingPermissionIntent<TIntent, TResult> {
    if (!record) throw new Error(this.messages.expired);
    if (record.state === 'completed' && !('result' in record))
      throw new Error(this.messages.failed);
    if (record.state === 'failed') throw new Error(record.error || this.messages.failed);
    if (record.state === 'cancelled') throw new Error(this.messages.cancelled);
  }
}

/** Backward-compatible store used by the v0.5 media merge protocol. */
export class PendingMediaAccessIntentStore extends PendingPermissionIntentStore<
  MediaAccessIntent,
  MediaAccessIntentResult
> {
  constructor(storage: SessionStorageArea = budgetedSessionStorage, now: () => number = Date.now) {
    super(storage, now, {
      storagePrefix: MEDIA_ACCESS_STORAGE_PREFIX,
      ttlMs: MEDIA_ACCESS_INTENT_TTL_MS,
    });
  }

  override async stage(intent: MediaAccessIntent): Promise<PendingMediaAccessIntent> {
    return this.stageSnapshot(intent, async (snapshot) => {
      const staged = await this.stageRecord(snapshot);
      if (!staged.created) return staged.record;
      const pending = await this.listPendingRecords();
      for (const record of pending) {
        if (
          record.intent.id !== snapshot.id &&
          record.intent.action.tabId === snapshot.action.tabId
        )
          await this.cancelRecord(record.intent.id);
      }
      return staged.record;
    });
  }
}

export type MediaAccessIntentOperation = (
  intentId: string,
  action: MediaAccessIntentAction,
) => Promise<MediaAccessIntentResult>;

/** Backward-compatible broker used by the existing background integration. */
export class MediaAccessIntentBroker extends PermissionIntentBroker<
  MediaAccessIntent,
  MediaAccessIntentResult
> {
  constructor(
    store: PendingMediaAccessIntentStore,
    hasAccess: () => Promise<boolean>,
    execute: MediaAccessIntentOperation,
  ) {
    super(store, hasAccess, execute, {
      expired: '权限确认已过期，请重新点击合并下载',
      failed: '合并下载任务创建失败',
      cancelled: '已取消合并下载',
      permissionRequired: '需要先授予完整媒体访问权限',
    });
  }
}
