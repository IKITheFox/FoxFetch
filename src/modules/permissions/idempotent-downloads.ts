import { budgetedSessionStorage } from '../storage/session-budget';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import { DOWNLOADS_KEY } from '../../shared/constants';
import { isRequestRuleLease } from '../../shared/request-rule-lease';
import { siteMediaRouteKey } from '../detector/site-media';
import { permissionOriginsForUrls } from './permission-request';
import type { DownloadRecord, MediaAsset } from '../../shared/types';
import { PERMISSION_INTENT_TTL_MS, type SessionStorageArea } from './pending-intents';
import { PermissionDownloadRecoveryUncertainError } from './download-recovery-error';
import {
  beginPermissionAttemptWork,
  endPermissionAttemptWork,
  capturePermissionAttemptInput,
  settlePermissionAttemptWork,
  createPermissionAttemptDomainObserver,
  type PermissionAttemptDomainOwner,
  type PermissionAttemptDomainRead,
  type PermissionAttemptDomainHandle,
} from './download-attempt-domain-observation';

const PERMISSION_DOWNLOAD_PREFIX = 'foxfetch:permission-download-attempt:';
const PERMISSION_INTENT_PREFIX = 'foxfetch:permission-intent:';
const RETIREMENT_BATCH_SIZE = 8;
const RETIREMENT_NATIVE_LIMIT = 32;
const RETIREMENT_HISTORY_LIMIT = 1024;
const RETIREMENT_TIME_BUDGET_MS = 1000;
type RetirementStorage = SessionStorageArea &
  Partial<Pick<typeof budgetedSessionStorage, 'removePreparedIfWithDependencies'>>;

interface PermissionDownloadAssetBinding {
  id: string;
  url: string;
}

export interface PermissionDownloadAttempt {
  intentId: string;
  assets: PermissionDownloadAssetBinding[];
  state: 'started' | 'completed';
  createdAt: number;
  expiresAt: number;
  downloads?: DownloadRecord[];
}

interface AttemptCoordination extends PermissionAttemptDomainOwner {
  historyObserver?: ReturnType<typeof createPermissionAttemptDomainObserver>;
  tail: Promise<void>;
  retirementCursor?: string;
  retirement?: Promise<void>;
  executions: Map<
    string,
    { bindings: PermissionDownloadAssetBinding[]; promise: Promise<DownloadRecord[]> }
  >;
}
const coordinators = new WeakMap<SessionStorageArea, AttemptCoordination>();
function coordinatorFor(storage: SessionStorageArea): AttemptCoordination {
  let current = coordinators.get(storage);
  if (!current) {
    current = {
      tail: Promise.resolve(),
      executions: new Map(),
      historyKnown: true,
      historyGeneration: 0,
      historyActive: 0,
    };
    coordinators.set(storage, current);
  }
  return current;
}

function sameBindings(
  left: readonly PermissionDownloadAssetBinding[],
  right: readonly PermissionDownloadAssetBinding[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value.id === right[index]?.id && value.url === right[index]?.url)
  );
}
function validBindings(value: unknown): value is PermissionDownloadAssetBinding[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const ids = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    if (!Object.hasOwn(value, index)) return false;
    const item: unknown = value[index];
    if (!item || typeof item !== 'object') return false;
    const binding = item as Partial<PermissionDownloadAssetBinding>;
    if (
      typeof binding.id !== 'string' ||
      !binding.id.trim() ||
      typeof binding.url !== 'string' ||
      ids.has(binding.id)
    )
      return false;
    ids.add(binding.id);
  }
  return true;
}
function bindingsFor(assets: readonly MediaAsset[]): PermissionDownloadAssetBinding[] {
  const bindings = assets.map(({ id, url }) => ({ id, url }));
  if (!validBindings(bindings)) throw new Error('下载待办包含无效或重复的资源');
  return bindings;
}
function validAttempt(value: unknown, intentId: string): value is PermissionDownloadAttempt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const attempt = value as Partial<PermissionDownloadAttempt>;
  return (
    attempt.intentId === intentId &&
    validBindings(attempt.assets) &&
    (attempt.state === 'started' || attempt.state === 'completed') &&
    Number.isFinite(attempt.createdAt) &&
    Number.isFinite(attempt.expiresAt)
  );
}
function matchesRecord(
  value: unknown,
  binding: PermissionDownloadAssetBinding,
): value is DownloadRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Partial<DownloadRecord>;
  // The download manager deliberately omits inline image bodies from history.
  const urlMatches =
    record.url === binding.url ||
    (binding.url.startsWith('data:image/') && record.kind === 'image' && record.url === '');
  return (
    record.assetId === binding.id &&
    urlMatches &&
    typeof record.id === 'string' &&
    typeof record.filename === 'string' &&
    Number.isFinite(record.createdAt) &&
    Number.isFinite(record.updatedAt) &&
    ['queued', 'downloading', 'complete', 'interrupted'].includes(record.state ?? '') &&
    (record.chromeDownloadId === undefined ||
      (Number.isSafeInteger(record.chromeDownloadId) && record.chromeDownloadId >= 0))
  );
}
function uniqueOutcomes(records: Iterable<DownloadRecord>): boolean {
  const ids = new Set<string>();
  const nativeIds = new Set<number>();
  for (const row of records) {
    if (!row?.id?.trim() || ids.has(row.id) || row.state === 'queued') return false;
    ids.add(row.id);
    const id = row.chromeDownloadId;
    if (id === undefined) {
      if (row.state !== 'interrupted') return false;
    } else {
      if (Object.is(id, -0) || nativeIds.has(id)) return false;
      nativeIds.add(id);
    }
  }
  return true;
}
function assertDownloads(
  downloads: unknown,
  bindings: readonly PermissionDownloadAssetBinding[],
): asserts downloads is DownloadRecord[] {
  if (
    !Array.isArray(downloads) ||
    downloads.length !== bindings.length ||
    !downloads.every((record, index) => matchesRecord(record, bindings[index]!)) ||
    !uniqueOutcomes(downloads)
  )
    throw new Error('下载待办结果与所选资源不一致');
}

function knownObject(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        keys.includes(key) &&
        'value' in Object.getOwnPropertyDescriptor(value, key)!,
    )
  );
}

function retirementRecord(
  value: unknown,
  binding: PermissionDownloadAssetBinding,
  createdAt: number,
): value is DownloadRecord {
  if (
    !knownObject(value, [
      'id',
      'assetId',
      'filename',
      'url',
      'kind',
      'state',
      'chromeDownloadId',
      'requestRuleId',
      'error',
      'createdAt',
      'updatedAt',
      'owner',
    ]) ||
    !matchesRecord(value, binding) ||
    !value.id ||
    !['image', 'video', 'audio', 'playlist'].includes(value.kind) ||
    !Number.isSafeInteger(value.chromeDownloadId) ||
    value.chromeDownloadId! < 0 ||
    value.createdAt < createdAt ||
    value.updatedAt < value.createdAt ||
    (value.error !== undefined && typeof value.error !== 'string')
  )
    return false;
  const reference = value.requestRuleId;
  if (
    reference !== undefined &&
    (!knownObject(reference, ['version', 'id', 'scope', 'ownerId', 'generation']) ||
      !isRequestRuleLease(reference) ||
      reference.scope !== 'download' ||
      reference.ownerId !== value.id)
  )
    return false;
  const owner = value.owner;
  return (
    owner === undefined ||
    (knownObject(owner, ['tabId', 'pageIdentity', 'mediaEpoch', 'documentId']) &&
      Number.isSafeInteger(owner.tabId) &&
      (owner.tabId as number) >= 0 &&
      typeof owner.pageIdentity === 'string' &&
      owner.pageIdentity.trim().length > 0 &&
      Number.isSafeInteger(owner.mediaEpoch) &&
      (owner.mediaEpoch as number) >= 0 &&
      (owner.documentId === undefined ||
        (typeof owner.documentId === 'string' &&
          owner.documentId.trim().length > 0 &&
          owner.documentId.length <= 512)))
  );
}

/** Expiry/launch completion alone are never evidence that Chrome has settled. */
function retirementCandidate(
  value: unknown,
  intentId: string,
  now: number,
): value is PermissionDownloadAttempt & { downloads: DownloadRecord[] } {
  if (
    !Number.isFinite(now) ||
    !knownObject(value, ['intentId', 'assets', 'state', 'createdAt', 'expiresAt', 'downloads']) ||
    !validAttempt(value, intentId) ||
    value.state !== 'completed' ||
    value.createdAt < 0 ||
    value.expiresAt !== value.createdAt + PERMISSION_INTENT_TTL_MS ||
    value.expiresAt > now ||
    value.assets.length === 0 ||
    value.assets.length > RETIREMENT_NATIVE_LIMIT ||
    !Array.isArray(value.downloads) ||
    value.downloads.length !== value.assets.length ||
    !sameSessionSnapshot(value, value, { allowUndefined: true })
  )
    return false;
  return value.assets.every((binding, index) => {
    const record: unknown = value.downloads![index];
    return (
      knownObject(binding, ['id', 'url']) &&
      Boolean(binding.url) &&
      retirementRecord(record, binding, value.createdAt)
    );
  });
}

function releasedRuleHistory(
  candidate: PermissionDownloadAttempt & { downloads: DownloadRecord[] },
  value: unknown,
): boolean {
  if (
    !Array.isArray(value) ||
    value.length > RETIREMENT_HISTORY_LIMIT ||
    Object.keys(value).length !== value.length ||
    !Object.keys(value).every((key, index) => key === String(index))
  )
    return false;
  return candidate.downloads.every((snapshot, index) => {
    if (snapshot.requestRuleId === undefined) return true;
    const matches: unknown[] = value.filter(
      (record: unknown) =>
        record != null &&
        typeof record === 'object' &&
        (record as Partial<DownloadRecord>).id === snapshot.id,
    );
    const record = matches.length === 1 ? matches[0] : undefined;
    return (
      retirementRecord(record, candidate.assets[index]!, candidate.createdAt) &&
      sameSessionSnapshot(record, record, { allowUndefined: true }) &&
      (record.state === 'complete' || record.state === 'interrupted') &&
      record.requestRuleId === undefined &&
      record.id === snapshot.id &&
      record.assetId === snapshot.assetId &&
      record.url === snapshot.url &&
      record.kind === snapshot.kind &&
      record.chromeDownloadId === snapshot.chromeDownloadId &&
      record.createdAt === snapshot.createdAt &&
      record.updatedAt >= snapshot.updatedAt &&
      sameSessionSnapshot(record.owner, snapshot.owner, {
        ignoreObjectKeyOrder: true,
        allowUndefined: true,
      })
    );
  });
}

function knownStrings(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= RETIREMENT_NATIVE_LIMIT &&
    Object.keys(value).length === value.length &&
    Object.keys(value).every((key, index) => key === String(index)) &&
    value.every((item: unknown) => typeof item === 'string' && item.length > 0) &&
    new Set(value).size === value.length
  );
}

function knownFingerprint(value: unknown, routeKey: string, epoch: number): boolean {
  return (
    knownObject(value, [
      'routeKey',
      'mediaEpoch',
      'elementId',
      'lifecycleGeneration',
      'frameId',
      'kind',
      'title',
      'sourceUrl',
      'duration',
      'width',
      'height',
    ]) &&
    value.routeKey === routeKey &&
    value.mediaEpoch === epoch &&
    typeof value.elementId === 'string' &&
    value.elementId.length > 0 &&
    Number.isSafeInteger(value.lifecycleGeneration) &&
    (value.lifecycleGeneration as number) >= 0 &&
    Number.isSafeInteger(value.frameId) &&
    (value.frameId as number) >= 0 &&
    (value.kind === 'video' || value.kind === 'audio') &&
    typeof value.title === 'string' &&
    (value.sourceUrl === undefined ||
      (typeof value.sourceUrl === 'string' && value.sourceUrl.length > 0)) &&
    ['duration', 'width', 'height'].every(
      (key) =>
        value[key] === undefined ||
        (typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0),
    )
  );
}

/** Only current download-assets companions can authorize retirement. Other
 * action/legacy/future envelopes remain recovery data, even if terminal. */
function companionAllowsRetirement(
  value: unknown,
  intentId: string,
  candidate: PermissionDownloadAttempt & { downloads: DownloadRecord[] },
): boolean {
  if (value === undefined) return true;
  if (!knownObject(value, ['intent', 'state', 'expiresAt', 'updatedAt', 'result', 'error']))
    return false;
  const intent = value.intent;
  if (!(
    knownObject(intent, ['id', 'action', 'createdAt', 'permissions', 'sourceDocumentId']) &&
    intent.id === intentId &&
    Number.isFinite(intent.createdAt) &&
    (intent.createdAt as number) >= 0 &&
    Number.isFinite(value.expiresAt) &&
    Number.isFinite(value.updatedAt) &&
    (value.expiresAt as number) >= (intent.createdAt as number) &&
    (value.updatedAt as number) >= (intent.createdAt as number) &&
    typeof value.state === 'string' &&
    ['completed', 'failed', 'cancelled'].includes(value.state) &&
    (value.error === undefined || typeof value.error === 'string') &&
    sameSessionSnapshot(value, value, { allowUndefined: true })
  ))
    return false;
  const documentId = intent.sourceDocumentId;
  if (Object.hasOwn(intent, 'sourceDocumentId') &&
      (typeof documentId !== 'string' || !documentId.trim() ||
        documentId.length > 512 || documentId.trim() !== documentId)) return false;
  const action = intent.action,
    bundle = intent.permissions;
  if (
    !knownObject(action, [
      'kind',
      'tabId',
      'assetIds',
      'expectedPageUrl',
      'expectedMediaEpoch',
      'expectedMedia',
    ]) ||
    action.kind !== 'download-assets' ||
    !knownStrings(action.assetIds) ||
    action.assetIds.length !== candidate.assets.length ||
    !action.assetIds.every((id, index) => id === candidate.assets[index]!.id) ||
    !Number.isSafeInteger(action.tabId) ||
    (action.tabId as number) < 0 ||
    !Number.isSafeInteger(action.expectedMediaEpoch) ||
    (action.expectedMediaEpoch as number) < 0 ||
    typeof action.expectedPageUrl !== 'string' ||
    !action.expectedPageUrl ||
    !knownObject(bundle, ['origins', 'permissions']) ||
    !knownStrings(bundle.origins) ||
    (bundle.permissions !== undefined &&
      (!Array.isArray(bundle.permissions) || bundle.permissions.length !== 0))
  )
    return false;
  try {
    const page = new URL(action.expectedPageUrl);
    if ((page.protocol !== 'http:' && page.protocol !== 'https:') || page.username || page.password)
      return false;
    const route = siteMediaRouteKey(action.expectedPageUrl);
    if (
      !candidate.downloads.every(
        (record) =>
          record.owner !== undefined &&
          (documentId === undefined || record.owner.documentId === documentId) &&
          record.owner.tabId === action.tabId &&
          record.owner.pageIdentity === route &&
          record.owner.mediaEpoch === action.expectedMediaEpoch,
      )
    )
      return false;
    if (
      action.expectedMedia !== undefined &&
      !knownFingerprint(action.expectedMedia, route, action.expectedMediaEpoch as number)
    )
      return false;
    const required = permissionOriginsForUrls(
      candidate.assets.map(({ url }) => url).filter((url) => /^https?:\/\//iu.test(url)),
    );
    if (!sameSessionSnapshot([...bundle.origins].sort(), required)) return false;
  } catch {
    return false;
  }
  if (value.state !== 'completed') return value.result === undefined;
  const result = value.result;
  return (
    knownObject(result, ['kind', 'downloads']) &&
    result.kind === 'download-assets' &&
    sameSessionSnapshot(result.downloads, candidate.downloads, {
      ignoreObjectKeyOrder: true,
      allowUndefined: true,
    })
  );
}

export class PermissionDownloadAttemptStore {
  private readonly coordination: AttemptCoordination;
  constructor(
    private readonly storage: SessionStorageArea = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
  ) {
    this.coordination = coordinatorFor(storage);
  }

  observeHistoryDomain(
    read: PermissionAttemptDomainRead,
    live?: () => boolean,
  ): Promise<PermissionAttemptDomainHandle | undefined> {
    try {
      this.coordination.historyObserver ??= createPermissionAttemptDomainObserver({
        owner: this.coordination,
        area: this.storage,
        prefix: PERMISSION_DOWNLOAD_PREFIX,
        ttlMs: PERMISSION_INTENT_TTL_MS,
        now: this.now,
      });
      return this.coordination.historyObserver.observe(read, live);
    } catch {
      return Promise.resolve(undefined);
    }
  }
  isHistoryDomainCurrent(handle: PermissionAttemptDomainHandle): boolean {
    return this.coordination.historyObserver?.current(handle) ?? false;
  }
  sameHistoryDomain(a: PermissionAttemptDomainHandle, b: PermissionAttemptDomainHandle): boolean {
    return this.coordination.historyObserver?.same(a, b) ?? false;
  }
  releaseHistoryDomain(handle: PermissionAttemptDomainHandle): void {
    this.coordination.historyObserver?.release(handle);
  }
  /** Module-owned synchronous input capture; not a permission/side-effect grant. */
  captureHistoryInput<T>(operation: () => T): T {
    return capturePermissionAttemptInput(this.coordination, operation);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const ticket = beginPermissionAttemptWork(this.coordination);
    let result: Promise<T>;
    try {
      result = this.coordination.tail.then(operation, operation);
    } catch (error) {
      endPermissionAttemptWork(this.coordination, ticket);
      throw error;
    }
    this.coordination.tail = result.then(
      () => {
        endPermissionAttemptWork(this.coordination, ticket);
      },
      () => {
        endPermissionAttemptWork(this.coordination, ticket);
      },
    );
    return result;
  }

  /** Realm-local deduplication only; native recovery still needs persisted history. */
  runOnce(
    intentId: string,
    assets: readonly MediaAsset[],
    operation: () => Promise<DownloadRecord[]>,
  ): Promise<DownloadRecord[]> {
    const ticket = beginPermissionAttemptWork(this.coordination);
    try {
      const bindings = bindingsFor(assets);
      const existing = this.coordination.executions.get(intentId);
      if (existing) {
        if (!sameBindings(existing.bindings, bindings))
          return settlePermissionAttemptWork(
            this.coordination,
            ticket,
            Promise.reject(new Error('下载待办与已启动的资源不一致')),
          );
        return settlePermissionAttemptWork(
          this.coordination,
          ticket,
          existing.promise.then((records) => structuredClone(records)),
        );
      }
      const promise = Promise.resolve().then(operation);
      this.coordination.executions.set(intentId, { bindings, promise });
      void promise
        .finally(() => {
          if (this.coordination.executions.get(intentId)?.promise === promise)
            this.coordination.executions.delete(intentId);
        })
        .catch(() => undefined);
      return settlePermissionAttemptWork(
        this.coordination,
        ticket,
        promise.then((records) => structuredClone(records)),
      );
    } catch (error) {
      endPermissionAttemptWork(this.coordination, ticket);
      throw error;
    }
  }

  private key(intentId: string): string {
    return `${PERMISSION_DOWNLOAD_PREFIX}${intentId}`;
  }

  /** Await only the currently owned maintenance pass; foreground work never
   * waits for optional verification. No native operation is cancelled here. */
  waitForRetirement(): Promise<void> {
    return this.coordination.retirement ?? Promise.resolve();
  }

  private requestRetirement(intentId: string): void {
    if (this.coordination.retirement) return;
    const ticket = beginPermissionAttemptWork(this.coordination);
    const maintenance = Promise.resolve()
      .then(async () => {
        const deadline = performance.now() + RETIREMENT_TIME_BUDGET_MS;
        if (Number.isFinite(deadline)) await this.retireExpired(intentId, deadline);
      })
      .catch(() => undefined);
    this.coordination.retirement = maintenance;
    // Keep the one owner until every invoked native read/remove and its actual
    // lease cleanup settles. A hung query cannot spawn another maintenance copy.
    void maintenance.then(() => {
      try {
        if (this.coordination.retirement === maintenance) delete this.coordination.retirement;
      } finally {
        endPermissionAttemptWork(this.coordination, ticket);
      }
    });
  }

  private async retireExpired(excludedIntentId: string, deadline: number): Promise<void> {
    const live = () => performance.now() < deadline;
    const storage = this.storage as RetirementStorage;
    if (!live() || !storage.getKeys || !storage.removePreparedIfWithDependencies) return;
    // Native-only enumeration stays inside the audited production adapter.
    // Injected areas retain their own selective enumeration contract.
    const names =
      storage === budgetedSessionStorage
        ? await budgetedSessionStorage.getNativeKeys()
        : await storage.getKeys();
    if (!live() || names === undefined) return;
    const keys = names
      .filter(
        (key) =>
          key.startsWith(PERMISSION_DOWNLOAD_PREFIX) &&
          key !== this.key(excludedIntentId) &&
          key.length > PERMISSION_DOWNLOAD_PREFIX.length &&
          key.length <= 512,
      )
      .sort();
    if (!live() || !keys.length) return;
    const cursor = this.coordination.retirementCursor;
    const start = cursor === undefined ? 0 : keys.findIndex((key) => key > cursor);
    const offset = start < 0 ? 0 : start;
    const selected = Array.from(
      { length: Math.min(RETIREMENT_BATCH_SIZE, keys.length) },
      (_, index) => keys[(offset + index) % keys.length]!,
    );
    const lastSelectedKey = selected.at(-1);
    if (lastSelectedKey !== undefined) this.coordination.retirementCursor = lastSelectedKey;
    let nativeChecks = 0;
    for (const key of selected) {
      if (!live()) return;
      const intentId = key.slice(PERMISSION_DOWNLOAD_PREFIX.length);
      if (this.coordination.executions.has(intentId)) continue;
      const candidate: unknown = (await storage.get(key))[key];
      if (!live()) return;
      const now = this.now();
      if (!Number.isFinite(now) || !retirementCandidate(candidate, intentId, now)) continue;
      const companionKey = `${PERMISSION_INTENT_PREFIX}${intentId}`;
      const companion: unknown = (await storage.get(companionKey))[companionKey];
      if (!live()) return;
      if (!companionAllowsRetirement(companion, intentId, candidate)) continue;
      if (nativeChecks + candidate.downloads.length > RETIREMENT_NATIVE_LIMIT) continue;
      const needsRuleProof = candidate.downloads.some(
        (record) => record.requestRuleId !== undefined,
      );
      const ruleHistoryAllows = async () =>
        releasedRuleHistory(
          candidate,
          (await chrome.storage.local.get(DOWNLOADS_KEY))[DOWNLOADS_KEY],
        );
      // Direct history drops a matching V2 reference only after the actual
      // native/registry release succeeds. Missing history cannot prove release.
      if (needsRuleProof && !(await ruleHistoryAllows())) continue;
      if (!live()) return;
      let settled = true;
      for (const [index, record] of candidate.downloads.entries()) {
        nativeChecks++;
        const matches = await chrome.downloads.search({ id: record.chromeDownloadId });
        if (!live()) return;
        const item = matches.length === 1 ? matches[0] : undefined;
        if (
          !item ||
          item.id !== record.chromeDownloadId ||
          item.url !== candidate.assets[index]!.url ||
          (item.state !== 'complete' && item.state !== 'interrupted')
        ) {
          settled = false;
          break;
        }
      }
      if (!settled || this.coordination.executions.has(intentId)) continue;
      // A saved result can lag native completion. Revalidate the exact terminal
      // history identity after native awaits, without writing any history/rule.
      if (needsRuleProof && !(await ruleHistoryAllows())) continue;
      if (!live()) return;
      // Both records are freshly read after global/mutation admission. A public
      // same-ID companion restage during either wait must keep recovery data.
      await storage.removePreparedIfWithDependencies(
        { writeClass: 'critical', maxBytes: 4096 },
        () => {
          if (!live()) throw new Error('Permission download retirement deadline expired');
          return { key, dependencies: [companionKey] };
        },
        (current) =>
          live() &&
          !this.coordination.executions.has(intentId) &&
          retirementCandidate(current[key], intentId, this.now()) &&
          companionAllowsRetirement(current[companionKey], intentId, candidate) &&
          sameSessionSnapshot(companion, current[companionKey], {
            ignoreObjectKeyOrder: true,
            allowUndefined: true,
          }) &&
          sameSessionSnapshot(candidate, current[key], {
            ignoreObjectKeyOrder: true,
            allowUndefined: true,
          }),
      );
    }
  }

  async read(intentId: string): Promise<PermissionDownloadAttempt | undefined> {
    return this.serialize(() => this.readRecord(intentId));
  }

  /** Preserve the original attempt deadline across history and native waits. */
  assertDispatchTime(attempt: PermissionDownloadAttempt): void {
    const now = this.now();
    if (!Number.isSafeInteger(now) || now < attempt.createdAt || now >= attempt.expiresAt)
      throw new PermissionDownloadRecoveryUncertainError();
  }

  private async readRecord(
    intentId: string,
    strict = false,
  ): Promise<PermissionDownloadAttempt | undefined> {
    const key = this.key(intentId);
    const value: unknown = (await this.storage.get(key))[key];
    if (!validAttempt(value, intentId)) {
      if (strict && value !== undefined) throw new Error('下载待办记录无效，请重新发起操作');
      return undefined;
    }
    const now = this.now();
    if (!Number.isSafeInteger(now) || !Number.isSafeInteger(value.createdAt) ||
        value.createdAt < 0 || value.createdAt > now ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= value.createdAt ||
        value.expiresAt - value.createdAt > PERMISSION_INTENT_TTL_MS) {
      if (strict) throw new Error('下载待办时间无效');
      return undefined;
    }
    if (value.expiresAt <= now) {
      // Expiry ends replay eligibility, but it is not evidence that Chrome
      // has stopped writing. Only verified maintenance may retire this row.
      if (value.state === 'completed') {
        if (strict) throw new PermissionDownloadRecoveryUncertainError();
        return undefined;
      }
      await this.storage.remove(key);
      return undefined;
    }
    return value;
  }

  async stage(intentId: string, assets: readonly MediaAsset[]): Promise<PermissionDownloadAttempt> {
    return (await this.stageWithStatus(intentId, assets)).attempt;
  }

  async stageWithStatus(
    intentId: string,
    assets: readonly MediaAsset[],
  ): Promise<{
    attempt: PermissionDownloadAttempt;
    existed: boolean;
  }> {
    const bindings = capturePermissionAttemptInput(this.coordination, () => bindingsFor(assets));
    return this.serialize(async () => {
      const existing = await this.readRecord(intentId, true);
      if (existing) {
        if (!sameBindings(existing.assets, bindings)) {
          throw new Error('下载待办与已启动的资源不一致');
        }
        return { attempt: existing, existed: true };
      }
      const createdAt = this.now();
      if (!Number.isSafeInteger(createdAt) || createdAt < 0 ||
          !Number.isSafeInteger(createdAt + PERMISSION_INTENT_TTL_MS))
        throw new Error('下载待办时间无效');
      const attempt: PermissionDownloadAttempt = {
        intentId,
        assets: bindings,
        state: 'started',
        createdAt,
        expiresAt: createdAt + PERMISSION_INTENT_TTL_MS,
      };
      try {
        await this.storage.set({ [this.key(intentId)]: attempt });
      } finally {
        // Even a full area needs a maintenance opportunity. Preserve the fresh
        // write failure; retirement never retries or launches that download.
        this.requestRetirement(intentId);
      }
      this.assertDispatchTime(attempt);
      return { attempt, existed: false };
    });
  }

  async complete(
    intentId: string,
    downloads: DownloadRecord[],
    expected?: PermissionDownloadAttempt,
  ): Promise<void> {
    const snapshot = capturePermissionAttemptInput(this.coordination, () =>
        structuredClone(downloads),
      ),
      binding =
        expected &&
        capturePermissionAttemptInput(this.coordination, () => structuredClone(expected));
    return this.serialize(async () => {
      const current = await this.readRecord(intentId, true);
      if (!current) return;
      if (
        binding &&
        (binding.createdAt !== current.createdAt ||
          binding.expiresAt !== current.expiresAt ||
          !sameBindings(binding.assets, current.assets))
      )
        throw new Error('下载待办已变化，拒绝写入旧结果');
      assertDownloads(snapshot, current.assets);
      await this.storage.set({
        [this.key(intentId)]: {
          ...current,
          state: 'completed',
          downloads: snapshot,
        } satisfies PermissionDownloadAttempt,
      });
    });
  }
}

export interface PermissionIntentDownloadDependencies {
  store: PermissionDownloadAttemptStore;
  bindDispatchTime?(check: () => void): void;
  history(): Promise<DownloadRecord[]>;
  /** Resolve false only when the exact browser item is absent. An unverified
   * item or failed lookup must reject, keeping its original intent resumable. */
  verifyNativeDownload(record: DownloadRecord): Promise<boolean>;
  execute(assets: MediaAsset[]): Promise<DownloadRecord[]>;
}

/**
 * Gives permission continuations a durable attempt key. On MV3 worker recovery,
 * only history entries backed by a verifiable native Chrome download are
 * reused; a queued entry without a native id is safely started again.
 */
export async function runIdempotentPermissionDownloads(
  intentId: string,
  assets: readonly MediaAsset[],
  dependencies: PermissionIntentDownloadDependencies,
): Promise<DownloadRecord[]> {
  const selected = dependencies.store.captureHistoryInput(() =>
    structuredClone(assets),
  ) as MediaAsset[];
  return dependencies.store.runOnce(intentId, selected, () =>
    executeAttempt(intentId, selected, dependencies),
  );
}

async function executeAttempt(
  intentId: string,
  assets: readonly MediaAsset[],
  dependencies: PermissionIntentDownloadDependencies,
): Promise<DownloadRecord[]> {
  // Derive recovery status from the same ordered read that stages the attempt.
  // A separate pre-read costs IPC and can disagree with an intervening stage.
  const { attempt, existed } = await dependencies.store.stageWithStatus(intentId, assets);
  if (attempt.state === 'completed') {
    assertDownloads(attempt.downloads, attempt.assets);
    return attempt.downloads;
  }

  const recoveredByAssetId = new Map<string, DownloadRecord>();
  let uncertainAssetIds: Set<string> | undefined;
  if (existed) {
    const expected = new Map(attempt.assets.map((asset) => [asset.id, asset] as const));
    const history = structuredClone(await dependencies.history())
      .filter((record) => {
        if (!record || typeof record !== 'object') return false;
        const binding = expected.get(record.assetId);
        return (
          binding !== undefined &&
          matchesRecord(record, binding) &&
          record.createdAt >= attempt.createdAt
        );
      })
      .sort((left, right) => left.createdAt - right.createdAt);
    for (const record of history) {
      if (
        recoveredByAssetId.has(record.assetId) ||
        !Number.isSafeInteger(record.chromeDownloadId) ||
        record.chromeDownloadId! < 0
      )
        continue;
      try {
        const verified = await dependencies.verifyNativeDownload(structuredClone(record));
        if (verified === true) recoveredByAssetId.set(record.assetId, record);
        else if (verified !== false) (uncertainAssetIds ??= new Set()).add(record.assetId);
      } catch {
        (uncertainAssetIds ??= new Set()).add(record.assetId);
      }
    }
  }

  if (!uniqueOutcomes(recoveredByAssetId.values()))
    throw new PermissionDownloadRecoveryUncertainError();
  const missing = assets.filter((asset) => !recoveredByAssetId.has(asset.id));
  if (uncertainAssetIds && missing.some((asset) => uncertainAssetIds.has(asset.id)))
    throw new PermissionDownloadRecoveryUncertainError();
  if (missing.length) {
    dependencies.store.assertDispatchTime(attempt);
    dependencies.bindDispatchTime?.(() => dependencies.store.assertDispatchTime(attempt));
  }
  const started =
    missing.length > 0 ? structuredClone(await dependencies.execute(structuredClone(missing))) : [];
  // Allow callback result order to differ; require exactly one matching record per missing source.
  const byId = new Map(started.map((record) => [record.assetId, record]));
  const ordered = missing.map((asset) => byId.get(asset.id));
  if (byId.size !== started.length || started.length !== missing.length)
    throw new Error('下载待办未能为全部资源创建记录，请重新点击下载');
  assertDownloads(ordered, missing.length ? bindingsFor(missing) : []);
  for (const record of ordered) recoveredByAssetId.set(record.assetId, record);
  const downloads = assets.flatMap((asset) => {
    const record = recoveredByAssetId.get(asset.id);
    return record ? [record] : [];
  });
  if (downloads.length !== assets.length) {
    throw new Error('下载待办未能为全部资源创建记录，请重新点击下载');
  }
  if (!uniqueOutcomes(downloads)) throw new PermissionDownloadRecoveryUncertainError();
  await dependencies.store.complete(intentId, downloads, attempt);
  return downloads;
}
