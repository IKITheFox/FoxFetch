import { budgetedSessionStorage } from '../storage/session-budget';
import type { StorageAreaLike } from './store';

export const MERGE_DIRECTORY_PICKER_SESSION_PREFIX = 'foxfetch:merge-directory-picker-session:';
export const MERGE_DIRECTORY_PICKER_SESSION_TTL_MS = 3 * 60 * 1_000;

export type MergeDirectoryPickerSessionState = 'opening' | 'active' | 'claimed' | 'consumed';

export interface MergeDirectoryPickerSession {
  id: string;
  jobId: string;
  sourceTabId: number;
  sourcePageUrl: string;
  mediaEpoch: number;
  state: MergeDirectoryPickerSessionState;
  issuedAt: number;
  expiresAt: number;
  popupWindowId?: number;
  popupTabId?: number;
  consumedAt?: number;
}

export interface MergeDirectoryPickerSessionOwner {
  jobId: string;
  sourceTabId: number;
  sourcePageUrl: string;
  mediaEpoch: number;
}

export interface MergeDirectoryPickerPopupIdentity {
  popupWindowId: number;
  popupTabId: number;
}

export interface IssuedMergeDirectoryPickerSession {
  session: MergeDirectoryPickerSession;
  reused: boolean;
}

function storageKey(id: string): string {
  return `${MERGE_DIRECTORY_PICKER_SESSION_PREFIX}${id}`;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function withinLifetime(session: MergeDirectoryPickerSession, now: number): boolean {
  return isPositiveInteger(now) && isPositiveInteger(session.issuedAt) &&
    isPositiveInteger(session.expiresAt) && session.issuedAt <= now && now < session.expiresAt &&
    session.expiresAt - session.issuedAt <= MERGE_DIRECTORY_PICKER_SESSION_TTL_MS;
}

function isSession(value: unknown): value is MergeDirectoryPickerSession {
  if (!value || typeof value !== 'object') return false;
  const session = value as Partial<MergeDirectoryPickerSession>;
  return (
    typeof session.id === 'string' &&
    session.id.length > 0 &&
    typeof session.jobId === 'string' &&
    session.jobId.length > 0 &&
    isPositiveInteger(session.sourceTabId) &&
    typeof session.sourcePageUrl === 'string' &&
    session.sourcePageUrl.length > 0 &&
    isPositiveInteger(session.mediaEpoch) &&
    (session.state === 'opening' ||
      session.state === 'active' ||
      session.state === 'claimed' ||
      session.state === 'consumed') &&
    typeof session.issuedAt === 'number' &&
    typeof session.expiresAt === 'number' &&
    (session.popupWindowId == null || isPositiveInteger(session.popupWindowId)) &&
    (session.popupTabId == null || isPositiveInteger(session.popupTabId)) &&
    (session.consumedAt == null || typeof session.consumedAt === 'number')
  );
}

/** Read the picker grant within the shared handle-store write lock. */
export async function assertActiveMergeDirectoryPickerSession(
  storage: Pick<StorageAreaLike, 'get'>,
  id: string,
  popup: MergeDirectoryPickerPopupIdentity,
  now = Date.now,
): Promise<void> {
  const key = storageKey(id);
  const records = await storage.get(key);
  const session = Object.hasOwn(records, key) ? records[key] : undefined;
  const currentTime = now();
  if (
    !isSession(session) ||
    session.id !== id ||
    session.state !== 'active' ||
    session.popupTabId !== popup.popupTabId ||
    session.popupWindowId !== popup.popupWindowId ||
    !withinLifetime(session, currentTime)
  ) {
    throw new Error('目录选择请求已失效，任务已停止或页面已变化。');
  }
}

function sameOwner(
  session: MergeDirectoryPickerSession,
  owner: MergeDirectoryPickerSessionOwner,
): boolean {
  return (
    session.jobId === owner.jobId &&
    session.sourceTabId === owner.sourceTabId &&
    session.sourcePageUrl === owner.sourcePageUrl &&
    session.mediaEpoch === owner.mediaEpoch
  );
}

/**
 * Short-lived broker for a top-level extension directory picker.
 *
 * Only opaque ids cross the page boundary. A session is bound to both the
 * source media identity and the exact popup created by the Service Worker.
 */
export class MergeDirectoryPickerSessionBroker {
  private readonly issueFlights = new Map<string, Promise<IssuedMergeDirectoryPickerSession>>();
  private readonly liveClaims = new Set<string>();
  private readonly revokedJobs = new Set<string>();
  private readonly revokedSessions = new Set<string>();
  private readonly writes = new Map<string, Set<Promise<void>>>();
  private readonly mutations = new Map<string, Promise<void>>();
  private readonly consumeFlights = new Map<string, Promise<void>>();

  constructor(
    private readonly storage: StorageAreaLike = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
    private readonly createId: () => string = () => crypto.randomUUID(),
    private readonly retireStagedHandle?: (id: string) => Promise<void>,
  ) {}

  async getOrIssue(
    owner: MergeDirectoryPickerSessionOwner,
  ): Promise<IssuedMergeDirectoryPickerSession> {
    owner = {
      jobId: owner.jobId,
      sourceTabId: owner.sourceTabId,
      sourcePageUrl: owner.sourcePageUrl,
      mediaEpoch: owner.mediaEpoch,
    };
    this.assertNotRevoked(owner.jobId);
    const ownerKey = `${owner.sourceTabId}\n${owner.sourcePageUrl}\n${owner.mediaEpoch}\n${owner.jobId}`;
    const existingFlight = this.issueFlights.get(ownerKey);
    if (existingFlight) {
      const result = await existingFlight;
      this.assertNotRevoked(owner.jobId, result.session.id);
      if (!withinLifetime(result.session, this.now())) throw new Error('目录选择请求已过期，请从当前视频重新打开');
      return { session: { ...result.session }, reused: true };
    }
    const flight = this.issue(owner);
    this.issueFlights.set(ownerKey, flight);
    try {
      return await flight;
    } finally {
      this.issueFlights.delete(ownerKey);
    }
  }

  private async issue(
    owner: MergeDirectoryPickerSessionOwner,
  ): Promise<IssuedMergeDirectoryPickerSession> {
    const sessions = await this.readAll();
    this.assertNotRevoked(owner.jobId);
    const now = this.now();
    if (!isPositiveInteger(now) || !Number.isSafeInteger(now + MERGE_DIRECTORY_PICKER_SESSION_TTL_MS))
      throw new Error('目录选择请求已失效，请从当前视频重新打开');
    await this.removeSessions(
      sessions.filter((session) => session.expiresAt <= now).map((session) => session.id),
    );
    this.assertNotRevoked(owner.jobId);
    const issuedAt = this.now();
    const existing = sessions.find(
      (session) =>
        withinLifetime(session, issuedAt) &&
        !this.revokedSessions.has(session.id) &&
        (session.state === 'opening' || session.state === 'active') &&
        sameOwner(session, owner),
    );
    if (existing) return { session: { ...existing }, reused: true };

    const session: MergeDirectoryPickerSession = {
      id: this.createId(),
      ...owner,
      state: 'opening',
      issuedAt,
      expiresAt: issuedAt + MERGE_DIRECTORY_PICKER_SESSION_TTL_MS,
    };
    await this.writeLive(session);
    return { session: { ...session }, reused: false };
  }

  async bindPopup(
    id: string,
    popup: MergeDirectoryPickerPopupIdentity,
  ): Promise<MergeDirectoryPickerSession> {
    popup = { popupWindowId: popup.popupWindowId, popupTabId: popup.popupTabId };
    return this.mutate(id, async () => {
      const session = await this.requireLive(id, false);
      if (session.state !== 'opening') {
        throw new Error('本次目录选择已使用或已失效，请重新选择。');
      }
      const bound: MergeDirectoryPickerSession = { ...session, ...popup, state: 'active' };
      await this.writeLive(bound);
      return { ...bound };
    });
  }

  async authorize(
    id: string,
    popup: MergeDirectoryPickerPopupIdentity,
  ): Promise<MergeDirectoryPickerSession> {
    popup = { popupWindowId: popup.popupWindowId, popupTabId: popup.popupTabId };
    const session = await this.requireLive(id, true);
    if (session.state !== 'active' && session.state !== 'claimed') {
      throw new Error('目录选择尚未准备好，请稍后重试。');
    }
    if (session.popupWindowId !== popup.popupWindowId || session.popupTabId !== popup.popupTabId) {
      throw new Error('目录选择会话与当前窗口不匹配');
    }
    return { ...session };
  }

  /** Claim before mutating policy so concurrent replay cannot commit twice. */
  async claim(
    id: string,
    popup: MergeDirectoryPickerPopupIdentity,
  ): Promise<MergeDirectoryPickerSession> {
    popup = { popupWindowId: popup.popupWindowId, popupTabId: popup.popupTabId };
    if (this.liveClaims.has(id)) throw new Error('目录选择请求已被使用');
    this.liveClaims.add(id);
    try {
      return await this.mutate(id, async () => {
        const session = await this.authorize(id, popup);
        if (session.state !== 'active') throw new Error('目录选择请求已被使用');
        const claimed: MergeDirectoryPickerSession = { ...session, state: 'claimed' };
        await this.writeLive(claimed);
        return { ...claimed };
      });
    } catch (error) {
      this.liveClaims.delete(id);
      throw error;
    }
  }

  async releaseClaim(id: string): Promise<void> {
    await this.mutate(id, async () => {
      this.liveClaims.delete(id);
      if (this.revokedSessions.has(id)) return;
      const session = await this.read(id);
      if (
        !session ||
        session.state !== 'claimed' ||
        !withinLifetime(session, this.now()) ||
        this.revokedSessions.has(id)
      )
        return;
      await this.writeLive({ ...session, state: 'active' });
    });
  }

  async consume(id: string): Promise<void> {
    const existing = this.consumeFlights.get(id);
    if (existing) return existing;
    // Cancellation wins over work suspended in storage, before its queued
    // terminal write. Reuse the existing tombstone, not a second lifetime cache.
    this.revokedSessions.add(id);
    this.liveClaims.delete(id);
    const task: Promise<void> = this.mutate(id, async () => {
      const session = await this.read(id);
      if (!session) return;
      if (session.state !== 'consumed') {
        await this.writeLive({ ...session, state: 'consumed', consumedAt: this.now() }, task);
      }
      if (this.retireStagedHandle) await this.retireStaging(id);
    });
    this.consumeFlights.set(id, task);
    try {
      await task;
    } finally {
      if (this.consumeFlights.get(id) === task) this.consumeFlights.delete(id);
    }
  }

  /** Final commit must not silently succeed for an expired/cancelled grant. */
  async commitClaim(id: string, popup: MergeDirectoryPickerPopupIdentity): Promise<void> {
    popup = { popupWindowId: popup.popupWindowId, popupTabId: popup.popupTabId };
    await this.mutate(id, async () => {
      const session = await this.authorize(id, popup);
      if (!this.liveClaims.has(id) || session.state !== 'claimed') {
        throw new Error('目录选择请求已失效，原保存位置未更改。');
      }
      await this.writeLive({ ...session, state: 'consumed', consumedAt: this.now() });
      this.liveClaims.delete(id);
    });
  }

  async consumePopupWindow(popupWindowId: number): Promise<void> {
    const sessions = await this.readAll();
    const consumptions = sessions
      .filter(
        (session) =>
          session.popupWindowId === popupWindowId &&
          (session.state !== 'consumed' || this.retireStagedHandle !== undefined),
      )
      .map((session) => this.consume(session.id));
    try {
      await Promise.all(consumptions);
    } catch (error) {
      // A rejected session does not retire the terminal writes on its siblings.
      await Promise.allSettled(consumptions);
      throw error;
    }
  }

  /** Remove all grants for a source tab and return popup windows to close. */
  async clearSourceTab(sourceTabId: number): Promise<number[]> {
    const sessions = (await this.readAll()).filter(
      (session) => session.sourceTabId === sourceTabId,
    );
    await this.removeSessions(sessions.map((session) => session.id));
    return [
      ...new Set(
        sessions.flatMap((session) =>
          session.popupWindowId == null ? [] : [session.popupWindowId],
        ),
      ),
    ];
  }

  async clearOtherOwners(owner: MergeDirectoryPickerSessionOwner): Promise<number[]> {
    owner = { ...owner };
    const sessions = (await this.readAll()).filter(
      (session) =>
        session.sourceTabId === owner.sourceTabId &&
        session.state !== 'consumed' &&
        !sameOwner(session, owner),
    );
    await this.removeSessions(sessions.map((session) => session.id));
    return [
      ...new Set(
        sessions.flatMap((session) =>
          session.popupWindowId == null ? [] : [session.popupWindowId],
        ),
      ),
    ];
  }

  /** Revoke only one cancelled task's pickers, including in-flight final claims. */
  async clearJob(jobId: string): Promise<MergeDirectoryPickerSession[]> {
    // Synchronous tombstone precedes storage reads and catches an issue/bind
    // suspended before its first write. Already-started writes must settle.
    this.revokedJobs.add(jobId);
    await Promise.allSettled([...(this.writes.get(jobId) ?? [])]);
    const sessions = (await this.readAll()).filter((session) => session.jobId === jobId);
    await this.removeSessions(sessions.map((session) => session.id));
    return sessions;
  }

  async remove(id: string): Promise<void> {
    this.revokedSessions.add(id);
    this.consumeFlights.delete(id);
    this.liveClaims.delete(id);
    await this.storage.remove(storageKey(id));
    if (this.retireStagedHandle) await this.retireStaging(id);
  }

  private async requireLive(
    id: string,
    rejectConsumed: boolean,
  ): Promise<MergeDirectoryPickerSession> {
    const session = await this.read(id);
    const now = this.now();
    if (!session || !withinLifetime(session, now)) {
      if (session && isPositiveInteger(now) && isPositiveInteger(session.expiresAt) &&
          session.expiresAt <= now) await this.remove(id);
      throw new Error('目录选择请求已过期，请从当前视频重新打开');
    }
    if (rejectConsumed && session.state === 'consumed') {
      throw new Error('目录选择请求已经使用，请重新打开');
    }
    this.assertNotRevoked(session.jobId, session.id);
    return session;
  }

  private assertNotRevoked(jobId: string, sessionId?: string): void {
    if (this.revokedJobs.has(jobId) || (sessionId != null && this.revokedSessions.has(sessionId))) {
      throw new Error('目录选择请求已失效，任务已停止或页面已变化。');
    }
  }

  private mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const task = (this.mutations.get(id) ?? Promise.resolve()).then(operation);
    const settled = task.then(
      () => undefined,
      () => undefined,
    );
    this.mutations.set(id, settled);
    void settled.then(() => {
      if (this.mutations.get(id) === settled) this.mutations.delete(id);
    });
    return task;
  }

  private async writeLive(
    session: MergeDirectoryPickerSession,
    terminal?: Promise<void>,
  ): Promise<void> {
    // Explicit cancellation may retire an expired record. Issuing, claiming
    // and committing a selection still need live ownership after storage I/O.
    const checkLifetime = () => {
      if (!terminal && (!isSession(session) || !withinLifetime(session, this.now())))
        throw new Error('目录选择请求已过期，请从当前视频重新打开');
    };
    const assertWritable = () =>
      this.assertNotRevoked(
        session.jobId,
        terminal && this.consumeFlights.get(session.id) === terminal ? undefined : session.id,
      );
    assertWritable();
    const writes = this.writes.get(session.jobId) ?? new Set<Promise<void>>();
    this.writes.set(session.jobId, writes);
    const task = Promise.resolve()
      .then(() => {
        assertWritable();
        checkLifetime();
        return this.storage.set({ [storageKey(session.id)]: session });
      })
      .then(async () => {
        try {
          assertWritable();
        } catch (error) {
          // A storage.set already in flight cannot be aborted, so remove its
          // late result before clearJob is allowed to report settlement.
          await this.storage.remove(storageKey(session.id));
          if (this.retireStagedHandle) await this.retireStaging(session.id);
          throw error;
        }
        checkLifetime();
      });
    writes.add(task);
    try {
      await task;
    } finally {
      writes.delete(task);
      if (writes.size === 0) this.writes.delete(session.jobId);
    }
  }

  private async read(id: string): Promise<MergeDirectoryPickerSession | undefined> {
    const value = (await this.storage.get(storageKey(id)))[storageKey(id)];
    return isSession(value) && value.id === id ? value : undefined;
  }

  private async readAll(): Promise<MergeDirectoryPickerSession[]> {
    const select = (records: Record<string, unknown>) =>
      Object.entries(records).flatMap(([key, value]) =>
        key.startsWith(MERGE_DIRECTORY_PICKER_SESSION_PREFIX) &&
        isSession(value) &&
        key === storageKey(value.id)
          ? [{ ...value }]
          : [],
      );
    if (!this.storage.getKeys) return select(await this.storage.get(null));
    const keys = (await this.storage.getKeys()).filter((key) =>
      key.startsWith(MERGE_DIRECTORY_PICKER_SESSION_PREFIX),
    );
    const sessions: MergeDirectoryPickerSession[] = [];
    for (let offset = 0; offset < keys.length; offset += 32) {
      sessions.push(...select(await this.storage.get(keys.slice(offset, offset + 32))));
    }
    return sessions;
  }

  private async removeSessions(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    for (const id of ids) {
      this.liveClaims.delete(id);
      this.revokedSessions.add(id);
      this.consumeFlights.delete(id);
    }
    await this.storage.remove(ids.map(storageKey));
    if (this.retireStagedHandle) await Promise.all(ids.map((id) => this.retireStaging(id)));
  }

  private async retireStaging(id: string): Promise<void> {
    try {
      await this.retireStagedHandle?.(id);
    } catch {
      // A failed removal leaves the staged record ineligible for Worker proof.
      // The session's durable result remains authoritative for the caller.
    }
  }
}
