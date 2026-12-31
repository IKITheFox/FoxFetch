import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { takeOptionsAppearanceRead } from '../../shared/i18n';
import { isOwnOptionsPage } from '../../shared/own-options-page';
import { readUiThemeModeWithDeadline } from '../../shared/ui-theme';
import type { PreparedOptionsJournal } from './main';
import { App } from './SettingsPage';

const initialAppearance = readUiThemeModeWithDeadline(undefined, takeOptionsAppearanceRead());

export function mountOptions(
  root: HTMLElement,
  prepared?: PreparedOptionsJournal,
  takeInitialSuspension?: () => boolean,
) {
  async function readInitialOptionsView() {
    const currentPage = prepared?.currentPage ?? isOwnOptionsPage;
    try {
      if (!currentPage()) return;
      const modules = prepared && (await prepared.modules);
      if (!currentPage()) return;
      const [{ readOwnOptionsSettingsView }, { SettingsOrderJournal }] =
        modules ??
        (await Promise.all([
          import('../../modules/storage/settings-order-baseline'),
          import('../../modules/storage/settings-order-journal'),
        ]));
      if (!currentPage()) return;
      const initialized = await prepared?.take();
      if (!initialized && !currentPage()) return;
      const journal = initialized ? initialized.journal : new SettingsOrderJournal();
      let view;
      try {
        if (!currentPage()) return;
        view = initialized?.view ?? (await readOwnOptionsSettingsView(journal, currentPage));
      } finally {
        await journal.close();
      }
      return currentPage() ? view : undefined;
    } finally {
      prepared?.retire();
    }
  }

  if (takeInitialSuspension) readInitialOptionsView.takeInitialSuspension = takeInitialSuspension;
  const initialView = isOwnOptionsPage() ? { readInitialView: readInitialOptionsView } : {};
  if (!initialView.readInitialView) {
    takeInitialSuspension?.();
    prepared?.retire();
  }
  createRoot(root).render(
    <StrictMode>
      <App initialAppearance={initialAppearance} {...initialView} />
    </StrictMode>,
  );
}
