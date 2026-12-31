import { isOwnOptionsPage, watchOptionsSuspension } from '../../shared/own-options-page';
import {
  SETTINGS_FILENAME_MIGRATION_KEY,
  SETTINGS_KEY,
  VIDEO_SAVE_POLICY_KEY,
} from '../../shared/constants';
import { SettingsOrderConnection } from '../../modules/storage/settings-order-connection';

import '../../styles/base.css';
import '../../styles/ui.css';
import './settings.css';

function prepareJournal() {
  let owner: 'available' | 'taken' | 'retired' = 'available';
  const currentPage = () => owner !== 'retired' && isOwnOptionsPage();
  const baseline = import('../../modules/storage/settings-order-baseline');
  const connection = new SettingsOrderConnection();
  const retireConnection = () => {
    if (!connection.closed) void connection.close().catch(() => undefined);
  };
  const opening = connection.prepare();
  // Overlap both storage backends with opening the journal. Initialization
  // still takes fresh snapshots under its lock and never uses these results.
  for (const read of [
    () => chrome.storage.sync?.get([SETTINGS_KEY, SETTINGS_FILENAME_MIGRATION_KEY]),
    () => chrome.storage.local?.get(VIDEO_SAVE_POLICY_KEY),
  ]) {
    void Promise.resolve()
      .then(() => {
        if (currentPage()) return read();
      })
      .catch(() => undefined);
  }
  void opening.catch(() => undefined);
  const journalModule = import('../../modules/storage/settings-order-journal');
  // Share code only. A failed preload leaves the ordinary import path available.
  const modules = Promise.all([baseline, journalModule]).catch(() => undefined);
  const connected = journalModule
    .then(async ({ SettingsOrderJournal }) => {
      if (!currentPage()) {
        retireConnection();
        return;
      }
      const journal = new SettingsOrderJournal({ connection });
      try {
        const newConnection = await opening;
        const view = newConnection?.() && currentPage()
          ? await (await baseline.catch(() => undefined))?.initializeNewOptionsJournal(
              journal,
              () => newConnection() && currentPage(),
              () => owner === 'taken',
            ).catch(() => undefined)
          : undefined;
        return { journal, view };
      } catch {
        await journal.close();
      }
    })
    .catch(retireConnection);
  const retire = () => {
    if (owner === 'retired') return;
    owner = 'retired';
    window.removeEventListener('pagehide', retire);
    // Retire even a claimed connection while a lock or the physical open is pending.
    retireConnection();
  };
  window.addEventListener('pagehide', retire, { once: true });
  return {
    retire,
    modules,
    currentPage,
    take() {
      if (owner !== 'available') return undefined;
      owner = 'taken';
      // The reader still needs the pagehide fence while awaiting the write lock.
      return connected;
    },
  };
}

export type PreparedOptionsJournal = ReturnType<typeof prepareJournal>;

const root = document.getElementById('root');
if (!root) throw new Error('找不到应用挂载节点');

const own = isOwnOptionsPage();
const takeInitialSuspension = own ? watchOptionsSuspension() : undefined;
let prepared: PreparedOptionsJournal | undefined;
try {
  if (own && typeof navigator.locks?.request === 'function') prepared = prepareJournal();
  const { mountOptions } = await import('./OptionsApplication');
  mountOptions(root, prepared, takeInitialSuspension);
} catch (error) {
  takeInitialSuspension?.();
  prepared?.retire();
  throw error;
}
