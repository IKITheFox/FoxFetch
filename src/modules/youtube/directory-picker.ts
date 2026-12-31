import {
  YouTubeDirectoryGrants,
  type YouTubeDirectoryGrantOwner,
  type YouTubeDirectoryPickerIdentity,
} from './directory-grant';

type PopupIdentity = { tabId: number; windowId: number };

interface Pending {
  owner: YouTubeDirectoryGrantOwner;
  popup: Promise<PopupIdentity>;
  popupIdentity?: PopupIdentity;
  expiresAt: number;
  sessionId?: string;
  documentId?: string;
  confirmed?: true;
}

/** Trusted background coordinator. Creates a popup first, then binds the exact
 * document reporting readiness. Page callers never choose popup identities. */
export class YouTubeDirectoryPickers {
  private readonly pending = new Map<string, Pending>();
  private readonly expiredOpenings = new Set<Pending>();
  constructor(
    private readonly deps: {
      grants: YouTubeDirectoryGrants;
      assertCurrent(owner: YouTubeDirectoryGrantOwner): Promise<void>;
      open(nonce: string): Promise<PopupIdentity>;
      close(windowId: number): Promise<void>;
      now?: () => number;
      createId?: () => string;
    },
  ) {}

  async open(owner: YouTubeDirectoryGrantOwner): Promise<string> {
    const copied = structuredClone(owner);
    await this.deps.assertCurrent(copied);
    for (const [id, pending] of this.pending) {
      if (pending.popupIdentity && pending.expiresAt <= (this.deps.now ?? Date.now)())
        await this.close(id);
    }
    await this.deps.assertCurrent({ ...copied });
    const now = (this.deps.now ?? Date.now)();
    for (const [id, pending] of this.pending) {
      if (pending.expiresAt > now || pending.popupIdentity) continue;
      // Its original open still owns any window Chrome returns after expiry.
      this.retire(id, pending);
      this.expiredOpenings.add(pending);
    }
    const existing = [...this.pending].find(
      ([, pending]) =>
        !pending.confirmed &&
        pending.expiresAt > now &&
        Object.entries(pending.owner).every(
          ([key, value]) => copied[key as keyof YouTubeDirectoryGrantOwner] === value,
        ),
    );
    if (existing) {
      await existing[1].popup;
      await this.deps.assertCurrent({ ...copied });
      this.require(existing[0], existing[1]);
      return existing[0];
    }
    if (this.pending.size + this.expiredOpenings.size >= 128)
      throw new Error('DIRECTORY_PICKER_CAPACITY_REACHED');
    const nonce = (this.deps.createId ?? (() => crypto.randomUUID()))();
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(nonce) ||
      this.pending.has(nonce)
    )
      throw new Error('DIRECTORY_PICKER_ID_INVALID');
    const pending: Pending = {
      owner: copied,
      popup: Promise.resolve()
        .then(() => this.deps.open(nonce))
        .then(({ tabId, windowId }) => (pending.popupIdentity = { tabId, windowId })),
      expiresAt: (this.deps.now ?? Date.now)() + 180_000,
    };
    // Register before opening so an early ready message can await the same popup.
    this.pending.set(nonce, pending);
    try {
      const popup = await pending.popup;
      if (
        !Number.isSafeInteger(popup.tabId) ||
        popup.tabId < 0 ||
        !Number.isSafeInteger(popup.windowId) ||
        popup.windowId < 0
      )
        throw new Error('DIRECTORY_PICKER_IDENTITY_INVALID');
      this.require(nonce, pending);
      await this.deps.assertCurrent({ ...copied });
      this.require(nonce, pending);
      return nonce;
    } catch (error) {
      if (this.retire(nonce, pending) || this.expiredOpenings.has(pending)) {
        const popup = pending.popupIdentity;
        if (popup && Number.isSafeInteger(popup.windowId) && popup.windowId >= 0)
          await this.deps.close(popup.windowId).catch(() => undefined);
      }
      throw error;
    } finally {
      this.expiredOpenings.delete(pending);
    }
  }

  /** Sender URL, extension ID and top-level frame must be verified by the caller. */
  async ready(nonce: string, sender: YouTubeDirectoryPickerIdentity) {
    const pending = this.require(nonce);
    const identity = { ...sender };
    const popup = await pending.popup;
    this.require(nonce, pending);
    if (
      identity.tabId !== popup.tabId ||
      identity.windowId !== popup.windowId ||
      (pending.documentId !== undefined && pending.documentId !== identity.documentId)
    )
      throw new Error('DIRECTORY_PICKER_IDENTITY_CHANGED');
    await this.deps.assertCurrent({ ...pending.owner });
    this.require(nonce, pending);
    // Recheck after await: a different document may have completed first.
    if (pending.documentId !== undefined && pending.documentId !== identity.documentId)
      throw new Error('DIRECTORY_PICKER_IDENTITY_CHANGED');
    if (!pending.sessionId) {
      pending.sessionId = this.deps.grants.issue(pending.owner, identity, pending.expiresAt);
      pending.documentId = identity.documentId;
    }
    return { sessionId: pending.sessionId, handleId: `youtube-${pending.sessionId}` };
  }

  async close(nonce: string): Promise<void> {
    const pending = this.pending.get(nonce);
    if (!pending) return;
    this.retire(nonce, pending);
    const popup = await pending.popup.catch(() => undefined);
    if (popup) await this.deps.close(popup.windowId);
  }

  waiting(nonce: string, owner: YouTubeDirectoryGrantOwner): boolean {
    const pending = this.pending.get(nonce);
    return (
      !!pending &&
      !pending.confirmed &&
      pending.expiresAt > (this.deps.now ?? Date.now)() &&
      Object.entries(pending.owner).every(
        ([key, value]) => owner[key as keyof YouTubeDirectoryGrantOwner] === value,
      )
    );
  }

  async sourceRemoved(tabId: number): Promise<void> {
    // Invalidate all matching requests synchronously, before waiting for any
    // popup still being created. Existing downloads own a separate target copy.
    this.deps.grants.revokeSourceTab(tabId);
    const removed: Pending[] = [];
    for (const [nonce, pending] of this.pending) {
      if (pending.owner.tabId !== tabId) continue;
      this.retire(nonce, pending);
      removed.push(pending);
    }
    await Promise.all(
      removed.map(async (pending) => {
        const popup = await pending.popup.catch(() => undefined);
        if (popup) await this.deps.close(popup.windowId).catch(() => undefined);
      }),
    );
  }

  /** Browser close events retire only the popup we created. */
  async windowRemoved(windowId: number): Promise<void> {
    const unresolved: Promise<void>[] = [];
    for (const [nonce, pending] of this.pending) {
      const retireMatching = (popup?: PopupIdentity) => {
        if (popup?.windowId === windowId) this.retire(nonce, pending);
      };
      if (pending.popupIdentity) retireMatching(pending.popupIdentity);
      else unresolved.push(pending.popup.catch(() => undefined).then(retireMatching));
    }
    await Promise.all(unresolved);
  }

  async confirm(nonce: string, sender: YouTubeDirectoryPickerIdentity) {
    const pending = this.require(nonce);
    const identity = { ...sender };
    const { sessionId } = await this.ready(nonce, identity);
    this.require(nonce, pending);
    const commit = await this.deps.grants.prepareConfirmation(sessionId, pending.owner, identity, {
      assertCurrent: this.deps.assertCurrent,
    });
    this.require(nonce, pending);
    const target = commit();
    // The picker closes itself after the background persists the preference and replies.
    // Keep tracking the window until removal so it still counts toward the popup limit.
    pending.confirmed = true;
    return { sessionId, ...target };
  }

  private retire(nonce: string, pending: Pending): boolean {
    if (this.pending.get(nonce) !== pending) return false;
    this.pending.delete(nonce);
    if (!pending.confirmed && pending.sessionId) this.deps.grants.revoke(pending.sessionId);
    return true;
  }

  private require(nonce: string, expected?: Pending): Pending {
    const pending = this.pending.get(nonce);
    if (
      !pending ||
      pending.confirmed ||
      (expected && pending !== expected) ||
      pending.expiresAt <= (this.deps.now ?? Date.now)()
    )
      throw new Error('DIRECTORY_PICKER_UNAVAILABLE');
    return pending;
  }
}
