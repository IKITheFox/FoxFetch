import { openDB, wrap, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { assertExtensionDirectoryHandleContext } from '../downloads/directory-handle-store';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import {
  directoryWriteKey,
  readDirectoryWriteRecord,
  readDirectoryWriteRecords,
  type DirectoryCheckpoint,
  type DirectoryHistoryPage,
  type DirectoryPersistentOperations,
  type YouTubeDirectoryWriteRecord,
} from './directory-journal';

const STORES = ['state', 'hot', 'receipts', 'outputs', 'names', 'meta'] as const;
const DATABASE_NAME = 'foxfetch-youtube-directory-journal';
const MAX_HOT = 256;
export const DIRECTORY_RECEIPT_COUNT_LIMIT = 4096;
export const DIRECTORY_RECEIPT_BYTE_LIMIT = 4 * 1024 * 1024;
interface OutputIndex {
  jobId: string;
  revision: number;
  reservedBytes: number;
  location: 'hot' | 'receipt';
  receiptKey?: string;
}
interface Metadata {
  version: 2;
  ready: boolean;
  reservedCount: number;
  reservedBytes: number;
}
interface ReceiptDatabase extends DBSchema {
  /** The original version-1 envelope is never overwritten or removed. */
  state: { key: string; value: unknown };
  hot: { key: string; value: YouTubeDirectoryWriteRecord };
  receipts: { key: string; value: YouTubeDirectoryWriteRecord };
  outputs: { key: string; value: OutputIndex; indexes: { job: string } };
  names: { key: string; value: { owners: string[] }; indexes: { owner: string } };
  meta: { key: string; value: Metadata };
}
type TransactionMode = 'readwrite' | 'readonly';
type Transaction<Mode extends TransactionMode = TransactionMode> = IDBPTransaction<
  ReceiptDatabase,
  typeof STORES,
  Mode
>;
const receiptKey = (r: YouTubeDirectoryWriteRecord) =>
  `${directoryWriteKey(r)}:${r.attempt ?? 0}:${r.phase}`;
const nameKey = (r: YouTubeDirectoryWriteRecord) => `${r.handleId}:${r.actualName!}`;
const integer = (v: number) => Number.isSafeInteger(v) && v >= 0;
function exactFields(value: object, fields: readonly string[]): boolean {
  return Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field));
}

function metadata(value: Metadata | undefined, requireReady = true): Metadata {
  if (
    !value ||
    !exactFields(value, ['version', 'ready', 'reservedCount', 'reservedBytes']) ||
    value.version !== 2 ||
    typeof value.ready !== 'boolean' ||
    (requireReady && !value.ready) ||
    !integer(value.reservedCount) ||
    value.reservedCount > DIRECTORY_RECEIPT_COUNT_LIMIT ||
    !integer(value.reservedBytes) ||
    value.reservedBytes > DIRECTORY_RECEIPT_BYTE_LIMIT
  )
    throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
  return { ...value };
}

function checkOutputIndex(value: OutputIndex): void {
  const common = ['jobId', 'revision', 'reservedBytes', 'location'];
  if (
    !value ||
    typeof value.jobId !== 'string' ||
    !integer(value.revision) ||
    value.revision === 0 ||
    !integer(value.reservedBytes) ||
    value.reservedBytes === 0 ||
    value.reservedBytes > DIRECTORY_RECEIPT_BYTE_LIMIT ||
    !(value.location === 'hot'
      ? exactFields(value, common)
      : value.location === 'receipt' && typeof value.receiptKey === 'string' &&
        exactFields(value, [...common, 'receiptKey']))
  ) throw new Error('DIRECTORY_JOURNAL_INVALID');
}

function checkedNameOwners(claim: { owners: string[] } | undefined): string[] {
  if (!claim || !exactFields(claim, ['owners']) || !Array.isArray(claim.owners) ||
    claim.owners.length === 0 || claim.owners.length > MAX_HOT ||
    Reflect.ownKeys(claim.owners).length !== claim.owners.length + 1)
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  const seen = new Set<string>();
  for (const owner of claim.owners) {
    if (typeof owner !== 'string' || !owner || owner.length > 43 || seen.has(owner))
      throw new Error('DIRECTORY_JOURNAL_INVALID');
    seen.add(owner);
  }
  return claim.owners;
}

/** Conservative encoded metadata reservation, not native IndexedDB disk bytes.
 * Covers a hot shadow plus its immutable receipt, output/name indexes and key
 * expansion at the largest allowed attempt/revision/name. Never refunded. */
function reservationBytes(record: YouTubeDirectoryWriteRecord): number {
  const dot = record.requestedName.lastIndexOf('.');
  const actualName =
    dot <= 0
      ? `${record.requestedName} (9999)`
      : `${record.requestedName.slice(0, dot)} (9999)${record.requestedName.slice(dot)}`;
  const worst = { ...record, actualName, phase: 'allocated', attempt: 1000 };
  const outputKey = directoryWriteKey(record);
  return new TextEncoder().encode(
    JSON.stringify({
      hot: [outputKey, worst],
      receipts: [
        [`${outputKey}:1000:verified`, worst],
        [`${outputKey}:1000:removed`, worst],
      ],
      outputs: [
        outputKey,
        {
          jobId: record.jobId,
          revision: Number.MAX_SAFE_INTEGER,
          reservedBytes: DIRECTORY_RECEIPT_BYTE_LIMIT,
          location: 'receipt',
          receiptKey: `${outputKey}:1000:verified`,
        },
      ],
      names: [`${record.handleId}:${actualName}`, { owners: [outputKey] }],
    }),
  ).byteLength;
}
function reserve(meta: Metadata, bytes: number): void {
  // An attempt can own both a verification proof and a later removal proof.
  if (
    meta.reservedCount + 2 > DIRECTORY_RECEIPT_COUNT_LIMIT ||
    meta.reservedBytes + bytes > DIRECTORY_RECEIPT_BYTE_LIMIT
  )
    throw new Error('DIRECTORY_RECEIPT_CAPACITY_REACHED');
  meta.reservedCount += 2;
  meta.reservedBytes += bytes;
}
function sameIdentity(a: YouTubeDirectoryWriteRecord, b: YouTubeDirectoryWriteRecord): boolean {
  return (
    directoryWriteKey(a) === directoryWriteKey(b) &&
    a.handleId === b.handleId &&
    a.requestedName === b.requestedName &&
    a.size === b.size &&
    (a.attempt ?? 0) === (b.attempt ?? 0) &&
    (a.actualName === undefined || a.actualName === b.actualName)
  );
}
function sameRecord(a: YouTubeDirectoryWriteRecord, b: YouTubeDirectoryWriteRecord): boolean {
  return sameIdentity(a, b) && sameIdentity(b, a) && a.phase === b.phase;
}
function nextRevision(index: OutputIndex): number {
  if (
    !Number.isSafeInteger(index.revision) ||
    index.revision < 1 ||
    index.revision >= Number.MAX_SAFE_INTEGER
  )
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  return index.revision + 1;
}

/** Version-fenced extension IDB. All tiers, indexes and readiness participate
 * in one transaction. Files and task checkpoints are outside this atomicity. */
export class YouTubeDirectoryReceiptStore implements DirectoryPersistentOperations {
  readonly persistent: DirectoryPersistentOperations = this;
  private readonly dbName: string;
  private database: Promise<IDBPDatabase<ReceiptDatabase>> | undefined;
  private closed = false;
  private closing?: Promise<void>;
  constructor(options: { dbName?: string; enforceExtensionOrigin?: boolean } = {}) {
    if (options.enforceExtensionOrigin !== false) assertExtensionDirectoryHandleContext();
    this.dbName = options.dbName ?? DATABASE_NAME;
  }
  private db(): Promise<IDBPDatabase<ReceiptDatabase>> {
    if (this.closed) throw new Error('DIRECTORY_JOURNAL_CLOSED');
    if (!this.database) {
      let blocked = false;
      let rejectBlocked!: (error: Error) => void;
      const blockedResult = new Promise<never>((_resolve, reject) => {
        rejectBlocked = reject;
      });
      const opening = openDB<ReceiptDatabase>(this.dbName, 2, {
        upgrade: (database, oldVersion, _newVersion, tx) => {
          // idb also exposes a transaction completion promise. The open request
          // reports upgrade failure separately; consume this companion rejection.
          void tx.done.catch(() => undefined);
          if (blocked || oldVersion > 1) {
            tx.abort();
            return;
          }
          if (!database.objectStoreNames.contains('state')) database.createObjectStore('state');
          database.createObjectStore('hot');
          database.createObjectStore('receipts');
          database.createObjectStore('outputs').createIndex('job', 'jobId');
          database.createObjectStore('names').createIndex('owner', 'owners', { multiEntry: true });
          database.createObjectStore('meta');
          // Async requests remain in this versionchange transaction. An error
          // aborts the entire upgrade, including stores and the ready marker.
          void (async () => {
            const original = await tx.objectStore('state').get('journal');
            const meta: Metadata = { version: 2, ready: false, reservedCount: 0, reservedBytes: 0 };
            if (oldVersion === 1) {
              if (original === undefined)
                throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
              const records = readDirectoryWriteRecords(original);
              for (const record of records) {
                const key = directoryWriteKey(record);
                const bytes = reservationBytes(record);
                reserve(meta, bytes);
                if (record.phase === 'verified')
                  await tx.objectStore('receipts').add(record, receiptKey(record));
                else await tx.objectStore('hot').add(record, key);
                await tx.objectStore('outputs').add(
                  {
                    jobId: record.jobId,
                    revision: 1,
                    reservedBytes: bytes,
                    location: record.phase === 'verified' ? 'receipt' : 'hot',
                    ...(record.phase === 'verified' ? { receiptKey: receiptKey(record) } : {}),
                  },
                  key,
                );
                if (record.actualName) {
                  const existing = await tx.objectStore('names').get(nameKey(record));
                  await tx
                    .objectStore('names')
                    .put({ owners: [...(existing?.owners ?? []), key] }, nameKey(record));
                }
              }
              meta.ready = true;
            } else if (original !== undefined) {
              throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
            }
            await tx.objectStore('meta').add(meta, 'authority');
          })().catch(() => {
            try {
              tx.abort();
            } catch {
              /* Already aborted. */
            }
          });
        },
        blocked: () => {
          blocked = true;
          rejectBlocked(new Error('DIRECTORY_JOURNAL_UPGRADE_BLOCKED'));
        },
        blocking: () => {
          if (this.database === pending) this.database = undefined;
          void pending.then(
            (database) => database.close(),
            () => undefined,
          );
        },
        terminated: () => {
          if (this.database === pending) this.database = undefined;
        },
      });
      const pending = Promise.race([opening, blockedResult]);
      // IndexedDB has no cancel-open API. Abort a later unblocked upgrade above
      // and close any late connection; never turn rejection into background migration.
      void opening.then(
        (database) => {
          if (blocked || this.closed) database.close();
        },
        () => undefined,
      );
      this.database = pending;
      void pending.catch(() => {
        if (this.database === pending) this.database = undefined;
      });
    }
    return this.database;
  }
  private async transaction<T, Mode extends TransactionMode>(
    mode: Mode,
    action: (tx: Transaction<Mode>) => Promise<T>,
  ): Promise<T> {
    const database = await this.db();
    if (this.closed) throw new Error('DIRECTORY_JOURNAL_CLOSED');
    if (STORES.some((store) => !database.objectStoreNames.contains(store)))
      throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
    const tx = database.transaction(STORES, mode);
    try {
      if (
        !tx.objectStore('outputs').indexNames.contains('job') ||
        !tx.objectStore('names').indexNames.contains('owner')
      )
        throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
      const result = await action(tx);
      await tx.done;
      return result;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* Already completed or aborted. */
      }
      await tx.done.catch(() => undefined);
      throw error;
    }
  }
  private async current(
    tx: Transaction,
    key: string,
  ): Promise<{ record: YouTubeDirectoryWriteRecord; index: OutputIndex } | undefined> {
    const index = await tx.objectStore('outputs').get(key);
    if (index === undefined) {
      // Missing output indexes are not new-request authority when any original
      // hot/name/attempt proof survives. These are bounded point/range probes,
      // never reconstruction of the archive into a read() envelope.
      if (
        (await tx.objectStore('hot').get(key)) !== undefined ||
        (await tx.objectStore('receipts').getKey(IDBKeyRange.bound(`${key}:`, `${key}:\uffff`))) !==
          undefined ||
        (await tx.objectStore('names').index('owner').getKey(key)) !== undefined
      )
        throw new Error('DIRECTORY_JOURNAL_INVALID');
      return undefined;
    }
    checkOutputIndex(index);
    const raw =
      index.location === 'hot'
        ? await tx.objectStore('hot').get(key)
        : index.receiptKey
          ? await tx.objectStore('receipts').get(index.receiptKey)
          : undefined;
    if (raw === undefined) throw new Error('DIRECTORY_JOURNAL_INVALID');
    const record = readDirectoryWriteRecord(raw);
    if (
      directoryWriteKey(record) !== key ||
      record.jobId !== index.jobId ||
      (index.location === 'receipt' &&
        (record.phase !== 'verified' || index.receiptKey !== receiptKey(record))) ||
      reservationBytes(record) > index.reservedBytes
    )
      throw new Error('DIRECTORY_JOURNAL_INVALID');
    if (record.actualName) {
      const owners = await this.nameOwners(tx, nameKey(record));
      if (!owners?.includes(key))
        throw new Error('DIRECTORY_JOURNAL_INVALID');
    }
    return { record, index };
  }
  private async nameOwners(tx: Transaction, name: string): Promise<string[] | undefined> {
    const claim = await tx.objectStore('names').get(name);
    if (claim === undefined) return;
    const owners = checkedNameOwners(claim);
    // V2 can reserve a name once or reuse its own removed name. Only the
    // retained V1 migration can introduce multiple distinct owners.
    if (owners.length > 1) {
      const legacy = readDirectoryWriteRecords(await tx.objectStore('state').get('journal'));
      const migrated = new Set(legacy.filter(record => record.actualName && nameKey(record) === name)
        .map(directoryWriteKey));
      if (migrated.size !== owners.length || !owners.every(owner => migrated.has(owner)))
        throw new Error('DIRECTORY_JOURNAL_INVALID');
    }
    return owners;
  }
  private async hasRemovedNameReceipt(
    tx: Transaction,
    key: string,
    next: YouTubeDirectoryWriteRecord,
  ): Promise<boolean> {
    const attempt = next.attempt ?? 0;
    if (!attempt) return false;
    const range = IDBKeyRange.bound(`${key}:`, `${key}:\uffff`);
    let cursor = await tx.objectStore('receipts').openCursor(range, 'prev');
    for (let checked = 0; cursor && checked < attempt * 2; checked++) {
      const prior = readDirectoryWriteRecord(cursor.value);
      if ((prior.phase !== 'verified' && prior.phase !== 'removed') ||
        !sameOutput(prior, next) || cursor.key !== receiptKey(prior) ||
        (prior.attempt ?? 0) >= attempt) throw new Error('DIRECTORY_JOURNAL_INVALID');
      if (prior.phase === 'removed' && prior.actualName === next.actualName) return true;
      cursor = await cursor.continue();
    }
    return false;
  }
  private async job(tx: Transaction, jobId: string): Promise<YouTubeDirectoryWriteRecord[]> {
    const keys = await tx.objectStore('outputs').index('job').getAllKeys(jobId, 3);
    if (keys.length > 2) throw new Error('DIRECTORY_JOURNAL_INVALID');
    const records: YouTubeDirectoryWriteRecord[] = [];
    for (const kind of ['merged', 'video', 'audio'] as const) {
      const key = directoryWriteKey({ jobId, kind });
      const current = await this.current(tx, key);
      if (current) {
        if (!keys.includes(key)) throw new Error('DIRECTORY_JOURNAL_INVALID');
        records.push(current.record);
      } else if (keys.includes(key)) throw new Error('DIRECTORY_JOURNAL_INVALID');
    }
    if (keys.length !== records.length) throw new Error('DIRECTORY_JOURNAL_INVALID');
    return readDirectoryWriteRecords({ version: 1, records });
  }
  async read(): Promise<unknown> {
    return this.transaction('readonly', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      const records = readDirectoryWriteRecords({
        version: 1,
        records: await tx.objectStore('hot').getAll(),
      });
      for (const record of records) {
        const current = await this.current(tx, directoryWriteKey(record));
        if (!current || current.index.location !== 'hot')
          throw new Error('DIRECTORY_JOURNAL_INVALID');
      }
      return { version: 1, records };
    });
  }
  getRecord(jobId: string, kind: YouTubeDirectoryWriteRecord['kind']) {
    return this.transaction('readonly', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      return (await this.current(tx, directoryWriteKey({ jobId, kind })))?.record;
    });
  }
  readJob(jobId: string) {
    return this.transaction('readonly', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      return this.job(tx, jobId);
    });
  }
  historyPage(options: { after?: string; limit?: number } = {}): Promise<DirectoryHistoryPage> {
    const { after } = options;
    const limit = options.limit ?? 256;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      return Promise.reject(new Error('DIRECTORY_HISTORY_LIMIT_INVALID'));
    return this.transaction('readonly', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
      const keys = await tx.objectStore('outputs').getAllKeys(range, limit + 1);
      const records: YouTubeDirectoryWriteRecord[] = [];
      for (const key of keys.slice(0, limit)) {
        const current = await this.current(tx, key);
        if (!current) throw new Error('DIRECTORY_JOURNAL_INVALID');
        records.push(current.record);
      }
      return { records, ...(keys.length > limit ? { next: keys[limit - 1]! } : {}) };
    });
  }
  receiptPage(options: { after?: string; limit?: number } = {}): Promise<DirectoryHistoryPage> {
    const { after } = options;
    const limit = options.limit ?? 256;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      return Promise.reject(new Error('DIRECTORY_HISTORY_LIMIT_INVALID'));
    return this.transaction('readonly', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      const range = after === undefined ? undefined : IDBKeyRange.lowerBound(after, true);
      const keys = await tx.objectStore('receipts').getAllKeys(range, limit + 1);
      const records: YouTubeDirectoryWriteRecord[] = [];
      for (const key of keys.slice(0, limit)) {
        const record = readDirectoryWriteRecord(await tx.objectStore('receipts').get(key));
        if (!['verified', 'removed'].includes(record.phase) || receiptKey(record) !== key)
          throw new Error('DIRECTORY_JOURNAL_INVALID');
        records.push(record);
      }
      return { records, ...(keys.length > limit ? { next: keys[limit - 1]! } : {}) };
    });
  }
  private async initialize(tx: Transaction<'readwrite'>, allow: boolean): Promise<Metadata> {
    const meta = metadata(await tx.objectStore('meta').get('authority'), false);
    if (!meta.ready) {
      // oldVersion=0 cannot distinguish a first installation from arbitrary
      // deletion. Only an explicit fresh admission may initialize this marker;
      // recovery/recheck/retry never obtain that authority from an empty store.
      if (
        !allow ||
        meta.reservedCount ||
        meta.reservedBytes ||
        (await tx.objectStore('state').get('journal')) !== undefined ||
        (await tx.objectStore('outputs').count()) ||
        (await tx.objectStore('hot').count()) ||
        (await tx.objectStore('receipts').count()) ||
        (await tx.objectStore('names').count())
      )
        throw new Error('DIRECTORY_JOURNAL_AUTHORITY_UNAVAILABLE');
      meta.ready = true;
    }
    return meta;
  }
  async checkpoint(
    value: YouTubeDirectoryWriteRecord,
    options: { createOnly?: boolean; revision?: number; initialize?: boolean } = {},
  ): Promise<DirectoryCheckpoint> {
    const incoming = readDirectoryWriteRecord(value, true);
    // The caller chooses the operation and revision before waiting for IDB.
    const { createOnly, initialize, revision } = options;
    return this.transaction('readwrite', async (tx) => {
      const meta = await this.initialize(tx, createOnly === true && initialize === true);
      const key = directoryWriteKey(incoming);
      const previous = await this.current(tx, key);
      if (createOnly && previous) throw new Error('DIRECTORY_SAVE_ALREADY_REGISTERED');
      let index: OutputIndex;
      if (!previous) {
        if (
          !createOnly ||
          incoming.phase !== 'intent' ||
          (incoming.attempt ?? 0) !== 0 ||
          (await tx.objectStore('hot').count()) >= MAX_HOT
        )
          throw new Error('DIRECTORY_JOURNAL_START_REJECTED');
        const bytes = reservationBytes(incoming);
        reserve(meta, bytes);
        index = { jobId: incoming.jobId, revision: 1, reservedBytes: bytes, location: 'hot' };
      } else {
        if (!sameIdentity(previous.record, incoming))
          throw new Error('DIRECTORY_JOURNAL_IDENTITY_CHANGED');
        if (previous.index.location === 'receipt') {
          if (
            sameRecord(previous.record, incoming) &&
            (revision === undefined || revision === previous.index.revision)
          )
            return { record: previous.record, revision: previous.index.revision };
          throw new Error('DIRECTORY_RECHECK_REQUIRED');
        }
        if (previous.index.revision !== revision)
          throw new Error('DIRECTORY_JOURNAL_REVISION_CHANGED');
        const transitions = {
          intent: ['intent', 'allocated', 'unknown', 'removed'],
          allocated: ['allocated', 'verified', 'unknown', 'removed'],
          verified: ['verified', 'unknown'],
          unknown: ['unknown', 'verified', 'removed'],
          removed: ['removed'],
        };
        if (!transitions[previous.record.phase].includes(incoming.phase))
          throw new Error('DIRECTORY_JOURNAL_TRANSITION_REJECTED');
        index = { ...previous.index, revision: nextRevision(previous.index) };
      }
      const record = readDirectoryWriteRecord(incoming);
      const peers = (await this.job(tx, record.jobId)).filter((r) => directoryWriteKey(r) !== key);
      readDirectoryWriteRecords({ version: 1, records: [...peers, record] });
      if (record.actualName) {
        const existing = await this.nameOwners(tx, nameKey(record));
        if (existing && previous?.record.actualName !== record.actualName) {
          if (existing.length !== 1 || existing[0] !== key)
            throw new Error('DIRECTORY_NAME_ALREADY_OWNED');
          if (!(await this.hasRemovedNameReceipt(tx, key, record)))
            throw new Error('DIRECTORY_JOURNAL_INVALID');
        }
        if (!existing) await tx.objectStore('names').add({ owners: [key] }, nameKey(record));
      }
      if (record.phase === 'verified') {
        const proofKey = receiptKey(record);
        const proof = await tx.objectStore('receipts').get(proofKey);
        if (proof !== undefined && !sameRecord(readDirectoryWriteRecord(proof), record))
          throw new Error('DIRECTORY_JOURNAL_IDENTITY_CHANGED');
        if (proof === undefined) await tx.objectStore('receipts').add(record, proofKey);
        index = { ...index, location: 'receipt', receiptKey: proofKey };
        await tx.objectStore('hot').delete(key);
      } else {
        index = {
          jobId: index.jobId,
          revision: index.revision,
          reservedBytes: index.reservedBytes,
          location: 'hot',
        };
        await tx.objectStore('hot').put(record, key);
      }
      await tx.objectStore('outputs').put(index, key);
      await tx.objectStore('meta').put(meta, 'authority');
      return { record, revision: index.revision };
    });
  }
  retry(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint> {
    const expected = readDirectoryWriteRecord(value);
    return this.transaction('readwrite', async (tx) => {
      const meta = metadata(await tx.objectStore('meta').get('authority'));
      const key = directoryWriteKey(expected);
      const current = await this.current(tx, key);
      if (
        !current ||
        expected.phase !== 'removed' ||
        !expected.actualName ||
        (expected.attempt ?? 0) >= 1000 ||
        !sameRecord(current.record, expected)
      )
        throw new Error('DIRECTORY_RETRY_REJECTED');
      if (current.index.location !== 'hot') throw new Error('DIRECTORY_RETRY_REJECTED');
      // Preserve the exact removal witness before replacing its current intent.
      const proof = await tx.objectStore('receipts').get(receiptKey(expected));
      if (proof !== undefined && !sameRecord(readDirectoryWriteRecord(proof), expected))
        throw new Error('DIRECTORY_JOURNAL_IDENTITY_CHANGED');
      if (proof === undefined) await tx.objectStore('receipts').add(expected, receiptKey(expected));
      const record: YouTubeDirectoryWriteRecord = {
        jobId: expected.jobId,
        kind: expected.kind,
        handleId: expected.handleId,
        requestedName: expected.requestedName,
        size: expected.size,
        attempt: (expected.attempt ?? 0) + 1,
        phase: 'intent',
      };
      const bytes = reservationBytes(record);
      reserve(meta, bytes);
      const index: OutputIndex = {
        jobId: record.jobId,
        revision: nextRevision(current.index),
        reservedBytes: bytes,
        location: 'hot',
      };
      await tx.objectStore('hot').put(record, key);
      await tx.objectStore('outputs').put(index, key);
      await tx.objectStore('meta').put(meta, 'authority');
      return { record, revision: index.revision };
    });
  }
  private shadow(
    value: YouTubeDirectoryWriteRecord,
    resume: boolean,
  ): Promise<DirectoryCheckpoint> {
    const expected = readDirectoryWriteRecord(value);
    return this.transaction('readwrite', async (tx) => {
      metadata(await tx.objectStore('meta').get('authority'));
      const key = directoryWriteKey(expected);
      const current = await this.current(tx, key);
      if (
        !current ||
        !sameRecord(current.record, expected) ||
        (resume
          ? current.record.phase !== 'intent' || current.record.actualName !== undefined
          : !current.record.actualName ||
            !['allocated', 'verified', 'unknown'].includes(current.record.phase))
      )
        throw new Error(resume ? 'DIRECTORY_RETRY_REJECTED' : 'DIRECTORY_RECHECK_REJECTED');
      if (current.index.location !== 'hot' && (await tx.objectStore('hot').count()) >= MAX_HOT)
        throw new Error('DIRECTORY_JOURNAL_START_REJECTED');
      const record = {
        ...current.record,
        phase: resume ? ('intent' as const) : ('unknown' as const),
      };
      const index: OutputIndex = {
        jobId: record.jobId,
        revision: nextRevision(current.index),
        reservedBytes: current.index.reservedBytes,
        location: 'hot',
      };
      await tx.objectStore('hot').put(record, key);
      await tx.objectStore('outputs').put(index, key);
      return { record, revision: index.revision };
    });
  }
  beginRecheck(value: YouTubeDirectoryWriteRecord) {
    return this.shadow(value, false);
  }
  resumeIntent(value: YouTubeDirectoryWriteRecord) {
    return this.shadow(value, true);
  }
  /** Direct v1 envelope writes cannot silently replace the new protocol. */
  write(_value: unknown): Promise<void> {
    return Promise.reject(new Error('DIRECTORY_JOURNAL_VERSION_REJECTED'));
  }
  async close(): Promise<void> {
    this.closed = true;
    if (!this.closing) {
      const pending = this.database;
      this.database = undefined;
      this.closing = pending
        ? pending.then(
            (database) => database.close(),
            () => undefined,
          )
        : Promise.resolve();
    }
    await this.closing;
  }
}

type HistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
type HistoryPlatform = Pick<IDBFactory, 'databases' | 'open'> & { factory: IDBFactory };
type HistoryWitness = { platform: HistoryPlatform; data: ConsumerObservation };

/** Open without requesting a higher version. A deletion or absence discovered
 * at open time aborts its creation transaction instead of leaving a new DB. */
function openHistoryDatabase(platform: HistoryPlatform, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = platform.open.call(platform.factory, name);
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function historyRows<T>(
  store: {
    getAllKeys(query: undefined, count: number): Promise<string[]>;
    getAll(query: undefined, count: number): Promise<T[]>;
  },
  limit: number,
): Promise<Map<string, T>> {
  const [keys, values] = await Promise.all([
    store.getAllKeys(undefined, limit + 1),
    store.getAll(undefined, limit + 1),
  ]);
  if (
    keys.length !== values.length ||
    keys.length > limit ||
    keys.some((key) => typeof key !== 'string') ||
    new Set(keys).size !== keys.length
  )
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  return new Map(keys.map((key, index) => [key, values[index]!]));
}

function sameOutput(a: YouTubeDirectoryWriteRecord, b: YouTubeDirectoryWriteRecord): boolean {
  return (
    directoryWriteKey(a) === directoryWriteKey(b) &&
    a.handleId === b.handleId &&
    a.requestedName === b.requestedName &&
    a.size === b.size
  );
}

async function readTerminalHistory(
  tx: Transaction<'readonly'>,
): Promise<ConsumerObservation | undefined> {
  const [state, hot, receipts, outputs, names, authorities] = await Promise.all([
    historyRows(tx.objectStore('state'), 1),
    historyRows(tx.objectStore('hot'), MAX_HOT),
    historyRows(tx.objectStore('receipts'), DIRECTORY_RECEIPT_COUNT_LIMIT),
    historyRows(tx.objectStore('outputs'), DIRECTORY_RECEIPT_COUNT_LIMIT / 2),
    historyRows(tx.objectStore('names'), DIRECTORY_RECEIPT_COUNT_LIMIT / 2),
    historyRows(tx.objectStore('meta'), 1),
  ]);
  const builder = createConsumerObservationBuilder();
  builder.value('schema', 2);
  builder.value('state', [...state]);
  builder.value('hot', [...hot]);
  builder.value('receipts', [...receipts]);
  builder.value('outputs', [...outputs]);
  builder.value('names', [...names]);
  builder.value('meta', [...authorities]);
  const observation = builder.finish();
  if (!observation.complete) return;
  const meta = metadata(authorities.get('authority'));
  if (state.size && !state.has('journal')) return;

  const current = new Map<string, YouTubeDirectoryWriteRecord>();
  const jobs = new Map<string, YouTubeDirectoryWriteRecord[]>();
  const currentNames = new Set<string>();
  const referencedHot = new Set<string>();
  const attempts = new Map<string, YouTubeDirectoryWriteRecord>();
  const nameOwners = new Map<string, Set<string>>();
  const recordAttempt = (record: YouTubeDirectoryWriteRecord) => {
    const key = directoryWriteKey(record);
    const attempt = `${key}:${record.attempt ?? 0}`;
    const previous = attempts.get(attempt);
    if (record.actualName) {
      if (previous?.actualName && previous.actualName !== record.actualName) return false;
      const claim = nameKey(record);
      const owners = nameOwners.get(claim) ?? new Set<string>();
      owners.add(key);
      nameOwners.set(claim, owners);
    }
    if (!previous?.actualName) attempts.set(attempt, record);
    return true;
  };
  for (const [key, index] of outputs) {
    checkOutputIndex(index);
    let record: YouTubeDirectoryWriteRecord;
    if (index.location === 'hot' && index.receiptKey === undefined) {
      record = readDirectoryWriteRecord(hot.get(key));
      if (record.phase !== 'removed') return;
      referencedHot.add(key);
    } else if (index.location === 'receipt' && typeof index.receiptKey === 'string') {
      record = readDirectoryWriteRecord(receipts.get(index.receiptKey));
      if (record.phase !== 'verified' || index.receiptKey !== receiptKey(record)) return;
    } else return;
    if (
      key !== directoryWriteKey(record) ||
      record.jobId !== index.jobId ||
      index.reservedBytes !== reservationBytes(record)
    )
      return;
    if (record.phase === 'verified') {
      const name = nameKey(record);
      if (currentNames.has(name)) return;
      currentNames.add(name);
    }
    current.set(key, record);
    const peers = jobs.get(record.jobId) ?? [];
    peers.push(record);
    if (peers.length > 2) return;
    jobs.set(record.jobId, peers);
    if (!recordAttempt(record)) return;
  }
  for (const records of jobs.values()) readDirectoryWriteRecords({ version: 1, records });
  if (referencedHot.size !== hot.size) return;
  for (const [key, raw] of receipts) {
    const receipt = readDirectoryWriteRecord(raw);
    const output = current.get(directoryWriteKey(receipt));
    if (
      !output ||
      !sameOutput(output, receipt) ||
      (receipt.attempt ?? 0) > (output.attempt ?? 0) ||
      (receipt.phase !== 'verified' && receipt.phase !== 'removed') ||
      key !== receiptKey(receipt)
    )
      return;
    if (!recordAttempt(receipt)) return;
  }
  for (const original of readDirectoryWriteRecords(state.get('journal'))) {
    const output = current.get(directoryWriteKey(original));
    if (!output || !sameOutput(output, original) || (original.attempt ?? 0) > (output.attempt ?? 0))
      return;
    if (!recordAttempt(original)) return;
  }
  const bytes = [...attempts.values()].reduce(
    (total, record) => total + reservationBytes(record),
    0,
  );
  if (
    meta.reservedBytes !== bytes ||
    meta.reservedCount !== attempts.size * 2 ||
    names.size !== nameOwners.size
  )
    return;
  for (const [key, expected] of nameOwners) {
    const owners = checkedNameOwners(names.get(key));
    if (owners.length !== expected.size || !owners.every(owner => expected.has(owner)))
      return;
  }
  return observation;
}

async function readHistorySnapshot(
  platform: HistoryPlatform,
  name: string,
  live: () => boolean,
): Promise<ConsumerObservation | undefined> {
  const listed = await platform.databases.call(platform.factory);
  if (
    !live() ||
    !Array.isArray(listed) ||
    listed.some(
      (row) =>
        typeof row?.name !== 'string' ||
        typeof row.version !== 'number' ||
        !integer(row.version) ||
        row.version < 1,
    )
  )
    return;
  const matches = listed.filter((row) => row.name === name);
  if (!matches.length) {
    const builder = createConsumerObservationBuilder();
    builder.value('directory-journal', 'absent');
    const result = builder.finish();
    return result.complete ? result : undefined;
  }
  if (matches.length !== 1 || matches[0]?.version !== 2) return;
  const database = await openHistoryDatabase(platform, name);
  try {
    if (
      !live() ||
      database.version !== 2 ||
      database.objectStoreNames.length !== STORES.length ||
      STORES.some((store) => !database.objectStoreNames.contains(store))
    )
      return;
    const tx = (wrap(database) as IDBPDatabase<ReceiptDatabase>).transaction(STORES, 'readonly');
    try {
      if (
        !tx.objectStore('outputs').indexNames.contains('job') ||
        !tx.objectStore('names').indexNames.contains('owner')
      )
        return;
      return await readTerminalHistory(tx);
    } finally {
      // Neither the observer nor its guard owns the native transaction's end.
      await tx.done;
    }
  } finally {
    database.close();
  }
}

/** Read-only Worker source. Durable cross-context changes are compared by a
 * fresh second handle. A local handle alone cannot prove that a file exists. */
export function createYouTubeDirectoryHistorySource(
  options: { dbName?: string; enforceExtensionOrigin?: boolean } = {},
) {
  if (options.enforceExtensionOrigin !== false) assertExtensionDirectoryHandleContext();
  const name = options.dbName ?? DATABASE_NAME;
  const proofs = new Map<object, HistoryWitness>();
  let reading = false;
  let pending = false;
  const platformCurrent = (platform: HistoryPlatform) =>
    globalThis.indexedDB === platform.factory &&
    platform.factory.open === platform.open &&
    platform.factory.databases === platform.databases;
  const isHistoryDomainCurrent = (handle: object): boolean => {
    const proof = proofs.get(handle);
    return !!proof && !reading && !pending && platformCurrent(proof.platform);
  };
  return {
    async observeHistoryDomain(
      read: HistoryRead,
      live: () => boolean = () => true,
    ): Promise<object | undefined> {
      if (reading || pending || proofs.size >= 16) return;
      reading = true;
      try {
        const factory = globalThis.indexedDB;
        if (!factory || typeof factory.databases !== 'function') return;
        const platform = { factory, open: factory.open, databases: factory.databases };
        const stable = () => live() && platformCurrent(platform);
        const guardedSnapshot = async () => {
          let open = true;
          let called = false;
          let repeated = false;
          let actual: ConsumerObservation | undefined;
          try {
            const returned = await read(async () => {
              if (!open || called) {
                repeated = true;
                return;
              }
              called = true;
              if (!stable() || pending) return;
              pending = true;
              try {
                actual = await readHistorySnapshot(platform, name, () => open && stable());
                return actual;
              } catch {
                return;
              } finally {
                pending = false;
              }
            });
            return !repeated && actual === returned ? actual : undefined;
          } finally {
            open = false;
          }
        };
        if (!stable()) return;
        const first = await guardedSnapshot();
        if (!first || !stable()) return;
        const fresh = await guardedSnapshot();
        if (!fresh || !stable() || !equalConsumerObservations(first, fresh)) return;
        const handle = Object.freeze(Object.create(null) as object);
        proofs.set(handle, { platform, data: fresh });
        return handle;
      } catch {
        return;
      } finally {
        reading = false;
      }
    },
    isHistoryDomainCurrent,
    sameHistoryDomain(a: object, b: object): boolean {
      const left = proofs.get(a);
      const right = proofs.get(b);
      return (
        a !== b &&
        !!left &&
        !!right &&
        isHistoryDomainCurrent(a) &&
        isHistoryDomainCurrent(b) &&
        equalConsumerObservations(left.data, right.data)
      );
    },
    releaseHistoryDomain(handle: object): void {
      proofs.delete(handle);
    },
  };
}
