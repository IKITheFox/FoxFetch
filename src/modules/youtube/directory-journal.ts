import { validateDownloadFilename } from '../downloads/download-target';
import { validateYouTubeAllocatedFilename } from './allocated-filename';

export interface YouTubeDirectoryWriteRecord {
  jobId: string;
  kind: 'merged' | 'video' | 'audio';
  handleId: string;
  requestedName: string;
  actualName?: string;
  size: number;
  /** Missing means the original attempt, for existing version-1 records. */
  attempt?: number;
  phase: 'intent' | 'allocated' | 'verified' | 'unknown' | 'removed';
}

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const JOB_ID = new RegExp(`^${UUID_PATTERN}$`, 'iu');
const HANDLE_ID = new RegExp(`^youtube-${UUID_PATTERN}$`, 'iu');

export function readDirectoryWriteRecord(
  value: unknown,
  deferAllocationBinding = false,
): YouTubeDirectoryWriteRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  const r = value as Record<string, unknown>;
  if (
    typeof r.jobId !== 'string' ||
    !JOB_ID.test(r.jobId) ||
    typeof r.handleId !== 'string' ||
    !HANDLE_ID.test(r.handleId) ||
    typeof r.kind !== 'string' ||
    !['merged', 'video', 'audio'].includes(r.kind) ||
    typeof r.phase !== 'string' ||
    !['intent', 'allocated', 'verified', 'unknown', 'removed'].includes(r.phase) ||
    !Number.isSafeInteger(r.size) ||
    Number(r.size) <= 0 ||
    (r.attempt !== undefined &&
      (!Number.isSafeInteger(r.attempt) || Number(r.attempt) < 0 || Number(r.attempt) > 1000)) ||
    typeof r.requestedName !== 'string' ||
    validateDownloadFilename(r.requestedName) !== r.requestedName ||
    (r.actualName !== undefined &&
      (typeof r.actualName !== 'string' ||
        (!deferAllocationBinding &&
          validateYouTubeAllocatedFilename(r.requestedName, r.actualName) !== r.actualName))) ||
    (['allocated', 'verified'].includes(String(r.phase)) && !r.actualName) ||
    (r.phase === 'intent' && r.actualName !== undefined)
  )
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  return {
    jobId: r.jobId,
    kind: r.kind as YouTubeDirectoryWriteRecord['kind'],
    handleId: r.handleId,
    requestedName: r.requestedName,
    ...(r.actualName === undefined ? {} : { actualName: r.actualName as string }),
    size: r.size as number,
    ...(r.attempt === undefined ? {} : { attempt: r.attempt as number }),
    phase: r.phase as YouTubeDirectoryWriteRecord['phase'],
  };
}
export const directoryWriteKey = (r: Pick<YouTubeDirectoryWriteRecord, 'jobId' | 'kind'>) =>
  `${r.jobId}:${r.kind}`;
const key = directoryWriteKey;
export function readDirectoryWriteRecords(value: unknown): YouTubeDirectoryWriteRecord[] {
  if (value === undefined) return [];
  if (!value || typeof value !== 'object') throw new Error('DIRECTORY_JOURNAL_INVALID');
  const v = value as { version?: unknown; records?: unknown };
  if (v.version !== 1 || !Array.isArray(v.records) || v.records.length > 256)
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  const records = v.records.map((record) => readDirectoryWriteRecord(record));
  if (new Set(records.map(key)).size !== records.length)
    throw new Error('DIRECTORY_JOURNAL_INVALID');
  // Validation remains complete, but does not compare every record to every
  // other record on every read/checkpoint. These indexes are call-local and
  // bounded by the existing 256-record envelope, never a persistent cache.
  const jobs = new Map<string, { handleId: string; merged: boolean }>();
  const allocations = new Map<string, Set<string>>();
  for (const record of records) {
    const job = jobs.get(record.jobId);
    if (job && (job.handleId !== record.handleId || job.merged || record.kind === 'merged'))
      throw new Error('DIRECTORY_JOURNAL_INVALID');
    if (!job)
      jobs.set(record.jobId, { handleId: record.handleId, merged: record.kind === 'merged' });
    if (record.actualName && record.phase !== 'removed') {
      let names = allocations.get(record.handleId);
      if (!names) {
        names = new Set();
        allocations.set(record.handleId, names);
      }
      if (names.has(record.actualName)) throw new Error('DIRECTORY_JOURNAL_INVALID');
      names.add(record.actualName);
    }
  }
  return records;
}

const readRecord = readDirectoryWriteRecord;
const readRecords = readDirectoryWriteRecords;
export interface DirectoryCheckpoint {
  record: YouTubeDirectoryWriteRecord;
  /** A persistent transaction revision; absent for injected version-1 storage. */
  revision?: number;
}
export interface DirectoryHistoryPage {
  records: YouTubeDirectoryWriteRecord[];
  next?: string;
}
export interface DirectoryPersistentOperations {
  getRecord(
    jobId: string,
    kind: YouTubeDirectoryWriteRecord['kind'],
  ): Promise<YouTubeDirectoryWriteRecord | undefined>;
  readJob(jobId: string): Promise<YouTubeDirectoryWriteRecord[]>;
  historyPage(options?: { after?: string; limit?: number }): Promise<DirectoryHistoryPage>;
  receiptPage(options?: { after?: string; limit?: number }): Promise<DirectoryHistoryPage>;
  checkpoint(
    value: YouTubeDirectoryWriteRecord,
    options?: { createOnly?: boolean; revision?: number; initialize?: boolean },
  ): Promise<DirectoryCheckpoint>;
  retry(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint>;
  beginRecheck(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint>;
  resumeIntent(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint>;
}

/** Private allocation ownership, not a file-success proof or permission grant.
 * The caller must establish real file state before recording verified/removed. */
export class YouTubeDirectoryJournal {
  private queue: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly storage: {
      read(): Promise<unknown>;
      write(value: unknown): Promise<void>;
      /** Production stores must atomically read, validate and update across contexts. */
      update?(change: (value: unknown) => unknown): Promise<void>;
      persistent?: DirectoryPersistentOperations;
    },
  ) {}

  read(): Promise<YouTubeDirectoryWriteRecord[]> {
    return this.enqueue(async () => readRecords(await this.storage.read()));
  }

  /** Point/job reads include archived receipts; read() deliberately stays hot-only. */
  get(jobId: string, kind: YouTubeDirectoryWriteRecord['kind']) {
    return this.storage.persistent
      ? this.enqueue(() => this.storage.persistent!.getRecord(jobId, kind))
      : this.read().then((records) => records.find((r) => r.jobId === jobId && r.kind === kind));
  }

  readJob(jobId: string): Promise<YouTubeDirectoryWriteRecord[]> {
    return this.storage.persistent
      ? this.enqueue(() => this.storage.persistent!.readJob(jobId))
      : this.read().then((records) => records.filter((r) => r.jobId === jobId));
  }

  historyPage(options: { after?: string; limit?: number } = {}): Promise<DirectoryHistoryPage> {
    const { after } = options;
    const limit = options.limit ?? 256;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      return Promise.reject(new Error('DIRECTORY_HISTORY_LIMIT_INVALID'));
    if (this.storage.persistent)
      return this.enqueue(() => this.storage.persistent!.historyPage(
        after === undefined ? { limit } : { after, limit },
      ));
    return this.read().then((records) => {
      // The cursor and IndexedDB keys both use code-unit order.
      const ordered = records.sort((a, b) => {
        const left = key(a);
        const right = key(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      const remaining = ordered.filter((r) => after === undefined || key(r) > after);
      const page = remaining.slice(0, limit);
      return { records: page, ...(remaining.length > limit ? { next: key(page.at(-1)!) } : {}) };
    });
  }

  /** Immutable attempt proofs, separate from the current output projection. */
  receiptPage(options: { after?: string; limit?: number } = {}): Promise<DirectoryHistoryPage> {
    const { after } = options;
    const limit = options.limit ?? 256;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      return Promise.reject(new Error('DIRECTORY_HISTORY_LIMIT_INVALID'));
    return this.storage.persistent
      ? this.enqueue(() => this.storage.persistent!.receiptPage(
          after === undefined ? { limit } : { after, limit },
        ))
      : Promise.resolve({ records: [] });
  }

  async reserveSave(
    value: YouTubeDirectoryWriteRecord,
    initialize = true,
  ): Promise<DirectoryCheckpoint> {
    const record = readRecord(value);
    if (this.storage.persistent)
      return this.enqueue(() =>
        this.storage.persistent!.checkpoint(record, { createOnly: true, initialize }),
      );
    await this.put(record, { createOnly: true });
    return { record };
  }

  async checkpoint(
    value: YouTubeDirectoryWriteRecord,
    revision?: number,
  ): Promise<DirectoryCheckpoint> {
    const record = readRecord(value, true);
    if (this.storage.persistent)
      return this.enqueue(() =>
        this.storage.persistent!.checkpoint(record, revision === undefined ? {} : { revision }),
      );
    await this.put(record);
    return { record };
  }

  async retryCheckpoint(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint> {
    const record = readRecord(value);
    if (this.storage.persistent) return this.enqueue(() => this.storage.persistent!.retry(record));
    return { record: await this.reserveRetry(record) };
  }

  async beginRecheck(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint> {
    const record = readRecord(value);
    if (this.storage.persistent)
      return this.enqueue(() => this.storage.persistent!.beginRecheck(record));
    // Injected v1 stores keep their existing semantics; no cross-context CAS is claimed.
    return { record };
  }

  async resumeIntent(value: YouTubeDirectoryWriteRecord): Promise<DirectoryCheckpoint> {
    const record = readRecord(value);
    if (this.storage.persistent)
      return this.enqueue(() => this.storage.persistent!.resumeIntent(record));
    const current = await this.get(record.jobId, record.kind);
    if (
      !current ||
      current.phase !== 'intent' ||
      JSON.stringify(current) !== JSON.stringify(record)
    )
      throw new Error('DIRECTORY_RETRY_REJECTED');
    return { record: current };
  }

  /** Explicit retry reservation. Atomically replace only the exact, confirmed
   * removed attempt. No filesystem operation occurs here; unknown outputs must
   * be reconciled instead. Old callbacks remain fenced by the attempt number. */
  async reserveRetry(value: YouTubeDirectoryWriteRecord): Promise<YouTubeDirectoryWriteRecord> {
    const expected = readRecord(value);
    if (this.storage.persistent)
      return (await this.enqueue(() => this.storage.persistent!.retry(expected))).record;
    if (expected.phase !== 'removed' || !expected.actualName || (expected.attempt ?? 0) >= 1000)
      throw new Error('DIRECTORY_RETRY_REJECTED');
    const next: YouTubeDirectoryWriteRecord = {
      jobId: expected.jobId,
      kind: expected.kind,
      handleId: expected.handleId,
      requestedName: expected.requestedName,
      size: expected.size,
      attempt: (expected.attempt ?? 0) + 1,
      phase: 'intent',
    };
    await this.enqueue(async () => {
      const change = (value: unknown) => {
        const records = readRecords(value);
        const index = records.findIndex((record) => key(record) === key(expected));
        const previous = records[index];
        if (
          !previous ||
          previous.phase !== 'removed' ||
          previous.handleId !== expected.handleId ||
          previous.requestedName !== expected.requestedName ||
          previous.size !== expected.size ||
          previous.actualName !== expected.actualName ||
          (previous.attempt ?? 0) !== (expected.attempt ?? 0)
        )
          throw new Error('DIRECTORY_RETRY_REJECTED');
        records[index] = next;
        const payload = { version: 1, records };
        readRecords(payload);
        return payload;
      };
      if (this.storage.update) await this.storage.update(change);
      else await this.storage.write(change(await this.storage.read()));
    });
    return { ...next };
  }

  async put(
    value: YouTubeDirectoryWriteRecord,
    options: { createOnly?: boolean } = {},
  ): Promise<void> {
    // Snapshot scalar ownership now; compare an existing reservation before
    // canonical admission so identity changes keep their original error. The
    // complete payload below still binds every actual name before any write.
    const incoming = readRecord(value, true);
    const createOnly = options.createOnly === true;
    if (this.storage.persistent) {
      await this.enqueue(() =>
        this.storage.persistent!.checkpoint(incoming, { createOnly, initialize: createOnly }),
      );
      return;
    }
    return this.enqueue(async () => {
      const change = (value: unknown) => {
        const records = readRecords(value);
        const index = records.findIndex((r) => key(r) === key(incoming));
        if (createOnly && index !== -1) throw new Error('DIRECTORY_SAVE_ALREADY_REGISTERED');
        if (index === -1) {
          if (incoming.phase !== 'intent' || (incoming.attempt ?? 0) !== 0 || records.length >= 256)
            throw new Error('DIRECTORY_JOURNAL_START_REJECTED');
          records.push(incoming);
        } else {
          const previous = records[index]!;
          if (
            previous.handleId !== incoming.handleId ||
            previous.requestedName !== incoming.requestedName ||
            previous.size !== incoming.size ||
            (previous.attempt ?? 0) !== (incoming.attempt ?? 0) ||
            (previous.actualName !== undefined && previous.actualName !== incoming.actualName)
          )
            throw new Error('DIRECTORY_JOURNAL_IDENTITY_CHANGED');
          const next = {
            intent: ['intent', 'allocated', 'unknown', 'removed'],
            allocated: ['allocated', 'verified', 'unknown', 'removed'],
            verified: ['verified', 'unknown'],
            unknown: ['unknown', 'verified', 'removed'],
            removed: ['removed'],
          }[previous.phase];
          if (!next.includes(incoming.phase))
            throw new Error('DIRECTORY_JOURNAL_TRANSITION_REJECTED');
          records[index] = incoming;
        }
        const payload = { version: 1, records };
        readRecords(payload);
        return payload;
      };
      if (this.storage.update) await this.storage.update(change);
      else await this.storage.write(change(await this.storage.read()));
    });
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }
}
