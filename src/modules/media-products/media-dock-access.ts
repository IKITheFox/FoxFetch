import { budgetedSessionStorage } from '../storage/session-budget';
import type { MediaDockProductDownloadMode } from '../../shared/types';
import type { MediaProduct } from './media-products';
import {
  createMediaDockGrantObservationOwner,
  type MediaDockGrantObservationHandle,
  type MediaDockGrantObservationRead,
} from './media-dock-grant-observation';

export const MEDIA_DOCK_TOKEN_TTL_MS = 90_000;
const MAX_GRANTS_PER_TAB = 64;
const STORAGE_PREFIX = 'foxfetch:media-dock-grant:';

export interface MediaDockProductGrantInput {
  tabId: number;
  pageUrl: string;
  mediaEpoch: number;
  mediaIdentity: string;
  snapshotRevision: string;
  productId: string;
  /** Metadata-only quality binding kept inside extension storage. */
  qualityId?: string;
  allowedModes: readonly MediaDockProductDownloadMode[];
  /** Modes whose selected output needs optional cross-origin media access. */
  permissionModes: readonly MediaDockProductDownloadMode[];
}

export interface MediaDockProductGrant extends MediaDockProductGrantInput {
  token: string;
  issuedAt: number;
  expiresAt: number;
}

export interface MediaDockProductGrantRequest {
  tabId: number;
  pageUrl: string;
  mediaEpoch: number;
  mediaIdentity: string;
  snapshotRevision: string;
  mode: MediaDockProductDownloadMode;
}

export type MediaDockProductGrantContext = Pick<
  MediaDockProductGrantInput,
  'tabId' | 'pageUrl' | 'mediaEpoch' | 'mediaIdentity' | 'snapshotRevision'
>;

export type MediaDockProductPermissionRequest = Pick<
  MediaDockProductGrantRequest,
  'tabId' | 'pageUrl' | 'mode'
>;

export interface MediaDockGrantStorage {
  getNativeKeys?(): Promise<string[] | undefined>;
  getKeys?(): Promise<string[]>;
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

interface PendingGrantOperation {
  revoked: boolean;
  settled: Promise<void>;
}

export interface MediaDockPermissionMessageLike {
  type?: unknown;
  token?: unknown;
  qualityToken?: unknown;
  mode?: unknown;
}

export interface MediaDockPermissionSenderLike {
  tab?: { id?: number | undefined; url?: string | undefined } | undefined;
  frameId?: number | undefined;
  url?: string | undefined;
}

function storageKey(token: string): string {
  return `${STORAGE_PREFIX}${token}`;
}

function isDownloadMode(value: unknown): value is MediaDockProductDownloadMode {
  return value === 'audio' || value === 'video' || value === 'complete';
}

/**
 * Every downloadable network output needs source-host access. Besides merge
 * fetches, direct video/audio downloads may need an authenticated Referer rule;
 * skipping the gate can save a CDN error document instead of the media file.
 */
export function mediaDockPermissionModesForProduct(
  product: Pick<MediaProduct, 'defaultSelection'>,
): MediaDockProductDownloadMode[] {
  const modes: MediaDockProductDownloadMode[] = [];
  if (product.defaultSelection.complete) modes.push('complete');
  if (product.defaultSelection.videoTrackId) modes.push('video');
  if (product.defaultSelection.audioTrackId) modes.push('audio');
  return modes;
}

function sameContext(
  left: MediaDockProductGrantContext,
  right: MediaDockProductGrantContext,
): boolean {
  return (
    left.tabId === right.tabId &&
    left.pageUrl === right.pageUrl &&
    left.mediaEpoch === right.mediaEpoch &&
    left.mediaIdentity === right.mediaIdentity &&
    left.snapshotRevision === right.snapshotRevision
  );
}

function isGrant(value: unknown): value is MediaDockProductGrant {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<MediaDockProductGrant>;
  return (
    typeof grant.token === 'string' &&
    Number.isInteger(grant.tabId) &&
    typeof grant.pageUrl === 'string' &&
    typeof grant.mediaEpoch === 'number' &&
    typeof grant.mediaIdentity === 'string' &&
    typeof grant.snapshotRevision === 'string' &&
    typeof grant.productId === 'string' &&
    (grant.qualityId == null || typeof grant.qualityId === 'string') &&
    Array.isArray(grant.allowedModes) &&
    grant.allowedModes.every(isDownloadMode) &&
    Array.isArray(grant.permissionModes) &&
    grant.permissionModes.every(isDownloadMode) &&
    typeof grant.issuedAt === 'number' &&
    typeof grant.expiresAt === 'number'
  );
}

/**
 * Issues one-shot capabilities for privileged product actions initiated by the
 * open Shadow DOM Dock. The web page never receives an asset id, URL or header.
 */
export class MediaDockProductGrantBroker {
  private readonly consumingTokens = new Set<string>();
  private readonly activeContexts = new Map<number, MediaDockProductGrantContext>();
  private readonly issuedGrants = new Map<string, MediaDockProductGrant>();
  private readonly permissionClaims = new Set<string>();
  private readonly pendingOperations = new Map<number, Set<PendingGrantOperation>>();
  private readonly clearBarriers = new Map<number, Promise<void>>();
  private readonly issuanceTails = new Map<number, Promise<void>>();
  private historyGrantGeneration = 0;
  private historyGrantActive = 0;
  private historyGrantKnown = true;
  private historyGrantObservationAttempted = false;
  private historyGrantObservationOwner:
    ReturnType<typeof createMediaDockGrantObservationOwner> | undefined;

  constructor(
    private readonly storage: MediaDockGrantStorage = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
    private readonly createToken: () => string = () => crypto.randomUUID(),
  ) {}

  /** Local opaque evidence only. No grant is issued, pruned, renewed or consumed. */
  async observeHistoryGrantDomain(
    tabId: number,
    read: MediaDockGrantObservationRead,
  ): Promise<MediaDockGrantObservationHandle | undefined> {
    try {
      if (!this.historyGrantObservationAttempted) {
        this.historyGrantObservationAttempted = true;
        this.historyGrantObservationOwner = createMediaDockGrantObservationOwner(
          () => ({
            generation: this.historyGrantGeneration,
            active: this.historyGrantActive,
            known: this.historyGrantKnown,
            contexts: this.activeContexts,
            grants: this.issuedGrants,
            claims: this.permissionClaims,
            consuming: this.consumingTokens,
            pending: this.pendingOperations,
            clearing: this.clearBarriers,
          }),
          this.storage,
          () => this.now(),
        );
      }
      return await this.historyGrantObservationOwner?.observe(tabId, read);
    } catch {
      return undefined;
    }
  }

  isHistoryGrantObservationCurrent(handle: unknown): boolean {
    return this.historyGrantObservationOwner?.current(handle) ?? false;
  }

  sameHistoryGrantObservation(left: unknown, right: unknown): boolean {
    return this.historyGrantObservationOwner?.same(left, right) ?? false;
  }

  releaseHistoryGrantObservation(handle: unknown): void {
    this.historyGrantObservationOwner?.release(handle);
  }

  /** The owning Worker can bind an admitted tab publication to the actual
   * current grant context without creating or refreshing a grant. */
  readHistoryContextIdentity(
    expected: MediaDockProductGrantContext,
    tokens?: readonly string[],
  ): object | undefined {
    if (!this.historyGrantKnown || this.historyGrantActive !== 0) return;
    const current = this.activeContexts.get(expected.tabId);
    if (!current || !sameContext(current, expected)) return;
    if (tokens) {
      const now = this.now();
      if (!Number.isSafeInteger(now) || now < 0 || tokens.length > MAX_GRANTS_PER_TAB) return;
      for (const token of tokens) {
        const grant = this.issuedGrants.get(token);
        if (
          !grant ||
          !sameContext(grant, current) ||
          grant.issuedAt > now ||
          grant.expiresAt <= now ||
          this.permissionClaims.has(token)
        )
          return;
      }
    }
    return current;
  }

  private beginHistoryGrantOperation(): boolean {
    try {
      if (
        !this.historyGrantKnown ||
        this.historyGrantActive >= 512 ||
        this.historyGrantGeneration >= 9007199254740990
      ) {
        this.historyGrantKnown = false;
        return false;
      }
      this.historyGrantGeneration++;
      this.historyGrantActive++;
      return true;
    } catch {
      this.historyGrantKnown = false;
      return false;
    }
  }

  private endHistoryGrantOperation(charged: boolean): void {
    try {
      if (!charged || !this.historyGrantKnown) return;
      if (this.historyGrantActive <= 0 || this.historyGrantGeneration >= 9007199254740990) {
        this.historyGrantKnown = false;
        return;
      }
      this.historyGrantGeneration++;
      this.historyGrantActive--;
    } catch {
      this.historyGrantKnown = false;
    }
  }

  async issue(input: MediaDockProductGrantInput): Promise<string> {
    return (await this.issueMany([input]))[0]!;
  }

  async issueMany(inputs: readonly MediaDockProductGrantInput[]): Promise<string[]> {
    if (inputs.length === 0) return [];
    // Every option in a published snapshot needs a live grant. Splitting an
    // oversized snapshot lets parallel reservations consume the same space.
    if (inputs.length > MAX_GRANTS_PER_TAB) throw new RangeError('MEDIA_DOCK_GRANT_BATCH_LIMIT');
    const observation = this.beginHistoryGrantOperation();
    try {
      // Do not retain caller-owned identity or arrays across a storage boundary.
      const snapshots: MediaDockProductGrantInput[] = inputs.map((input) => ({
        tabId: input.tabId,
        pageUrl: input.pageUrl,
        mediaEpoch: input.mediaEpoch,
        mediaIdentity: input.mediaIdentity,
        snapshotRevision: input.snapshotRevision,
        productId: input.productId,
        ...(input.qualityId == null ? {} : { qualityId: input.qualityId }),
        allowedModes: [...new Set(input.allowedModes)],
        permissionModes: [...new Set(input.permissionModes)],
      }));
      const context = snapshots[0]!;
      if (!snapshots.every((snapshot) => sameContext(context, snapshot)))
        throw new Error('下载选项必须属于同一个页面快照');
      const { tabId } = context;
      this.activateContext(context);
      return this.runForTab(tabId, (assertCurrent) => this.enqueueIssuance(tabId, async () => {
        assertCurrent();
        const written = await this.persistGrants(tabId, snapshots, assertCurrent);
        try {
          assertCurrent();
        } catch (error) {
          return this.discardGrantWrites(written.map((grant) => storageKey(grant.token)), error);
        }
        for (const grant of written) this.issuedGrants.set(grant.token, grant);
        return written.map((grant) => grant.token);
      }));
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  private enqueueIssuance<T>(tabId: number, write: () => Promise<T>): Promise<T> {
    const result = (this.issuanceTails.get(tabId) ?? Promise.resolve()).then(write);
    const settled = result.then(() => undefined, () => undefined);
    this.issuanceTails.set(tabId, settled);
    void settled.then(() => {
      if (this.issuanceTails.get(tabId) === settled) this.issuanceTails.delete(tabId);
    });
    return result;
  }

  private async persistGrants(
    tabId: number,
    snapshots: readonly MediaDockProductGrantInput[],
    assertCurrent: () => void,
  ): Promise<MediaDockProductGrant[]> {
    await this.pruneAndEnforceLimit(tabId, snapshots.length, assertCurrent);
    assertCurrent();
    const issuedAt = this.now();
    const grants = snapshots.map((snapshot) => ({
      ...snapshot, token: this.createToken(), issuedAt, expiresAt: issuedAt + MEDIA_DOCK_TOKEN_TTL_MS,
    }));
    const writes = Object.fromEntries(grants.map((grant) => [storageKey(grant.token), grant]));
    const keys = Object.keys(writes);
    if (keys.length !== grants.length) throw new Error('下载授权编号重复');
    try {
      await this.storage.set(writes);
    } catch (error) {
      return this.discardGrantWrites(keys, error);
    }
    return grants;
  }

  private async discardGrantWrites(keys: string[], error: unknown): Promise<never> {
    if (keys.length) await this.storage.remove(keys);
    throw error;
  }

  /**
   * Mark the media identity that is currently rendered for a tab. This is
   * synchronous so a later click can be checked before calling
   * chrome.permissions.request(), which must retain the original user gesture.
   */
  activateContext(context: MediaDockProductGrantContext): void {
    const observation = this.beginHistoryGrantOperation();
    try {
      const next = {
        tabId: context.tabId,
        pageUrl: context.pageUrl,
        mediaEpoch: context.mediaEpoch,
        mediaIdentity: context.mediaIdentity,
        snapshotRevision: context.snapshotRevision,
      };
      const previous = this.activeContexts.get(context.tabId);
      if (previous && sameContext(previous, next)) return;
      this.activeContexts.set(context.tabId, next);
      this.revokePending(context.tabId);
      for (const [token, grant] of this.issuedGrants) {
        if (grant.tabId === context.tabId) {
          this.issuedGrants.delete(token);
          this.permissionClaims.delete(token);
        }
      }
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  /**
   * Atomically authorize a synchronous optional-permission prompt for a token
   * issued by this live Service Worker. Stale-context, unsupported-mode, and
   * replayed live tokens fail closed. Persisted grants are checked by consume().
   */
  claimPermissionRequest(token: string, request: MediaDockProductPermissionRequest): boolean {
    const observation = this.beginHistoryGrantOperation();
    try {
      const grant = this.issuedGrants.get(token);
      const context = grant ? this.activeContexts.get(grant.tabId) : undefined;
      if (
        !grant ||
        !context ||
        grant.expiresAt <= this.now() ||
        this.permissionClaims.has(token) ||
        !sameContext(grant, context) ||
        grant.tabId !== request.tabId ||
        grant.pageUrl !== request.pageUrl ||
        !grant.allowedModes.includes(request.mode) ||
        !grant.permissionModes.includes(request.mode)
      ) {
        if (grant?.expiresAt != null && grant.expiresAt <= this.now()) {
          this.issuedGrants.delete(token);
          this.permissionClaims.delete(token);
        }
        return false;
      }
      this.permissionClaims.add(token);
      return true;
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  async consume(
    token: string,
    request: MediaDockProductGrantRequest,
  ): Promise<MediaDockProductGrant> {
    const observation = this.beginHistoryGrantOperation();
    try {
      const snapshot = { ...request };
      if (this.consumingTokens.has(token)) throw new Error('资源操作正在处理中，请勿重复点击');
      this.consumingTokens.add(token);
      try {
        return await this.runForTab(snapshot.tabId, async (assertCurrent) => {
          const key = storageKey(token);
          const grantValue = (await this.storage.get(key))[key];
          const grant = isGrant(grantValue) && grantValue.token === token ? grantValue : undefined;
          await this.storage.remove(key);
          this.issuedGrants.delete(token);
          this.permissionClaims.delete(token);
          assertCurrent();
          if (!grant || grant.expiresAt <= this.now()) {
            throw new Error('资源操作已过期，请刷新常规下载列表');
          }
          const context = this.activeContexts.get(snapshot.tabId);
          if (!sameContext(grant, snapshot) || (context && !sameContext(grant, context))) {
            throw new Error('页面或播放器已变化，请刷新常规下载列表');
          }
          if (!grant.allowedModes.includes(snapshot.mode)) {
            throw new Error('当前成品不支持所选下载内容');
          }
          return {
            ...grant,
            allowedModes: [...grant.allowedModes],
            permissionModes: [...grant.permissionModes],
          };
        });
      } finally {
        this.consumingTokens.delete(token);
      }
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  async clearTab(tabId: number): Promise<void> {
    const observation = this.beginHistoryGrantOperation();
    try {
      this.activeContexts.delete(tabId);
      this.revokePending(tabId);
      for (const [token, grant] of this.issuedGrants) {
        if (grant.tabId === tabId) {
          this.issuedGrants.delete(token);
          this.permissionClaims.delete(token);
        }
      }
      const previous = this.clearBarriers.get(tabId);
      const pending = [...(this.pendingOperations.get(tabId) ?? [])];
      const clearing = (async () => {
        // A failed earlier clear may be retried, but must not race this one.
        await previous?.catch(() => undefined);
        await Promise.all(pending.map((operation) => operation.settled));
        const records = await this.readAll();
        const keys = records.filter(([, grant]) => grant.tabId === tabId).map(([key]) => key);
        if (keys.length > 0) await this.storage.remove(keys);
      })();
      this.clearBarriers.set(tabId, clearing);
      try {
        await clearing;
      } finally {
        if (this.clearBarriers.get(tabId) === clearing) this.clearBarriers.delete(tabId);
      }
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  private revokePending(tabId: number): void {
    const observation = this.beginHistoryGrantOperation();
    try {
      for (const operation of this.pendingOperations.get(tabId) ?? []) operation.revoked = true;
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }

  private runForTab<T>(
    tabId: number,
    action: (assertCurrent: () => void) => Promise<T>,
  ): Promise<T> {
    const observation = this.beginHistoryGrantOperation();
    try {
      const barrier = this.clearBarriers.get(tabId);
      const operations = this.pendingOperations.get(tabId) ?? new Set<PendingGrantOperation>();
      this.pendingOperations.set(tabId, operations);
      const operation: PendingGrantOperation = { revoked: false, settled: Promise.resolve() };
      operations.add(operation);
      const assertCurrent = () => {
        if (operation.revoked) throw new Error('页面或播放器已变化，请刷新常规下载列表');
      };
      // Only a preceding clear blocks a new operation. Independent publications
      // and other tabs retain their concurrency and existing quality choices.
      const result = Promise.resolve().then(async () => {
        await barrier;
        assertCurrent();
        return action(assertCurrent);
      });
      operation.settled = result
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          try {
            operations.delete(operation);
            if (operations.size === 0 && this.pendingOperations.get(tabId) === operations) {
              this.pendingOperations.delete(tabId);
            }
          } finally {
            this.endHistoryGrantOperation(observation);
          }
        });
      return result;
    } catch (error) {
      this.endHistoryGrantOperation(observation);
      throw error;
    }
  }

  private async readAll(): Promise<Array<[string, MediaDockProductGrant]>> {
    if (this.storage.getKeys) {
      const keys = (await this.storage.getKeys()).filter((key) => key.startsWith(STORAGE_PREFIX));
      const records: Array<[string, MediaDockProductGrant]> = [];
      for (let offset = 0; offset < keys.length; offset += 32) {
        const values = await this.storage.get(keys.slice(offset, offset + 32));
        for (const [key, value] of Object.entries(values)) {
          if (key.startsWith(STORAGE_PREFIX) && isGrant(value)) records.push([key, value]);
        }
      }
      return records;
    }
    const values = await this.storage.get(null);
    return Object.entries(values).flatMap(([key, value]) =>
      key.startsWith(STORAGE_PREFIX) && isGrant(value) ? [[key, value]] : [],
    );
  }

  private async pruneAndEnforceLimit(
    tabId: number, reservation: number, assertCurrent: () => void,
  ): Promise<void> {
    const observation = this.beginHistoryGrantOperation();
    try {
      const currentTime = this.now();
      const records = await this.readAll();
      assertCurrent();
      const expired = records
        .filter(([, grant]) => grant.expiresAt <= currentTime)
        .map(([key]) => key);
      const candidates = records
        .filter(([, grant]) => grant.expiresAt > currentTime && grant.tabId === tabId)
        .sort(([, left], [, right]) => left.issuedAt - right.issuedAt);
      const excess = candidates
        .slice(0, Math.max(0, candidates.length - MAX_GRANTS_PER_TAB + reservation))
        .map(([key]) => key);
      const removals = [...new Set([...expired, ...excess])];
      if (removals.length > 0) {
        for (const key of removals) {
          const token = key.slice(STORAGE_PREFIX.length);
          this.issuedGrants.delete(token);
          this.permissionClaims.delete(token);
        }
        await this.storage.remove(removals);
      }
    } finally {
      this.endHistoryGrantOperation(observation);
    }
  }
}

/** Validate a product download click before synchronously opening Chrome's prompt. */
export function claimMediaDockPermissionFromMessage(
  message: unknown,
  sender: MediaDockPermissionSenderLike,
  broker: Pick<MediaDockProductGrantBroker, 'claimPermissionRequest'>,
): boolean {
  const request =
    message != null && typeof message === 'object'
      ? (message as MediaDockPermissionMessageLike)
      : undefined;
  const tabId = sender.tab?.id;
  // A top-frame MessageSender.url can retain the initially committed document
  // URL across an SPA route. tabs.Tab.url is authoritative for the current
  // top-frame route and matches the state used during eventual consumption.
  const pageUrl = sender.tab?.url ?? sender.url;
  const selectedToken =
    typeof request?.qualityToken === 'string' ? request.qualityToken : request?.token;
  if (
    request?.type !== 'DOWNLOAD_MEDIA_DOCK_PRODUCT' ||
    typeof selectedToken !== 'string' ||
    !isDownloadMode(request.mode) ||
    typeof tabId !== 'number' ||
    !Number.isInteger(tabId) ||
    (sender.frameId ?? 0) !== 0 ||
    typeof pageUrl !== 'string' ||
    pageUrl.length === 0
  ) {
    return false;
  }
  const claimed = broker.claimPermissionRequest(selectedToken, {
    tabId,
    pageUrl,
    mode: request.mode,
  });
  if (claimed) return true;

  // MV3 may stop the worker after the sanitized product snapshot was issued.
  // The opaque grant remains in storage.session, but its synchronous in-memory
  // index does not. A production grant is a UUID; allow the extension-owned
  // top-frame content script to start the user-gesture-bound prompt, then let
  // consume() perform the authoritative asynchronous storage/context check.
  // Invalid/stale grants can at most produce a browser-controlled prompt and
  // can never reach a download side effect.
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
    selectedToken,
  );
}

/** Wait for the first-click permission decision before creating/opening the Dock. */
export async function createMergeDockAfterPermissionSettles<TResult>(
  permissionRequest: Promise<boolean> | undefined,
  createDock: () => Promise<TResult>,
): Promise<TResult> {
  await permissionRequest?.catch(() => false);
  return createDock();
}
