import {
  BILIBILI_MANIFEST_HOOK_STATUS_EVENT,
  BILIBILI_MANIFEST_HOOK_VERSION,
  BILIBILI_MANIFEST_READY_EVENT,
  BILIBILI_ROUTE_CHANGED_EVENT,
  type BilibiliManifestHookStatusDetail,
} from '../detector/bilibili-manifest-capture-main';

export {
  BILIBILI_MANIFEST_HOOK_STATUS_EVENT,
  BILIBILI_MANIFEST_HOOK_VERSION,
  BILIBILI_MANIFEST_READY_EVENT,
  BILIBILI_ROUTE_CHANGED_EVENT,
};
export type { BilibiliManifestHookStatusDetail };

/** URL-free request for the MAIN-world capture hook to verify its installation. */
export const BILIBILI_MANIFEST_HOOK_CHECK_EVENT = 'foxfetch:bilibili-manifest-hook-check';

export interface FoxFetchManifestReadyIdentity {
  bvid: string;
  cid: string;
  revision: number;
}

export interface FoxFetchBilibiliRouteIdentity {
  bvid: string;
  cid?: string;
}

// DOM details may come from a different realm. Read each data descriptor
// once, without invoking page accessors or inheriting missing fields.
function eventFields(detail: unknown, required: readonly string[], optional?: string) {
  if (!detail || typeof detail !== 'object') return;
  const keys = Reflect.ownKeys(detail);
  if (keys.length !== required.length &&
      !(optional && keys.length === required.length + 1 && keys.includes(optional))) return;
  const fields: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    if (typeof key !== 'string' || (key !== optional && !required.includes(key))) return;
    const field = Object.getOwnPropertyDescriptor(detail, key);
    if (!field?.enumerable || !Object.hasOwn(field, 'value')) return;
    fields[key] = field.value;
  }
  return fields;
}

function currentBilibiliRoute(pageUrl: string): FoxFetchBilibiliRouteIdentity | undefined {
  try {
    const url = new URL(pageUrl);
    if (url.hostname !== 'bilibili.com' && !url.hostname.endsWith('.bilibili.com'))
      return undefined;
    const bvid = /\/video\/(BV[0-9A-Za-z]{6,32})(?:\/|$)/u.exec(url.pathname)?.[1]?.toUpperCase();
    if (!bvid) return undefined;
    const ids = url.searchParams.getAll('cid');
    if (ids.length > 1 || (ids.length && !/^\d{1,20}$/u.test(ids[0]!))) return;
    const cid = ids[0]?.replace(/^0+(?=\d)/u, '');
    return { bvid, ...(cid ? { cid } : {}) };
  } catch {
    return undefined;
  }
}

/**
 * Validate the deliberately URL-free MAIN-to-isolated notification. A CID is
 * compared whenever the current route exposes one; Bilibili's normal watch URL
 * only exposes the BVID, so the current BVID remains the required boundary.
 */
export function manifestReadyIdentityForCurrentRoute(
  pageUrl: string,
  detail: unknown,
): FoxFetchManifestReadyIdentity | undefined {
  try {
    const candidate = eventFields(detail, ['bvid', 'cid', 'revision']);
    if (!candidate) return undefined;
    if (
      typeof candidate.bvid !== 'string' ||
      !/^BV[0-9A-Za-z]{6,32}$/u.test(candidate.bvid) ||
      typeof candidate.cid !== 'string' ||
      !/^\d{1,20}$/u.test(candidate.cid) ||
      typeof candidate.revision !== 'number' ||
      !Number.isSafeInteger(candidate.revision) ||
      candidate.revision <= 0
    ) {
      return undefined;
    }
    const bvid = candidate.bvid.toUpperCase();
    const cid = candidate.cid.replace(/^0+(?=\d)/u, '');
    if (cid === '0') return undefined;
    const current = currentBilibiliRoute(pageUrl);
    if (!current || current.bvid !== bvid) return undefined;
    if (current.cid && current.cid !== cid) return undefined;
    return { bvid, cid, revision: candidate.revision };
  } catch {
    // Page-dispatched events are untrusted and may carry hostile accessors/proxies.
    return undefined;
  }
}

/** Validate the URL-free status response emitted for every hook check. */
export function bilibiliManifestHookStatus(
  detail: unknown,
): BilibiliManifestHookStatusDetail | undefined {
  try {
    const candidate = eventFields(detail, [
      'version',
      'checkRevision',
      'captureRevision',
      'fetch',
      'xhr',
      'routeBridgeBound',
    ]);
    if (!candidate) return undefined;
    if (
      candidate.version !== BILIBILI_MANIFEST_HOOK_VERSION ||
      typeof candidate.checkRevision !== 'number' ||
      !Number.isSafeInteger(candidate.checkRevision) ||
      candidate.checkRevision <= 0 ||
      typeof candidate.captureRevision !== 'number' ||
      !Number.isSafeInteger(candidate.captureRevision) ||
      candidate.captureRevision < 0 ||
      typeof candidate.fetch !== 'boolean' ||
      typeof candidate.xhr !== 'boolean' ||
      typeof candidate.routeBridgeBound !== 'boolean'
    ) {
      return undefined;
    }
    return {
      version: BILIBILI_MANIFEST_HOOK_VERSION,
      checkRevision: candidate.checkRevision,
      captureRevision: candidate.captureRevision,
      fetch: candidate.fetch,
      xhr: candidate.xhr,
      routeBridgeBound: candidate.routeBridgeBound,
    };
  } catch {
    return undefined;
  }
}

/** Validate an identity-only History/popstate notification for the current route. */
export function bilibiliRouteChangedIdentityForCurrentRoute(
  pageUrl: string,
  detail: unknown,
): FoxFetchBilibiliRouteIdentity | undefined {
  try {
    const candidate = eventFields(detail, ['bvid'], 'cid');
    if (!candidate) return undefined;
    if (typeof candidate.bvid !== 'string' || !/^BV[0-9A-Za-z]{6,32}$/iu.test(candidate.bvid)) {
      return undefined;
    }
    if (
      Object.hasOwn(candidate, 'cid') &&
      (typeof candidate.cid !== 'string' || !/^\d{1,20}$/u.test(candidate.cid))
    ) {
      return undefined;
    }
    const current = currentBilibiliRoute(pageUrl);
    const bvid = candidate.bvid.toUpperCase();
    const cid = typeof candidate.cid === 'string' ? candidate.cid.replace(/^0+(?=\d)/u, '') : undefined;
    if (!current || current.bvid !== bvid || cid === '0') return undefined;
    if (current.cid && current.cid !== cid) return undefined;
    return { bvid, ...(cid ? { cid } : {}) };
  } catch {
    return undefined;
  }
}
