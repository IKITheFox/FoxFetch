import { messages, type MessageKey } from './catalog';
import { getLanguage, t } from './index';

interface CompatibilityIndex {
  exact: Map<string, MessageKey>;
  templates: Array<{ key: MessageKey; literals: string[]; names: string[] }>;
}
let compatibilityIndex: CompatibilityIndex | undefined;
function getCompatibilityIndex(): CompatibilityIndex {
  if (compatibilityIndex) return compatibilityIndex;
  const exact = new Map<string, MessageKey>();
  const templates: CompatibilityIndex['templates'] = [];
  for (const [key, pair] of Object.entries(messages)) {
    if (!/[一-龥]/.test(pair[0])) continue;
    const names: string[] = [];
    let position = 0;
    const literals: string[] = [];
    for (const match of pair[0].matchAll(/\{([A-Za-z]\w*)\}/g)) {
      literals.push(pair[0].slice(position, match.index));
      names.push(match[1]!);
      position = match.index + match[0].length;
    }
    if (!names.length) exact.set(pair[0], key as MessageKey);
    else if (pair[0].replace(/\{[^}]*\}/g, '').length >= 4) {
      literals.push(pair[0].slice(position));
      templates.push({ key: key as MessageKey, literals, names });
    }
  }
  // Chinese notices need no reverse lookup. Publish only the complete index;
  // subsequent language switches reuse it without retaining translated values.
  return (compatibilityIndex = { exact, templates });
}

/** Compatibility boundary for extension-generated notices only. Never pass titles or paths. */
export function messageText(value: string): string {
  if (getLanguage() !== 'en') return value;
  const { exact, templates } = getCompatibilityIndex();
  const key = exact.get(value.trim());
  if (key) return t(key);
  // Each placeholder accepts any text, including an empty string. Matching the
  // earliest internal delimiter leaves the most room for the remaining ones.
  // Anchor the suffix separately so repeated delimiters never cause backtracking.
  nextTemplate: for (const { key, literals, names } of templates) {
    const prefix = literals[0]!;
    const suffix = literals[names.length]!;
    const end = value.length - suffix.length;
    if (end < prefix.length || !value.startsWith(prefix) || !value.endsWith(suffix)) continue;
    const params: Record<string, string> = Object.create(null);
    let start = prefix.length;
    for (let i = 0; i < names.length; i++) {
      const delimiter = literals[i + 1]!;
      const last = i + 1 === names.length;
      const stop = last ? end : value.indexOf(delimiter, start);
      if (stop < start || (!last && stop + delimiter.length > end)) continue nextTemplate;
      params[names[i]!] = value.slice(start, stop);
      start = stop + delimiter.length;
    }
    return t(key, params);
  }
  return value;
}

/** Browser-protected FoxFetch pages can be the active tab in a detached resource center. */
export function ownedPageTitle(value: string, url?: string): string {
  return typeof chrome !== 'undefined' &&
    typeof chrome.runtime?.getURL === 'function' &&
    url?.startsWith(chrome.runtime.getURL('/'))
    ? messageText(value)
    : value;
}
