import { budgetedSessionStorage } from '../storage/session-budget';
import type { MergeDockPhase, MergeDockView } from '../../shared/types';
import { normalizeMediaTitle } from '../../shared/media-title';
import { messages } from '../../shared/i18n/catalog';
import { MERGE_DOWNLOAD_PROGRESS_END, MERGE_MUX_PROGRESS_END } from './progress';
import type { MergeJob } from './types';
import type { StorageAreaLike } from './store';
import { isMergeJobStopping } from './cancellation';
import { canRepeatMergeDownload } from './repeat-download';
import { BILIBILI_SOURCE_RESELECT_MESSAGE } from './bilibili-source-binding';
import { browserDownloadFailureMessage } from './browser-download-failure';
import {
  createMergeDockGrantObservation,
  type MergeDockGrantObservation,
  type MergeDockGrantObservationRead,
} from './dock-grant-observation';
import {
  isPublicMergeDiagnosticStage,
  publicConfigurationDiagnostic,
  publicMergeDiagnosticStageLabel,
  publicNetworkDiagnostic,
  publicTimelineDiagnostic,
  publicSourceTimelineDiagnostic,
} from './public-diagnostics';

export const MERGE_DOCK_GRANT_PREFIX = 'foxfetch:merge-dock-grant:';
export const MERGE_DOCK_GRANT_TTL_MS = 6 * 60 * 60 * 1_000;

export type MergeDockGrantScope = 'action' | 'path';

export interface MergeDockGrant {
  token: string;
  scope: MergeDockGrantScope;
  jobId: string;
  tabId: number;
  pageUrl: string;
  mediaEpoch: number;
  issuedAt: number;
  expiresAt: number;
}

export interface MergeDockGrantPair {
  actionToken: string;
  pathToken: string;
}

export interface MergeDockGrantRequest {
  token: string;
  scope: MergeDockGrantScope;
  tabId: number;
  pageUrl: string;
}

export interface MergeDockPermissionMessageLike {
  type?: unknown;
  token?: unknown;
  action?: unknown;
}

export interface MergeDockPermissionSenderLike {
  tab?: { id?: number | undefined; url?: string | undefined } | undefined;
  frameId?: number | undefined;
  url?: string | undefined;
}

function key(token: string): string {
  return `${MERGE_DOCK_GRANT_PREFIX}${token}`;
}

function isGrant(value: unknown): value is MergeDockGrant {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<MergeDockGrant>;
  return (
    typeof grant.token === 'string' &&
    (grant.scope === 'action' || grant.scope === 'path') &&
    typeof grant.jobId === 'string' &&
    Number.isInteger(grant.tabId) &&
    typeof grant.pageUrl === 'string' &&
    Number.isInteger(grant.mediaEpoch) &&
    typeof grant.issuedAt === 'number' &&
    typeof grant.expiresAt === 'number'
  );
}

// Keep malformed records visible to cleanup, but never publish or use them.
function currentGrant(grant: MergeDockGrant, token: string, now: number): boolean {
  return (
    token.length > 0 && grant.token === token &&
    Number.isSafeInteger(grant.issuedAt) && grant.issuedAt >= 0 &&
    !Object.is(grant.issuedAt, -0) && Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt - grant.issuedAt === MERGE_DOCK_GRANT_TTL_MS &&
    grant.issuedAt <= now && now < grant.expiresAt
  );
}

function jobOwner(job: MergeJob): { tabId: number; pageUrl: string; mediaEpoch: number } {
  const tabId = job.ownerTabId;
  const pageUrl = job.ownerPageUrl ?? job.videoContext?.pageUrl ?? job.audioContext?.pageUrl;
  if (tabId == null || !pageUrl) throw new Error('合并任务缺少来源页面绑定');
  return { tabId, pageUrl, mediaEpoch: job.ownerMediaEpoch ?? 0 };
}

interface ActiveMergeDockOwner {
  jobId: string;
  pageUrl: string;
  mediaEpoch: number;
  permissionEligible: boolean;
}

/**
 * Issues page-safe capabilities for a merge Dock. The job id and all source
 * metadata stay in extension storage and are recovered only after sender checks.
 */
export class MergeDockGrantBroker {
  private conflicts?: Map<string, Pick<MergeJob, 'createdAt' | 'progressOperationId'>>;
  private publicationCheck: { retry: () => void; ticket: object | undefined } | undefined;

  /** Persisted tokens can outlive the Worker that issued them. */
  beginPublicationCheck(retry: () => void): void {
    // Retain one observation ticket through retries. An incomplete index
    // cannot establish that all local grants are settled.
    this.publicationCheck ??= { retry, ticket: this.grantObservation?.begin() };
  }

  requirePublicationCheck(): void {
    if (this.publicationCheck) {
      this.publicationCheck.retry();
      throw new Error(messages['merge.checkingPublications'][0]);
    }
  }

  private finishPublicationCheck(): void {
    if (!this.publicationCheck) return;
    this.grantObservation?.end(this.publicationCheck.ticket);
    this.publicationCheck = undefined;
  }

  /** Retain only identities from the latest recovery pass, never media or URLs. */
  replacePublicationConflicts(jobs: readonly MergeJob[], conflicts: ReadonlySet<string>): void {
    if (!conflicts.size && !this.conflicts?.size) {
      this.finishPublicationCheck();
      return;
    }
    const ticket = this.grantObservation?.begin();
    try {
      const next = new Map<string, Pick<MergeJob, 'createdAt' | 'progressOperationId'>>();
      for (const job of jobs) {
        if (!conflicts.has(job.id) || job.state === 'completed' || job.state === 'cancelled') continue;
        next.set(job.id, {
          createdAt: job.createdAt,
          ...(job.progressOperationId && { progressOperationId: job.progressOperationId }),
        });
      }
      this.conflicts = next;
      for (const owner of this.activeOwners.values()) {
        if (next.has(owner.jobId)) owner.permissionEligible = false;
      }
      this.finishPublicationCheck();
    } finally {
      this.grantObservation?.end(ticket);
    }
  }

  publicationConflict(job: MergeJob): string | undefined {
    const owner = this.conflicts?.get(job.id);
    if (owner && owner.createdAt === job.createdAt && owner.progressOperationId === job.progressOperationId &&
        job.state !== 'completed' && job.state !== 'cancelled')
      return messages['merge.publicationConflict'][0];
    return undefined;
  }

  private readonly publications = new Map<string, { pending: Set<symbol>; committed: boolean }>();
  private readonly issuedGrants = new Map<string, MergeDockGrant>();
  private readonly activeOwners = new Map<number, ActiveMergeDockOwner>();
  private readonly retiredPublications = new WeakMap<ActiveMergeDockOwner, symbol>();
  private readonly permissionClaims = new Set<string>();
  private mutationTail: Promise<void> = Promise.resolve();
  private readonly grantObservation = createMergeDockGrantObservation(
    () => ({
      grants: this.issuedGrants,
      owners: this.activeOwners,
      publications: this.publications,
      claims: this.permissionClaims,
    }),
    () => this.now(),
    () => this.storage,
  );

  /** Local private memory only; not a persisted job / message receipt. */
  observeHistoryGrantOwnership(): MergeDockGrantObservation | undefined {
    return this.grantObservation?.observe();
  }

  isHistoryGrantOwnershipCurrent(observation: MergeDockGrantObservation | undefined): boolean {
    return this.grantObservation?.current(observation) ?? false;
  }

  /** Compare two independent persisted witnesses synchronously. Local-only
   * ownership or reusing one handle is not a second independent observation. */
  sameHistoryGrantObservations(
    left: MergeDockGrantObservation | undefined,
    right: MergeDockGrantObservation | undefined,
  ): boolean {
    return this.grantObservation?.sameObservations(left, right) ?? false;
  }

  /** Exact persisted grant keys plus the same settled private ownership. */
  async observeHistoryGrantDomain(
    read: MergeDockGrantObservationRead,
  ): Promise<MergeDockGrantObservation | undefined> {
    return this.grantObservation?.observeDomain(read);
  }

  async isHistoryGrantDomainCurrent(
    observation: MergeDockGrantObservation | undefined,
    read: MergeDockGrantObservationRead,
  ): Promise<boolean> {
    return (await this.grantObservation?.currentDomain(observation, read)) ?? false;
  }

  releaseHistoryGrantObservation(observation: MergeDockGrantObservation | undefined): void {
    this.grantObservation?.release(observation);
  }

  private observeGrantTask<T>(ticket: object | undefined, task: Promise<T>): Promise<T> {
    this.grantObservation?.settle(ticket, task);
    return task;
  }

  private observeGrantRemoval<T>(task: Promise<T>, tokens: readonly string[]): Promise<T> {
    return this.grantObservation?.removed(task, tokens) ?? task;
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const historyTicket = this.grantObservation?.begin();
    const task = this.mutationTail.then(operation, operation);
    this.mutationTail = task.then(
      () => undefined,
      () => undefined,
    );
    return this.observeGrantTask(historyTicket, task);
  }

  constructor(
    private readonly storage: StorageAreaLike = budgetedSessionStorage,
    private readonly now: () => number = Date.now,
    private readonly createToken: () => string = () => crypto.randomUUID(),
  ) {}

  async getOrIssue(job: MergeJob, delivery?: 'response'): Promise<MergeDockGrantPair> {
    const historyTicket = this.grantObservation?.begin();
    return this.observeGrantTask(historyTicket, this.acquire(job, delivery));
  }

  /** Only consider a probe after the last uncommitted pair was actually removed.
   * No storage queue or token is held while waiting for the frame. */
  absentForProgress(job: MergeJob, probe: (tabId: number) => Promise<boolean>): Promise<boolean> | undefined {
    const tabId = job.ownerTabId;
    if (tabId == null || !['resolving', 'fetching', 'muxing', 'verifying', 'saving'].includes(job.state))
      return;
    const owner = this.activeOwners.get(tabId);
    if (!owner || owner.permissionEligible || owner.jobId !== job.id ||
        owner.mediaEpoch !== (job.ownerMediaEpoch ?? 0) || owner.pageUrl !== job.ownerPageUrl)
      return;
    const ticket = this.retiredPublications.get(owner);
    if (!ticket) return;
    return Promise.resolve().then(() => probe(tabId)).then(
      absent => absent === true && this.activeOwners.get(tabId) === owner &&
        this.retiredPublications.get(owner) === ticket,
      () => false,
    );
  }

  async acquirePublication(job: MergeJob): Promise<{
    tokens: MergeDockGrantPair;
    settle: (delivered: boolean | 'unknown') => Promise<void>;
  }> {
    const historyTicket = this.grantObservation?.begin();
    try {
      const attempt = Symbol('publication');
      const tokens = await this.acquire(job, attempt);
      const owned = { ...tokens };
      const state = this.publications.get(owned.actionToken)!;
      return {
        tokens,
        settle: (delivered) =>
          this.serialize(async () => {
            if (
              !state ||
              this.publications.get(owned.actionToken) !== state ||
              !state.pending.has(attempt)
            )
              return;
            if (delivered === false && !state.committed && state.pending.size === 1) {
              // Keep the attempt registered until deletion succeeds so a caller can
              // retry a failed cleanup without losing its ownership proof.
              await this.storage.remove([key(owned.actionToken), key(owned.pathToken)]);
              const removed = this.issuedGrants.get(owned.actionToken);
              const owner = removed && this.activeOwners.get(removed.tabId);
              if (owner && owner.jobId === removed.jobId && owner.pageUrl === removed.pageUrl &&
                  owner.mediaEpoch === removed.mediaEpoch) {
                this.retiredPublications.set(owner, attempt);
              }
              for (const token of [owned.actionToken, owned.pathToken]) {
                this.issuedGrants.delete(token);
                this.grantObservation?.forget(token);
                this.permissionClaims.delete(token);
              }
            }
            // Unknown delivery may already have exposed these tokens. Protect
            // them like an existing consumer; this is not a delivery-success ACK.
            if (delivered === 'unknown') this.grantObservation?.uncertain(owned.actionToken);
            if (delivered !== false) state.committed = true;
            state.pending.delete(attempt);
            if (!state.pending.size) this.publications.delete(owned.actionToken);
          }),
      };
    } finally {
      this.grantObservation?.end(historyTicket);
    }
  }

  private trackPublication(
    tokens: MergeDockGrantPair,
    attempt: symbol | undefined,
    fresh: boolean,
  ) {
    let state = this.publications.get(tokens.actionToken);
    if (attempt) {
      if (!state) {
        // Existing storage can have an already displayed consumer from a prior
        // Worker. Failure of this new attempt is not authority to revoke it.
        state = { pending: new Set(), committed: !fresh };
        this.publications.set(tokens.actionToken, state);
      }
      state.pending.add(attempt);
    } else if (state) state.committed = true;
    return tokens;
  }

  private async acquire(job: MergeJob, delivery?: symbol | 'response'): Promise<MergeDockGrantPair> {
    const attempt = typeof delivery === 'symbol' ? delivery : undefined;
    const jobId = job.id;
    const owner = jobOwner(job);
    const permissionEligible =
      !this.publicationConflict(job) &&
      job.sourceRecoveryRequired !== 'unverified' &&
      (canRepeatMergeDownload(job) ||
        (job.cancellationRequestedAt == null &&
          (job.state === 'ready' ||
            job.state === 'permission_required' ||
            job.state === 'failed' ||
            canRepeatMergeDownload(job))));
    const generation = this.activateOwner(jobId, owner, permissionEligible);
    const assertCurrent = () => {
      if (this.activeOwners.get(owner.tabId) !== generation)
        throw new Error('合并操作已变化，请重新打开当前视频的下载面板');
    };
    return this.serialize(async () => {
      assertCurrent();
      // A previous removal may have completed while this acquisition was queued.
      this.retiredPublications.delete(generation);
      const { records, occupied } = await this.readAll();
      await this.removeExpired(records);
      assertCurrent();
      const now = this.now();
      const grants = records
        .filter(
          ([storageKey, grant]) =>
            grant.jobId === jobId &&
            grant.tabId === owner.tabId &&
            grant.pageUrl === owner.pageUrl &&
            grant.mediaEpoch === owner.mediaEpoch &&
            currentGrant(grant, storageKey.slice(MERGE_DOCK_GRANT_PREFIX.length), now),
        )
        .map(([, grant]) => grant);
      const action = grants.find((grant) => grant.scope === 'action');
      const path = grants.find((grant) => grant.scope === 'path');
      if (action && path && action.issuedAt === path.issuedAt && grants.length === 2) {
        this.issuedGrants.set(action.token, action);
        this.issuedGrants.set(path.token, path);
        return this.trackPublication(
          { actionToken: action.token, pathToken: path.token },
          attempt,
          false,
        );
      }
      // Check both proposed keys before retiring an old pair. Even an unreadable
      // record belongs to its existing key, not to this issuance.
      const actionToken = this.createToken();
      const pathToken = this.createToken();
      const unavailable = (token: string) => !token || this.issuedGrants.has(token) ||
        this.publications.has(token) || this.permissionClaims.has(token) ||
        occupied.includes(key(token));
      if (
        (delivery !== undefined && actionToken === pathToken) ||
        unavailable(actionToken) || unavailable(pathToken)
      ) {
        throw new Error('无法创建有效的合并操作凭据');
      }
      // Internal replacement must not revoke this publication's owner or enqueue
      // behind itself. The records were read inside the same serialized operation.
      const obsolete = records.filter(([, grant]) => grant.jobId === jobId).map(([key]) => key);
      if (obsolete.length) await this.storage.remove(obsolete);
      for (const storageKey of obsolete)
        this.grantObservation?.forget(storageKey.slice(MERGE_DOCK_GRANT_PREFIX.length));
      assertCurrent();
      this.forgetIssuedJob(jobId);
      const issuedAt = this.now();
      const actionGrant = this.createGrant(actionToken, 'action', jobId, owner, issuedAt);
      const pathGrant = this.createGrant(pathToken, 'path', jobId, owner, issuedAt);
      if (!currentGrant(actionGrant, actionToken, issuedAt) ||
          !currentGrant(pathGrant, pathToken, issuedAt)) {
        throw new Error('无法创建有效的合并操作凭据');
      }
      await this.storage.set({
        [key(actionGrant.token)]: actionGrant,
        [key(pathGrant.token)]: pathGrant,
      });
      if (this.activeOwners.get(owner.tabId) !== generation) {
        // Only these freshly issued keys belong to this stale operation. A clear
        // queued behind it can retry cleanup if this removal itself fails.
        await this.storage.remove([key(actionGrant.token), key(pathGrant.token)]);
        assertCurrent();
      }
      this.issuedGrants.set(actionGrant.token, actionGrant);
      this.issuedGrants.set(pathGrant.token, pathGrant);
      return this.trackPublication(
        { actionToken: actionGrant.token, pathToken: pathGrant.token },
        attempt,
        true,
      );
    });
  }

  /**
   * Synchronously claims a live action capability before opening Chrome's
   * optional-permission prompt. This check deliberately uses only grants that
   * this Service Worker issued or re-published; an arbitrary string from the
   * page must never be able to induce a browser permission prompt.
   */
  claimPermissionRequest(
    token: string,
    request: Pick<MergeDockGrantRequest, 'tabId' | 'pageUrl'>,
  ): boolean {
    const historyTicket = this.grantObservation?.begin();
    try {
      if (this.publicationCheck) return false;
      const grant = this.issuedGrants.get(token);
      const owner = grant ? this.activeOwners.get(grant.tabId) : undefined;
      if (
        !grant ||
        !owner ||
        grant.scope !== 'action' ||
        !currentGrant(grant, token, this.now()) ||
        this.permissionClaims.has(token) ||
        grant.tabId !== request.tabId ||
        grant.pageUrl !== request.pageUrl ||
        owner.jobId !== grant.jobId ||
        owner.pageUrl !== grant.pageUrl ||
        owner.mediaEpoch !== grant.mediaEpoch ||
        !owner.permissionEligible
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
      this.grantObservation?.end(historyTicket);
    }
  }

  releasePermissionClaim(token: string): void {
    const historyTicket = this.grantObservation?.begin();
    try {
      this.permissionClaims.delete(token);
    } finally {
      this.grantObservation?.end(historyTicket);
    }
  }

  async authorize(request: MergeDockGrantRequest): Promise<MergeDockGrant> {
    const historyTicket = this.grantObservation?.begin();
    const { token, scope, tabId, pageUrl } = request;
    // Reads share mutation ordering: once a clear resolves, an earlier read
    // cannot return a stale capability afterward. Callers still recheck job and
    // current page/epoch immediately before performing privileged work.
    return this.observeGrantTask(
      historyTicket,
      this.serialize(async () => {
        const value = (await this.storage.get(key(token)))[key(token)];
        const grant = isGrant(value) ? value : undefined;
        if (!grant || !currentGrant(grant, token, this.now())) {
          throw new Error('合并操作已过期，请重新打开当前视频的下载面板');
        }
        if (grant.scope !== scope || grant.tabId !== tabId || grant.pageUrl !== pageUrl) {
          throw new Error('合并操作与当前页面不匹配');
        }
        return { ...grant };
      }),
    );
  }

  private forgetIssuedJob(jobId: string): void {
    for (const [token, grant] of this.issuedGrants) {
      if (grant.jobId !== jobId) continue;
      this.issuedGrants.delete(token);
      this.publications.delete(token);
      this.permissionClaims.delete(token);
    }
  }

  async clearJob(jobId: string): Promise<void> {
    const historyTicket = this.grantObservation?.begin();
    this.forgetIssuedJob(jobId);
    // Revoke publication synchronously, before waiting for its storage write.
    for (const [tabId, owner] of this.activeOwners) {
      if (owner.jobId === jobId) this.activeOwners.delete(tabId);
    }
    return this.observeGrantTask(
      historyTicket,
      this.serialize(async () => {
        const { records } = await this.readAll();
        const removals = records
          .filter(([, grant]) => grant.jobId === jobId)
          .map(([storageKey]) => storageKey);
        if (removals.length > 0) await this.storage.remove(removals);
        for (const storageKey of removals)
          this.grantObservation?.forget(storageKey.slice(MERGE_DOCK_GRANT_PREFIX.length));
      }),
    );
  }

  async clearTab(tabId: number): Promise<void> {
    const historyTicket = this.grantObservation?.begin();
    this.activeOwners.delete(tabId);
    for (const [token, grant] of this.issuedGrants) {
      if (grant.tabId !== tabId) continue;
      this.issuedGrants.delete(token);
      this.publications.delete(token);
      this.permissionClaims.delete(token);
    }
    return this.observeGrantTask(
      historyTicket,
      this.serialize(async () => {
        const { records } = await this.readAll();
        const removals = records
          .filter(([, grant]) => grant.tabId === tabId)
          .map(([storageKey]) => storageKey);
        if (removals.length > 0) await this.storage.remove(removals);
        for (const storageKey of removals)
          this.grantObservation?.forget(storageKey.slice(MERGE_DOCK_GRANT_PREFIX.length));
      }),
    );
  }

  /** Revoke precisely the failed publication, never a newer job's tokens. */
  async revokePublication(tokens: MergeDockGrantPair): Promise<void> {
    const historyTicket = this.grantObservation?.begin();
    const selected = [tokens.actionToken, tokens.pathToken];
    for (const token of selected) {
      this.issuedGrants.delete(token);
      this.publications.delete(token);
      this.permissionClaims.delete(token);
    }
    return this.observeGrantTask(
      historyTicket,
      this.serialize(() =>
        this.observeGrantRemoval(this.storage.remove(selected.map(key)), selected),
      ),
    );
  }

  /** Startup/issuance cleanup only removes already unusable capabilities. */
  async pruneExpired(): Promise<void> {
    const historyTicket = this.grantObservation?.begin();
    return this.observeGrantTask(
      historyTicket,
      this.serialize(async () => this.removeExpired((await this.readAll()).records)),
    );
  }

  private async removeExpired(records: Array<[string, MergeDockGrant]>): Promise<void> {
    const now = this.now();
    const expired = records.filter(([, grant]) => grant.expiresAt <= now);
    for (let offset = 0; offset < expired.length; offset += 32) {
      const batch = expired.slice(offset, offset + 32);
      await this.storage.remove(batch.map(([storageKey]) => storageKey));
      for (const [storageKey] of batch) {
        const token = storageKey.slice(MERGE_DOCK_GRANT_PREFIX.length);
        this.issuedGrants.delete(token);
        this.grantObservation?.forget(token);
        this.publications.delete(token);
        this.permissionClaims.delete(token);
      }
    }
  }

  private createGrant(
    token: string,
    scope: MergeDockGrantScope,
    jobId: string,
    owner: { tabId: number; pageUrl: string; mediaEpoch: number },
    issuedAt: number,
  ): MergeDockGrant {
    return {
      token,
      scope,
      jobId,
      ...owner,
      issuedAt,
      expiresAt: issuedAt + MERGE_DOCK_GRANT_TTL_MS,
    };
  }

  private activateOwner(
    jobId: string,
    owner: { tabId: number; pageUrl: string; mediaEpoch: number },
    permissionEligible: boolean,
  ): ActiveMergeDockOwner {
    const previous = this.activeOwners.get(owner.tabId);
    if (
      previous?.jobId === jobId &&
      previous.pageUrl === owner.pageUrl &&
      previous.mediaEpoch === owner.mediaEpoch
    ) {
      // Same media keeps its generation, but permission eligibility is always
      // the latest synchronous publication, never an old async snapshot.
      this.retiredPublications.delete(previous);
      previous.permissionEligible = permissionEligible;
      return previous;
    }
    const next = {
      jobId,
      pageUrl: owner.pageUrl,
      mediaEpoch: owner.mediaEpoch,
      permissionEligible,
    };
    this.activeOwners.set(owner.tabId, next);
    for (const [token, grant] of this.issuedGrants) {
      if (grant.tabId !== owner.tabId) continue;
      this.issuedGrants.delete(token);
      this.permissionClaims.delete(token);
    }
    return next;
  }

  private async readAll() {
    const records: Record<string, unknown> = Object.create(null);
    let occupied: string[];
    if (this.storage.getKeys) {
      occupied = (await this.storage.getKeys()).filter((key) =>
        key.startsWith(MERGE_DOCK_GRANT_PREFIX),
      );
      for (let offset = 0; offset < occupied.length; offset += 32)
        Object.assign(records, await this.storage.get(occupied.slice(offset, offset + 32)));
    } else {
      Object.assign(records, await this.storage.get(null));
      occupied = Object.keys(records).filter((name) => name.startsWith(MERGE_DOCK_GRANT_PREFIX));
    }
    const grants = Object.entries(records).flatMap(
      ([storageKey, value]): Array<[string, MergeDockGrant]> =>
        storageKey.startsWith(MERGE_DOCK_GRANT_PREFIX) && isGrant(value)
          ? [[storageKey, value]]
          : [],
    );
    return { records: grants, occupied };
  }
}

/** Validate a merge click before synchronously opening Chrome's prompt. */
export function claimMergeDockPermissionFromMessage(
  message: unknown,
  sender: MergeDockPermissionSenderLike,
  broker: Pick<MergeDockGrantBroker, 'claimPermissionRequest'>,
): string | undefined {
  const request =
    message != null && typeof message === 'object'
      ? (message as MergeDockPermissionMessageLike)
      : undefined;
  const tabId = sender.tab?.id;
  const pageUrl = sender.tab?.url ?? sender.url;
  if (
    request?.type !== 'RUN_MERGE_DOCK_ACTION' ||
    typeof request.token !== 'string' ||
    (request.action !== 'merge' && request.action !== 'separate') ||
    typeof tabId !== 'number' ||
    !Number.isInteger(tabId) ||
    (sender.frameId ?? 0) !== 0 ||
    typeof pageUrl !== 'string' ||
    pageUrl.length === 0
  ) {
    return undefined;
  }
  return broker.claimPermissionRequest(request.token, { tabId, pageUrl })
    ? request.token
    : undefined;
}

function displayState(job: MergeJob): MergeDockView['state'] {
  if (job.state === 'cancelled') return 'cancelled';
  if (isMergeJobStopping(job)) return 'cancelling';
  if (job.state === 'permission_required') return 'permission_required';
  if (job.state === 'ready') return 'ready';
  if (job.state === 'completed') return 'completed';
  if (job.state === 'failed' || job.state === 'blocked_drm') {
    return 'failed';
  }
  if (['fetching', 'muxing', 'saving', 'verifying', 'paused'].includes(job.state)) return 'running';
  return 'preparing';
}

export function publicMergeDockPhase(job: MergeJob): MergeDockPhase {
  if (isMergeJobStopping(job)) return 'cancelling';
  // A resolving job can read entire tracks as a capability check. That is not
  // a user-started download, even when its worker emits a fetching phase.
  if (job.state === 'queued' || job.state === 'resolving') return job.state;
  if (
    job.state === 'verifying' &&
    (job.publicationPending === true ||
      (job.progress.phase === 'verifying' && job.progress.stage === 'saving'))
  )
    return 'saving';
  return job.state;
}

function publicFailureReason(reason: string | undefined): string | undefined {
  return browserDownloadFailureMessage(reason) ??
    (reason && Object.hasOwn(PUBLIC_MERGE_FAILURE_REASONS, reason)
      ? PUBLIC_MERGE_FAILURE_REASONS[reason]
      : undefined);
}

function publicFailureMessage(job: MergeJob): string | undefined {
  if (job.state === 'cancelled') return undefined;
  if (isMergeJobStopping(job)) {
    return job.cancellationFailure === 'CLEANUP_FAILED'
      ? '任务已停止，但临时文件尚未清理完成，请重试返回。'
      : job.cancellationFailure === 'STOP_TIMEOUT'
        ? '任务尚未确认停止，请重试返回。'
        : undefined;
  }
  const reason = publicFailureReason(job.failure?.reason);
  if (reason) return reason;
  switch (job.failure?.code) {
    case undefined:
      return undefined;
    case 'HOST_PERMISSION_REQUIRED':
      return '需要媒体来源网站权限，授权后会自动继续。';
    case 'DRM_PROTECTED':
      return '该媒体受 DRM 保护，无法合并下载。';
    case 'LIVE_STREAM_UNSUPPORTED':
      return '暂不支持合并正在直播的媒体。';
    case 'VIDEO_TRACK_MISSING':
    case 'AUDIO_TRACK_MISSING':
      return '媒体轨不完整，请重新选择视频。';
    case 'SOURCE_UNREADABLE':
    case 'NETWORK_FAILED':
      return '无法读取媒体来源，请检查网络或授权后重试。';
    case 'RANGE_RESPONSE_INVALID':
      return '媒体来源返回了异常的 Range 数据，已停止拼接以避免文件损坏。';
    case 'OUTPUT_WRITE_FAILED':
      if (job.failure.stage === 'storage')
        return '无法写入视频临时文件。请检查存储空间及访问权限后重试。';
      if (job.failure.stage === 'verify-output')
        return '输出文件校验失败。请勿使用未通过校验的文件，请重新下载。';
      if (job.failure.stage === 'saving')
        return '浏览器未能保存输出文件，请更换保存位置后重试。';
      return '无法确认文件已保存。请先检查浏览器下载记录和保存目录，再决定是否重试。';
    case 'OUTPUT_PARSE_FAILED':
      return '无法读取生成的文件，未将其保存为完整媒体。';
    case 'OUTPUT_TRACK_MISMATCH':
      return '输出文件的音视频轨不完整或编码不匹配。';
    case 'OUTPUT_TIMELINE_MISMATCH':
      return '生成文件的播放时间信息异常，尚不能确认处理成功。';
    case 'OUTPUT_AV_OFFSET_MISMATCH':
      return '生成文件的音画同步检查未通过。';
    case 'OUTPUT_DURATION_MISMATCH':
      return '输出时长与来源不一致，可能未完整合并。';
    case 'OUTPUT_SIZE_MISMATCH':
      return '输出文件大小校验失败，未继续下载。';
    case 'OUTPUT_METADATA_MISMATCH':
      return '生成文件的媒体信息与原始文件不一致，未保存为完整视频。';
    case 'OUTPUT_SIGNATURE_MISMATCH':
      return '输出文件格式校验失败，未继续下载。';
    case 'OUTPUT_VERIFY_FAILED':
      return '输出文件验证失败，未保存不完整文件。';
    case 'CANCELLED':
      return '合并任务已取消。';
    case 'INVALID_URL':
    case 'UNSUPPORTED_PROTOCOL':
      return '媒体来源无效或不受支持。';
    case 'TIMELINE_MISMATCH':
      return '音视频时间线或媒体身份不匹配，请重新选择视频。';
    case 'SOURCE_FORMAT_UNSUPPORTED':
      return '媒体文件格式无法安全读取，已停止合并。';
    case 'CODEC_UNKNOWN':
    case 'CONTAINER_INCOMPATIBLE':
    case 'TRANSCODE_REQUIRED':
      return '当前音视频格式无法无损合并，请尝试其他清晰度。';
    case 'DYNAMIC_RANGE_UNVERIFIED':
      return 'HDR 或杜比视界信息未通过检查，无法生成完整视频。';
    case 'INTERNAL_ERROR':
      return '后台合并任务失败，请重试。';
  }
}

function formatProgressBytes(bytes: number): string {
  const normalized = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const;
  let value = normalized;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${Math.round(value)} B`;
  return `${value.toFixed(1).replace(/\.0$/u, '')} ${units[unitIndex]}`;
}

function publicStatus(job: MergeJob, phase: MergeDockPhase): string {
  if (job.state === 'cancelled') return '任务已停止';
  if (isMergeJobStopping(job)) return publicFailureMessage(job) ?? '正在停止任务…';
  if (job.state === 'queued') return '等待后台检查';
  if (job.state === 'resolving') {
    if (job.progress.readBytes > 0) {
      return `正在读取媒体 · ${formatProgressBytes(job.progress.readBytes)}${job.progress.totalBytes ? ` / ${formatProgressBytes(job.progress.totalBytes)}` : ''}`;
    }
    return publicMergeDiagnosticStageLabel(job.progress.stage) ?? '正在读取视频信息';
  }
  if (job.state === 'permission_required') return '等待媒体来源网站权限';
  if (job.state === 'ready') return '检查完成，可以合并下载。';
  if (job.state === 'fetching') {
    const downloaded = formatProgressBytes(job.progress.readBytes);
    return job.progress.totalBytes != null && job.progress.totalBytes > 0
      ? `已下载 ${downloaded} / ${formatProgressBytes(job.progress.totalBytes)}`
      : `已下载 ${downloaded}`;
  }
  if (job.state === 'muxing') {
    if (job.progress.stage === 'local-media-preparation')
      return publicMergeDiagnosticStageLabel(job.progress.stage)!;
    const ratio = job.progress.ratio;
    const phaseRatio =
      ratio == null
        ? null
        : Math.max(
            0,
            Math.min(
              1,
              (ratio - MERGE_DOWNLOAD_PROGRESS_END) /
                (MERGE_MUX_PROGRESS_END - MERGE_DOWNLOAD_PROGRESS_END),
            ),
          );
    return phaseRatio == null
      ? '正在合并媒体轨道'
      : `合并中 · 已处理 ${Math.round(phaseRatio * 100)}%`;
  }
  if (phase === 'saving') return '正在保存文件';
  if (phase === 'verifying') return '正在检查生成的文件';
  if (job.state === 'paused') return '后台任务已暂停';
  if (job.state === 'completed') return '保存成功';
  return publicFailureMessage(job) ?? '后台合并任务失败，请重试。';
}

export function presentMergeDockJob(
  job: MergeJob,
  tokens: MergeDockGrantPair,
  path: Pick<MergeDockView, 'savePath' | 'pathMode'>,
): MergeDockView {
  const unverified = job.sourceRecoveryRequired === 'unverified';
  const unverifiedMessage = job.storageRecoveryRequired
    ? (job.failure?.message ?? BILIBILI_SOURCE_RESELECT_MESSAGE)
    : BILIBILI_SOURCE_RESELECT_MESSAGE;
  // This is a view projection, not a persisted failure or deletion of a saved
  // result. Preserve terminal results and in-flight publication/stop reporting.
  const reselect =
    unverified &&
    !isMergeJobStopping(job) &&
    ['queued', 'resolving', 'ready', 'permission_required', 'failed', 'blocked_drm'].includes(
      job.state,
    );
  const state = reselect ? 'failed' : displayState(job);
  const phase = reselect ? 'failed' : publicMergeDockPhase(job);
  const busy = state === 'preparing' || state === 'running' || state === 'cancelling';
  const separateAllowed = job.failure?.canDownloadSeparately ?? true;
  const error =
    unverified && !isMergeJobStopping(job) ? unverifiedMessage : publicFailureMessage(job);
  const visibleFailure =
    !isMergeJobStopping(job) && job.state !== 'cancelled' ? job.failure : undefined;
  const reason = publicFailureReason(visibleFailure?.reason);
  const status = reselect ? unverifiedMessage : publicStatus(job, phase);
  const showsWorkerStage =
    state === 'preparing' ||
    (state === 'running' &&
      phase !== 'paused' &&
      !(phase === 'saving' && job.publicationPending === true));
  const detailStage =
    visibleFailure?.stage ?? (visibleFailure || showsWorkerStage ? job.progress.stage : undefined);
  const timeline = publicTimelineDiagnostic(visibleFailure?.timeline);
  const sourceTimeline = publicSourceTimelineDiagnostic(visibleFailure?.sourceTimeline);
  const network = publicNetworkDiagnostic(visibleFailure?.network ?? job.progress.network);
  const configuration = publicConfigurationDiagnostic(visibleFailure?.configuration);
  return {
    ...tokens,
    title:
      normalizeMediaTitle(
        job.title ?? job.fileName,
        job.ownerPageUrl ?? job.videoContext?.pageUrl ?? '',
      ) || job.fileName,
    state,
    phase,
    snapshot: {
      taskKey: job.viewKey ?? tokens.actionToken,
      mediaEpoch: job.ownerMediaEpoch ?? 0,
      revision: job.revision ?? 0,
    },
    status,
    progress:
      state === 'preparing' || state === 'permission_required'
        ? null
        : state === 'ready'
          ? 0
          : state === 'completed'
            ? 1
            : job.state === 'fetching' && job.progress.totalBytes == null
              ? null
              : job.progress.ratio,
    savePath: path.savePath,
    pathMode: path.pathMode,
    ...(job.savePathPolicy?.mode === 'ask' &&
      job.publicationPending === true &&
      job.state === 'verifying' &&
      job.cancellationFailure !== 'CLEANUP_FAILED' &&
      !job.publicationDownloads?.some(ref =>
        ref.kind === 'merge' && ref.progressOperationId === job.progressOperationId) &&
      !job.publicationAttempts?.some(attempt =>
        attempt.kind === 'merge' && attempt.state === 'accepted' &&
        attempt.progressOperationId === job.progressOperationId)
      ? { browserSaveMayPrompt: true }
      : {}),
    mergeEnabled:
      !unverified &&
      (canRepeatMergeDownload(job) ||
        (job.cancellationRequestedAt == null &&
          (canRepeatMergeDownload(job) ||
            job.state === 'ready' ||
            job.state === 'permission_required' ||
            (job.state === 'failed' && job.failure?.retryable === true)))),
    separateEnabled:
      !unverified &&
      separateAllowed &&
      !busy &&
      (job.state !== 'completed' || canRepeatMergeDownload(job)) &&
      job.state !== 'cancelled' &&
      job.state !== 'blocked_drm',
    busy,
    cancelEnabled: state !== 'completed' && state !== 'cancelled',
    cancelRetryable:
      isMergeJobStopping(job) &&
      (job.cancellationFailure === 'STOP_TIMEOUT' || job.cancellationFailure === 'CLEANUP_FAILED'),
    returnRequiresConfirmation: [
      'preparing',
      'permission_required',
      'running',
      'cancelling',
    ].includes(state),
    diagnostics: {
      stage: reselect
        ? BILIBILI_SOURCE_RESELECT_MESSAGE
        : (publicMergeDiagnosticStageLabel(detailStage) ?? (visibleFailure ? '任务处理' : status)),
      ...(!reselect && isPublicMergeDiagnosticStage(detailStage) ? { stageCode: detailStage } : {}),
      readBytes: Math.max(0, Number.isFinite(job.progress.readBytes) ? job.progress.readBytes : 0),
      totalBytes:
        Number.isFinite(job.progress.totalBytes) && Number(job.progress.totalBytes) > 0
          ? job.progress.totalBytes
          : null,
      startedAt: job.createdAt,
      lastProgressAt: job.progress.lastProgressAt ?? job.updatedAt,
      ...(job.viewKey && /^[a-f\d-]{36}$/iu.test(job.viewKey)
        ? { taskReference: job.viewKey }
        : {}),
      ...(timeline ? { timeline } : {}),
      ...(sourceTimeline ? { sourceTimeline } : {}),
      ...(network ? { network } : {}),
      ...(configuration ? { configuration } : {}),
      ...(state === 'failed' && !reselect && !job.storageRecoveryRequired &&
        (visibleFailure?.savedSeparateTrack === 'video' || visibleFailure?.savedSeparateTrack === 'audio')
        ? { savedSeparateTrack: visibleFailure.savedSeparateTrack }
        : {}),
      ...(job.failure && !isMergeJobStopping(job) && job.state !== 'cancelled'
        ? { errorCode: job.failure.code }
        : {}),
      ...(visibleFailure?.reason && reason
        ? {
            reasonCode: visibleFailure.reason,
            reason,
          }
        : {}),
    },
    ...(error ? { error } : {}),
  };
}

const PUBLIC_MERGE_FAILURE_REASONS: Readonly<Record<string, string>> = {
  NETWORK_TIMEOUT: '连接媒体来源超时，请检查网络后重试。',
  BODY_STALLED: '媒体读取长时间没有进展，已停止本次操作。',
  PARSER_TIMEOUT: '媒体解析长时间没有进展，已停止本次操作。',
  WORKER_START_TIMEOUT: '下载引擎未能及时启动，请重试。',
  WORKER_UNRESPONSIVE: '下载引擎没有响应，已中止本次处理。',
  STORAGE_QUOTA: '临时存储空间不足，请释放空间后重试。',
  STAGING_DESCRIPTOR_CHANGED: '缓存记录在读取期间发生变化，请重试。',
  RANGE_INVALID: '来源返回的分段范围异常，已停止读取以避免损坏。',
  RANGE_UNSUPPORTED: '来源未继续支持分段读取，正在改用磁盘顺序暂存。',
  SOURCE_EDIT_LIST_UNSUPPORTED: '来源时间轴结构暂无法验证，请查看具体原因。',
  SOURCE_IDENTITY_MISMATCH: '音视频不属于同一媒体，请重新选择当前视频。',
  DYNAMIC_RANGE_CONFLICT: '来源的 HDR / 杜比视界标记与实际配置冲突。',
  DV_CONFIG_MISSING: '来源缺少杜比视界配置信息，无法确认生成文件能保留原有效果。',
  DV_SOURCE_INCOMPLETE: '杜比视界来源不完整，无法生成完整保真视频。',
  DV_SAMPLE_ENTRY_UNSUPPORTED: '当前杜比视界样本类型尚不支持保真封装。',
  DV_PROFILE_UNSUPPORTED: '当前杜比视界 Profile 尚不支持保真封装。',
  DV_LAYERS_UNSUPPORTED: '当前杜比视界增强层结构尚不支持保真封装。',
  DV_BIT_DEPTH_UNSUPPORTED: '当前杜比视界位深尚不支持保真封装。',
  DV_STRUCTURE_AMBIGUOUS: '无法确认杜比视界轨道结构，已停止生成完整视频。',
  HEVC_CONFIG_MISSING: '来源缺少完整 HEVC 编码配置，无法安全封装。',
  HDR_CONFIG_INCOMPLETE: '来源缺少完整的 HDR 色彩信息，无法确认生成文件能保留原有效果。',
  DV_COMPATIBILITY_VIEW_FAILED: '无法安全读取杜比视界兼容轨道。',
  DV_RESTORE_FAILED: '无法恢复杜比视界配置信息，未生成完整视频。',
  VIDEO_PACKET_MISMATCH: '生成的视频数据与原始数据不一致，未生成完整视频。',
  AUDIO_PACKET_MISMATCH: '生成的音频数据与原始数据不一致，未生成完整视频。',
  PACKET_TIMELINE_MISMATCH: '视频和音频的播放时间信息不一致，未生成完整视频。',
  DV_METADATA_MISMATCH: '生成文件的杜比视界信息未通过检查，未生成完整视频。',
  HDR_METADATA_MISMATCH: '生成文件的 HDR 信息未通过检查，未生成完整视频。',
  OUTPUT_READBACK_FAILED: '保存前无法重新读取生成的文件，请重试。',
  VERIFICATION_INCOMPLETE: '文件检查尚未完成，暂不能确认保存成功。',
};
