import { readYouTubeDraft, type YouTubeSelectionDraft } from './selection-preferences';

type Draft = Readonly<YouTubeSelectionDraft>;
type Snapshot = Readonly<{
  revision: number;
  phase: 'idle' | 'saving' | 'failed';
  draft?: Draft;
}>;

/** Preferences supersede preferences, never task commands. Two scalar snapshots
 * at most: one admitted save and the latest pending choice, with no per-edit waiters.
 */
export class YouTubeSelectionWriteQueue {
  private current: Snapshot = Object.freeze({ revision: 0, phase: 'idle' });
  private pending: { revision: number; draft: Draft } | undefined;
  private running = false;
  private listeners = new Set<() => void>();
  private observerFailureReported = false;

  constructor(
    readonly videoId: string,
    private readonly send: (draft: Draft) => Promise<{ ok: boolean }>,
    private readonly onUnused: () => void = () => undefined,
  ) {}

  get snapshot(): Snapshot {
    return this.current;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.releaseIfUnused();
    };
  }

  private releaseIfUnused() {
    if (!this.running && !this.pending && this.listeners.size === 0) this.onUnused();
  }

  private notify() {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // A view failure must not strand a preference already admitted to save.
        // One generic local warning per queue; no titles, drafts or URLs logged.
        if (!this.observerFailureReported) {
          this.observerFailureReported = true;
          console.warn('FoxFetch selection view update failed');
        }
      }
    }
  }

  write(value: YouTubeSelectionDraft): void {
    const revision = this.current.revision + 1;
    const parsed = readYouTubeDraft(value);
    if (!parsed || parsed.videoId !== this.videoId) {
      // An invalid latest choice must not silently publish an older queued choice.
      this.pending = undefined;
      this.current = Object.freeze({ revision, phase: 'failed' });
    } else {
      const draft = Object.freeze(parsed);
      this.pending = { revision, draft };
      this.current = Object.freeze({ revision, phase: 'saving', draft });
      if (!this.running) void this.drain();
    }
    this.notify();
    this.releaseIfUnused();
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.pending) {
        const next = this.pending;
        this.pending = undefined;
        let ok = false;
        try {
          ok = (await this.send(next.draft)).ok === true;
        } catch {
          /* Failure is exposed to the current scope; no automatic retry. */
        }
        if (this.current.revision === next.revision) {
          this.current = Object.freeze({ ...this.current, phase: ok ? 'idle' : 'failed' });
          this.notify();
        }
      }
    } finally {
      this.running = false;
      this.releaseIfUnused();
    }
  }
}

// Share only within this document/module instance, not across extension contexts.
// Entries live while subscribed or draining; detached hosts retain only their own
// small failed/current draft via a WeakMap, not a globally rooted history.
const scopes = new WeakMap<Document, Map<string, YouTubeSelectionWriteQueue>>();
const previous = new WeakMap<
  HTMLElement,
  {
    document: Document;
    key: string;
    queue: YouTubeSelectionWriteQueue;
  }
>();

export function bindYouTubeSelectionWrites(
  host: HTMLElement,
  videoId: string,
  tabId: number | undefined,
  changed: () => void,
): { queue: YouTubeSelectionWriteQueue; dispose: () => void } {
  let entries = scopes.get(host.ownerDocument);
  if (!entries) {
    entries = new Map();
    scopes.set(host.ownerDocument, entries);
  }
  const registry = entries;
  const key = JSON.stringify([tabId ?? null, videoId]);
  const old = previous.get(host);
  let queue =
    registry.get(key) ??
    (old?.key === key && old.document === host.ownerDocument ? old.queue : undefined);
  if (!queue) {
    queue = new YouTubeSelectionWriteQueue(
      videoId,
      async (draft) =>
        chrome.runtime.sendMessage({
          type: 'SET_YOUTUBE_SELECTION',
          videoId,
          draft,
          ...(tabId === undefined ? {} : { tabId }),
        }),
      () => {
        if (registry.get(key) === queue) registry.delete(key);
      },
    );
  }
  registry.set(key, queue);
  previous.set(host, { document: host.ownerDocument, key, queue });
  return { queue, dispose: queue.subscribe(changed) };
}
