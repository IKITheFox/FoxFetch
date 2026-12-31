import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

export const SETTINGS_ORDER_JOURNAL_DB_NAME = 'foxfetch-settings-order-journal-v2';

export interface SettingsOrderDatabase extends DBSchema {
  authority: { key: string; value: unknown };
  requests: { key: string; value: unknown };
}

/** Owns the native handle even when the journal module has not loaded yet. */
export class SettingsOrderConnection {
  private opening: Promise<IDBPDatabase<SettingsOrderDatabase>> | undefined;
  private stopping?: Promise<void>;
  private onRetired: (() => void) | undefined;

  constructor(private readonly name = SETTINGS_ORDER_JOURNAL_DB_NAME) {}

  get current() {
    return this.opening;
  }

  get closed() {
    return this.stopping !== undefined;
  }

  claim(onRetired: () => void): void {
    if (this.closed || this.onRetired)
      throw new Error('Settings journal connection already retired or owned');
    this.onRetired = onRetired;
  }

  private retire(opening: Promise<IDBPDatabase<SettingsOrderDatabase>>): void {
    if (this.opening !== opening) return;
    this.opening = undefined;
    this.onRetired?.();
  }

  open(onCreation?: () => void): Promise<IDBPDatabase<SettingsOrderDatabase>> {
    if (this.closed) throw new Error('Settings journal connection is closed');
    if (!this.opening) {
      const opening = openDB<SettingsOrderDatabase>(this.name, 1, {
        upgrade(database, oldVersion, _newVersion, tx) {
          if (oldVersion !== 0 || database.objectStoreNames.length !== 0) {
            tx.abort();
            return;
          }
          database.createObjectStore('authority');
          database.createObjectStore('requests');
          onCreation?.();
        },
        blocking: () => {
          this.retire(opening);
          void opening.then((database) => database.close(), () => undefined);
        },
        terminated: () => this.retire(opening),
      });
      this.opening = opening;
      void opening.catch(() => this.retire(opening));
    }
    return this.opening;
  }

  /** Only the caller that started the physical open can receive creation ownership. */
  async prepare(onSchemaCreated?: () => void): Promise<(() => boolean) | undefined> {
    let created = false;
    const opening = this.open(() => {
      created = true;
      if (onSchemaCreated) {
        // Optional warm-up never runs inline with the upgrade or delays the open.
        void Promise.resolve()
          .then(() => {
            if (this.opening === opening) return onSchemaCreated();
          })
          .catch(() => undefined);
      }
    });
    await opening;
    if (created) return () => this.opening === opening;
  }

  close(): Promise<void> {
    if (!this.stopping) {
      const opening = this.opening;
      this.stopping = opening
        ? opening.then((database) => database.close(), () => undefined)
        : Promise.resolve();
      if (opening) this.retire(opening);
      this.onRetired = undefined;
    }
    return this.stopping;
  }
}
