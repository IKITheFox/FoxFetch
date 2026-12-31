import {
  createConsumerObservationBuilder,
  type ConsumerObservation,
} from '../detector/consumer-observation';

/**
 * Versioned ownership primitives for the cache-host migration. A directory is
 * never adopted just because its name matches. The v2 root is deliberately not
 * read, rewritten or swept by this module.
 */
export const OWNED_MSE_CACHE_ROOT = 'foxfetch-mse-cache-v3';
export const MSE_CACHE_OWNERSHIP_FILE = 'ownership.json';
export const MSE_CACHE_PUBLICATION_MARKER = 'publication-pending';
const MAX_RECORD_BYTES = 4_096;
const MAX_DIRECTORY_ENTRIES = 4_096;
const SWEEP_BATCH_SIZE = 64;
const UUID_PATTERN = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu;
const DELETE_REQUESTED = 'delete-requested';

export type MseCacheIdentity =
  { kind: 'session'; sessionId: string } | { kind: 'output'; sessionId: string; outputId: string };

interface OwnershipRecord {
  version: 3;
  ownerId: string;
  generation: string;
  identity: MseCacheIdentity;
  createdAt: number;
  touchedAt: number;
}

type IterableDirectory = FileSystemDirectoryHandle & {
  entries(): AsyncIterableIterator<[string, FileSystemHandle]>;
};

interface SweepResult {
  visited: number;
  deleted: number;
  preserved: number;
}

export interface CacheLockLease {
  release(): Promise<void>;
}

function unavailable(): Error {
  return new Error('无法确认缓存的归属或完整性，请重新捕获或重试；原缓存未被覆盖。');
}

function identityKey(identity: MseCacheIdentity): string {
  const valid = (value: string) =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 160 &&
    !/[\0\r\n]/u.test(value);
  if (!valid(identity.sessionId) || (identity.kind === 'output' && !valid(identity.outputId)))
    throw unavailable();
  if (identity.kind === 'session') return JSON.stringify(['session', identity.sessionId]);
  if (identity.kind === 'output')
    return JSON.stringify(['output', identity.sessionId, identity.outputId]);
  throw unavailable();
}

export async function ownedCacheDirectoryName(identity: MseCacheIdentity): Promise<string> {
  return `${identity.kind}-${await digestName(identityKey(identity))}`;
}

async function digestName(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function ownedCacheTrackName(trackId: string): Promise<string> {
  identityKey({ kind: 'session', sessionId: trackId });
  return `track-${await digestName(trackId)}`;
}

async function claimLock(name: string, mode: LockMode): Promise<CacheLockLease | undefined> {
  if (!navigator.locks?.request)
    throw new Error('浏览器缺少缓存并发保护能力，请更新浏览器后重试。');
  return new Promise((resolve, reject) => {
    let release!: () => void;
    const held = new Promise<void>((done) => {
      release = done;
    });
    const complete = navigator.locks.request(name, { mode, ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(undefined);
        return;
      }
      let released = false;
      resolve({
        release: async () => {
          if (!released) {
            released = true;
            release();
          }
          await complete;
        },
      });
      return held;
    });
    void complete.catch(reject);
  });
}

/** The host holds this separately from the Worker until a browser save settles. */
export async function acquireCacheReadLease(identity: MseCacheIdentity): Promise<CacheLockLease> {
  const name = await ownedCacheDirectoryName(identity);
  const lease = await claimLock(`foxfetch-cache-v3:read:${name}`, 'shared');
  if (!lease) throw new Error('缓存正在回收，请重新捕获或重试。');
  return lease;
}

/** Background-only: caller must durably retire its own pre-registered session. */
export async function removeAbandonedCacheSession(
  sessionId: string,
  notBefore: number,
): Promise<'removed' | 'missing' | 'protected'> {
  if (!Number.isSafeInteger(notBefore) || notBefore < 0) throw unavailable();
  const identity: MseCacheIdentity = { kind: 'session', sessionId };
  const name = await ownedCacheDirectoryName(identity);
  const owner = await claimLock(`foxfetch-cache-v3:owner:${name}`, 'exclusive');
  if (!owner) return 'protected';
  try {
    const reader = await claimLock(`foxfetch-cache-v3:read:${name}`, 'exclusive');
    if (!reader) return 'protected';
    try {
      let root: FileSystemDirectoryHandle;
      let directory: FileSystemDirectoryHandle;
      try {
        root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle(OWNED_MSE_CACHE_ROOT);
        directory = await root.getDirectoryHandle(name);
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return 'missing';
        throw error;
      }
      const record = await readRecord(directory);
      if (
        identityKey(record.identity) !== identityKey(identity) ||
        record.createdAt < notBefore ||
        (await publicationProtected(directory))
      )
        return 'protected';
      // Do not adopt, rewrite, scan unrelated directories or clear a publication
      // marker. The two locks fence live writers and all cooperative readers.
      await root.removeEntry(name, { recursive: true });
      return 'removed';
    } finally {
      await reader.release();
    }
  } finally {
    await owner.release();
  }
}

async function readRecord(
  directory: FileSystemDirectoryHandle,
  live?: () => boolean,
): Promise<OwnershipRecord> {
  const handle = await directory.getFileHandle(MSE_CACHE_OWNERSHIP_FILE);
  if (live && !live()) throw unavailable();
  const file = await handle.getFile();
  if (file.size > MAX_RECORD_BYTES || (live && !live())) throw unavailable();
  const value = JSON.parse(await file.text()) as Partial<OwnershipRecord>;
  if (
    !value ||
    value.version !== 3 ||
    typeof value.ownerId !== 'string' ||
    !UUID_PATTERN.test(value.ownerId) ||
    typeof value.generation !== 'string' ||
    !UUID_PATTERN.test(value.generation) ||
    !Number.isSafeInteger(value.createdAt) ||
    !Number.isSafeInteger(value.touchedAt) ||
    value.createdAt! < 0 ||
    value.touchedAt! < value.createdAt! ||
    !value.identity
  )
    throw unavailable();
  identityKey(value.identity);
  return value as OwnershipRecord;
}

async function writeRecord(
  directory: FileSystemDirectoryHandle,
  record: OwnershipRecord,
): Promise<void> {
  await writeJson(directory, MSE_CACHE_OWNERSHIP_FILE, record);
}

async function writeJson(
  directory: FileSystemDirectoryHandle,
  name: string,
  value: unknown,
): Promise<void> {
  const file = await directory.getFileHandle(name, { create: true });
  const writable = await file.createWritable();
  try {
    await writable.write(JSON.stringify(value));
    await writable.close();
  } catch (error) {
    await writable.abort(error).catch(() => undefined);
    throw error;
  }
}

async function hasFile(directory: FileSystemDirectoryHandle, name: string): Promise<boolean> {
  try {
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return false;
    throw error;
  }
}

async function publicationProtected(directory: FileSystemDirectoryHandle): Promise<boolean> {
  let visited = 0;
  for await (const [name] of directory.entries()) {
    // Unknown excess metadata is preserved, never treated as evidence of idleness.
    if (++visited > MAX_DIRECTORY_ENTRIES || name.startsWith(MSE_CACHE_PUBLICATION_MARKER))
      return true;
  }
  return false;
}

const TRACK_NAME = /^track-[\da-f]{64}$/u;
const COMPLETION_PREFIX = 'complete-';

interface CacheHistoryRegistration {
  sessionId: string;
  registeredAt: number;
  retiredAt?: number;
}

async function readSessionHistory(
  root: FileSystemDirectoryHandle,
  name: string,
  registrations: ReadonlyMap<string, number>,
  live: () => boolean,
) {
  const lease = await claimLock(`foxfetch-cache-v3:read:${name}`, 'exclusive');
  if (!lease) return;
  try {
    if (!live()) return;
    const directory = (await root.getDirectoryHandle(name)) as IterableDirectory;
    if (!live()) return;
    const owner = await readRecord(directory, live);
    const registeredAt = registrations.get(owner.identity.sessionId);
    if (
      !live() ||
      owner.identity.kind !== 'session' ||
      Object.keys(owner).length !== 6 ||
      Object.keys(owner.identity).length !== 2 ||
      registeredAt === undefined ||
      owner.createdAt < registeredAt ||
      (await ownedCacheDirectoryName(owner.identity)) !== name ||
      !live()
    )
      return;

    const tracks = new Map<string, FileSystemFileHandle>();
    const completions = new Map<string, FileSystemFileHandle>();
    let visited = 0;
    let sawOwner = false;
    for await (const [key, entry] of directory.entries()) {
      if (!live() || ++visited > MAX_DIRECTORY_ENTRIES || entry.kind !== 'file') return;
      if (key === MSE_CACHE_OWNERSHIP_FILE) {
        if (sawOwner) return;
        sawOwner = true;
        continue;
      }
      const marker = key.startsWith(COMPLETION_PREFIX);
      const track = marker ? key.slice(COMPLETION_PREFIX.length) : key;
      const files = marker ? completions : tracks;
      // Publication/deletion markers, incomplete tracks and unknown entries
      // cannot establish the absence of native work.
      if (!TRACK_NAME.test(track) || files.has(track)) return;
      files.set(track, entry as FileSystemFileHandle);
    }
    if (!live() || !sawOwner || !tracks.size || tracks.size !== completions.size) return;

    const metadata: Array<{
      track: string;
      size: number;
      lastModified: number;
      completionSize: number;
      completionLastModified: number;
    }> = [];
    for (const track of [...tracks.keys()].sort()) {
      const completion = completions.get(track);
      if (!completion || !live()) return;
      const descriptor = await completion.getFile();
      if (!live() || descriptor.size > MAX_RECORD_BYTES) return;
      const receipt = JSON.parse(await descriptor.text()) as Record<string, unknown> | null;
      if (
        !live() ||
        !receipt ||
        Object.keys(receipt).length !== 3 ||
        receipt.version !== 3 ||
        receipt.generation !== owner.generation ||
        typeof receipt.sizeBytes !== 'number' ||
        !Number.isSafeInteger(receipt.sizeBytes) ||
        receipt.sizeBytes < 0
      )
        return;
      // File metadata only. The track's body is never opened or copied.
      const file = await tracks.get(track)!.getFile();
      if (!live() || file.size !== receipt.sizeBytes) return;
      metadata.push({
        track,
        size: file.size,
        lastModified: file.lastModified,
        completionSize: descriptor.size,
        completionLastModified: descriptor.lastModified,
      });
    }
    // The directory owner may touch its record or request deletion before
    // obtaining this read lock. Recheck both before publishing the snapshot.
    if (!live()) return;
    const latest = await readRecord(directory, live);
    if (
      !live() ||
      JSON.stringify(latest) !== JSON.stringify(owner) ||
      (await hasFile(directory, DELETE_REQUESTED)) ||
      !live()
    )
      return;
    return { name, registeredAt, owner, tracks: metadata };
  } finally {
    await lease.release();
  }
}

/** One private v3 OPFS snapshot. The Worker must separately prove the
 * registration ledger and compare a fresh observation in its other window. */
export async function readOwnedMseCacheHistory(
  registrations: readonly CacheHistoryRegistration[],
  live: () => boolean,
): Promise<ConsumerObservation | undefined> {
  try {
    const storage = navigator.storage;
    const locks = navigator.locks;
    const getDirectory = storage?.getDirectory;
    const request = locks?.request;
    if (!storage || !locks || typeof getDirectory !== 'function' || typeof request !== 'function')
      return;
    const current = () =>
      live() &&
      navigator.storage === storage &&
      navigator.locks === locks &&
      storage.getDirectory === getDirectory &&
      locks.request === request;
    if (!current()) return;
    const active = new Map<string, number>();
    for (const registration of registrations) {
      if (registration.retiredAt !== undefined) continue;
      if (
        active.has(registration.sessionId) ||
        !Number.isSafeInteger(registration.registeredAt) ||
        registration.registeredAt < 0
      )
        return;
      active.set(registration.sessionId, registration.registeredAt);
    }
    const origin = await getDirectory.call(storage);
    if (!current()) return;
    let root: IterableDirectory | undefined;
    try {
      root = (await origin.getDirectoryHandle(OWNED_MSE_CACHE_ROOT)) as IterableDirectory;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) return;
    }
    if (!current()) return;

    const sessions = new Map<string, NonNullable<Awaited<ReturnType<typeof readSessionHistory>>>>();
    if (root) {
      for await (const [name, entry] of root.entries()) {
        if (
          !current() ||
          sessions.size >= active.size ||
          sessions.has(name) ||
          entry.kind !== 'directory' ||
          !/^session-[\da-f]{64}$/u.test(name)
        )
          return;
        const session = await readSessionHistory(root, name, active, current);
        if (!session || !current()) return;
        sessions.set(name, session);
      }
    }
    const builder = createConsumerObservationBuilder();
    builder.node('storage', storage);
    builder.node('get-directory', getDirectory);
    builder.node('locks', locks);
    builder.node('request-lock', request);
    builder.value(
      'v3-sessions',
      [...sessions.keys()].sort().map((name) => sessions.get(name)!),
    );
    const result = builder.finish();
    if (result.complete && current()) return result;
  } catch {
    return;
  }
}

export interface CachePublicationLease {
  /** Call only when the read has not started, or is proven terminal. */
  finish(): Promise<void>;
}

/** Host-owned pin survives Worker termination; its durable marker survives host loss. */
export async function startCachePublication(
  identity: MseCacheIdentity,
): Promise<CachePublicationLease> {
  const stable = { ...identity };
  const name = await ownedCacheDirectoryName(stable);
  const reader = await acquireCacheReadLease(stable);
  let directory: FileSystemDirectoryHandle;
  let record: OwnershipRecord;
  const marker = `${MSE_CACHE_PUBLICATION_MARKER}-${crypto.randomUUID()}`;
  try {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle(OWNED_MSE_CACHE_ROOT);
    directory = await root.getDirectoryHandle(name);
    record = await readRecord(directory);
    if (
      identityKey(record.identity) !== identityKey(stable) ||
      (await hasFile(directory, DELETE_REQUESTED))
    )
      throw unavailable();
    await directory.getFileHandle(marker, { create: true });
  } catch (error) {
    await reader.release();
    throw error;
  }
  let finished: Promise<void> | undefined;
  return {
    finish: () => {
      if (finished) return finished;
      const attempt = (async () => {
        try {
          const current = await readRecord(directory);
          if (current.generation !== record.generation || current.ownerId !== record.ownerId)
            throw unavailable();
          if (stable.kind === 'output')
            await directory.getFileHandle(DELETE_REQUESTED, { create: true });
          try {
            await directory.removeEntry(marker);
          } catch (error) {
            // A previous terminal release may have removed the marker before
            // a later cleanup step failed. Never treat other I/O failures as
            // success, and keep the exact-generation verification above.
            if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
          }
        } finally {
          await reader.release();
        }
        // If the Worker is gone, this host can complete an explicitly requested
        // cleanup, but only for the exact generation whose native read has ended.
        const owner = await claimLock(`foxfetch-cache-v3:owner:${name}`, 'exclusive');
        if (!owner) return;
        try {
          const exclusive = await claimLock(`foxfetch-cache-v3:read:${name}`, 'exclusive');
          if (!exclusive) return;
          try {
            const current = await readRecord(directory);
            if (
              current.generation !== record.generation ||
              current.ownerId !== record.ownerId ||
              !(await hasFile(directory, DELETE_REQUESTED)) ||
              (await publicationProtected(directory))
            )
              return;
            const root = await (
              await navigator.storage.getDirectory()
            ).getDirectoryHandle(OWNED_MSE_CACHE_ROOT);
            await root.removeEntry(name, { recursive: true });
          } finally {
            await exclusive.release();
          }
        } finally {
          await owner.release();
        }
      })();
      finished = attempt;
      // Coalesce an in-flight attempt, but let the owner explicitly retry a
      // transient I/O failure. There is no background or unbounded retry loop.
      void attempt.catch(() => {
        if (finished === attempt) finished = undefined;
      });
      return attempt;
    },
  };
}

export class OwnedCacheDirectory {
  private released = false;
  private active = 0;
  private finishIdle: (() => void) | undefined;
  private releasePromise: Promise<void> | undefined;
  constructor(
    readonly name: string,
    readonly directory: FileSystemDirectoryHandle,
    readonly record: Readonly<OwnershipRecord>,
    private readonly lock: CacheLockLease,
  ) {}

  /** Calls admitted before release retain the ownership lock until they settle. */
  async run<T>(operation: (directory: FileSystemDirectoryHandle) => Promise<T>): Promise<T> {
    if (this.released) throw unavailable();
    this.active++;
    try {
      return await operation(this.directory);
    } finally {
      if (--this.active === 0) this.finishIdle?.();
    }
  }

  async markWriting(fileName: string): Promise<void> {
    this.assertDataName(fileName);
    await this.run(async (directory) => {
      await directory.getFileHandle(`incomplete-${fileName}`, { create: true });
    });
  }

  /** Only call after the data writer flush/close has succeeded. */
  async markComplete(
    fileName: string,
    expectedBytes?: number,
    writtenFile?: FileSystemFileHandle,
  ): Promise<File> {
    this.assertDataName(fileName);
    if (expectedBytes !== undefined && (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0))
      throw unavailable();
    return this.run(async (directory) => {
      // Reject before writing a receipt: a failed removal of an absent marker
      // must not leave data certified by a commit that reported failure.
      if (!(await hasFile(directory, `incomplete-${fileName}`))) throw unavailable();
      const data = await (writtenFile ?? (await directory.getFileHandle(fileName))).getFile();
      if (expectedBytes !== undefined && data.size !== expectedBytes) throw unavailable();
      await writeJson(directory, `complete-${fileName}`, {
        version: 3,
        generation: this.record.generation,
        sizeBytes: data.size,
      });
      await directory.removeEntry(`incomplete-${fileName}`);
      // This return is a commit receipt, not a cached assertion: every awaited
      // storage step above must succeed. Later independent reads still use
      // assertComplete() to revalidate the on-disk receipt and file size.
      return data;
    });
  }

  async assertComplete(fileName: string): Promise<File> {
    this.assertDataName(fileName);
    return this.run(async (directory) => {
      if (await hasFile(directory, `incomplete-${fileName}`)) throw unavailable();
      const descriptor = await (await directory.getFileHandle(`complete-${fileName}`)).getFile();
      if (descriptor.size > MAX_RECORD_BYTES) throw unavailable();
      const complete = JSON.parse(await descriptor.text()) as Record<string, unknown> | null;
      const data = await (await directory.getFileHandle(fileName)).getFile();
      if (
        !complete ||
        complete.version !== 3 ||
        complete.generation !== this.record.generation ||
        !Number.isSafeInteger(complete.sizeBytes) ||
        complete.sizeBytes !== data.size
      )
        throw unavailable();
      // Publish this exact checked snapshot, not a second getFile() result that
      // could differ after an asynchronous boundary or external modification.
      return data;
    });
  }

  async prepareWrite(fileName: string, replace = false): Promise<void> {
    this.assertDataName(fileName);
    if (await this.run((directory) => hasFile(directory, fileName))) {
      if (replace) throw new Error('缓存输出已存在，请使用新的输出标识或先明确删除。');
      await this.assertComplete(fileName);
    }
    if (await this.run((directory) => hasFile(directory, DELETE_REQUESTED))) throw unavailable();
    await this.markWriting(fileName);
  }

  /** A browser save reader must not observe an in-place mutation or deletion. */
  async mutationLease(): Promise<CacheLockLease> {
    const lease = await claimLock(`foxfetch-cache-v3:read:${this.name}`, 'exclusive');
    if (!lease) throw new Error('缓存正在保存，请等待下载完成后重试。');
    return lease;
  }

  /**
   * Raw capture only: the caller must never mutate a sealed segment. This
   * shared lease permits writing a NEW/never-published segment alongside
   * snapshot readers, while an exclusive directory deletion still cannot run.
   */
  async appendLease(): Promise<CacheLockLease> {
    if (this.record.identity.kind !== 'session') throw unavailable();
    const lease = await claimLock(`foxfetch-cache-v3:read:${this.name}`, 'shared');
    if (!lease) throw new Error('缓存正在回收，请重新捕获或重试。');
    return lease;
  }

  async touch(): Promise<void> {
    await this.run(async (directory) => {
      const now = Math.max(Date.now(), this.record.touchedAt);
      if (now - this.record.touchedAt < 5 * 60 * 1_000) return;
      const next = { ...this.record, touchedAt: now };
      await writeRecord(directory, next);
      Object.assign(this.record, next);
    });
  }

  release(): Promise<void> {
    if (!this.releasePromise) {
      this.released = true;
      this.releasePromise = (async () => {
        if (this.active > 0)
          await new Promise<void>((resolve) => {
            this.finishIdle = resolve;
          });
        await this.lock.release();
      })();
    }
    return this.releasePromise;
  }

  private assertDataName(fileName: string): void {
    if (!/^(?:track-[\da-f]{64}|merged-output\.bin)$/u.test(fileName)) throw unavailable();
  }
}

export class MseCacheOwnership {
  private readonly ownerId = crypto.randomUUID();
  private readonly leases = new Map<string, Promise<OwnedCacheDirectory>>();
  private closing: Promise<void> | undefined;
  private sweepInFlight: Promise<SweepResult> | undefined;
  private sweepCursor:
    | { root: IterableDirectory; iterator: AsyncIterableIterator<[string, FileSystemHandle]> }
    | undefined;

  async acquire(identity: MseCacheIdentity, create: boolean): Promise<OwnedCacheDirectory> {
    if (this.closing) throw unavailable();
    // Snapshot identity before hashing/awaiting; callers cannot retarget a claim.
    const key = identityKey(identity);
    const existing = this.leases.get(key);
    if (existing) return existing;
    const stable = JSON.parse(key) as string[];
    const ownedIdentity: MseCacheIdentity =
      stable[0] === 'session'
        ? { kind: 'session', sessionId: stable[1]! }
        : { kind: 'output', sessionId: stable[1]!, outputId: stable[2]! };
    // Reserve before digesting so concurrent callers share the same hash and
    // owner claim. The existing lease Map is also the path-name cache.
    const pending = ownedCacheDirectoryName(ownedIdentity).then((name) =>
      this.open(name, ownedIdentity, create),
    );
    this.leases.set(key, pending);
    try {
      return await pending;
    } catch (error) {
      if (this.leases.get(key) === pending) this.leases.delete(key);
      throw error;
    }
  }

  private async open(
    name: string,
    identity: MseCacheIdentity,
    create: boolean,
  ): Promise<OwnedCacheDirectory> {
    const lock = await claimLock(`foxfetch-cache-v3:owner:${name}`, 'exclusive');
    if (!lock) throw new Error('缓存正由另一个任务使用，请等待原任务结束或重新捕获。');
    try {
      const storage = await navigator.storage.getDirectory();
      const root = await storage.getDirectoryHandle(OWNED_MSE_CACHE_ROOT, { create });
      let directory: FileSystemDirectoryHandle;
      let fresh = false;
      try {
        directory = await root.getDirectoryHandle(name);
      } catch (error) {
        if (!create || !(error instanceof DOMException && error.name === 'NotFoundError'))
          throw error;
        directory = await root.getDirectoryHandle(name, { create: true });
        fresh = true;
      }
      const now = Date.now();
      const record: OwnershipRecord = fresh
        ? {
            version: 3,
            ownerId: this.ownerId,
            generation: crypto.randomUUID(),
            identity,
            createdAt: now,
            touchedAt: now,
          }
        : await readRecord(directory);
      if (record.ownerId !== this.ownerId || identityKey(record.identity) !== identityKey(identity))
        throw unavailable();
      if (fresh) await writeRecord(directory, record);
      return new OwnedCacheDirectory(name, directory, record, lock);
    } catch (error) {
      await lock.release();
      throw error;
    }
  }

  releaseAll(): Promise<void> {
    // Publish a single disposal barrier before any release callback can
    // re-enter. A second caller must not see an empty, already-drained map.
    return this.closing ??= Promise.resolve().then(() => this.drain());
  }

  private async drain(): Promise<void> {
    const pending = [...this.leases.values()];
    this.leases.clear();
    const releases = pending.map(async (entry) => {
      const lease = await entry.catch(() => undefined);
      await lease?.release();
    });
    if (this.sweepInFlight) releases.push(this.sweepInFlight.then(() => {}, () => {}));
    try {
      await Promise.all(releases);
    } catch (error) {
      // Never call iterator.return during next() or an active deletion.
      await Promise.allSettled(releases);
      await this.closeSweepCursor().catch(() => undefined);
      throw error;
    }
    await this.closeSweepCursor();
  }

  /** Defer an explicit clear while a host/browser still owns a snapshot. */
  async remove(identity: MseCacheIdentity): Promise<boolean> {
    let lease: OwnedCacheDirectory;
    try {
      lease = await this.acquire(identity, false);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return true;
      throw error;
    }
    await lease.run(async (directory) => {
      await directory.getFileHandle(DELETE_REQUESTED, { create: true });
    });
    const reader = await claimLock(`foxfetch-cache-v3:read:${lease.name}`, 'exclusive');
    if (!reader) return false;
    try {
      if (await publicationProtected(lease.directory)) return false;
      await lease.run(async () => {
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle(OWNED_MSE_CACHE_ROOT);
        await root.removeEntry(lease.name, { recursive: true });
      });
      this.leases.delete(identityKey(lease.record.identity));
      await lease.release();
      return true;
    } finally {
      await reader.release();
    }
  }

  async cleanupRequested(identity: MseCacheIdentity): Promise<void> {
    let lease: OwnedCacheDirectory;
    try {
      lease = await this.acquire(identity, false);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'NotFoundError') return;
      throw error;
    }
    if (await hasFile(lease.directory, DELETE_REQUESTED)) await this.remove(lease.record.identity);
  }

  /** Concurrent callers join the current bounded batch and its original cutoff. */
  sweepExpired(cutoff: number): Promise<SweepResult> {
    if (this.closing || !Number.isSafeInteger(cutoff) || cutoff < 0)
      return Promise.reject(unavailable());
    if (this.sweepInFlight) return this.sweepInFlight;
    const pending = this.sweepBatch(cutoff).finally(() => {
      if (this.sweepInFlight === pending) this.sweepInFlight = undefined;
    });
    this.sweepInFlight = pending;
    return pending;
  }

  private async closeSweepCursor(): Promise<void> {
    const cursor = this.sweepCursor;
    this.sweepCursor = undefined;
    await cursor?.iterator.return?.();
  }

  private async sweepBatch(cutoff: number): Promise<SweepResult> {
    if (!this.sweepCursor) {
      const storage = await navigator.storage.getDirectory();
      let root: IterableDirectory;
      try {
        root = (await storage.getDirectoryHandle(OWNED_MSE_CACHE_ROOT)) as IterableDirectory;
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError')
          return { visited: 0, deleted: 0, preserved: 0 };
        throw error;
      }
      this.sweepCursor = { root, iterator: root.entries() };
    }
    const { root, iterator } = this.sweepCursor;
    let visited = 0,
      deleted = 0,
      preserved = 0;
    // Do not use for-await/break: it consumes the next (65th) entry and closes
    // iteration, repeatedly starving entries behind a retained first batch.
    // One iterator, not a list of all names, survives until end/error/disposal.
    while (visited < SWEEP_BATCH_SIZE && !this.closing) {
      let next: IteratorResult<[string, FileSystemHandle]>;
      try {
        next = await iterator.next();
      } catch (error) {
        await this.closeSweepCursor().catch(() => undefined);
        throw error;
      }
      if (next.done) {
        this.sweepCursor = undefined;
        break;
      }
      if (this.closing) break;
      const [name, handle] = next.value;
      visited++;
      if (handle.kind !== 'directory' || !/^(session|output)-[\da-f]{64}$/u.test(name)) {
        preserved++;
        continue;
      }
      const owner = await claimLock(`foxfetch-cache-v3:owner:${name}`, 'exclusive');
      if (!owner) {
        preserved++;
        continue;
      }
      try {
        const reader = await claimLock(`foxfetch-cache-v3:read:${name}`, 'exclusive');
        if (!reader) {
          preserved++;
          continue;
        }
        try {
          const directory = await root.getDirectoryHandle(name);
          const record = await readRecord(directory).catch(() => undefined);
          if (
            this.closing ||
            !record ||
            (await ownedCacheDirectoryName(record.identity)) !== name ||
            record.touchedAt >= cutoff ||
            (await publicationProtected(directory))
          ) {
            preserved++;
            continue;
          }
          if (this.closing) {
            preserved++;
            continue;
          }
          await root.removeEntry(name, { recursive: true });
          deleted++;
        } finally {
          await reader.release();
        }
      } catch (error) {
        // Another legitimate cleanup may have removed this entry between
        // enumeration and claiming its locks. All other errors remain visible;
        // the advanced cursor allows the following batch to continue fairly.
        if (error instanceof DOMException && error.name === 'NotFoundError') preserved++;
        else throw error;
      } finally {
        await owner.release();
      }
    }
    return { visited, deleted, preserved };
  }
}
