import { DOWNLOADS_KEY, MAX_DOWNLOAD_HISTORY } from '../../shared/constants';
import type { DownloadActivityOwner, DownloadRecord } from '../../shared/types';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import {
  assertRequestRuleOwner,
  sameRequestRuleReference,
  type RequestRuleReference,
} from '../../shared/request-rule-lease';
import {
  createDownloadHistoryObserver,
  type DownloadHistoryDeadlineRead,
  type DownloadHistoryDomainObservation,
  type DownloadHistoryNativeSource,
} from './history-observation';

let mutationTail: Promise<void> = Promise.resolve();

// Same-module custom receipt operations share the existing history queue.
// Scalar UTF-16 estimates bound retained patches, not full reads/writes,
// cross-realm queues, upstream sources or actual physical memory.
export const CUSTOM_HISTORY_MAX_PENDING = 128;
export const CUSTOM_HISTORY_MAX_QUEUED_BYTES = 4 * 1024 * 1024;
export const CUSTOM_HISTORY_MAX_PATCH_BYTES = 128 * 1024;
let customHistoryPending = 0;
let customHistoryBytes = 0;
const historyObservation = createDownloadHistoryObserver({
  raw: () => chrome.storage.local.get(DOWNLOADS_KEY),
  customAdmission: () => ({ pending: customHistoryPending, bytes: customHistoryBytes }),
});

/** Worker-private, nonhydrating history proof. A native source explicitly
 * requires exact browser records as well as the raw local snapshot. */
export function observeDownloadHistoryDomain(
  owner: DownloadActivityOwner,
  read: DownloadHistoryDeadlineRead,
  live?: () => boolean,
  nativeSource?: DownloadHistoryNativeSource,
): Promise<DownloadHistoryDomainObservation | undefined> {
  return historyObservation.observe(owner, read, live, nativeSource);
}
export const isDownloadHistoryDomainCurrent = (handle: DownloadHistoryDomainObservation): boolean =>
  historyObservation.current(handle);
export const sameDownloadHistoryDomain = (
  left: DownloadHistoryDomainObservation,
  right: DownloadHistoryDomainObservation,
): boolean => historyObservation.same(left, right);
export const releaseDownloadHistoryDomain = (handle: DownloadHistoryDomainObservation): void =>
  historyObservation.release(handle);

export class CustomHistoryWriteBusyError extends Error {
  readonly code = 'CUSTOM_HISTORY_WRITE_BUSY';
  readonly retryable = true;
  constructor() {
    super('保存回执同步繁忙，已保留结果，请稍后重试。');
    this.name = 'CustomHistoryWriteBusyError';
  }
}

/** Category totals only; never exposes result names or identity strings. */
export function inspectCustomHistoryAdmission(): { pending: number; bytes: number } {
  return { pending: customHistoryPending, bytes: customHistoryBytes };
}

type CustomHistoryIdentity = Pick<
  DownloadRecord,
  'id' | 'assetId' | 'createdAt' | 'url' | 'kind'
> & {
  owner: DownloadActivityOwner | undefined;
};
type CustomHistoryTerminal = {
  state: 'complete' | 'interrupted';
  filename?: string;
  error?: string;
};

function invalidCustomHistoryIdentity(): never {
  throw new Error('CUSTOM_SAVE_RECORD_IDENTITY_INVALID');
}

function captureCustomHistoryMutation(
  record: DownloadRecord,
  patch: CustomHistoryTerminal,
  receivedAt: number,
): { identity: CustomHistoryIdentity; terminal: CustomHistoryTerminal; release: () => void } {
  // Refuse a full operation lane before even accessing caller properties.
  if (customHistoryPending >= CUSTOM_HISTORY_MAX_PENDING) throw new CustomHistoryWriteBusyError();
  customHistoryPending++;
  let reservedBytes = 0;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    customHistoryPending--;
    customHistoryBytes -= reservedBytes;
  };
  try {
    // Capture only immutable scalar values synchronously. Neither the caller's
    // full record nor a mutable owner/result object is retained by the queue.
    const { id, assetId, createdAt, url, kind, owner: sourceOwner } = record;
    const { state, filename, error } = patch;
    if (
      typeof id !== 'string' ||
      typeof assetId !== 'string' ||
      typeof url !== 'string' ||
      !Number.isFinite(createdAt) ||
      !Number.isFinite(receivedAt) ||
      !['image', 'video', 'audio', 'playlist'].includes(kind) ||
      (state !== 'complete' && state !== 'interrupted') ||
      (filename !== undefined && typeof filename !== 'string') ||
      (error !== undefined && typeof error !== 'string')
    )
      invalidCustomHistoryIdentity();
    let tabId: number | undefined,
      pageIdentity: string | undefined,
      mediaEpoch: number | undefined,
      documentId: string | undefined;
    let hasDocumentId = false;
    if (sourceOwner !== undefined) {
      if (!sourceOwner || typeof sourceOwner !== 'object') invalidCustomHistoryIdentity();
      const prototype = Object.getPrototypeOf(sourceOwner);
      if (prototype !== Object.prototype && prototype !== null) invalidCustomHistoryIdentity();
      const keys = Reflect.ownKeys(sourceOwner);
      if (
        keys.some(
          (key) =>
            typeof key !== 'string' ||
            !['tabId', 'pageIdentity', 'mediaEpoch', 'documentId'].includes(key),
        ) ||
        !['tabId', 'pageIdentity', 'mediaEpoch'].every((key) => Object.hasOwn(sourceOwner, key))
      ) {
        invalidCustomHistoryIdentity();
      }
      tabId = sourceOwner.tabId;
      pageIdentity = sourceOwner.pageIdentity;
      mediaEpoch = sourceOwner.mediaEpoch;
      hasDocumentId = Object.hasOwn(sourceOwner, 'documentId');
      documentId = hasDocumentId ? sourceOwner.documentId : undefined;
      if (
        !Number.isFinite(tabId) ||
        typeof pageIdentity !== 'string' ||
        !Number.isFinite(mediaEpoch) ||
        (documentId !== undefined && typeof documentId !== 'string')
      ) {
        invalidCustomHistoryIdentity();
      }
    }
    const bytes =
      1024 +
      2 *
        (id.length +
          assetId.length +
          url.length +
          kind.length +
          state.length +
          (filename?.length ?? 0) +
          (error?.length ?? 0) +
          (pageIdentity?.length ?? 0) +
          (documentId?.length ?? 0));
    if (
      bytes > CUSTOM_HISTORY_MAX_PATCH_BYTES ||
      customHistoryBytes + bytes > CUSTOM_HISTORY_MAX_QUEUED_BYTES
    ) {
      throw new CustomHistoryWriteBusyError();
    }
    reservedBytes = bytes;
    customHistoryBytes += bytes;
    // Allocate the small owned projection only after both count and byte admission.
    const owner: DownloadActivityOwner | undefined =
      sourceOwner === undefined
        ? undefined
        : {
            tabId: tabId!,
            pageIdentity: pageIdentity!,
            mediaEpoch: mediaEpoch!,
          };
    if (owner && hasDocumentId)
      Object.defineProperty(owner, 'documentId', {
        enumerable: true,
        configurable: true,
        writable: true,
        value: documentId,
      });
    return {
      identity: { id, assetId, createdAt, url, kind, owner },
      terminal: {
        state,
        ...(filename === undefined ? {} : { filename }),
        ...(error === undefined ? {} : { error }),
      },
      release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

function isSettledDownload(record: DownloadRecord): boolean {
  return record.state === 'complete' || record.state === 'interrupted';
}

function serializeMutation<T>(operation: () => Promise<T>): Promise<T> {
  const ticket = historyObservation.begin();
  let result: Promise<T>;
  try {
    result = mutationTail.then(operation, operation);
  } catch (error) {
    historyObservation.end(ticket);
    throw error;
  }
  mutationTail = result.then(
    () => {
      historyObservation.end(ticket);
    },
    () => {
      historyObservation.end(ticket);
    },
  );
  return result;
}

async function persistDownloadHistory(records: DownloadRecord[]): Promise<DownloadRecord[]> {
  let retainedHistory = 0;
  const trimmed = [...records]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((record) => {
      // This limit is for expendable history, not task ownership. In particular,
      // onChanged still needs old active records to reconcile native completion
      // and release their rules. Unknown future states are not proof of settlement.
      if (!isSettledDownload(record) || record.requestRuleId != null) return true;
      return retainedHistory++ < MAX_DOWNLOAD_HISTORY;
    });
  await chrome.storage.local.set({ [DOWNLOADS_KEY]: trimmed });
  return trimmed;
}

export async function getDownloadHistory(): Promise<DownloadRecord[]> {
  return serializeMutation(readDownloadHistory);
}

function isHistoryRecordObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readDownloadHistory(): Promise<DownloadRecord[]> {
  const stored = await chrome.storage.local.get(DOWNLOADS_KEY);
  const records = stored[DOWNLOADS_KEY];
  if (!Array.isArray(records)) return [];
  // Non-record entries cannot carry ownership in Chrome storage. Keep object
  // rows intact for legacy and future states and their native IDs or leases.
  const hasNonRecord = records.findIndex((value) => !isHistoryRecordObject(value)) !== -1;
  return (hasNonRecord ? records.filter(isHistoryRecordObject) : records) as DownloadRecord[];
}

export async function saveDownloadHistory(records: DownloadRecord[]): Promise<DownloadRecord[]> {
  const snapshot = historyObservation.capture(() => structuredClone(records));
  return serializeMutation(() => persistDownloadHistory(snapshot));
}

export async function upsertDownloadRecord(
  record: DownloadRecord,
  options: { preserveTerminal?: boolean; searchedFrom?: DownloadRecord } = {},
): Promise<DownloadRecord[]> {
  const snapshot = historyObservation.capture(() => structuredClone(record));
  const { preserveTerminal, base } = historyObservation.capture(() => {
    const { preserveTerminal, searchedFrom } = options;
    return { preserveTerminal, base: searchedFrom && structuredClone(searchedFrom) };
  });
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const index = current.findIndex((item) => item.id === snapshot.id);
    const previous = current[index];
    if (base) {
      // The native ID was already persisted before search. A terminal row
      // cleared or trimmed in the meantime must stay absent.
      if (!previous) return current;
      const matches = (row: DownloadRecord) => row.id === base.id && row.assetId === base.assetId &&
        row.chromeDownloadId === base.chromeDownloadId && row.createdAt === base.createdAt &&
        row.url === base.url && row.kind === base.kind;
      if (!matches(snapshot) || !matches(previous) || base.chromeDownloadId == null ||
          current.some((item, i) => i !== index &&
            (item.id === base.id || item.chromeDownloadId === base.chromeDownloadId)))
        throw new Error('DOWNLOAD_HISTORY_NATIVE_OWNER_MISMATCH');
      if (previous.filename !== base.filename) snapshot.filename = previous.filename;
      if (snapshot.state === 'complete') delete snapshot.error;
      else if (previous.error !== base.error) {
        if (previous.error === undefined) delete snapshot.error;
        else snapshot.error = previous.error;
      }
      if (previous.requestRuleId == null) delete snapshot.requestRuleId;
      else if (base.requestRuleId == null ||
          !sameRequestRuleReference(previous.requestRuleId, base.requestRuleId))
        throw new Error('DOWNLOAD_HISTORY_RULE_OWNER_MISMATCH');
      if (previous.state === snapshot.state && (previous.updatedAt > snapshot.updatedAt ||
          (previous.filename === snapshot.filename && previous.error === snapshot.error)))
        snapshot.updatedAt = previous.updatedAt;
    }
    if (sameSessionSnapshot(previous, snapshot, { ignoreObjectKeyOrder: true })) return current;
    // A direct download's search snapshot can arrive after its onChanged terminal event.
    // Opt in when a late native-ID handoff must preserve an observed terminal state.
    if (
      preserveTerminal &&
      ((previous?.state === 'complete' && snapshot.state !== 'complete') ||
        (previous?.state === 'interrupted' &&
          (snapshot.state === 'queued' || snapshot.state === 'downloading')))
    ) {
      return current;
    }
    if (index >= 0) current[index] = snapshot;
    else current.unshift(snapshot);
    return persistDownloadHistory(current);
  });
}

/** Caller must verify the exact custom save receipt before requesting completion.
 * BUSY retains no queued snapshot; the durable receipt owner must retry settlement.
 */
export function settleCustomDownloadRecord(
  record: DownloadRecord,
  patch: CustomHistoryTerminal,
  receivedAt: number,
): Promise<DownloadRecord[]> {
  let captured: ReturnType<typeof captureCustomHistoryMutation>;
  try {
    captured = captureCustomHistoryMutation(record, patch, receivedAt);
  } catch (error) {
    return Promise.reject(error);
  }
  const { identity: snapshot, terminal, release } = captured;
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const index = current.findIndex((item) => item.id === snapshot.id);
    const previous = current[index];
    // A receipt is independent of expendable history: clearing history must not
    // recreate a record from the pending export's old queued snapshot.
    if (!previous) return current;
    if (
      previous.id !== snapshot.id ||
      previous.assetId !== snapshot.assetId ||
      previous.createdAt !== snapshot.createdAt ||
      previous.url !== snapshot.url ||
      previous.kind !== snapshot.kind ||
      !sameSessionSnapshot(previous.owner, snapshot.owner, {
        ignoreObjectKeyOrder: true,
        allowUndefined: true,
      })
    ) {
      throw new Error('CUSTOM_SAVE_RECORD_IDENTITY_MISMATCH');
    }
    if (previous.state === 'complete') {
      if (terminal.state === 'interrupted') return current;
      if (terminal.filename !== undefined && terminal.filename !== previous.filename) {
        throw new Error('CUSTOM_SAVE_RESULT_CONFLICT');
      }
    }
    // Merge only receipt result fields into the freshly read record. Ownership,
    // released rules and native IDs must not be replayed from the old snapshot.
    const next: DownloadRecord = { ...previous, state: terminal.state };
    if (terminal.filename !== undefined) next.filename = terminal.filename;
    if (terminal.state === 'complete') delete next.error;
    else if (terminal.error !== undefined) next.error = terminal.error;
    if (sameSessionSnapshot(previous, next, { ignoreObjectKeyOrder: true, allowUndefined: true })) {
      return current;
    }
    current[index] = { ...next, updatedAt: receivedAt };
    return persistDownloadHistory(current);
  }).finally(release);
}

/** Preserve terminal results that earlier history mutations already recorded. */
export async function interruptDownloadRecordUnlessComplete(
  recordId: string,
  error: string,
): Promise<DownloadRecord[]> {
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const index = current.findIndex((record) => record.id === recordId);
    const previous = current[index];
    if (!previous || previous.state === 'complete' || previous.state === 'interrupted') return current;
    const next: DownloadRecord = { ...previous, state: 'interrupted', error };
    if (sameSessionSnapshot(previous, next, { ignoreObjectKeyOrder: true, allowUndefined: true })) {
      return current;
    }
    current[index] = { ...next, updatedAt: Date.now() };
    return persistDownloadHistory(current);
  });
}

export async function updateDownloadByChromeId(
  chromeDownloadId: number,
  patch: Partial<DownloadRecord> & { clearError?: true },
): Promise<DownloadRecord[]> {
  const { clearError, ...snapshot } = historyObservation.capture(() => structuredClone(patch));
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const matches = (item: DownloadRecord) => item?.chromeDownloadId === chromeDownloadId;
    const index = current.findIndex(matches);
    if (index < 0) return current;
    // The event supplies only a native ID. Ambiguous history cannot authorize
    // a terminal write or let its caller release an arbitrary record's rule.
    if (current.findLastIndex(matches) !== index) {
      throw new Error('DOWNLOAD_HISTORY_NATIVE_ID_AMBIGUOUS');
    }
    const previous = current[index];
    if (!previous) return current;
    const next = { ...previous, ...snapshot };
    // Exact publication settlement and native deltas share this queue. A late
    // interruption can still carry a newer filename after completion.
    if (previous.state === 'complete') next.state = 'complete';
    if (next.state === 'complete' || clearError) delete next.error;
    // Duplicate native events (and non-terminal state deltas projected to an
    // empty patch) must not rewrite the full history or make old records newer.
    // Compare inside the serialized mutation so concurrent genuine changes win.
    if (sameSessionSnapshot(previous, next, { ignoreObjectKeyOrder: true })) return current;
    current[index] = { ...next, updatedAt: Date.now() };
    return persistDownloadHistory(current);
  });
}

/** Reconcile the exact history row from a verified publication's terminal native record. */
export async function settleOwnedNativeDownloadRecord(
  recordId: string,
  chromeDownloadId: number,
  state: 'complete' | 'interrupted',
  error?: string,
): Promise<DownloadRecord[] | undefined> {
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const index = current.findIndex((record) => record.id === recordId);
    const previous = current[index];
    if (!previous) return undefined;
    if (
      current.findLastIndex((record) => record.id === recordId) !== index ||
      (previous.chromeDownloadId != null && previous.chromeDownloadId !== chromeDownloadId) ||
      current.some(
        (record) => record.id !== recordId && record.chromeDownloadId === chromeDownloadId,
      )
    ) {
      throw new Error('DOWNLOAD_HISTORY_NATIVE_OWNER_MISMATCH');
    }
    if (previous.state === 'complete' && state === 'interrupted') return current;
    const next = { ...previous, chromeDownloadId, state };
    if (state === 'complete') delete next.error;
    else if (error !== undefined) next.error = error;
    if (sameSessionSnapshot(previous, next, { ignoreObjectKeyOrder: true })) return current;
    current[index] = { ...next, updatedAt: Date.now() };
    return persistDownloadHistory(current);
  });
}

/** Remove only the field that was successfully released; never replay a stale whole record. */
export async function clearDownloadRequestRule(
  recordId: string,
  ruleId: RequestRuleReference,
): Promise<DownloadRecord[]> {
  const reference = historyObservation.capture(() => structuredClone(ruleId));
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const index = current.findIndex(
      (record) =>
        record.id === recordId && sameRequestRuleReference(record.requestRuleId, reference),
    );
    if (index < 0) return current;
    const record = { ...current[index]! };
    delete record.requestRuleId;
    current[index] = record;
    return persistDownloadHistory(current);
  });
}

/** Keep cleanup and its history selection in one mutation order. The callback
 * must not call history APIs (which would reenter this queue). On release failure,
 * retain the records and their rule ownership so the user can retry. */
export async function clearSettledDownloadHistory(
  releaseRules: (ruleIds: RequestRuleReference[]) => Promise<void>,
): Promise<DownloadRecord[]> {
  return serializeMutation(async () => {
    const current = await readDownloadHistory();
    const ruleIds = current.flatMap((record) => {
      if (!isSettledDownload(record) || record.requestRuleId == null) return [];
      assertRequestRuleOwner(record.requestRuleId, record.id);
      return [record.requestRuleId];
    });
    await releaseRules(ruleIds);
    return persistDownloadHistory(current.filter((record) => !isSettledDownload(record)));
  });
}

export async function clearDownloadHistory(): Promise<void> {
  await serializeMutation(() => chrome.storage.local.remove(DOWNLOADS_KEY));
}
