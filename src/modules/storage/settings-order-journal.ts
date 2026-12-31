import type { IDBPDatabase } from 'idb';
import type { AppSettings } from '../../shared/types';
import { createCustomDownloadDirectoryMetadata } from '../downloads/download-target';
import {
  createSettingsDomainActivity,
  settingsObservationData,
  type SettingsHistoryRead,
} from './settings-domain-observation';
import { SettingsOrderConnection, type SettingsOrderDatabase } from './settings-order-connection';

export { SETTINGS_ORDER_JOURNAL_DB_NAME } from './settings-order-connection';

import {
  choice,
  fail,
  fields,
  object,
  positive,
  settingsOrderReceipt,
  settingsOrderSettings,
  settingsOrderStamp,
  uuid,
  type SettingsOrderReceipt,
  type SettingsOrderStamp,
} from './settings-order-receipt';

export {
  SettingsOrderJournalError,
  canonicalSettingsOrderSettings,
  settingsOrderReceipt,
  settingsOrderSettings,
  settingsOrderStamp,
  type SettingsOrderJournalErrorCode,
  type SettingsOrderReceipt,
  type SettingsOrderStamp,
} from './settings-order-receipt';

export type SettingsOrderKind = 'settings-save' | 'video-policy';
export type SettingsOrderPhase =
  'prepared' | 'writing' | 'storage-committed' | 'committed' | 'failed' | 'uncertain';

export interface SettingsOrderWitness {
  area: 'sync' | 'local';
  key:
    | 'foxfetch:settings'
    | 'foxfetch:video-save-policy'
    | 'foxfetch:merge-path-policy:youtube'
    | 'foxfetch:merge-path-policy:bilibili';
  operation: 'write' | 'inherit';
  fingerprint: string;
  expected: SettingsOrderStamp | { version: 1; fingerprint: string };
}

export interface SettingsOrderWritePlan {
  before: AppSettings;
  target: AppSettings;
  witnesses: SettingsOrderWitness[];
}

export interface SettingsOrderPlan {
  patch?: Partial<AppSettings>;
  base?: AppSettings;
  policy?: { platform: 'youtube' | 'bilibili'; mode: 'automatic' | 'ask' };
  write?: SettingsOrderWritePlan;
  candidate?: SettingsOrderCandidate;
}

/** A confirmed candidate snapshot, never permission to replay a native write. */
export interface SettingsOrderCandidate {
  fingerprint: string;
  legacyPolicy?: {
    mode: 'custom';
    directory: { handleId: string; name: string; selectedAt: number };
  };
}

export interface SettingsOrderRecord extends SettingsOrderStamp {
  kind: SettingsOrderKind;
  plan: SettingsOrderPlan;
  phase: SettingsOrderPhase;
  createdAt: number;
  updatedAt: number;
  receipt?: SettingsOrderReceipt;
  reason?: string;
}

export interface SettingsOrderState {
  schemaVersion: 2;
  authorityId: string;
  nextRevision: number;
  latestCommitted: SettingsOrderReceipt;
  latestDesired: SettingsOrderReceipt | null;
  latestWitnesses: SettingsOrderWitness[];
  writingRequestId: string | null;
  activeCount: number;
  recentCount: number;
}

export interface SettingsOrderJournalLimits {
  maxActive: number;
  maxRecent: number;
  maxRecordBytes: number;
  maxTotalBytes: number;
}
export const SETTINGS_ORDER_JOURNAL_LIMITS: Readonly<SettingsOrderJournalLimits> = Object.freeze({
  maxActive: 32,
  maxRecent: 128,
  maxRecordBytes: 8 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
});

type Authority = Omit<SettingsOrderState, 'activeCount' | 'recentCount'>;
interface Snapshot {
  authority?: Authority;
  records: SettingsOrderRecord[];
}
/** Internal Worker-only raw evidence. Never send through extension messages. */
export interface SettingsJournalObservationSnapshot {
  state: SettingsOrderState;
  records: SettingsOrderRecord[];
  raw: { authority: unknown; requests: Array<{ key: unknown; value: unknown }> };
}
const encoder = new TextEncoder();
const active = (record: SettingsOrderRecord) =>
  record.phase !== 'committed' && record.phase !== 'failed';

function timestamp(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT');
  return value;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function fingerprint(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f\d]{64}$/iu.test(value)) fail('INVALID_INPUT');
  return value;
}

export function settingsOrderCandidate(value: unknown): SettingsOrderCandidate {
  const item = fields(value, ['fingerprint'], ['legacyPolicy']);
  const result: SettingsOrderCandidate = { fingerprint: fingerprint(item.fingerprint) };
  if (item.legacyPolicy !== undefined) {
    const policy = fields(item.legacyPolicy, ['mode', 'directory']);
    if (policy.mode !== 'custom') fail('INVALID_INPUT');
    const directory = fields(policy.directory, ['handleId', 'name', 'selectedAt']);
    if (
      typeof directory.handleId !== 'string' ||
      typeof directory.name !== 'string' ||
      typeof directory.selectedAt !== 'number' ||
      !Number.isFinite(directory.selectedAt) ||
      directory.selectedAt < 0
    )
      fail('INVALID_INPUT');
    if (directory.handleId.length > 128 || directory.name.length > 1024) fail('CAPACITY');
    try {
      result.legacyPolicy = {
        mode: 'custom',
        directory: createCustomDownloadDirectoryMetadata(
          directory.handleId,
          directory.name,
          directory.selectedAt,
        ),
      };
    } catch {
      fail('INVALID_INPUT');
    }
  }
  return result;
}

function witnesses(value: unknown): SettingsOrderWitness[] {
  if (!Array.isArray(value)) fail('INVALID_INPUT');
  const length = value.length;
  if (length > 4 || Reflect.ownKeys(value).length !== length + 1) fail('INVALID_INPUT');
  const entries: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const field = Object.getOwnPropertyDescriptor(value, String(i));
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) fail('INVALID_INPUT');
    entries.push(field.value);
  }
  const keys = new Set<string>();
  return entries.map((raw) => {
    const item = fields(raw, ['area', 'key', 'operation', 'fingerprint', 'expected']);
    const key = choice(item.key, [
      'foxfetch:settings',
      'foxfetch:video-save-policy',
      'foxfetch:merge-path-policy:youtube',
      'foxfetch:merge-path-policy:bilibili',
    ]);
    const area = choice(item.area, ['sync', 'local']);
    if ((key === 'foxfetch:settings') !== (area === 'sync') || keys.has(key)) fail('INVALID_INPUT');
    keys.add(key);
    const expected = object(item.expected);
    const parsed =
      expected.version === 2
        ? settingsOrderStamp(expected)
        : (() => {
            fields(expected, ['version', 'fingerprint']);
            if (expected.version !== 1) fail('INVALID_INPUT');
            return { version: 1 as const, fingerprint: fingerprint(expected.fingerprint) };
          })();
    const result: SettingsOrderWitness = {
      area,
      key,
      operation: choice(item.operation, ['write', 'inherit']),
      fingerprint: fingerprint(item.fingerprint),
      expected: parsed,
    };
    if (
      parsed.version === 1 &&
      (result.operation !== 'inherit' || parsed.fingerprint !== result.fingerprint)
    )
      fail('INVALID_INPUT');
    return result;
  });
}

function writePlan(value: unknown): SettingsOrderWritePlan {
  const item = fields(value, ['before', 'target', 'witnesses']);
  return {
    before: settingsOrderSettings(item.before, false),
    target: settingsOrderSettings(item.target, false),
    witnesses: witnesses(item.witnesses),
  };
}

function plan(value: unknown, kind: SettingsOrderKind): SettingsOrderPlan {
  const item = fields(
    value,
    kind === 'settings-save' ? ['patch'] : ['policy'],
    kind === 'settings-save' ? ['base', 'write', 'candidate'] : ['write', 'candidate'],
  );
  const result: SettingsOrderPlan = {};
  if (kind === 'settings-save') {
    result.patch = settingsOrderSettings(item.patch, true);
    if (item.base !== undefined) result.base = settingsOrderSettings(item.base, false);
  } else {
    const policy = fields(item.policy, ['platform', 'mode']);
    result.policy = {
      platform: choice(policy.platform, ['youtube', 'bilibili']),
      mode: choice(policy.mode, ['automatic', 'ask']),
    };
  }
  if (item.write !== undefined) result.write = writePlan(item.write);
  if (item.candidate !== undefined) result.candidate = settingsOrderCandidate(item.candidate);
  return result;
}

function reason(value: unknown): string {
  // Persist a bounded code, never an Error.message that may contain a URL or credential.
  if (typeof value !== 'string' || !/^[a-z][a-z\d-]{0,63}$/u.test(value)) fail('INVALID_INPUT');
  return value;
}

function assertWriteWitnesses(record: SettingsOrderRecord): void {
  for (const witness of record.plan.write?.witnesses ?? []) {
    const expected = witness.expected;
    if (witness.operation === 'write') {
      if (
        expected.version !== 2 ||
        expected.authorityId !== record.authorityId ||
        expected.requestId !== record.requestId ||
        expected.revision !== record.revision
      )
        fail('INVALID_INPUT');
    } else if (
      expected.version === 2 &&
      (expected.authorityId !== record.authorityId || expected.revision >= record.revision)
    )
      fail('INVALID_INPUT');
  }
}

function record(value: unknown, key: unknown): SettingsOrderRecord {
  try {
    const item = fields(
      value,
      [
        'version',
        'authorityId',
        'requestId',
        'revision',
        'kind',
        'plan',
        'phase',
        'createdAt',
        'updatedAt',
      ],
      ['receipt', 'reason'],
    );
    const stamp = settingsOrderStamp({
      version: item.version,
      authorityId: item.authorityId,
      requestId: item.requestId,
      revision: item.revision,
    });
    if (stamp.requestId !== key) fail('INVALID_INPUT');
    const kind = choice(item.kind, ['settings-save', 'video-policy']);
    const phase = choice(item.phase, [
      'prepared',
      'writing',
      'storage-committed',
      'committed',
      'failed',
      'uncertain',
    ]);
    const result: SettingsOrderRecord = {
      ...stamp,
      kind,
      phase,
      plan: plan(item.plan, kind),
      createdAt: timestamp(item.createdAt),
      updatedAt: timestamp(item.updatedAt),
    };
    if (result.updatedAt < result.createdAt) fail('INVALID_INPUT');
    if (item.reason !== undefined) result.reason = reason(item.reason);
    if ((phase === 'failed' || phase === 'uncertain') !== (result.reason !== undefined))
      fail('INVALID_INPUT');
    if (phase !== 'prepared' && phase !== 'failed' && !result.plan.write) fail('INVALID_INPUT');
    if (phase === 'storage-committed' || phase === 'committed') {
      result.receipt = settingsOrderReceipt(item.receipt);
      if (
        result.receipt.authorityId !== stamp.authorityId ||
        result.receipt.requestId !== stamp.requestId ||
        result.receipt.revision !== stamp.revision ||
        !same(result.receipt.settings, result.plan.write?.target)
      )
        fail('INVALID_INPUT');
    } else if (item.receipt !== undefined) fail('INVALID_INPUT');
    assertWriteWitnesses(result);
    if (jsonBytes(result) > SETTINGS_ORDER_JOURNAL_LIMITS.maxRecordBytes) fail('INVALID_INPUT');
    return result;
  } catch {
    return fail('INVALID_RECORD');
  }
}

function authority(value: unknown): Authority {
  try {
    const item = fields(value, [
      'schemaVersion',
      'authorityId',
      'nextRevision',
      'latestCommitted',
      'latestDesired',
      'latestWitnesses',
      'writingRequestId',
    ]);
    if (item.schemaVersion !== 2) fail('INVALID_INPUT');
    const result: Authority = {
      schemaVersion: 2,
      authorityId: uuid(item.authorityId),
      nextRevision: positive(item.nextRevision),
      latestCommitted: settingsOrderReceipt(item.latestCommitted),
      latestDesired: item.latestDesired === null ? null : settingsOrderReceipt(item.latestDesired),
      latestWitnesses: witnesses(item.latestWitnesses),
      writingRequestId: item.writingRequestId === null ? null : uuid(item.writingRequestId),
    };
    if (
      result.latestCommitted.authorityId !== result.authorityId ||
      result.nextRevision <= result.latestCommitted.revision
    )
      fail('INVALID_INPUT');
    if (result.latestDesired !== null && !same(result.latestDesired, result.latestCommitted))
      fail('INVALID_INPUT');
    for (const witness of result.latestWitnesses) {
      if (
        witness.expected.version === 2 &&
        (witness.expected.authorityId !== result.authorityId ||
          witness.expected.revision > result.latestCommitted.revision)
      )
        fail('INVALID_INPUT');
    }
    return result;
  } catch {
    return fail('INVALID_RECORD');
  }
}

export interface SettingsOrderJournalOptions {
  dbName?: string;
  connection?: SettingsOrderConnection;
  now?: () => number;
  limits?: Partial<
    Pick<typeof SETTINGS_ORDER_JOURNAL_LIMITS, 'maxActive' | 'maxRecent' | 'maxTotalBytes'>
  >;
}

/** Only this metadata transaction is atomic; Chrome native writes stay outside it. */
export class SettingsOrderJournal {
  private readonly connection: SettingsOrderConnection;
  private readonly now: () => number;
  private readonly limits: typeof SETTINGS_ORDER_JOURNAL_LIMITS;
  private readonly historyActivity = createSettingsDomainActivity();
  private historyConnection: IDBPDatabase<SettingsOrderDatabase> | undefined;
  private historyDatabase: Promise<IDBPDatabase<SettingsOrderDatabase>> | undefined;
  private historyAuthority: string | undefined;

  private get database() {
    return this.connection.current;
  }

  private get closed() {
    return this.connection.closed;
  }

  isHistoryObservationIdle(): boolean {
    return (
      !this.closed &&
      this.historyActivity.idle() &&
      this.historyConnection !== undefined &&
      this.historyDatabase === this.database &&
      this.historyAuthority !== undefined
    );
  }

  readHistoryObservation() {
    return this.isHistoryObservationIdle()
      ? settingsObservationData(
          { authority: this.historyAuthority, activity: this.historyActivity.facts() },
          [this.historyConnection!],
        )
      : undefined;
  }

  async readHistoryRaw(
    read: SettingsHistoryRead,
    live: () => boolean,
  ): Promise<SettingsJournalObservationSnapshot | undefined> {
    if (!this.isHistoryObservationIdle()) return;
    const database = this.historyConnection!,
      pending = this.database,
      expectedAuthority = this.historyAuthority,
      expectedEpoch = this.historyActivity.facts().epoch;
    const stable = () =>
      !this.closed &&
      this.database === pending &&
      this.historyConnection === database &&
      this.historyAuthority === expectedAuthority &&
      this.historyActivity.facts().epoch === expectedEpoch &&
      this.historyActivity.facts().active === 0 &&
      live();
    return this.historyActivity.native(read, live, async () => {
      if (!stable()) return;
      if (
        database.objectStoreNames.length !== 2 ||
        !database.objectStoreNames.contains('authority') ||
        !database.objectStoreNames.contains('requests')
      )
        return;
      const tx = database.transaction(['authority', 'requests'], 'readonly');
      try {
        const raw: SettingsJournalObservationSnapshot['raw'] = {
          authority: undefined,
          requests: [],
        };
        const authorityStore = tx.objectStore('authority');
        let cursor = await authorityStore.openCursor();
        if (!stable()) throw new Error('Settings observation window ended');
        if (!cursor || cursor.key !== 'profile') throw new Error('Unknown settings authority');
        raw.authority = cursor.value;
        const parsed: Snapshot = { authority: authority(raw.authority), records: [] };
        cursor = await cursor.continue();
        if (!stable()) throw new Error('Settings observation window ended');
        if (cursor) throw new Error('Unknown settings authority entries');
        let request = await tx.objectStore('requests').openCursor();
        if (!stable()) throw new Error('Settings observation window ended');
        while (request) {
          if (raw.requests.length >= this.limits.maxActive + this.limits.maxRecent)
            throw new Error('Unknown settings capacity');
          raw.requests.push({ key: request.key, value: request.value });
          parsed.records.push(record(request.value, request.key));
          request = await request.continue();
          if (!stable()) throw new Error('Settings observation window ended');
        }
        if (!settingsObservationData(raw).complete) throw new Error('Unknown raw settings graph');
        this.validateSnapshot(parsed);
        if (parsed.authority!.authorityId !== expectedAuthority)
          throw new Error('Settings authority replaced');
        await tx.done;
        if (!stable()) return;
        return {
          raw,
          records: parsed.records,
          state: { ...parsed.authority!, ...this.counts(parsed) },
        };
      } catch {
        try {
          tx.abort();
        } catch {
          /* Native transaction already terminal. */
        }
        await tx.done.catch(() => undefined);
        return undefined;
      }
    });
  }

  constructor(options: SettingsOrderJournalOptions = {}) {
    this.now = options.now ?? Date.now;
    this.limits = { ...SETTINGS_ORDER_JOURNAL_LIMITS, ...options.limits };
    for (const key of ['maxActive', 'maxRecent', 'maxTotalBytes'] as const) {
      if (positive(this.limits[key]) > SETTINGS_ORDER_JOURNAL_LIMITS[key]) fail('INVALID_INPUT');
    }
    if (options.connection && options.dbName !== undefined) fail('INVALID_INPUT');
    this.connection = options.connection ?? new SettingsOrderConnection(options.dbName);
    this.connection.claim(() => {
      this.historyActivity.change();
      this.historyConnection = undefined;
    });
  }

  private db() {
    if (this.closed) fail('CLOSED');
    return this.connection.open();
  }

  private counts(snapshot: Snapshot): Pick<SettingsOrderState, 'activeCount' | 'recentCount'> {
    const activeCount = snapshot.records.filter(active).length;
    return { activeCount, recentCount: snapshot.records.length - activeCount };
  }

  private async transaction<T>(write: boolean, change: (snapshot: Snapshot) => T): Promise<T> {
    const historyTicket = this.historyActivity.begin();
    try {
      const database = await this.db();
      const historyDatabase = this.database;
      if (this.closed) fail('CLOSED');
      if (
        database.objectStoreNames.length !== 2 ||
        !database.objectStoreNames.contains('authority') ||
        !database.objectStoreNames.contains('requests')
      )
        fail('INVALID_RECORD');
      const tx = database.transaction(
        ['authority', 'requests'],
        write ? 'readwrite' : 'readonly',
        write ? { durability: 'strict' } : undefined,
      );
      try {
        const authorityStore = tx.objectStore('authority');
        const requestStore = tx.objectStore('requests');
        const readAuthority = async () => {
          const cursor = await authorityStore.openCursor();
          if (!cursor) return;
          if (cursor.key !== 'profile') fail('INVALID_RECORD');
          const value = authority(cursor.value);
          if (await cursor.continue()) fail('INVALID_RECORD');
          return value;
        };
        // Issue the initial reads together without changing their native transaction.
        const [owner, firstRequest] = await Promise.all([
          readAuthority(),
          Promise.resolve().then(() => requestStore.openCursor()),
        ]);
        const snapshot: Snapshot = owner ? { authority: owner, records: [] } : { records: [] };
        let cursor = firstRequest;
        while (cursor) {
          if (snapshot.records.length >= this.limits.maxActive + this.limits.maxRecent)
            fail('INVALID_RECORD');
          snapshot.records.push(record(cursor.value, cursor.key));
          cursor = await cursor.continue();
        }
        this.validateSnapshot(snapshot);
        const previous = write
          ? new Map(snapshot.records.map((entry) => [entry.requestId, JSON.stringify(entry)]))
          : undefined;
        const previousAuthority = write ? JSON.stringify(snapshot.authority) : undefined;
        const result = change(snapshot);
        if (previous) {
          if (
            typeof requestStore.delete !== 'function' ||
            typeof requestStore.put !== 'function' ||
            typeof authorityStore.put !== 'function'
          )
            fail('INVALID_RECORD');
          this.validateSnapshot(snapshot);
          const currentKeys = new Set(snapshot.records.map((entry) => entry.requestId));
          for (const key of previous.keys())
            if (!currentKeys.has(key)) await requestStore.delete(key);
          for (const entry of snapshot.records) {
            if (previous.get(entry.requestId) !== JSON.stringify(entry))
              await requestStore.put(entry, entry.requestId);
          }
          if (snapshot.authority && previousAuthority !== JSON.stringify(snapshot.authority))
            await authorityStore.put(snapshot.authority, 'profile');
        }
        await tx.done;
        if (!this.closed && this.database === historyDatabase && snapshot.authority) {
          this.historyConnection = database;
          this.historyDatabase = historyDatabase;
          this.historyAuthority = snapshot.authority.authorityId;
        }
        return result;
      } catch (error) {
        try {
          tx.abort();
        } catch {
          /* A native transaction abort already preserves the original. */
        }
        await tx.done.catch(() => undefined);
        throw error;
      }
    } finally {
      this.historyActivity.end(historyTicket);
    }
  }

  private validateSnapshot(snapshot: Snapshot): void {
    if (!snapshot.authority) {
      if (snapshot.records.length) fail('INVALID_RECORD');
      return;
    }
    const owner = snapshot.authority.writingRequestId;
    const claimed = snapshot.records.filter((entry) =>
      ['writing', 'storage-committed', 'uncertain'].includes(entry.phase),
    );
    if (
      claimed.length > 1 ||
      (owner === null
        ? claimed.length !== 0
        : claimed.length !== 1 || claimed[0]?.requestId !== owner)
    )
      fail('INVALID_RECORD');
    const revisions = new Set<number>();
    const requestIds = new Set<string>();
    for (const entry of snapshot.records) {
      if (
        entry.authorityId !== snapshot.authority.authorityId ||
        entry.revision >= snapshot.authority.nextRevision ||
        revisions.has(entry.revision) ||
        requestIds.has(entry.requestId)
      )
        fail('INVALID_RECORD');
      revisions.add(entry.revision);
      requestIds.add(entry.requestId);
      if (
        entry.phase === 'committed' &&
        entry.revision > snapshot.authority.latestCommitted.revision
      )
        fail('INVALID_RECORD');
      if (active(entry) && entry.revision <= snapshot.authority.latestCommitted.revision)
        fail('INVALID_RECORD');
      if (
        entry.requestId === snapshot.authority.latestCommitted.requestId &&
        (entry.phase !== 'committed' ||
          !same(entry.receipt, snapshot.authority.latestCommitted) ||
          !same(entry.plan.write?.witnesses, snapshot.authority.latestWitnesses))
      )
        fail('INVALID_RECORD');
    }
    const counts = this.counts(snapshot);
    if (counts.activeCount > this.limits.maxActive || counts.recentCount > this.limits.maxRecent)
      fail('CAPACITY');
    // Reserve the entire legal record envelope and authority growth before native I/O.
    const bytes =
      16 * 1024 +
      snapshot.records.reduce(
        (total, entry) =>
          total + (active(entry) ? SETTINGS_ORDER_JOURNAL_LIMITS.maxRecordBytes : jsonBytes(entry)),
        0,
      );
    if (bytes > this.limits.maxTotalBytes) fail('CAPACITY');
  }

  private required(snapshot: Snapshot): Authority {
    if (!snapshot.authority) fail('NOT_INITIALIZED');
    return snapshot.authority;
  }

  /** Report schema creation only to the caller that began this physical open. */
  async prepareConnection(onSchemaCreated?: () => void): Promise<(() => boolean) | undefined> {
    const ticket = this.historyActivity.begin();
    try {
      if (this.closed) fail('CLOSED');
      return await this.connection.prepare(onSchemaCreated);
    } finally {
      this.historyActivity.end(ticket);
    }
  }

  private entry(snapshot: Snapshot, requestId: string): SettingsOrderRecord {
    this.required(snapshot);
    const found = snapshot.records.find((item) => item.requestId === requestId);
    if (!found) fail('NOT_FOUND');
    return found;
  }

  private touch(entry: SettingsOrderRecord): void {
    entry.updatedAt = Math.max(entry.updatedAt, timestamp(this.now()));
  }

  private retainRecent(snapshot: Snapshot): void {
    const recent = snapshot.records
      .filter((entry) => !active(entry))
      .sort((a, b) => b.revision - a.revision);
    const retired = new Set(recent.slice(this.limits.maxRecent).map((entry) => entry.requestId));
    snapshot.records = snapshot.records.filter((entry) => !retired.has(entry.requestId));
  }

  /** The caller must first validate raw preferences and absence of orphan v2 stamps. */
  async init(
    settings: AppSettings,
    baselineWitnesses: SettingsOrderWitness[] = [],
  ): Promise<SettingsOrderReceipt> {
    return (await this.initState(settings, baselineWitnesses)).latestCommitted;
  }

  /** Return the authority from the initialization transaction after it commits. */
  async initState(
    settings: AppSettings,
    baselineWitnesses: SettingsOrderWitness[] = [],
  ): Promise<SettingsOrderState> {
    const baseline = settingsOrderSettings(settings, false);
    const initialWitnesses = witnesses(baselineWitnesses);
    if (
      initialWitnesses.some((item) => item.operation !== 'inherit' || item.expected.version !== 1)
    )
      fail('INVALID_INPUT');
    return this.transaction(true, (snapshot) => {
      if (!snapshot.authority) {
        const authorityId = crypto.randomUUID();
        snapshot.authority = {
          schemaVersion: 2,
          authorityId,
          nextRevision: 2,
          latestCommitted: {
            version: 2,
            authorityId,
            requestId: crypto.randomUUID(),
            revision: 1,
            settings: baseline,
          },
          latestDesired: null,
          latestWitnesses: initialWitnesses,
          writingRequestId: null,
        };
      }
      return { ...snapshot.authority, ...this.counts(snapshot) };
    });
  }

  async reserve(kind: SettingsOrderKind, value: SettingsOrderPlan): Promise<SettingsOrderRecord> {
    const parsedKind = choice(kind, ['settings-save', 'video-policy']);
    const snapshotPlan = plan(value, parsedKind);
    // Only bounded, known setting fields have been copied at this first await.
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      if (this.counts(snapshot).activeCount >= this.limits.maxActive) fail('CAPACITY');
      if (owner.nextRevision >= Number.MAX_SAFE_INTEGER) fail('COUNTER_EXHAUSTED');
      const time = timestamp(this.now());
      const next: SettingsOrderRecord = {
        version: 2,
        authorityId: owner.authorityId,
        requestId: crypto.randomUUID(),
        revision: owner.nextRevision,
        kind: parsedKind,
        plan: snapshotPlan,
        phase: 'prepared',
        createdAt: time,
        updatedAt: time,
      };
      assertWriteWitnesses(next);
      if (jsonBytes(next) > SETTINGS_ORDER_JOURNAL_LIMITS.maxRecordBytes) fail('CAPACITY');
      owner.nextRevision += 1;
      snapshot.records.push(next);
      return next;
    });
  }

  async read(requestId: string): Promise<SettingsOrderRecord | null> {
    const id = uuid(requestId);
    return this.transaction(false, (snapshot) => {
      this.required(snapshot);
      return snapshot.records.find((item) => item.requestId === id) ?? null;
    });
  }

  async list(): Promise<SettingsOrderRecord[]> {
    return this.transaction(false, (snapshot) =>
      snapshot.records.sort((a, b) => a.revision - b.revision),
    );
  }

  async state(): Promise<SettingsOrderState | null> {
    return this.transaction(false, (snapshot) =>
      snapshot.authority ? { ...snapshot.authority, ...this.counts(snapshot) } : null,
    );
  }

  async latest(): Promise<SettingsOrderReceipt | null> {
    return this.transaction(false, (snapshot) => snapshot.authority?.latestCommitted ?? null);
  }

  /** A null claim never authorizes native writing, including same-token replay. */
  async claim(
    requestId: string,
    value?: SettingsOrderWritePlan,
  ): Promise<SettingsOrderRecord | null> {
    const id = uuid(requestId);
    const captured = value === undefined ? undefined : writePlan(value);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const current = this.entry(snapshot, id);
      if (current.phase !== 'prepared' || owner.writingRequestId !== null) return null;
      const first = snapshot.records.filter(active).sort((a, b) => a.revision - b.revision)[0];
      if (first?.requestId !== id) return null;
      if (current.plan.write && captured && !same(current.plan.write, captured))
        fail('INVALID_INPUT');
      const prepared = current.plan.write ?? captured;
      if (!prepared) fail('INVALID_INPUT');
      current.plan.write = prepared;
      assertWriteWitnesses(current);
      if (
        jsonBytes({
          ...current,
          phase: 'storage-committed',
          receipt: {
            version: 2,
            authorityId: current.authorityId,
            requestId: id,
            revision: current.revision,
            settings: prepared.target,
          },
        }) > SETTINGS_ORDER_JOURNAL_LIMITS.maxRecordBytes
      )
        fail('CAPACITY');
      current.phase = 'writing';
      this.touch(current);
      owner.writingRequestId = id;
      return current;
    });
  }

  async markStorageCommitted(
    requestId: string,
    settings: AppSettings,
  ): Promise<SettingsOrderRecord> {
    const id = uuid(requestId);
    const captured = settingsOrderSettings(settings, false);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const current = this.entry(snapshot, id);
      if (current.phase === 'committed' || current.phase === 'storage-committed') {
        if (!same(current.receipt?.settings, captured)) fail('INVALID_INPUT');
        return current;
      }
      if (current.phase !== 'writing' || owner.writingRequestId !== id) fail('INVALID_PHASE');
      if (!same(current.plan.write?.target, captured)) fail('INVALID_INPUT');
      current.phase = 'storage-committed';
      current.receipt = {
        version: 2,
        authorityId: current.authorityId,
        requestId: id,
        revision: current.revision,
        settings: captured,
      };
      this.touch(current);
      return current;
    });
  }

  async commit(requestId: string): Promise<SettingsOrderReceipt> {
    const id = uuid(requestId);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const current = this.entry(snapshot, id);
      if (current.phase === 'committed') return current.receipt!;
      if (
        current.phase !== 'storage-committed' ||
        owner.writingRequestId !== id ||
        !current.receipt ||
        current.revision <= owner.latestCommitted.revision
      )
        fail('INVALID_PHASE');
      current.phase = 'committed';
      this.touch(current);
      owner.latestCommitted = current.receipt;
      owner.latestDesired = current.receipt;
      owner.latestWitnesses = current.plan.write!.witnesses;
      owner.writingRequestId = null;
      this.retainRecent(snapshot);
      return current.receipt;
    });
  }

  async markUncertain(requestId: string, code = 'recovery-required'): Promise<SettingsOrderRecord> {
    const id = uuid(requestId);
    const captured = reason(code);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const current = this.entry(snapshot, id);
      if (current.phase === 'uncertain') return current;
      if (current.phase !== 'writing' || owner.writingRequestId !== id) fail('INVALID_PHASE');
      current.phase = 'uncertain';
      current.reason = captured;
      this.touch(current);
      // Keep the durable owner: timeout/uncertainty is not proof that native I/O retired.
      return current;
    });
  }

  /** Caller must prove any attempted native I/O settled without a side effect. */
  async markFailed(requestId: string, code = 'storage-failed'): Promise<SettingsOrderRecord> {
    const id = uuid(requestId);
    const captured = reason(code);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const current = this.entry(snapshot, id);
      if (current.phase === 'failed') return current;
      if (current.phase !== 'prepared' && current.phase !== 'writing') fail('INVALID_PHASE');
      current.phase = 'failed';
      current.reason = captured;
      this.touch(current);
      if (owner.writingRequestId === id) owner.writingRequestId = null;
      this.retainRecent(snapshot);
      return current;
    });
  }

  async ackDesired(value: SettingsOrderStamp): Promise<boolean> {
    const stamp = settingsOrderStamp(value);
    return this.transaction(true, (snapshot) => {
      const owner = this.required(snapshot);
      const desired = owner.latestDesired;
      if (
        !desired ||
        desired.authorityId !== stamp.authorityId ||
        desired.requestId !== stamp.requestId ||
        desired.revision !== stamp.revision
      )
        return false;
      owner.latestDesired = null;
      return true;
    });
  }

  async close(): Promise<void> {
    await this.connection.close();
  }
}
