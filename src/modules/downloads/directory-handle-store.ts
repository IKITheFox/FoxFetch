import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { equalMergeBytes } from '../merge/output-blob';

import {
  createCustomDownloadDirectoryMetadata,
  type CustomDownloadDirectoryMetadata,
  validateDownloadFilename,
  validateDownloadRelativePath,
} from './download-target';
import {
  DIRECTORY_HANDLE_DATABASE,
  DIRECTORY_HANDLE_DATABASE_VERSION,
  DIRECTORY_HANDLE_REVISION_KEY,
  DIRECTORY_HANDLE_REVISION_STORE,
  DIRECTORY_HANDLE_STORE as STORE_NAME,
  directoryHandleStageKey,
  withDirectoryHandleOperation,
} from './directory-handle-authority';

export type DirectoryPermissionMode = 'read' | 'readwrite';
export type DirectoryPermissionState = 'denied' | 'granted' | 'prompt';

export interface DirectoryPermissionDescriptor {
  mode?: DirectoryPermissionMode;
}

/** Experimental methods are declared locally because lib.dom support varies. */
export interface FileSystemDirectoryHandleLike {
  readonly kind: 'directory';
  readonly name: string;
  queryPermission?(descriptor?: DirectoryPermissionDescriptor): Promise<DirectoryPermissionState>;
  requestPermission?(descriptor?: DirectoryPermissionDescriptor): Promise<DirectoryPermissionState>;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean },
  ): Promise<FileSystemDirectoryHandleLike>;
  getFileHandle?(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
  removeEntry?(name: string): Promise<void>;
}

export interface FileSystemWritableFileLike {
  write(data: Blob | BufferSource | string): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileSystemFileHandleLike {
  readonly kind?: 'file';
  isSameEntry?(other: FileSystemHandle): Promise<boolean>;
  readonly name: string;
  createWritable(options?: { keepExistingData?: boolean }): Promise<FileSystemWritableFileLike>;
  getFile(): Promise<File>;
}

export interface StoredDirectoryHandle {
  metadata: CustomDownloadDirectoryMetadata;
  handle: FileSystemDirectoryHandleLike;
}

interface DirectoryHandleDatabase extends DBSchema {
  handles: {
    key: string;
    value: StoredDirectoryHandle;
  };
  ownership: { key: string; value: string };
}

type HandleStores = ['handles', 'ownership'];

export interface ExtensionDirectoryHandleStoreOptions {
  dbName?: string;
  now?: () => number;
  /** Disable only in isolated tests that do not run under chrome-extension://. */
  enforceExtensionOrigin?: boolean;
  origin?: string;
}

function currentOrigin(): string {
  try {
    return globalThis.location?.origin ?? '';
  } catch {
    return '';
  }
}

export function assertExtensionDirectoryHandleContext(origin = currentOrigin()): void {
  if (!origin.startsWith('chrome-extension://')) {
    throw new DOMException(
      '目录句柄只能存入扩展自身页面或 Service Worker 的 IndexedDB。',
      'SecurityError',
    );
  }
}

function validPermissionState(value: unknown): value is DirectoryPermissionState {
  return value === 'granted' || value === 'prompt' || value === 'denied';
}

function validateDirectoryHandle(handle: FileSystemDirectoryHandleLike): void {
  if (!handle || handle.kind !== 'directory' || typeof handle.name !== 'string' || !handle.name) {
    throw new TypeError('需要有效的 FileSystemDirectoryHandle');
  }
}

function validateStoredDirectoryHandle(
  record: StoredDirectoryHandle,
  expectedHandleId?: string,
): void {
  validateDirectoryHandle(record.handle);
  // A persisted grant must carry its original selection time. Creation may
  // default it to now, but a missing stored timestamp cannot be reconstructed.
  const stored = record.metadata;
  if (
    !stored ||
    typeof stored.handleId !== 'string' ||
    typeof stored.name !== 'string' ||
    typeof stored.selectedAt !== 'number' ||
    !Number.isFinite(stored.selectedAt) ||
    stored.selectedAt < 0
  ) {
    throw new DOMException('目录句柄元数据无效。', 'DataError');
  }
  const metadata = createCustomDownloadDirectoryMetadata(
    stored.handleId,
    stored.name,
    stored.selectedAt,
  );
  if (
    (expectedHandleId != null && metadata.handleId !== expectedHandleId) ||
    metadata.name !== record.handle.name
  ) {
    throw new DOMException('目录句柄元数据不匹配。', 'DataError');
  }
}

/**
 * Persist directory handles under the extension origin. Do not instantiate this
 * class from a content script: its IndexedDB belongs to the host web page.
 */
export class ExtensionDirectoryHandleStore {
  private readonly dbName: string;
  private readonly now: () => number;
  private dbPromise: Promise<IDBPDatabase<DirectoryHandleDatabase>> | undefined;

  constructor(options: ExtensionDirectoryHandleStoreOptions = {}) {
    if (options.enforceExtensionOrigin !== false) {
      assertExtensionDirectoryHandleContext(options.origin ?? currentOrigin());
    }
    this.dbName = options.dbName ?? DIRECTORY_HANDLE_DATABASE;
    this.now = options.now ?? Date.now;
  }

  private database(allowCreation = true): Promise<IDBPDatabase<DirectoryHandleDatabase>> {
    if (this.dbPromise) return this.dbPromise;
    const pending = openDB<DirectoryHandleDatabase>(
      this.dbName,
      DIRECTORY_HANDLE_DATABASE_VERSION,
      {
        upgrade(database, previousVersion, _nextVersion, transaction) {
          if (previousVersion === 0 && !allowCreation) {
            transaction.abort();
            return;
          }
          if (!database.objectStoreNames.contains(STORE_NAME)) {
            database.createObjectStore(STORE_NAME);
          }
          if (!database.objectStoreNames.contains(DIRECTORY_HANDLE_REVISION_STORE)) {
            const ownership = database.createObjectStore(DIRECTORY_HANDLE_REVISION_STORE);
            void ownership
              .put(crypto.randomUUID(), DIRECTORY_HANDLE_REVISION_KEY)
              .catch(() => undefined);
          }
        },
        blocking: () => {
          if (this.dbPromise === pending) this.dbPromise = undefined;
          // Allow another context to upgrade/delete the database. Existing
          // transactions finish normally when close() marks this connection closed.
          void pending.then(
            (database) => database.close(),
            () => undefined,
          );
        },
        terminated: () => {
          if (this.dbPromise === pending) this.dbPromise = undefined;
        },
      },
    );
    this.dbPromise = pending;
    // One rejected attempt is not a permanent connection. Retry only on the
    // next explicit caller operation; never loop or replace a newer promise.
    void pending.catch(() => {
      if (this.dbPromise === pending) this.dbPromise = undefined;
    });
    return pending;
  }

  private async runTransaction<T, Mode extends 'readonly' | 'readwrite'>(
    database: IDBPDatabase<DirectoryHandleDatabase>,
    mode: Mode,
    operation: (
      transaction: IDBPTransaction<DirectoryHandleDatabase, HandleStores, Mode>,
    ) => Promise<T>,
  ): Promise<T> {
    const transaction = database.transaction([STORE_NAME, DIRECTORY_HANDLE_REVISION_STORE], mode);
    const done = transaction.done;
    void done.catch(() => undefined);
    try {
      const value = await operation(transaction);
      await done;
      return value;
    } catch (error) {
      try {
        transaction.abort();
      } catch {
        // The browser can already have ended the transaction.
      }
      await done.catch(() => undefined);
      throw error;
    }
  }

  private withTransaction<T, Mode extends 'readonly' | 'readwrite'>(
    mode: Mode,
    operation: (
      transaction: IDBPTransaction<DirectoryHandleDatabase, HandleStores, Mode>,
    ) => Promise<T>,
    assertCurrent?: () => Promise<void>,
    closeAfterRead = false,
  ): Promise<T> {
    return withDirectoryHandleOperation(
      this.dbName,
      async () => {
        try {
          if (assertCurrent) await assertCurrent();
          const transaction = this.runTransaction(await this.database(), mode, operation);
          // The one-use lookup closes the connection only after the transaction settles.
          return closeAfterRead ? await transaction : transaction;
        } finally {
          if (closeAfterRead) {
            await this.closeConnection().catch(() => undefined);
          }
        }
      },
      mode === 'readonly' && !closeAfterRead ? 'shared' : 'exclusive',
    );
  }

  private write(
    operation: (
      transaction: IDBPTransaction<DirectoryHandleDatabase, HandleStores, 'readwrite'>,
    ) => Promise<unknown>,
    assertCurrent?: () => Promise<void>,
  ): Promise<void> {
    return this.withTransaction(
      'readwrite',
      async (transaction) => {
        await operation(transaction);
        await this.writeRevision(transaction);
      },
      assertCurrent,
    );
  }

  private writeRevision(
    transaction: IDBPTransaction<DirectoryHandleDatabase, HandleStores, 'readwrite'>,
  ) {
    return transaction
      .objectStore(DIRECTORY_HANDLE_REVISION_STORE)
      .put(crypto.randomUUID(), DIRECTORY_HANDLE_REVISION_KEY);
  }

  private async saveRecord(
    handleId: string,
    handle: FileSystemDirectoryHandleLike,
    assertCurrent?: () => Promise<void>,
  ): Promise<StoredDirectoryHandle> {
    validateDirectoryHandle(handle);
    if (typeof handleId !== 'string') throw new TypeError('目录句柄 ID 格式无效');
    const record: StoredDirectoryHandle = {
      metadata: createCustomDownloadDirectoryMetadata(handleId, handle.name, this.now()),
      handle,
    };
    await this.write(async (transaction) => {
      await transaction.objectStore(STORE_NAME).put(record, handleId);
      if (assertCurrent) {
        await transaction
          .objectStore(DIRECTORY_HANDLE_REVISION_STORE)
          .put(crypto.randomUUID(), directoryHandleStageKey(handleId));
      }
    }, assertCurrent);
    return record;
  }

  async save(
    handleId: string,
    handle: FileSystemDirectoryHandleLike,
  ): Promise<StoredDirectoryHandle> {
    return this.saveRecord(handleId, handle);
  }

  /** Check the durable session while the exclusive store lock prevents a
   * terminal cleanup from passing a still-admitted write. */
  async saveStaged(
    handleId: string,
    handle: FileSystemDirectoryHandleLike,
    assertCurrent: () => Promise<void>,
  ): Promise<StoredDirectoryHandle> {
    return this.saveRecord(handleId, handle, assertCurrent);
  }

  async get(
    handleId: string,
    { closeAfterRead = false }: { closeAfterRead?: boolean } = {},
  ): Promise<StoredDirectoryHandle | undefined> {
    const record = await this.withTransaction(
      'readonly',
      (transaction) => transaction.objectStore(STORE_NAME).get(handleId),
      undefined,
      closeAfterRead,
    );
    if (record === undefined) return undefined;
    validateStoredDirectoryHandle(record, handleId);
    return record;
  }

  /** Restore metadata and its grant together after a failed policy commit. */
  async restore(record: StoredDirectoryHandle): Promise<void> {
    const snapshot = { metadata: { ...record.metadata }, handle: record.handle };
    validateStoredDirectoryHandle(snapshot, snapshot.metadata.handleId);
    await this.write((transaction) =>
      transaction.objectStore(STORE_NAME).put(snapshot, snapshot.metadata.handleId),
    );
  }

  async listMetadata(): Promise<CustomDownloadDirectoryMetadata[]> {
    const records = await this.withTransaction('readonly', (transaction) =>
      transaction.objectStore(STORE_NAME).getAll(),
    );
    return records.map((record) => {
      validateStoredDirectoryHandle(record);
      return record.metadata;
    });
  }

  async remove(handleId: string): Promise<void> {
    await this.write(async (transaction) => {
      await transaction.objectStore(STORE_NAME).delete(handleId);
      await transaction
        .objectStore(DIRECTORY_HANDLE_REVISION_STORE)
        .delete(directoryHandleStageKey(handleId));
    });
  }

  /** Legacy Merge handles have a reserved key but no marker. Only a caller
   * that already owns that exact terminal session may retire that key. */
  async removeStaged(
    handleId: string,
    options: { includeLegacyPending?: boolean } = {},
  ): Promise<void> {
    const legacy = options.includeLegacyPending === true && handleId.startsWith('pending-');
    await withDirectoryHandleOperation(this.dbName, async () => {
      if (!this.dbPromise) {
        const databases = await globalThis.indexedDB?.databases?.();
        if (!databases?.some((database) => database.name === this.dbName)) return;
      }
      await this.runTransaction(await this.database(false), 'readwrite', async (transaction) => {
        const key = directoryHandleStageKey(handleId);
        const ownership = transaction.objectStore(DIRECTORY_HANDLE_REVISION_STORE);
        if (!legacy && (await ownership.getKey(key)) === undefined) return;
        await transaction.objectStore(STORE_NAME).delete(handleId);
        await ownership.delete(key);
        await this.writeRevision(transaction);
      });
    });
  }

  async clear(): Promise<void> {
    await this.write(async (transaction) => {
      await transaction.objectStore(STORE_NAME).clear();
      await transaction.objectStore(DIRECTORY_HANDLE_REVISION_STORE).clear();
    });
  }

  async close(): Promise<void> {
    await withDirectoryHandleOperation(this.dbName, () => this.closeConnection());
  }

  private async closeConnection(): Promise<void> {
    const pending = this.dbPromise;
    this.dbPromise = undefined;
    // A failed open owns no connection. Clear only the captured connection.
    const database = await pending?.catch(() => undefined);
    database?.close();
  }
}

export async function queryDirectoryPermission(
  handle: FileSystemDirectoryHandleLike,
  mode: DirectoryPermissionMode = 'readwrite',
): Promise<DirectoryPermissionState> {
  validateDirectoryHandle(handle);
  if (!handle.queryPermission) return 'prompt';
  const state = await handle.queryPermission({ mode });
  if (!validPermissionState(state)) throw new TypeError('浏览器返回了未知的目录权限状态');
  return state;
}

/** Must be called directly from an explicit user action when the state is prompt. */
export async function requestDirectoryPermission(
  handle: FileSystemDirectoryHandleLike,
  mode: DirectoryPermissionMode = 'readwrite',
): Promise<DirectoryPermissionState> {
  validateDirectoryHandle(handle);
  if (!handle.requestPermission) {
    throw new DOMException('当前浏览器不支持恢复目录写入权限。', 'NotSupportedError');
  }
  const state = await handle.requestPermission({ mode });
  if (!validPermissionState(state)) throw new TypeError('浏览器返回了未知的目录权限状态');
  return state;
}

export async function verifyDirectoryPermission(
  handle: FileSystemDirectoryHandleLike,
  options: { mode?: DirectoryPermissionMode; request?: boolean } = {},
): Promise<DirectoryPermissionState> {
  const mode = options.mode ?? 'readwrite';
  const request = options.request === true;
  const current = await queryDirectoryPermission(handle, mode);
  if (current !== 'prompt' || !request) return current;
  return requestDirectoryPermission(handle, mode);
}

/** Resolve or create a strictly relative directory below an authorized root. */
export async function resolveDirectoryHandle(
  root: FileSystemDirectoryHandleLike,
  relativeDirectory: string,
  options: { create?: boolean } = {},
): Promise<FileSystemDirectoryHandleLike> {
  validateDirectoryHandle(root);
  const normalized = validateDownloadRelativePath(relativeDirectory);
  const create = options.create === true;
  let current = root;
  for (const segment of normalized.split('/')) {
    current = await current.getDirectoryHandle(segment, { create });
  }
  return current;
}

function splitFileName(filename: string): { stem: string; extension: string } {
  const index = filename.lastIndexOf('.');
  if (index <= 0) return { stem: filename, extension: '' };
  return { stem: filename.slice(0, index), extension: filename.slice(index) };
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

function isTypeMismatchError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'TypeMismatchError';
}

const FILE_ALLOCATION_LOCK = 'foxfetch:directory-file-allocation';
let allocationTail: Promise<void> = Promise.resolve();

/** Serializes only lookup/create, never Blob writing or task checkpoints.
 * Web Locks coordinate cooperating extension pages/workers in the same storage
 * partition. The fallback protects one module realm only. Neither prevents
 * external applications or non-cooperating code from replacing an entry.
 */
function withFileAllocationLock<T>(allocate: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const locks = globalThis.navigator?.locks;
  if (locks)
    return locks.request(
      FILE_ALLOCATION_LOCK,
      { mode: 'exclusive', ...(signal ? { signal } : {}) },
      allocate,
    );
  let started = false;
  const pending = allocationTail.then(() => {
    signal?.throwIfAborted();
    started = true;
    return allocate();
  });
  allocationTail = pending.then(
    () => undefined,
    () => undefined,
  );
  if (!signal) return pending;
  // Cancel queued callers immediately without releasing the running owner's
  // slot. Its skipped queue entry contains no Blob and checks the same signal.
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      if (!started) {
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      }
    };
    signal.addEventListener('abort', abort, { once: true });
    void pending.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

/** Avoid existing names and coordinate concurrent allocations by this helper. */
export async function createUniqueDirectoryFile(
  directory: FileSystemDirectoryHandleLike,
  filename: string,
  signal?: AbortSignal,
  beforeCreate?: () => void,
  beforeLookup?: () => void,
): Promise<FileSystemFileHandleLike> {
  validateDirectoryHandle(directory);
  const getFileHandle = directory.getFileHandle?.bind(directory);
  if (!getFileHandle) {
    throw new DOMException('当前浏览器不支持写入所选目录。', 'NotSupportedError');
  }
  const normalized = validateDownloadFilename(filename);
  const { stem, extension } = splitFileName(normalized);
  return withFileAllocationLock(async () => {
    for (let index = 0; index < 10_000; index += 1) {
      signal?.throwIfAborted();
      beforeLookup?.();
      const candidate = index === 0 ? normalized : `${stem} (${index})${extension}`;
      try {
        await getFileHandle(candidate);
      } catch (error) {
        if (isTypeMismatchError(error)) continue;
        if (!isNotFoundError(error)) throw error;
        signal?.throwIfAborted();
        beforeCreate?.();
        try {
          const created = await getFileHandle(candidate, { create: true });
          if (created.name !== candidate) {
            validateDownloadFilename(created.name);
            throw new DOMException('目录返回了不同的文件名，已停止写入。', 'InvalidStateError');
          }
          return created;
        } catch (creationError) {
          // A directory can have appeared since the lookup.
          if (!isTypeMismatchError(creationError)) throw creationError;
        }
      }
    }
    throw new DOMException('无法生成不冲突的文件名。', 'InvalidModificationError');
  }, signal);
}

export interface WrittenDirectoryFile {
  fileName: string;
  size: number;
}

/** Check caller ownership synchronously at a native side-effect boundary. */
export type DirectoryNativeWriteAdmission = (stage: 'lookup' | 'allocate' | 'open' | 'write') => void;

const DIRECTORY_READBACK_CHUNK_BYTES = 1024 * 1024;

async function compareDirectoryBlobBytes(
  verified: Blob,
  saved: Blob,
  signal?: AbortSignal,
  digests?: ArrayBuffer[],
): Promise<boolean> {
  signal?.throwIfAborted();
  if (saved.size !== verified.size) return false;
  for (let offset = 0; offset < verified.size; offset += DIRECTORY_READBACK_CHUNK_BYTES) {
    signal?.throwIfAborted();
    const end = Math.min(verified.size, offset + DIRECTORY_READBACK_CHUNK_BYTES);
    // Finish both issued reads, even if one fails, before releasing ownership
    // of the source or letting the caller settle a save receipt.
    const [reference, actual] = await Promise.allSettled([
      Promise.resolve().then(() => verified.slice(offset, end).arrayBuffer()),
      Promise.resolve().then(() => saved.slice(offset, end).arrayBuffer()),
    ]);
    signal?.throwIfAborted();
    if (reference.status === 'rejected') throw reference.reason;
    if (actual.status === 'rejected') throw actual.reason;
    const expected = new Uint8Array(reference.value);
    const bytes = new Uint8Array(actual.value);
    if (expected.byteLength !== end - offset || !equalMergeBytes(expected, bytes)) return false;
    if (digests) digests.push(await crypto.subtle.digest('SHA-256', reference.value));
  }
  return true;
}

/** Compare exact File snapshots without reading either entire file into memory. */
export function directoryBlobBytesEqual(
  verified: Blob,
  saved: Blob,
  signal?: AbortSignal,
): Promise<boolean> {
  return compareDirectoryBlobBytes(verified, saved, signal);
}

/** Check a fresh snapshot against digests captured during the source comparison. */
export async function verifyDirectoryFileSnapshots(
  handle: Pick<FileSystemFileHandleLike, 'getFile'>,
  verified: Blob,
  saved: File,
  signal?: AbortSignal,
): Promise<'verified' | 'mismatch' | 'changed'> {
  const digests: ArrayBuffer[] = [];
  if (!(await compareDirectoryBlobBytes(verified, saved, signal, digests))) return 'mismatch';
  signal?.throwIfAborted();
  const current = await handle.getFile();
  signal?.throwIfAborted();
  if (current.size !== saved.size || current.lastModified !== saved.lastModified) return 'changed';

  let offset = 0;
  for (const digest of digests) {
    signal?.throwIfAborted();
    const end = Math.min(current.size, offset + DIRECTORY_READBACK_CHUNK_BYTES);
    const bytes = await current.slice(offset, end).arrayBuffer();
    signal?.throwIfAborted();
    if (bytes.byteLength !== end - offset) return 'changed';
    const actual = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    signal?.throwIfAborted();
    const expected = new Uint8Array(digest);
    if (!equalMergeBytes(actual, expected)) return 'changed';
    offset = end;
  }
  return 'verified';
}

/**
 * Commit a previously verified local Blob into an authorized directory and
 * re-read it before reporting success. Remove uncommitted output only after
 * confirmed writer shutdown; retain committed or uncertain output on failure.
 */
export async function writeVerifiedBlobToDirectory(
  directory: FileSystemDirectoryHandleLike,
  filename: string,
  blob: Blob,
  expectedSize = blob.size,
  options: {
    signal?: AbortSignal;
    /** Require exact content readback when no outer verifier owns that check. */
    verifyBytes?: boolean;
    beforeNativeWrite?: DirectoryNativeWriteAdmission;
    /** Synchronous ownership check before any writer/checkpoint cleanup can
     * act on an unexpected allocation identity. Rejection retains that entry. */
    validateAllocation?: (file: WrittenDirectoryFile) => void | Promise<void>;
    /** Persist the actual allocated name before opening a writer. No path or handle escapes. */
    onAllocated?: (file: WrittenDirectoryFile) => Promise<void>;
    /** Called only after removal of this new, uncommitted entry succeeds. */
    onRemoved?: (file: WrittenDirectoryFile) => Promise<void>;
  } = {},
): Promise<WrittenDirectoryFile> {
  const { signal, verifyBytes, beforeNativeWrite, validateAllocation, onAllocated, onRemoved } = options;
  signal?.throwIfAborted();
  if (
    !(blob instanceof Blob) ||
    blob.size <= 0 ||
    !Number.isSafeInteger(expectedSize) ||
    expectedSize !== blob.size
  ) {
    throw new DOMException('待保存的媒体文件为空或大小不匹配。', 'DataError');
  }
  const permission = await verifyDirectoryPermission(directory);
  if (permission !== 'granted') {
    throw new DOMException('自定义目录需要重新授权，请点击保存位置。', 'NotAllowedError');
  }
  signal?.throwIfAborted();
  const handle = await createUniqueDirectoryFile(
    directory, filename, signal,
    beforeNativeWrite && (() => beforeNativeWrite('allocate')),
    beforeNativeWrite && (() => beforeNativeWrite('lookup')),
  );
  const fileName = handle.name;
  const assertEmpty = async (current: FileSystemFileHandleLike) => {
    const file = await current.getFile();
    if (file.size !== 0 || file.name !== fileName || current.name !== fileName || handle.name !== fileName)
      throw new DOMException('目标文件已变化，已保留原文件。', 'InvalidStateError');
  };
  const comparable = (entry: FileSystemFileHandleLike): entry is FileSystemFileHandleLike & FileSystemHandle =>
    entry.kind === 'file' && typeof entry.isSameEntry === 'function';
  const checkEntry = async () => {
    if (!directory.getFileHandle) throw new Error('DIRECTORY_UNAVAILABLE');
    const current = await directory.getFileHandle(fileName);
    if (current !== handle && (!comparable(current) || (await handle.isSameEntry?.(current)) !== true))
      throw new DOMException('目标文件已被替换，已停止写入。', 'InvalidStateError');
    await assertEmpty(current);
  };
  // Name lookup and removal are not atomic. Never delete by name alone.
  const removeUncommitted = async () => {
    try {
      if (!directory.removeEntry) throw new Error('DIRECTORY_UNAVAILABLE');
      await checkEntry();
      await directory.removeEntry(fileName);
    } catch (error) {
      throw new Error('DIRECTORY_CLEANUP_FAILED', { cause: error });
    }
    await onRemoved?.({ fileName, size: expectedSize });
  };
  await validateAllocation?.({ fileName, size: expectedSize });
  if (onAllocated || signal) {
    try {
      await onAllocated?.({ fileName, size: expectedSize });
      signal?.throwIfAborted();
    } catch (error) {
      await removeUncommitted();
      if (signal?.aborted) throw error;
      throw new Error('DIRECTORY_CHECKPOINT_FAILED', { cause: error });
    }
  }
  let writable: FileSystemWritableFileLike;
  // Chromium file handles can compare entries across independent lookups.
  if (handle.isSameEntry) await checkEntry();
  else await assertEmpty(handle);
  signal?.throwIfAborted();
  beforeNativeWrite?.('open');
  try {
    writable = await handle.createWritable({ keepExistingData: false });
  } catch (error) {
    if (signal) await removeUncommitted();
    throw error;
  }
  let closing = false;
  let writeAdmissionDenied = false;
  let aborting: Promise<boolean> | undefined;
  const stopWriter = async (reason: unknown): Promise<boolean> => {
    try {
      if (!writable.abort) return false;
      await writable.abort(reason);
      return true;
    } catch {
      return false;
    }
  };
  const startAbort = (reason: unknown) => {
    aborting ??= Promise.resolve().then(() => stopWriter(reason));
    return aborting;
  };
  const abort = () => {
    if (!closing) void startAbort(signal?.reason);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    if (signal && !writable.abort)
      throw new DOMException('当前浏览器不支持取消目录写入。', 'NotSupportedError');
    try {
      beforeNativeWrite?.('write');
    } catch (error) {
      writeAdmissionDenied = true;
      throw error;
    }
    if (signal) {
      // Opt-in streaming; existing callers keep the original single-Blob write.
      for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
        signal.throwIfAborted();
        const end = Math.min(blob.size, offset + 1024 * 1024);
        const chunk = blob.slice(offset, end);
        if (chunk.size !== end - offset) {
          throw new DOMException('无法读取完整的媒体分块以保存文件。', 'DataError');
        }
        await writable.write(chunk);
      }
      signal.throwIfAborted();
    } else await writable.write(blob);
    // The staged bytes are not public until close. Check the empty destination
    // again after a slow write, while the staging writer can still abort.
    if (handle.isSameEntry) {
      await checkEntry();
      signal?.throwIfAborted();
    }
    closing = true;
    await writable.close();
    const file = await handle.getFile();
    if (file.size !== expectedSize) {
      throw new DOMException('保存后的文件大小校验失败。', 'DataError');
    }
    // Native close has committed. Late cancellation cannot make the file
    // disposable or bypass verification before success is reported.
    if (verifyBytes) {
      const verification = await verifyDirectoryFileSnapshots(handle, blob, file);
      if (verification === 'mismatch') {
        throw new DOMException('保存后的文件内容与已验证媒体不一致。', 'DataError');
      }
      if (verification === 'changed') {
        throw new DOMException('核对期间保存的文件已发生变化。', 'DataError');
      }
    }
    return { fileName, size: file.size };
  } catch (error) {
    // Once native close has started, either a close failure or a readback
    // failure can leave a file that we no longer have authority to delete.
    if (closing) throw error;
    const alreadyAborting = aborting !== undefined;
    let stopped = await startAbort(error);
    // FileSystemWritableFileStream may be locked during write(). Now that
    // that write has settled, retry a rejected in-flight abort once.
    if (!stopped && alreadyAborting) stopped = await stopWriter(error);
    if (!stopped) throw new Error('DIRECTORY_WRITE_STATUS_UNAVAILABLE', { cause: error });
    if (writeAdmissionDenied) throw error;
    await removeUncommitted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}
