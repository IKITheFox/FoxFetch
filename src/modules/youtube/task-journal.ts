import { readYouTubeDraft } from './selection-preferences';
import type { YouTubeTaskRequest, YouTubeTaskSnapshot } from './background-task';
import type { YouTubeSelection } from './selection';
import { canTryAnotherFormat } from './automatic-selection';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';

/** Execution intent, not acquisition proof. The immutable request remains separate. */
export interface YouTubeFormatExecution {
  version: 2;
  /** Zero before planning; at most three formats may be attempted. */
  attempt: number;
  selection: YouTubeSelection;
  failures: Array<{ selection: YouTubeSelection; error: string }>;
}

/** Private ownership record, not a playback/permission proof. No source or blob URLs. */
export interface YouTubeRecoveryRecord {
  request: YouTubeTaskRequest;
  /** Missing only on legacy recovery records; never infer a switching grant. */
  execution?: YouTubeFormatExecution;
  state: YouTubeTaskSnapshot['state'];
  dispatched: boolean;
  cleanupPending: boolean;
  /** Persist before calling downloads.download; clear only after its ID is persisted. */
  savePending: boolean;
  saveAttempt?: number;
  pendingFile?: number;
  cancelRequested?: boolean;
  files: Array<{
    kind: 'merged' | 'video' | 'audio';
    size: number;
    downloadId: number | null;
  }>;
}
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('TASK_JOURNAL_INVALID');
  return value as Record<string, unknown>;
};
const integer = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const TASK_JOB_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function readSelection(value: unknown, includePreference = false): YouTubeSelection {
  const s = object(value);
  const draft = readYouTubeDraft({
    videoId: s.videoId,
    quality: '',
    codec: s.videoTrackId,
    audio: s.audioTrackId ?? '',
    container: s.container,
    mode: s.mode ?? 'merge',
  });
  if (
    !draft?.codec ||
    (s.preference !== undefined &&
      (!includePreference || !['compatibility', 'quality', 'size'].includes(String(s.preference))))
  )
    throw new Error('TASK_JOURNAL_INVALID');
  return {
    videoId: draft.videoId,
    videoTrackId: draft.codec,
    ...(draft.audio ? { audioTrackId: draft.audio } : {}),
    container: draft.container,
    mode: draft.mode,
    ...(includePreference && s.preference !== undefined
      ? { preference: s.preference as NonNullable<YouTubeSelection['preference']> }
      : {}),
  };
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function readExecution(value: unknown, original: YouTubeSelection): YouTubeFormatExecution {
  const e = object(value);
  if (
    e.version !== 2 ||
    !integer(e.attempt) ||
    e.attempt > 3 ||
    !Array.isArray(e.failures) ||
    e.failures.length !== Math.max(0, e.attempt - 1)
  )
    throw new Error('TASK_JOURNAL_INVALID');
  const selection = readSelection(e.selection);
  const failures = e.failures.map((raw) => {
    const f = object(raw);
    if (typeof f.error !== 'string' || !canTryAnotherFormat(f.error))
      throw new Error('TASK_JOURNAL_INVALID');
    return { selection: readSelection(f.selection), error: f.error };
  });
  const initial = readSelection({ ...original, preference: undefined });
  const all = [...failures.map((f) => f.selection), selection];
  if (
    !same(all[0], initial) ||
    all.some((s) => s.videoId !== initial.videoId || s.mode !== initial.mode) ||
    (e.attempt > 1 &&
      (!original.preference || original.container !== 'auto' || original.mode !== 'merge')) ||
    all.slice(1).some((s) => s.container !== 'auto') ||
    new Set(all.map((s) => JSON.stringify([s.videoTrackId, s.audioTrackId ?? null]))).size !==
      all.length
  )
    throw new Error('TASK_JOURNAL_INVALID');
  return { version: 2, attempt: e.attempt, selection, failures };
}

function checkExecutionTransition(
  previous: YouTubeRecoveryRecord | undefined,
  incoming: YouTubeRecoveryRecord,
): void {
  const before = previous?.execution,
    after = incoming.execution;
  // Legacy records can still reconcile saves and cleanup, never acquire a new grant.
  if (!before) {
    if (after && (previous || after.attempt !== 0))
      throw new Error('TASK_JOURNAL_EXECUTION_CHANGED');
    return;
  }
  if (!after) throw new Error('TASK_JOURNAL_EXECUTION_CHANGED');
  if (same(before, after)) return;
  if (
    after.attempt !== before.attempt + 1 ||
    previous!.files.length ||
    incoming.files.length ||
    previous!.savePending ||
    incoming.savePending ||
    previous!.cancelRequested ||
    incoming.cancelRequested ||
    incoming.state !== 'preparing' ||
    !incoming.dispatched ||
    (before.attempt === 0
      ? previous!.state !== 'resolving'
      : previous!.state !== 'preparing' || !previous!.dispatched) ||
    !same(after.failures.slice(0, before.failures.length), before.failures) ||
    (before.attempt > 0 && !same(after.failures.at(-1)?.selection, before.selection))
  )
    throw new Error('TASK_JOURNAL_EXECUTION_CHANGED');
}

export function readYouTubeRecoveryRecord(value: unknown): YouTubeRecoveryRecord {
  const r = object(value),
    request = object(r.request),
    owner = object(request.owner);
  const selection = readSelection(request.selection, true);
  const draft = readYouTubeDraft({
    videoId: selection.videoId,
    quality: '',
    codec: selection.videoTrackId,
    audio: selection.audioTrackId ?? '',
    container: selection.container,
    mode: selection.mode ?? 'merge',
  });
  if (
    !draft ||
    !draft.codec ||
    typeof request.jobId !== 'string' ||
    !TASK_JOB_ID.test(request.jobId) ||
    !integer(owner.tabId) ||
    typeof owner.documentId !== 'string' ||
    !/^[\w-]{1,128}$/u.test(owner.documentId) ||
    !integer(owner.navigationEpoch) ||
    !integer(owner.mediaEpoch) ||
    typeof r.state !== 'string' ||
    !['resolving', 'preparing', 'saving', 'canceling', 'canceled', 'complete', 'failed'].includes(
      r.state,
    ) ||
    typeof r.dispatched !== 'boolean' ||
    typeof r.cleanupPending !== 'boolean' ||
    typeof r.savePending !== 'boolean' ||
    (r.saveAttempt !== undefined && (!integer(r.saveAttempt) || r.saveAttempt > 1000)) ||
    !Array.isArray(r.files) ||
    r.files.length > 2 ||
    (request.saveLocation !== undefined &&
      !['browser-default', 'ask', 'custom'].includes(String(request.saveLocation)))
  )
    throw new Error('TASK_JOURNAL_INVALID');
  const execution = r.execution === undefined ? undefined : readExecution(r.execution, selection);
  let directoryTarget: { handleId: string } | undefined;
  if (request.saveLocation === 'custom') {
    const target = object(request.directoryTarget);
    if (
      typeof target.handleId !== 'string' ||
      !/^youtube-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        target.handleId,
      )
    )
      throw new Error('TASK_JOURNAL_INVALID');
    directoryTarget = { handleId: target.handleId };
  } else if (request.directoryTarget !== undefined) {
    throw new Error('TASK_JOURNAL_INVALID');
  }
  const files = r.files.map((raw) => {
    const file = object(raw);
    if (
      !['merged', 'video', 'audio'].includes(String(file.kind)) ||
      !integer(file.size) ||
      file.size === 0 ||
      (file.downloadId !== null && !integer(file.downloadId))
    )
      throw new Error('TASK_JOURNAL_INVALID');
    return {
      kind: file.kind as 'merged' | 'video' | 'audio',
      size: file.size,
      downloadId: file.downloadId as number | null,
    };
  });
  const kinds = draft.mode === 'merge' ? ['merged'] : ['video', 'audio'];
  if (
    directoryTarget &&
    (files.some((file) => file.downloadId !== null) || r.pendingFile !== undefined)
  )
    throw new Error('TASK_JOURNAL_INVALID');
  if (r.cancelRequested !== undefined && typeof r.cancelRequested !== 'boolean')
    throw new Error('TASK_JOURNAL_INVALID');
  if (
    r.pendingFile !== undefined &&
    (!r.savePending || !integer(r.pendingFile) || r.pendingFile >= files.length)
  )
    throw new Error('TASK_JOURNAL_INVALID');
  const ids = files.flatMap((file) => (file.downloadId === null ? [] : [file.downloadId]));
  if (
    new Set(files.map((file) => file.kind)).size !== files.length ||
    new Set(ids).size !== ids.length ||
    files.some((file) => !kinds.includes(file.kind)) ||
    (files.length > 0 && (!r.dispatched || files.length !== kinds.length)) ||
    (r.savePending && files.length === 0)
  )
    throw new Error('TASK_JOURNAL_INVALID');
  return {
    request: {
      jobId: request.jobId,
      owner: {
        tabId: owner.tabId,
        documentId: owner.documentId,
        pageUrl: `https://www.youtube.com/watch?v=${draft.videoId}`,
        navigationEpoch: owner.navigationEpoch,
        mediaEpoch: owner.mediaEpoch,
      },
      selection: {
        videoId: draft.videoId,
        videoTrackId: draft.codec,
        ...(draft.audio ? { audioTrackId: draft.audio } : {}),
        container: draft.container,
        mode: draft.mode,
        ...(selection.preference ? { preference: selection.preference } : {}),
      },
      saveLocation: directoryTarget
        ? 'custom'
        : request.saveLocation === 'ask'
          ? 'ask'
          : 'browser-default',
      ...(directoryTarget ? { directoryTarget } : {}),
    },
    state: r.state as YouTubeTaskSnapshot['state'],
    ...(execution ? { execution } : {}),
    dispatched: r.dispatched,
    cleanupPending: r.cleanupPending,
    savePending: r.savePending,
    ...(r.saveAttempt === undefined ? {} : { saveAttempt: r.saveAttempt as number }),
    cancelRequested:
      r.cancelRequested === true || r.state === 'canceling' || r.state === 'canceled',
    ...(r.pendingFile === undefined ? {} : { pendingFile: r.pendingFile as number }),
    files,
  };
}

function readStoredTaskRecords(raw: unknown): YouTubeRecoveryRecord[] {
  if (raw === undefined) return [];
  const stored = object(raw);
  if (
    (stored.version !== 1 && stored.version !== 2) ||
    !Array.isArray(stored.records) ||
    stored.records.length > 128
  )
    throw new Error('TASK_JOURNAL_INVALID');
  if (stored.version === 1 && stored.records.some((r) => object(r).execution !== undefined))
    throw new Error('TASK_JOURNAL_INVALID');
  const records = stored.records.map(readYouTubeRecoveryRecord);
  if (new Set(records.map((r) => r.request.jobId)).size !== records.length)
    throw new Error('TASK_JOURNAL_INVALID');
  const ids = records.flatMap((record) =>
    record.files.flatMap((file) => (file.downloadId === null ? [] : [file.downloadId])),
  );
  if (new Set(ids).size !== ids.length) throw new Error('TASK_JOURNAL_INVALID');
  return records;
}

type TaskJournalHistoryRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
interface TaskJournalHistoryProof {
  queue: Promise<unknown>;
  read: () => Promise<unknown>;
  data: ConsumerObservation;
}

function terminalHistoryData(
  raw: unknown,
  expected: ReadonlySet<string> | undefined,
): ConsumerObservation | undefined {
  const encode = () => {
    const builder = createConsumerObservationBuilder();
    builder.value('task-journal', raw);
    return builder.finish();
  };
  const before = encode();
  // An absent key can be empty only if the source owner also expects no jobs.
  if (!before.complete || (raw === undefined && expected?.size !== 0)) return;
  if (
    raw !== undefined &&
    Reflect.ownKeys(object(raw)).some((key) => key !== 'version' && key !== 'records')
  )
    return;
  const records = readStoredTaskRecords(raw);
  if (
    expected &&
    (records.length !== expected.size || records.some((r) => !expected.has(r.request.jobId)))
  )
    return;
  if (
    records.some(
      (record) =>
        (record.state !== 'failed' && record.state !== 'canceled' && record.state !== 'complete') ||
        record.cleanupPending ||
        record.savePending ||
        (record.state === 'complete' &&
          (!record.files.length ||
            (record.request.saveLocation !== 'custom' &&
              record.files.some((file) => file.downloadId === null)))),
    )
  )
    return;
  if (equalConsumerObservations(before, encode())) return before;
}

/** Unlike optional preferences, malformed task records cannot be silently dropped:
 * they may own browser saves or temporary files. Fail closed and retain storage. */
export class YouTubeTaskJournal {
  private queue: Promise<unknown> = Promise.resolve();
  private settledQueue = this.queue;
  private inputCaptures = 0;
  private historyObserving = false;
  private historyReadPending = false;
  private historyProofs?: Map<object, TaskJournalHistoryProof>;

  constructor(
    private readonly storage: {
      read: () => Promise<unknown>;
      write: (value: unknown) => Promise<void>;
    },
  ) {}
  access(value?: YouTubeRecoveryRecord): Promise<YouTubeRecoveryRecord[]> {
    // Capture the checkpoint now, before queued asynchronous work can observe mutation.
    let incoming: YouTubeRecoveryRecord | undefined;
    if (value !== undefined) {
      this.inputCaptures++;
      try {
        incoming = readYouTubeRecoveryRecord(value);
      } catch {
        return Promise.reject(new Error('TASK_JOURNAL_INVALID'));
      } finally {
        this.inputCaptures--;
      }
    }
    const action = this.queue.then(async () => {
      let records = readStoredTaskRecords(await this.storage.read());
      if (!incoming) return records;
      const previous = records.find((r) => r.request.jobId === incoming.request.jobId);
      if (previous && JSON.stringify(previous.request) !== JSON.stringify(incoming.request))
        throw new Error('TASK_JOURNAL_OWNER_CHANGED');
      checkExecutionTransition(previous, incoming);
      records = records.filter((r) => r.request.jobId !== incoming.request.jobId);
      records.push(incoming);
      const downloadIds = records.flatMap((r) =>
        r.files.flatMap((file) => (file.downloadId === null ? [] : [file.downloadId])),
      );
      if (new Set(downloadIds).size !== downloadIds.length) throw new Error('TASK_JOURNAL_INVALID');
      if (records.length > 128) throw new Error('TASK_JOURNAL_CAPACITY');
      // One atomic storage write; never rewrite a record while merely reading it.
      // Older implementations reject this version instead of reading a changed format as owner.
      await this.storage.write({ version: 2, records });
      return structuredClone(records);
    });
    const settled = () => {
      this.settledQueue = tail;
    };
    const tail = action.then(settled, settled);
    this.queue = tail;
    return action;
  }

  private historyQueueCurrent(queue: Promise<unknown>, read: () => Promise<unknown>): boolean {
    return (
      this.queue === queue &&
      this.settledQueue === queue &&
      this.inputCaptures === 0 &&
      this.storage.read === read
    );
  }

  private async readHistoryData(
    read: TaskJournalHistoryRead,
    readStorage: () => Promise<unknown>,
    stable: () => boolean,
    expected: ReadonlySet<string> | undefined,
  ): Promise<ConsumerObservation | undefined> {
    let open = true;
    let called = false;
    let repeated = false;
    let actual: ConsumerObservation | undefined;
    try {
      const observed = await read(() => {
        if (!open || called) {
          repeated = true;
          return Promise.resolve(undefined);
        }
        called = true;
        if (!stable() || this.historyReadPending) return Promise.resolve(undefined);
        this.historyReadPending = true;
        return (async () => {
          try {
            const raw = await readStorage.call(this.storage);
            if (open && stable()) actual = terminalHistoryData(raw, expected);
            return actual;
          } catch {
            return undefined;
          } finally {
            // Deadline refusal does not settle the original storage task.
            this.historyReadPending = false;
          }
        })();
      });
      return !repeated && actual === observed ? actual : undefined;
    } finally {
      open = false;
    }
  }

  /** Optional persisted source. Each handle belongs to this journal alone and
   * never authorizes hydration, a save, or browser resource retirement. */
  async observeHistoryDomain(
    read: TaskJournalHistoryRead,
    live: () => boolean = () => true,
    expectedJobIds?: readonly string[],
  ): Promise<object | undefined> {
    if (this.historyObserving || this.historyReadPending) return;
    this.historyObserving = true;
    try {
      const queue = this.queue;
      const readStorage = this.storage.read;
      const stable = () => live() && this.historyQueueCurrent(queue, readStorage);
      if (!stable() || (this.historyProofs?.size ?? 0) >= 16) return;
      let expected: Set<string> | undefined;
      if (expectedJobIds !== undefined) {
        if (!Array.isArray(expectedJobIds) || expectedJobIds.length > 128) return;
        const length = expectedJobIds.length;
        expected = new Set();
        for (let index = 0; index < length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(expectedJobIds, String(index));
          const id: unknown = descriptor?.value;
          if (typeof id !== 'string' || !TASK_JOB_ID.test(id) || expected.has(id)) return;
          expected.add(id);
        }
      }
      const first = await this.readHistoryData(read, readStorage, stable, expected);
      if (!first || !stable()) return;
      const second = await this.readHistoryData(read, readStorage, stable, expected);
      if (!second || !equalConsumerObservations(first, second) || !stable()) return;
      const handle = Object.freeze(Object.create(null) as object);
      (this.historyProofs ??= new Map()).set(handle, { queue, read: readStorage, data: second });
      return handle;
    } catch {
      return;
    } finally {
      this.historyObserving = false;
    }
  }

  isHistoryDomainCurrent(handle: object): boolean {
    try {
      const proof = this.historyProofs?.get(handle);
      return (
        !!proof &&
        !this.historyObserving &&
        !this.historyReadPending &&
        this.historyQueueCurrent(proof.queue, proof.read)
      );
    } catch {
      return false;
    }
  }

  sameHistoryDomain(a: object, b: object): boolean {
    const left = this.historyProofs?.get(a);
    const right = this.historyProofs?.get(b);
    return (
      a !== b &&
      !!left &&
      !!right &&
      this.isHistoryDomainCurrent(a) &&
      this.isHistoryDomainCurrent(b) &&
      equalConsumerObservations(left.data, right.data)
    );
  }

  releaseHistoryDomain(handle: object): void {
    this.historyProofs?.delete(handle);
  }
}
