import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { assertExtensionDirectoryHandleContext } from '../downloads/directory-handle-store';
import { YouTubeDirectoryJournal } from './directory-journal';
import { YouTubeDirectoryReceiptStore } from './directory-receipt-store';

interface DirectoryJournalDatabase extends DBSchema {
  state: { key: string; value: unknown };
}

/** Extension-owned store. A read/write transaction serializes competing saves
 * even when their JavaScript coordinators live in different contexts. */
export class YouTubeDirectoryJournalStore {
  private readonly dbName: string;
  private database: Promise<IDBPDatabase<DirectoryJournalDatabase>> | undefined;
  private closed = false;
  private closing?: Promise<void>;
  constructor(options: { dbName?: string; enforceExtensionOrigin?: boolean } = {}) {
    if (options.enforceExtensionOrigin !== false) assertExtensionDirectoryHandleContext();
    this.dbName = options.dbName ?? 'foxfetch-youtube-directory-journal';
  }
  private db(): Promise<IDBPDatabase<DirectoryJournalDatabase>> {
    if (this.closed) throw new Error('DIRECTORY_JOURNAL_CLOSED');
    if (!this.database) {
      const pending = openDB<DirectoryJournalDatabase>(this.dbName, 1, {
        upgrade(database) {
          if (!database.objectStoreNames.contains('state')) database.createObjectStore('state');
        },
        blocking: () => {
          if (this.database === pending) this.database = undefined;
          // Release this connection for another context's version change, but
          // let already-created read/write transactions finish normally.
          void pending.then(
            (database) => database.close(),
            () => undefined,
          );
        },
        terminated: () => {
          if (this.database === pending) this.database = undefined;
        },
      });
      this.database = pending;
      // Retry only on a future explicit operation, never in a background loop.
      // An older failure/callback cannot invalidate a newer connection.
      void pending.catch(() => {
        if (this.database === pending) this.database = undefined;
      });
    }
    return this.database;
  }
  async read(): Promise<unknown> {
    const database = await this.db();
    if (this.closed) throw new Error('DIRECTORY_JOURNAL_CLOSED');
    return database.get('state', 'journal');
  }
  async write(value: unknown): Promise<void> {
    const snapshot = structuredClone(value);
    await this.update(() => snapshot);
  }
  async update(change: (value: unknown) => unknown): Promise<void> {
    const database = await this.db();
    // Check at actual transaction admission, not inside another async wrapper:
    // close() can run between promise continuations. Existing transactions are
    // still allowed to commit, and change() is never automatically replayed.
    if (this.closed) throw new Error('DIRECTORY_JOURNAL_CLOSED');
    const tx = database.transaction('state', 'readwrite');
    try {
      const current = await tx.store.get('journal');
      const next = change(current);
      await tx.store.put(next, 'journal');
      await tx.done;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* Transaction may already have aborted. */
      }
      await tx.done.catch(() => undefined);
      throw error;
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    if (!this.closing) {
      const pending = this.database;
      this.database = undefined;
      // A rejected open owns no connection. Cleanup must not mask the operation
      // error; unlike the reusable handle store, journal close remains terminal.
      this.closing = pending
        ? pending.then(
            (database) => database.close(),
            () => undefined,
          )
        : Promise.resolve();
    }
    await this.closing;
  }
}

export function createPersistentYouTubeDirectoryJournal() {
  const store = new YouTubeDirectoryReceiptStore();
  return { journal: new YouTubeDirectoryJournal(store), close: () => store.close() };
}
