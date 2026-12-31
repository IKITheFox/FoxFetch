import { SETTINGS_KEY } from './constants';
import type { ThemeMode } from './types';

export type ResolvedTheme = 'light' | 'dark';

function themeMode(value: unknown): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'auto';
}

/** Seed hooks from the preference already applied before React mounts. */
export function initialUiThemeMode(): ThemeMode {
  return themeMode(document.documentElement.dataset.themeMode);
}

export function applyUiTheme(
  mode: ThemeMode,
  systemDark = window.matchMedia('(prefers-color-scheme: dark)').matches,
): ResolvedTheme {
  const resolved = mode === 'auto' ? (systemDark ? 'dark' : 'light') : mode;
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themeMode = mode;
  document.documentElement.style.colorScheme = resolved;
  return resolved;
}

/** Read without DOM effects so a caller can reject a stale document owner. */
export async function readUiThemeMode(
  initialRead?: Promise<Record<string, unknown>>,
): Promise<ThemeMode> {
  let mode: ThemeMode = 'auto';
  try {
    const stored = await (initialRead ?? chrome.storage.sync.get(SETTINGS_KEY));
    mode = themeMode((stored[SETTINGS_KEY] as { themeMode?: unknown } | undefined)?.themeMode);
  } catch {
    // A denied/unavailable store still has a deterministic system-theme fallback.
  }
  return mode;
}

/** Commit a selected preference and remove the pre-script appearance curtain. */
export function revealUiTheme(mode: ThemeMode, systemDark?: boolean): void {
  applyUiTheme(mode, systemDark);
  // The HTML curtain is present before styles/scripts load. Reveal the surface
  // only after its explicit preference (or deterministic fallback) is applied.
  if (document.documentElement.hasAttribute('data-ui-theme-pending')) {
    document.documentElement.style.removeProperty('visibility');
    document.documentElement.style.removeProperty('background');
  }
  delete document.documentElement.dataset.uiThemePending;
  document.documentElement.dataset.uiThemeReady = 'true';
}

/** Bounded, DOM-free preference read; abort ends only this caller's wait. */
export async function readUiThemeModeWithDeadline(
  signal?: AbortSignal,
  initialRead?: Promise<Record<string, unknown>>,
): Promise<ThemeMode> {
  const fallback = initialUiThemeMode();
  if (signal?.aborted) return fallback;
  let timer: number | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      readUiThemeMode(initialRead),
      new Promise<ThemeMode>((resolve) => {
        timer = window.setTimeout(() => resolve(fallback), 1000);
        onAbort = () => resolve(fallback);
        signal?.addEventListener('abort', onAbort, { once: true });
        // Cover synchronous abort during registration as well.
        if (signal?.aborted) onAbort();
      }),
    ]);
  } finally {
    if (timer !== undefined) window.clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

/** Read only the saved appearance preference; do not migrate or write settings. */
export async function initializeUiTheme(): Promise<ThemeMode> {
  const mode = await readUiThemeModeWithDeadline();
  // The storage read has no DOM effects, so a late result cannot overwrite a
  // user preference after this one-time startup handoff. It is not cancelled.
  revealUiTheme(mode);
  return mode;
}
