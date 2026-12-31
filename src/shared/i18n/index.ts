import { SETTINGS_KEY } from '../constants';
import { isOwnOptionsPage } from '../own-options-page';
import { messages, type MessageKey } from './catalog';

export type UiLanguage = 'zh-CN' | 'en';
interface LanguageRealm {
  saved: UiLanguage;
  preview: UiLanguage | undefined;
  listeners: Set<() => void>;
  storageStarted: boolean;
}
// executeScript may evaluate this bundle repeatedly in one isolated world.
// Keep the state AND subscription together so existing UI consumers continue
// receiving updates without retaining another bundle through a new listener.
// Separate documents/worlds have separate globalThis objects and previews.
const realmKey = Symbol.for('foxfetch.i18n.realm.v1');
const scope = globalThis as typeof globalThis & { [realmKey]?: LanguageRealm };
const realm = (scope[realmKey] ??= {
  saved: 'zh-CN',
  preview: undefined,
  listeners: new Set<() => void>(),
  storageStarted: false,
});
export const normalizeLanguage = (value: unknown): UiLanguage => (value === 'en' ? 'en' : 'zh-CN');
export const getLanguage = (): UiLanguage => realm.preview ?? realm.saved;
export const getSavedLanguage = (): UiLanguage => realm.saved;
function notify() {
  if (
    typeof document !== 'undefined' &&
    typeof location !== 'undefined' &&
    location.protocol === 'chrome-extension:'
  ) {
    document.documentElement.lang = getLanguage();
    const title = (
      {
        '/settings-float.html': 'surface.settings',
        '/options.html': 'surface.settings',
        '/sidepanel.html': 'surface.resources',
        '/offscreen.html': 'surface.background',
      } as const
    )[location.pathname as '/options.html'];
    if (title) document.title = t(title);
  }
  // A live Set iterator revisits a subscriber that removes and re-adds itself.
  // Bound each dispatch to its initial subscribers; a newly mounted consumer
  // reads the current snapshot when it subscribes. Respect pending disposal.
  let warned = false;
  for (const listener of [...realm.listeners]) {
    if (!realm.listeners.has(listener)) continue;
    try {
      listener();
    } catch {
      // One broken view must not prevent the remaining views from updating.
      // Keep it subscribed so it can recover; do not log arbitrary view data.
      if (!warned) {
        warned = true;
        console.warn('FoxFetch language subscriber failed to update.');
      }
    }
  }
}
export function setLanguage(value: unknown) {
  const next = normalizeLanguage(value);
  if (next !== realm.saved) {
    realm.saved = next;
    notify();
  }
}
/** Settings previews are confined to their document and never persisted here. */
export function previewLanguage(value?: UiLanguage) {
  if (realm.preview !== value) {
    realm.preview = value;
    notify();
  }
}
export function subscribeLanguage(listener: () => void) {
  realm.listeners.add(listener);
  return () => {
    realm.listeners.delete(listener);
  };
}
type Params = Readonly<Record<string, unknown>>;
export function t(key: MessageKey, params?: Params, language = getLanguage()): string {
  const text = messages[key][language === 'en' ? 1 : 0];
  if (params === undefined || !text.includes('{')) return text;
  return text.replace(/\{([A-Za-z]\w*)\}/g, (token, name: string) =>
    Object.hasOwn(params, name) ? String(params[name] ?? '') : token,
  );
}

type PresentationRead = (key: string) => Promise<Record<string, unknown>>;
let optionsAppearanceRead:
  | { area: typeof chrome.storage.sync; read: PresentationRead; result: ReturnType<PresentationRead> }
  | undefined;

/** Hand the initial language read to the options theme bootstrap once. */
export function takeOptionsAppearanceRead() {
  const pending = optionsAppearanceRead;
  optionsAppearanceRead = undefined;
  if (!pending || !isOwnOptionsPage()) return undefined;
  const area = chrome.storage?.sync;
  if (area === pending.area && area.get === pending.read) return pending.result;
}

// Read-only synchronization: writes use the existing settings gateway and its conflict rules.
if (!realm.storageStarted && typeof chrome !== 'undefined' && chrome.storage?.sync) {
  const area = chrome.storage.sync;
  const read: PresentationRead = area.get;
  let changed = false;
  chrome.storage.onChanged?.addListener((changes, namespace) => {
    if (namespace === 'sync' && changes[SETTINGS_KEY]) {
      changed = true;
      optionsAppearanceRead = undefined;
      setLanguage(
        (changes[SETTINGS_KEY].newValue as { uiLanguage?: unknown } | undefined)?.uiLanguage,
      );
    }
  });
  realm.storageStarted = true;
  const result = read.call(area, SETTINGS_KEY);
  if (!changed && isOwnOptionsPage()) {
    const pending = { area, read, result };
    optionsAppearanceRead = pending;
    queueMicrotask(() => {
      if (optionsAppearanceRead === pending) optionsAppearanceRead = undefined;
    });
  }
  void result
    .then((value) => {
      if (!changed)
        setLanguage((value[SETTINGS_KEY] as { uiLanguage?: unknown } | undefined)?.uiLanguage);
    })
    .catch(() => undefined);
}

export { type MessageKey };
