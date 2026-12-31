/** Minimal metadata from an inline JSON assignment, never the full page state. */
export interface BilibiliInitialIdentity {
  readonly bvid: string;
  readonly pages: readonly { readonly page: number; readonly cid: string }[];
}

export const BILIBILI_INITIAL_SCRIPT_LIMIT = 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_PAGES = 128;

/** No eval, Function, getter invocation, recursive traversal, or page mutation. */
export function parseBilibiliInitialIdentity(text: string): BilibiliInitialIdentity | undefined {
  if (typeof text !== 'string' || text.length > BILIBILI_INITIAL_SCRIPT_LIMIT) return;
  const match = /^\s*(?:window\.)?__INITIAL_STATE__\s*=\s*\{/u.exec(text);
  if (!match) return;
  const start = match[0].length - 1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let end = -1;
  for (let index = start; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > MAX_DEPTH) return;
    } else if (char === '}' || char === ']') {
      if (--depth === 0) {
        end = index + 1;
        break;
      }
    }
  }
  // Reject expressions such as {...} || arbitraryCode(). Trailing statements
  // after a real semicolon are not evaluated or inspected.
  if (end < 0 || !/^\s*(?:;|$)/u.test(text.slice(end))) return;
  let root: unknown;
  try {
    root = JSON.parse(text.slice(start, end));
  } catch {
    return;
  }
  const data = (record: unknown, key: string): unknown => {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) return;
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  };
  const bvid = (value: unknown) =>
    typeof value === 'string' && /^BV[0-9A-Za-z]{10}$/u.test(value)
      ? value.toUpperCase()
      : undefined;
  const cid = (value: unknown): string | undefined => {
    if (typeof value === 'number')
      return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
    return typeof value === 'string' && /^[1-9][0-9]{0,19}$/u.test(value) ? value : undefined;
  };
  const video = data(root, 'videoData') ?? data(root, 'videoInfo');
  const rawRootBvid = data(root, 'bvid'),
    rawVideoBvid = data(video, 'bvid');
  const rootBvid = bvid(rawRootBvid),
    videoBvid = bvid(rawVideoBvid);
  if ((rawRootBvid !== undefined && !rootBvid) || (rawVideoBvid !== undefined && !videoBvid))
    return;
  if (rootBvid && videoBvid && rootBvid !== videoBvid) return;
  const identity = rootBvid ?? videoBvid;
  if (!identity) return;
  const rawPages = data(video, 'pages');
  const pages: Array<{ readonly page: number; readonly cid: string }> = [];
  if (rawPages !== undefined) {
    if (!Array.isArray(rawPages) || rawPages.length > MAX_PAGES) return;
    const seen = new Set<number>();
    for (const item of rawPages) {
      const page = data(item, 'page'),
        itemCid = cid(data(item, 'cid'));
      if (
        typeof page !== 'number' ||
        !Number.isSafeInteger(page) ||
        page < 1 ||
        seen.has(page) ||
        !itemCid
      )
        return;
      seen.add(page);
      pages.push(Object.freeze({ page, cid: itemCid }));
    }
  }
  if (!pages.length) {
    const rawRootCid = data(root, 'cid'),
      rawVideoCid = data(video, 'cid');
    const rootCid = cid(rawRootCid),
      videoCid = cid(rawVideoCid);
    if ((rawRootCid !== undefined && !rootCid) || (rawVideoCid !== undefined && !videoCid)) return;
    if (rootCid && videoCid && rootCid !== videoCid) return;
    const singleCid = rootCid ?? videoCid;
    if (!singleCid) return;
    pages.push(Object.freeze({ page: 1, cid: singleCid }));
  }
  return Object.freeze({ bvid: identity, pages: Object.freeze(pages) });
}
