import { openDB, wrap, type DBSchema, type IDBPDatabase } from 'idb';
import type { DownloadRecord } from '../../shared/types';
import type { MergeFailureDetail } from '../merge/types';
import {
  isMergeProgressOperationId,
  type CustomDirectoryOutputKind,
  type CustomDirectorySaveOutcome,
} from '../jobs/offscreen-protocol';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import { assertExtensionDirectoryHandleContext } from './directory-handle-store';
import { validateDownloadFilename } from './download-target';

export interface CustomSaveOutput {
  kind: CustomDirectoryOutputKind;
  fileName: string;
  expectedSizeBytes: number;
  record: DownloadRecord;
}

export interface CustomSaveSeparateGroupOutput {
  kind: 'video' | 'audio';
  state: 'failed' | 'starting' | 'downloading' | 'complete' | 'interrupted';
  outputSizeBytes?: number;
  recordId?: string;
  downloadId?: number;
  error?: string;
  failure?: MergeFailureDetail;
}

export interface CustomSaveSeparateGroup {
  jobId: string;
  outputs: {
    video: CustomSaveSeparateGroupOutput;
    audio: CustomSaveSeparateGroupOutput;
  };
}

export interface CustomSaveRequest {
  version: 2;
  jobId: string;
  requestId: string;
  receiptId: string;
  ownerKey: string;
  progressOperationId?: string;
  handleId: string;
  mode: 'merge' | 'separate';
  outputs: Partial<Record<CustomDirectoryOutputKind, CustomSaveOutput>>;
  separateGroup?: CustomSaveSeparateGroup;
}

export interface CustomSaveEntry extends CustomSaveRequest {
  phase: 'prepared' | 'writing' | 'received' | 'settled';
  createdAt: number;
  updatedAt: number;
  receipt?: { outcomes: CustomDirectorySaveOutcome[]; receivedAt: number };
}

export type CustomSaveJournalErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RECORD'
  | 'REQUEST_MISMATCH'
  | 'NOT_FOUND'
  | 'INVALID_PHASE'
  | 'CAPACITY'
  | 'CLOSED';

export class CustomSaveJournalError extends Error {
  constructor(
    readonly code: CustomSaveJournalErrorCode,
    message = code,
  ) {
    super(message);
    this.name = 'CustomSaveJournalError';
  }
}

export interface CustomSaveJournalLimits {
  maxUnsettledEntries: number;
  maxSettledEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  maxOutcomeBytes: number;
}

interface JournalDatabase extends DBSchema {
  entries: { key: string; value: unknown };
}

export const CUSTOM_SAVE_JOURNAL_DB_NAME = 'foxfetch-custom-save-journal';
const DEFAULT_LIMITS: CustomSaveJournalLimits = {
  maxUnsettledEntries: 64,
  maxSettledEntries: 128,
  maxEntryBytes: 32 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
  maxOutcomeBytes: 2 * 1024,
};
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;
const HANDLE_ID = /^[a-z\d][a-z\d_-]{0,63}$/iu;
const KINDS = ['merge', 'video', 'audio'] as const;
const RECEIPT_ENVELOPE_BYTES = 256;
const MAX_REQUESTED_FILENAME_LENGTH = 120;
// createUniqueDirectoryFile tries indices 0..9999: the longest suffix is " (9999)".
const MAX_COMMITTED_FILENAME_LENGTH = MAX_REQUESTED_FILENAME_LENGTH + 7;
const encoder = new TextEncoder();
type Plain = Record<string, unknown>;

function fail(code: CustomSaveJournalErrorCode): never {
  throw new CustomSaveJournalError(code);
}

function plain(value: unknown): value is Plain {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value: Plain, required: string[], optional: string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(value, key))) fail('INVALID_INPUT');
  if (Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !allowed.has(key))) {
    fail('INVALID_INPUT');
  }
}

function string(value: unknown, maximum = 256): string {
  if (typeof value !== 'string' || !value || value.length > maximum) {
    fail('INVALID_INPUT');
  }
  for (const character of value) if (character.codePointAt(0)! <= 0x1f) fail('INVALID_INPUT');
  return value;
}

function integer(value: unknown, positive = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    fail('INVALID_INPUT');
  }
  return value;
}

function filename(value: unknown): string {
  const name = string(value, MAX_REQUESTED_FILENAME_LENGTH);
  try {
    return validateDownloadFilename(name);
  } catch {
    return fail('INVALID_INPUT');
  }
}

function committedFilename(value: unknown, requested: string, firstReceipt: boolean): string {
  const actual = string(value, MAX_COMMITTED_FILENAME_LENGTH);
  // Older receipts validated short basenames without binding the suffix. Keep
  // them readable for exact replay only. A new success must match the actual
  // allocator regardless of whether it crosses the requested length limit.
  if (actual.length <= MAX_REQUESTED_FILENAME_LENGTH) {
    filename(actual);
    if (!firstReceipt || actual === requested) return actual;
  }
  const original = filename(requested);
  const split = original.lastIndexOf('.');
  const stem = split <= 0 ? original : original.slice(0, split);
  const extension = split <= 0 ? '' : original.slice(split);
  const prefix = `${stem} (`,
    suffix = `)${extension}`;
  if (!actual.startsWith(prefix) || !actual.endsWith(suffix)) fail('INVALID_INPUT');
  const index = actual.slice(prefix.length, actual.length - suffix.length);
  if (!/^[1-9]\d{0,3}$/u.test(index)) fail('INVALID_INPUT');
  if (actual !== `${stem} (${index})${extension}`) fail('INVALID_INPUT');
  return actual;
}

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value)).byteLength;
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function redactDiagnosticText(value: string): string {
  return value.replace(/https?:\/\/[^\s"'<>]+/giu, (url) =>
    url.length >= '[media-source]'.length ? '[media-source]' : '[url]',
  );
}

function redactDiagnostics(value: unknown): unknown {
  if (typeof value === 'string') return redactDiagnosticText(value);
  if (Array.isArray(value)) return value.map(redactDiagnostics);
  if (!plain(value)) return value;
  const result: Plain = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, { value: redactDiagnostics(value[key]), enumerable: true });
  }
  return result;
}

function boundedJson(value: unknown, maximum: number, maximumDepth = 8): unknown {
  let budget = maximum;
  const charge = (bytes: number) => {
    budget -= bytes;
    if (budget < 0) fail('INVALID_INPUT');
  };
  const walk = (item: unknown, depth: number): unknown => {
    if (depth > maximumDepth || budget < 0) fail('INVALID_INPUT');
    if (item === null || typeof item === 'boolean') {
      charge(JSON.stringify(item).length);
      return item;
    }
    if (typeof item === 'number' && Number.isFinite(item)) {
      charge(JSON.stringify(item).length);
      return item;
    }
    if (typeof item === 'string' && item.length <= maximum) {
      charge(encoder.encode(JSON.stringify(item)).byteLength);
      return item;
    }
    if (Array.isArray(item) && item.length <= 64) {
      charge(2);
      return item.map((child, index) => {
        if (index > 0) charge(1);
        return walk(child, depth + 1);
      });
    }
    if (!plain(item)) fail('INVALID_INPUT');
    const keys = Reflect.ownKeys(item);
    if (keys.length > 64 || keys.some((key) => typeof key !== 'string')) fail('INVALID_INPUT');
    const result: Plain = {};
    charge(2);
    for (const [index, key] of (keys as string[]).sort().entries()) {
      // Typed diagnostic field names cannot be URLs. Preserve unknown records
      // rather than inventing renamed/colliding diagnostic schema fields.
      if (/https?:\/\//iu.test(key)) fail('INVALID_INPUT');
      charge(encoder.encode(JSON.stringify(key)).byteLength + 1 + (index > 0 ? 1 : 0));
      Object.defineProperty(result, key, { value: walk(item[key], depth + 1), enumerable: true });
    }
    return result;
  };
  const result = walk(value, 0);
  if (jsonBytes(result) > maximum) fail('INVALID_INPUT');
  return result;
}

/** Own a receipt synchronously within the journal's existing input envelope.
 * Semantic/result matching still happens against the durable request in IDB. */
export function captureCustomSaveOutcomeSnapshot(
  value: unknown,
  maximumOutcomeBytes = DEFAULT_LIMITS.maxOutcomeBytes,
): CustomDirectorySaveOutcome[] {
  integer(maximumOutcomeBytes, true);
  if (maximumOutcomeBytes <= 128 || !Array.isArray(value) || value.length < 1 || value.length > 2)
    fail('INVALID_INPUT');
  return boundedJson(
    value,
    maximumOutcomeBytes * 2 + RECEIPT_ENVELOPE_BYTES,
    // Array -> outcome adds two structural levels. Per-failure semantic
    // validation still applies its original depth=8 without this wrapper.
    10,
  ) as CustomDirectorySaveOutcome[];
}

function failure(value: unknown, maximum: number): MergeFailureDetail {
  if (!plain(value)) fail('INVALID_INPUT');
  exactKeys(
    value,
    ['code', 'message', 'retryable', 'canDownloadSeparately'],
    [
      'reason',
      'stage',
      'timeline',
      'sourceTimeline',
      'network',
      'configuration',
      'drmSignals',
      'httpStatus',
      'dynamicRangeCapability',
    ],
  );
  string(value.code, 64);
  string(value.message, maximum);
  if (typeof value.retryable !== 'boolean' || typeof value.canDownloadSeparately !== 'boolean') {
    fail('INVALID_INPUT');
  }
  // Validate the original first; redaction must not admit over-budget input.
  return redactDiagnostics(boundedJson(value, maximum)) as MergeFailureDetail;
}

function downloadRecord(value: unknown): DownloadRecord {
  if (!plain(value)) fail('INVALID_INPUT');
  exactKeys(
    value,
    ['id', 'assetId', 'filename', 'url', 'kind', 'state', 'createdAt', 'updatedAt'],
    ['error'],
  );
  const url = string(value.url, 256);
  if (!/^chrome-extension:\/\/[a-z\d_-]+\/offscreen\.html$/iu.test(url)) fail('INVALID_INPUT');
  if (value.kind !== 'video' && value.kind !== 'audio') fail('INVALID_INPUT');
  if (
    typeof value.state !== 'string' ||
    !['queued', 'downloading', 'complete', 'interrupted'].includes(value.state)
  )
    fail('INVALID_INPUT');
  return {
    id: string(value.id),
    assetId: string(value.assetId, 512),
    filename: string(value.filename, 512),
    url,
    kind: value.kind,
    state: value.state as DownloadRecord['state'],
    createdAt: integer(value.createdAt),
    updatedAt: integer(value.updatedAt),
    ...(value.error === undefined
      ? {}
      : { error: redactDiagnosticText(string(value.error, 2048)) }),
  };
}

function groupOutput(
  value: unknown,
  kind: 'video' | 'audio',
  maximum: number,
): CustomSaveSeparateGroupOutput {
  if (!plain(value)) fail('INVALID_INPUT');
  exactKeys(
    value,
    ['kind', 'state'],
    ['outputSizeBytes', 'recordId', 'downloadId', 'error', 'failure'],
  );
  if (
    value.kind !== kind ||
    typeof value.state !== 'string' ||
    !['failed', 'starting', 'downloading', 'complete', 'interrupted'].includes(value.state)
  ) {
    fail('INVALID_INPUT');
  }
  return {
    kind,
    state: value.state as CustomSaveSeparateGroupOutput['state'],
    ...(value.outputSizeBytes === undefined
      ? {}
      : { outputSizeBytes: integer(value.outputSizeBytes, true) }),
    ...(value.recordId === undefined ? {} : { recordId: string(value.recordId) }),
    ...(value.downloadId === undefined ? {} : { downloadId: integer(value.downloadId, true) }),
    ...(value.error === undefined
      ? {}
      : { error: redactDiagnosticText(string(value.error, maximum)) }),
    ...(value.failure === undefined ? {} : { failure: failure(value.failure, maximum) }),
  };
}

function request(value: unknown, maximum: number): CustomSaveRequest {
  if (!plain(value)) fail('INVALID_INPUT');
  exactKeys(
    value,
    ['version', 'jobId', 'requestId', 'receiptId', 'ownerKey', 'handleId', 'mode', 'outputs'],
    ['separateGroup', 'progressOperationId'],
  );
  if (value.version !== 2 || (value.mode !== 'merge' && value.mode !== 'separate'))
    fail('INVALID_INPUT');
  if (value.progressOperationId !== undefined && !isMergeProgressOperationId(value.progressOperationId))
    fail('INVALID_INPUT');
  const requestId = string(value.requestId, 36);
  const receiptId = string(value.receiptId, 36);
  const handleId = string(value.handleId, 64);
  const ownerKey = string(value.ownerKey, 4096);
  if (!UUID.test(requestId) || !UUID.test(receiptId) || !HANDLE_ID.test(handleId))
    fail('INVALID_INPUT');
  if (/[a-z][a-z\d+.-]*:\/\//iu.test(ownerKey)) fail('INVALID_INPUT');
  if (!plain(value.outputs)) fail('INVALID_INPUT');
  const keys = Object.keys(value.outputs);
  exactKeys(value.outputs, [], [...KINDS]);
  if (
    !keys.length ||
    (value.mode === 'merge' ? keys.length !== 1 || keys[0] !== 'merge' : keys.includes('merge'))
  ) {
    fail('INVALID_INPUT');
  }
  const outputs: CustomSaveRequest['outputs'] = {};
  for (const kind of KINDS) {
    if (!Object.hasOwn(value.outputs, kind)) continue;
    const output = value.outputs[kind];
    if (!plain(output)) fail('INVALID_INPUT');
    exactKeys(output, ['kind', 'fileName', 'expectedSizeBytes', 'record']);
    if (output.kind !== kind) fail('INVALID_INPUT');
    const record = downloadRecord(output.record);
    if (record.kind !== (kind === 'audio' ? 'audio' : 'video')) fail('INVALID_INPUT');
    outputs[kind] = {
      kind,
      fileName: filename(output.fileName),
      expectedSizeBytes: integer(output.expectedSizeBytes, true),
      record,
    };
  }
  const recordIds = Object.values(outputs).map((output) => output.record.id);
  if (new Set(recordIds).size !== recordIds.length) fail('INVALID_INPUT');
  const result: CustomSaveRequest = {
    version: 2,
    jobId: string(value.jobId),
    requestId,
    receiptId,
    ownerKey,
    ...(value.progressOperationId === undefined ? {} : { progressOperationId: value.progressOperationId }),
    handleId,
    mode: value.mode,
    outputs,
  };
  if (value.mode === 'merge') {
    if (value.separateGroup !== undefined) fail('INVALID_INPUT');
  } else {
    const group = value.separateGroup;
    if (!plain(group)) fail('INVALID_INPUT');
    exactKeys(group, ['jobId', 'outputs']);
    if (group.jobId !== result.jobId || !plain(group.outputs)) fail('INVALID_INPUT');
    exactKeys(group.outputs, ['video', 'audio']);
    result.separateGroup = {
      jobId: result.jobId,
      outputs: {
        video: groupOutput(group.outputs.video, 'video', maximum),
        audio: groupOutput(group.outputs.audio, 'audio', maximum),
      },
    };
    for (const kind of ['video', 'audio'] as const) {
      const output = outputs[kind],
        template = result.separateGroup.outputs[kind];
      if (
        output &&
        ((template.recordId !== undefined && template.recordId !== output.record.id) ||
          (template.outputSizeBytes !== undefined &&
            template.outputSizeBytes !== output.expectedSizeBytes))
      ) {
        fail('INVALID_INPUT');
      }
    }
  }
  return result;
}

function outcomes(
  value: unknown,
  expected: CustomSaveRequest,
  maximum: number,
  firstReceipt = false,
): CustomDirectorySaveOutcome[] {
  if (!Array.isArray(value) || value.length !== Object.keys(expected.outputs).length)
    fail('INVALID_INPUT');
  const byKind = new Map<CustomDirectoryOutputKind, CustomDirectorySaveOutcome>();
  for (const item of value) {
    if (!plain(item) || !KINDS.includes(item.kind as CustomDirectoryOutputKind))
      fail('INVALID_INPUT');
    const kind = item.kind as CustomDirectoryOutputKind;
    const output = expected.outputs[kind];
    if (!output || byKind.has(kind)) fail('INVALID_INPUT');
    if (item.status === 'completed') {
      exactKeys(item, ['status', 'kind', 'fileName', 'sizeBytes']);
      const actualName = committedFilename(item.fileName, output.fileName, firstReceipt);
      if (integer(item.sizeBytes, true) !== output.expectedSizeBytes) {
        fail('REQUEST_MISMATCH');
      }
      byKind.set(kind, {
        status: 'completed',
        kind,
        fileName: actualName,
        sizeBytes: output.expectedSizeBytes,
      });
    } else if (item.status === 'failed') {
      exactKeys(item, ['status', 'kind', 'failure']);
      byKind.set(kind, { status: 'failed', kind, failure: failure(item.failure, maximum - 64) });
    } else {
      fail('INVALID_INPUT');
    }
    if (jsonBytes(byKind.get(kind)) > maximum) fail('CAPACITY');
  }
  return KINDS.flatMap((kind) => (byKind.has(kind) ? [byKind.get(kind)!] : []));
}

function entry(value: unknown, key: string, maximum: number): CustomSaveEntry {
  try {
    if (!plain(value)) fail('INVALID_INPUT');
    exactKeys(
      value,
      [
        'version',
        'jobId',
        'requestId',
        'receiptId',
        'ownerKey',
        'handleId',
        'mode',
        'outputs',
        'phase',
        'createdAt',
        'updatedAt',
      ],
      ['separateGroup', 'receipt', 'progressOperationId'],
    );
    const { phase, createdAt, updatedAt, receipt, ...body } = value;
    const parsed = request(body, maximum);
    if (
      parsed.jobId !== key ||
      typeof phase !== 'string' ||
      !['prepared', 'writing', 'received', 'settled'].includes(phase)
    ) {
      fail('INVALID_INPUT');
    }
    const created = integer(createdAt);
    const updated = integer(updatedAt);
    if (updated < created) fail('INVALID_INPUT');
    const result: CustomSaveEntry = {
      ...parsed,
      phase: phase as CustomSaveEntry['phase'],
      createdAt: created,
      updatedAt: updated,
    };
    if (phase === 'prepared' || phase === 'writing') {
      if (receipt !== undefined) fail('INVALID_INPUT');
    } else {
      if (!plain(receipt)) fail('INVALID_INPUT');
      exactKeys(receipt, ['outcomes', 'receivedAt']);
      const receivedAt = integer(receipt.receivedAt);
      if (receivedAt < created || receivedAt > updated) fail('INVALID_INPUT');
      result.receipt = { outcomes: outcomes(receipt.outcomes, parsed, maximum), receivedAt };
    }
    return result;
  } catch {
    return fail('INVALID_RECORD');
  }
}

function entryRequest(value: CustomSaveEntry): CustomSaveRequest {
  return {
    version: value.version,
    jobId: value.jobId,
    requestId: value.requestId,
    receiptId: value.receiptId,
    ownerKey: value.ownerKey,
    ...(value.progressOperationId === undefined ? {} : { progressOperationId: value.progressOperationId }),
    handleId: value.handleId,
    mode: value.mode,
    outputs: value.outputs,
    ...(value.separateGroup === undefined ? {} : { separateGroup: value.separateGroup }),
  };
}

export interface CustomSaveJournalOptions {
  dbName?: string;
  now?: () => number;
  enforceExtensionOrigin?: boolean;
  origin?: string;
  limits?: Partial<CustomSaveJournalLimits>;
}

/** Metadata only. The atomic prepared -> writing fence never authorizes a replay. */
export class CustomSaveJournal {
  private readonly dbName: string;
  private readonly now: () => number;
  private readonly limits: CustomSaveJournalLimits;
  private database: Promise<IDBPDatabase<JournalDatabase>> | undefined;
  private closed = false;
  private closing?: Promise<void>;

  constructor(options: CustomSaveJournalOptions = {}) {
    if (options.enforceExtensionOrigin !== false)
      assertExtensionDirectoryHandleContext(options.origin);
    this.dbName = options.dbName ?? CUSTOM_SAVE_JOURNAL_DB_NAME;
    this.now = options.now ?? Date.now;
    this.limits = { ...DEFAULT_LIMITS, ...options.limits };
    for (const limit of Object.values(this.limits)) integer(limit, true);
    if (this.limits.maxOutcomeBytes <= 128) fail('INVALID_INPUT');
  }

  private db(): Promise<IDBPDatabase<JournalDatabase>> {
    if (this.closed) fail('CLOSED');
    if (!this.database) {
      const pending = openDB<JournalDatabase>(this.dbName, 1, {
        upgrade(db) {
          if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries');
        },
        blocking: () => {
          if (this.database === pending) this.database = undefined;
          void pending.then(
            (db) => db.close(),
            () => undefined,
          );
        },
        terminated: () => {
          if (this.database === pending) this.database = undefined;
        },
      });
      this.database = pending;
      void pending.catch(() => {
        if (this.database === pending) this.database = undefined;
      });
    }
    return this.database;
  }

  private timestamp(previous = 0): number {
    return Math.max(previous, integer(this.now()));
  }

  private accountedBytes(value: CustomSaveEntry): number {
    const size = jsonBytes(value);
    if (value.phase === 'settled') return size;
    const base = jsonBytes({
      ...entryRequest(value),
      phase: 'prepared',
      createdAt: value.createdAt,
      updatedAt: value.updatedAt,
    });
    return Math.max(
      size,
      base +
        Object.keys(value.outputs).length * this.limits.maxOutcomeBytes +
        RECEIPT_ENVELOPE_BYTES,
    );
  }

  private assertEntrySize(value: CustomSaveEntry): void {
    if (this.accountedBytes(value) > this.limits.maxEntryBytes) fail('CAPACITY');
  }

  private async change(
    jobId: string,
    update: (current: CustomSaveEntry | undefined) => CustomSaveEntry,
    admit = false,
  ): Promise<CustomSaveEntry> {
    const db = await this.db();
    if (this.closed) fail('CLOSED');
    const tx = db.transaction('entries', 'readwrite', { durability: 'strict' });
    try {
      const raw = await tx.store.get(jobId);
      const exists = raw !== undefined || (await tx.store.getKey(jobId)) !== undefined;
      const current = exists ? entry(raw, jobId, this.limits.maxOutcomeBytes) : undefined;
      const next = update(current);
      this.assertEntrySize(next);
      if (current && same(current, next)) {
        await tx.done;
        return current;
      }
      if (admit) {
        const entries: CustomSaveEntry[] = [];
        let cursor = await tx.store.openCursor();
        while (cursor) {
          if (cursor.key !== jobId)
            entries.push(entry(cursor.value, cursor.key, this.limits.maxOutcomeBytes));
          cursor = await cursor.continue();
        }
        entries.push(next);
        const remove = this.admissionVictims(entries, jobId);
        for (const victim of remove) await tx.store.delete(victim);
      }
      await tx.store.put(next, jobId);
      await tx.done;
      return next;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* The request may already have aborted the transaction. */
      }
      await tx.done.catch(() => undefined);
      throw error;
    }
  }

  private admissionVictims(entries: CustomSaveEntry[], keep: string): string[] {
    const active = entries.filter((value) => value.phase !== 'settled');
    if (active.length > this.limits.maxUnsettledEntries) fail('CAPACITY');
    let total = entries.reduce((sum, value) => sum + this.accountedBytes(value), 0);
    let settledCount = entries.length - active.length;
    const settled = entries
      .filter((value) => value.phase === 'settled' && value.jobId !== keep)
      .sort(
        (left, right) => left.updatedAt - right.updatedAt || left.jobId.localeCompare(right.jobId),
      );
    const victims: string[] = [];
    for (const value of settled) {
      if (settledCount <= this.limits.maxSettledEntries && total <= this.limits.maxTotalBytes)
        break;
      victims.push(value.jobId);
      settledCount -= 1;
      total -= this.accountedBytes(value);
    }
    if (settledCount > this.limits.maxSettledEntries || total > this.limits.maxTotalBytes)
      fail('CAPACITY');
    return victims;
  }

  async prepare(value: CustomSaveRequest): Promise<CustomSaveEntry> {
    const snapshot = request(value, this.limits.maxOutcomeBytes);
    const time = this.timestamp();
    const prepared: CustomSaveEntry = {
      ...snapshot,
      phase: 'prepared',
      createdAt: time,
      updatedAt: time,
    };
    this.assertEntrySize(prepared);
    return this.change(
      snapshot.jobId,
      (current) => {
        if (!current) return prepared;
        if (current.requestId === snapshot.requestId) {
          if (!same(entryRequest(current), snapshot)) fail('REQUEST_MISMATCH');
          return current;
        }
        if (current.receiptId === snapshot.receiptId || current.phase !== 'settled')
          fail('REQUEST_MISMATCH');
        return prepared;
      },
      true,
    );
  }

  async read(jobId: string): Promise<CustomSaveEntry | undefined> {
    const key = string(jobId);
    const db = await this.db();
    if (this.closed) fail('CLOSED');
    const tx = db.transaction('entries', 'readonly');
    try {
      const [raw, found] = await Promise.all([tx.store.get(key), tx.store.getKey(key)]);
      await tx.done;
      return found === undefined ? undefined : entry(raw, key, this.limits.maxOutcomeBytes);
    } catch (error) {
      await tx.done.catch(() => undefined);
      throw error;
    }
  }

  /** Unknown records block the batch, and remain untouched for explicit repair. */
  async list(): Promise<CustomSaveEntry[]> {
    const db = await this.db();
    if (this.closed) fail('CLOSED');
    const tx = db.transaction('entries', 'readonly');
    const result: CustomSaveEntry[] = [];
    try {
      let cursor = await tx.store.openCursor();
      while (cursor) {
        result.push(entry(cursor.value, cursor.key, this.limits.maxOutcomeBytes));
        cursor = await cursor.continue();
      }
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

  async begin(
    jobId: string,
    requestId: string,
    handleId: string,
    fileNames: Partial<Record<CustomDirectoryOutputKind, string>>,
    progressOperationId?: string,
  ): Promise<{ entry: CustomSaveEntry; canWrite: boolean }> {
    const key = string(jobId);
    const id = string(requestId, 36);
    const handle = string(handleId, 64);
    if (!plain(fileNames)) fail('INVALID_INPUT');
    exactKeys(fileNames, [], [...KINDS]);
    const names: typeof fileNames = {};
    for (const kind of KINDS)
      if (Object.hasOwn(fileNames, kind)) names[kind] = filename(fileNames[kind]);
    let canWrite = false;
    const result = await this.change(key, (current) => {
      if (!current) fail('NOT_FOUND');
      const expected = Object.fromEntries(
        KINDS.filter((kind) => current.outputs[kind]).map((kind) => [
          kind,
          current.outputs[kind]!.fileName,
        ]),
      );
      if (current.requestId !== id || current.handleId !== handle || !same(expected, names))
        fail('REQUEST_MISMATCH');
      if (current.phase !== 'prepared') return current;
      if (current.progressOperationId !== progressOperationId) fail('REQUEST_MISMATCH');
      canWrite = true;
      return { ...current, phase: 'writing', updatedAt: this.timestamp(current.updatedAt) };
    });
    return { entry: result, canWrite };
  }

  async receive(
    jobId: string,
    requestId: string,
    receiptId: string,
    value: CustomDirectorySaveOutcome[],
  ): Promise<CustomSaveEntry> {
    const key = string(jobId);
    const id = string(requestId, 36);
    const receiptKey = string(receiptId, 36);
    // Capture before the first await: callers cannot mutate a receipt queued behind IDB.
    const snapshot = captureCustomSaveOutcomeSnapshot(value, this.limits.maxOutcomeBytes);
    return this.change(key, (current) => {
      if (!current) fail('NOT_FOUND');
      if (current.requestId !== id || current.receiptId !== receiptKey) fail('REQUEST_MISMATCH');
      const received = outcomes(snapshot, current, this.limits.maxOutcomeBytes, current.phase === 'writing');
      if (current.phase === 'received' || current.phase === 'settled') {
        if (!same(current.receipt!.outcomes, received)) fail('REQUEST_MISMATCH');
        return current;
      }
      if (current.phase !== 'writing') fail('INVALID_PHASE');
      const time = this.timestamp(current.updatedAt);
      return {
        ...current,
        phase: 'received',
        updatedAt: time,
        receipt: { outcomes: received, receivedAt: time },
      };
    });
  }

  async settle(jobId: string, requestId: string, receiptId: string): Promise<CustomSaveEntry> {
    const key = string(jobId);
    const id = string(requestId, 36);
    const receiptKey = string(receiptId, 36);
    return this.change(
      key,
      (current) => {
        if (!current) fail('NOT_FOUND');
        if (current.requestId !== id || current.receiptId !== receiptKey) fail('REQUEST_MISMATCH');
        if (current.phase === 'settled') return current;
        if (current.phase !== 'received') fail('INVALID_PHASE');
        return { ...current, phase: 'settled', updatedAt: this.timestamp(current.updatedAt) };
      },
      true,
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    if (!this.closing) {
      const pending = this.database;
      this.database = undefined;
      this.closing = pending
        ? pending.then(
            (db) => db.close(),
            () => undefined,
          )
        : Promise.resolve();
    }
    await this.closing;
  }
}

type HistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
type HistoryPlatform = Pick<IDBFactory, 'databases' | 'open'> & { factory: IDBFactory };
type HistorySnapshot =
  { kind: 'absent' } | { kind: 'present'; rows: readonly ConsumerObservation[] };
type HistoryWitness = { platform: HistoryPlatform; snapshot: HistorySnapshot };

function sameHistorySnapshot(left: HistorySnapshot, right: HistorySnapshot): boolean {
  if (left.kind === 'absent') return right.kind === 'absent';
  return (
    right.kind === 'present' &&
    left.rows.length === right.rows.length &&
    left.rows.every((row, index) => equalConsumerObservations(row, right.rows[index]!))
  );
}

function openHistoryDatabase(platform: HistoryPlatform, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = platform.open.call(platform.factory, name);
    // The listing could have raced with a deletion. Never commit a creation
    // transaction, and leave a pending open charged until native settlement.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function readHistorySnapshot(
  platform: HistoryPlatform,
  name: string,
  live: () => boolean,
): Promise<HistorySnapshot | undefined> {
  const listed = await platform.databases.call(platform.factory);
  if (!live() || !Array.isArray(listed) || listed.some((row) => typeof row?.name !== 'string'))
    return;
  const matches = listed.filter((row) => row.name === name);
  if (!matches.length) return { kind: 'absent' };
  if (matches.length !== 1 || matches[0]?.version !== 1) return;
  const database = await openHistoryDatabase(platform, name);
  try {
    if (
      !live() ||
      database.version !== 1 ||
      database.objectStoreNames.length !== 1 ||
      !database.objectStoreNames.contains('entries')
    )
      return;
    const tx = (wrap(database) as IDBPDatabase<JournalDatabase>).transaction('entries', 'readonly');
    try {
      if (tx.store.keyPath !== null || tx.store.autoIncrement || tx.store.indexNames.length !== 0)
        return;
      const rows: ConsumerObservation[] = [];
      let total = 0;
      let cursor = await tx.store.openCursor();
      while (cursor) {
        if (!live() || rows.length >= DEFAULT_LIMITS.maxSettledEntries) return;
        const key = cursor.key,
          raw = cursor.value;
        if (
          typeof key !== 'string' ||
          entry(raw, key, DEFAULT_LIMITS.maxOutcomeBytes).phase !== 'settled'
        )
          return;
        const builder = createConsumerObservationBuilder();
        builder.value('entry-key', key);
        builder.value('entry-raw', raw);
        const observation = builder.finish();
        if (!observation.complete) return;
        const bytes = jsonBytes(raw);
        total += bytes;
        if (bytes > DEFAULT_LIMITS.maxEntryBytes || total > DEFAULT_LIMITS.maxTotalBytes) return;
        rows.push(observation);
        cursor = await cursor.continue();
      }
      return { kind: 'present', rows };
    } finally {
      await tx.done;
    }
  } finally {
    database.close();
  }
}

/** A durable metadata witness. Fresh independent observations compare
 * cross-context changes; a handle alone does not attest file retirement. */
export function createCustomSaveHistorySource(
  options: Pick<CustomSaveJournalOptions, 'dbName' | 'enforceExtensionOrigin' | 'origin'> = {},
) {
  if (options.enforceExtensionOrigin !== false)
    assertExtensionDirectoryHandleContext(options.origin);
  const name = options.dbName ?? CUSTOM_SAVE_JOURNAL_DB_NAME;
  let proofs: Map<object, HistoryWitness> | undefined;
  let reading = false;
  let pending = false;
  const platformCurrent = (platform: HistoryPlatform): boolean =>
    globalThis.indexedDB === platform.factory &&
    platform.factory.open === platform.open &&
    platform.factory.databases === platform.databases;
  const isHistoryDomainCurrent = (handle: object): boolean => {
    try {
      const proof = proofs?.get(handle);
      return !!proof && !reading && !pending && platformCurrent(proof.platform);
    } catch {
      return false;
    }
  };
  return {
    async observeHistoryDomain(
      read: HistoryRead,
      live: () => boolean = () => true,
    ): Promise<object | undefined> {
      if (reading || pending || (proofs?.size ?? 0) >= 16) return;
      reading = true;
      try {
        const factory = globalThis.indexedDB;
        if (!factory || typeof factory.databases !== 'function') return;
        const platform = { factory, open: factory.open, databases: factory.databases };
        const stable = () => live() && platformCurrent(platform);
        const guardedSnapshot = async () => {
          let accepting = true;
          let called = false;
          let repeated = false;
          let actual: HistorySnapshot | undefined;
          try {
            const observed = await read(async () => {
              if (!accepting || called) {
                repeated = true;
                return;
              }
              called = true;
              if (!stable() || pending) return;
              pending = true;
              try {
                actual = await readHistorySnapshot(platform, name, () => accepting && stable());
                return actual;
              } catch {
                return;
              } finally {
                pending = false;
              }
            });
            return !repeated && actual === observed ? actual : undefined;
          } finally {
            accepting = false;
          }
        };
        if (!stable()) return;
        const first = await guardedSnapshot();
        if (!first || !stable()) return;
        const second = await guardedSnapshot();
        if (!second || !sameHistorySnapshot(first, second) || !stable()) return;
        const handle = Object.freeze(Object.create(null) as object);
        (proofs ??= new Map()).set(handle, { platform, snapshot: second });
        return handle;
      } catch {
        return;
      } finally {
        reading = false;
      }
    },
    isHistoryDomainCurrent,
    sameHistoryDomain(left: object, right: object): boolean {
      const before = proofs?.get(left),
        after = proofs?.get(right);
      return (
        left !== right &&
        !!before &&
        !!after &&
        isHistoryDomainCurrent(left) &&
        isHistoryDomainCurrent(right) &&
        sameHistorySnapshot(before.snapshot, after.snapshot)
      );
    },
    releaseHistoryDomain(handle: object): void {
      proofs?.delete(handle);
    },
  };
}
