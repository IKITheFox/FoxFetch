import { SETTINGS_KEY } from '../../shared/constants';
import { updateLocalizedMarkup } from '../../shared/i18n/markup';
import { subscribeLanguage } from '../../shared/i18n';
import { applyUiTheme, readUiThemeModeWithDeadline, revealUiTheme } from '../../shared/ui-theme';
import type { ThemeMode } from '../../shared/types';

let disposeCurrent: (() => void) | undefined;

/** Observe appearance only. Directory authorization never migrates or writes settings. */
export async function startDirectoryPickerTheme(): Promise<() => void> {
  disposeCurrent?.();
  if (disposeCurrent) throw new Error('Directory theme cleanup must finish before restarting.');
  let disposed = false;
  let releasing = false;
  let warned = false;
  const cleanup: Array<() => void> = [];
  const dispose = () => {
    if (releasing) return;
    disposed = true;
    releasing = true;
    for (const release of cleanup.splice(0).reverse()) {
      try {
        release();
      } catch {
        // Keep the exact failed release for an explicit dispose/start retry;
        // never add another owner on top of an uncleared listener.
        cleanup.push(release);
      }
    }
    releasing = false;
    if (cleanup.length === 0 && disposeCurrent === dispose) disposeCurrent = undefined;
    if (cleanup.length > 0 && !warned) {
      warned = true;
      console.warn('FoxFetch directory theme cleanup was incomplete.');
    }
  };
  disposeCurrent = dispose;
  const isCurrent = () => !disposed && disposeCurrent === dispose;
  try {
    const initialRead = new AbortController();
    cleanup.push(() => initialRead.abort());
    // Install teardown before any async read, rather than after startup resolves.
    cleanup.push(() => window.removeEventListener('pagehide', dispose));
    window.addEventListener('pagehide', dispose, { once: true });
    updateLocalizedMarkup(document);
    if (!isCurrent()) return dispose;
    cleanup.push(
      subscribeLanguage(() => {
        if (isCurrent()) updateLocalizedMarkup(document);
      }),
    );
    const system = window.matchMedia('(prefers-color-scheme: dark)');
    let selected: ThemeMode | undefined;
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (!isCurrent() || area !== 'sync' || !(SETTINGS_KEY in changes)) return;
      const value = (changes[SETTINGS_KEY]?.newValue as { themeMode?: unknown } | undefined)
        ?.themeMode;
      selected = value === 'light' || value === 'dark' ? value : 'auto';
      applyUiTheme(selected, system.matches);
    };
    const onSystem = () => {
      if (isCurrent() && selected !== undefined) applyUiTheme(selected, system.matches);
    };
    // Record each release before registration, including partially throwing APIs.
    const storageEvents = chrome.storage.onChanged;
    cleanup.push(() => storageEvents.removeListener(onStorage));
    storageEvents.addListener(onStorage);
    cleanup.push(() => system.removeEventListener('change', onSystem));
    system.addEventListener('change', onSystem);
    const initial = await readUiThemeModeWithDeadline(initialRead.signal);
    if (!isCurrent()) return dispose;
    // Prefer a live setting without transiently applying an older stored value.
    selected ??= initial;
    revealUiTheme(selected, system.matches);
    return dispose;
  } catch (error) {
    dispose();
    throw error;
  }
}
