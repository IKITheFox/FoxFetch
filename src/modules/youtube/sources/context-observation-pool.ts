import { observeYouTubeSetupRequests } from './request-context';

type Owner = { tabId: number; documentId: string; pageUrl: string };
type Observation = ReturnType<typeof observeYouTubeSetupRequests>;

/** Authorized, short-lived memory only. Taking an entry transfers cleanup ownership. */
export class YouTubeContextObservationPool {
  private entries = new Map<
    number,
    { owner: Owner; observation: Observation; expiresAt: number; timer: ReturnType<typeof setTimeout> }
  >();
  constructor(private observe = observeYouTubeSetupRequests) {}

  clear(tabId: number) {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    this.entries.delete(tabId);
    clearTimeout(entry.timer);
    entry.observation.close();
  }

  clearAll() {
    const failures: unknown[] = [];
    for (const id of this.entries.keys()) {
      try {
        this.clear(id);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw failures[0];
  }

  warm(owner: Owner) {
    const identity = { ...owner };
    const { tabId } = identity;
    const previous = this.entries.get(tabId);
    if (
      previous?.owner.documentId === identity.documentId &&
      previous.owner.pageUrl === identity.pageUrl &&
      previous.expiresAt > Date.now()
    )
      return;
    this.clear(tabId);
    // Cap total sensitive memory as well as each observer's request count.
    if (this.entries.size >= 4) this.clear(this.entries.keys().next().value!);
    const observation = this.observe({ ...identity });
    const entry = {
      owner: identity,
      observation,
      expiresAt: Date.now() + 120_000,
      timer: setTimeout(() => {
        if (this.entries.get(tabId) === entry) this.clear(tabId);
      }, 120_000),
    };
    this.entries.set(tabId, entry);
  }

  take(owner: Owner): Observation | undefined {
    const entry = this.entries.get(owner.tabId);
    if (!entry) return;
    if (
      entry.expiresAt <= Date.now() ||
      entry.owner.documentId !== owner.documentId || entry.owner.pageUrl !== owner.pageUrl
    ) {
      this.clear(owner.tabId);
      return;
    }
    this.entries.delete(owner.tabId);
    clearTimeout(entry.timer);
    return entry.observation;
  }
}
