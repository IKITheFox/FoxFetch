import type { MediaAsset } from '../../shared/types';
import {
  isAllowedBilibiliMediaUrl,
  normalizeBilibiliBvid,
  normalizeBilibiliNumericId,
} from '../detector/bilibili-media';

/** Not an authorization token. Persistence must bind this evidence to the exact
 * source URLs, task owner and document generation before it can authorize I/O. */
export interface BilibiliSourceIdentity {
  version: 2;
  basis: 'provider' | 'path';
  kind: 'video' | 'audio';
  streamIdentity: string;
  representationIdentity: string;
}

const MAX_URL_LENGTH = 32_768;
export const BILIBILI_PATH_STREAM_PREFIX = 'bilibili:v2:path:';
export const MAX_BILIBILI_PATH_STREAM_LENGTH = MAX_URL_LENGTH + BILIBILI_PATH_STREAM_PREFIX.length;

function trustedMediaUrl(raw: string): URL | undefined {
  if (!raw || raw.length > MAX_URL_LENGTH) return undefined;
  try {
    const url = new URL(raw);
    if (
      url.href.length > MAX_URL_LENGTH ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port
    )
      return undefined;
    const host = url.hostname;
    const firstParty = ['bilivideo.com', 'bilivideo.cn'].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    );
    // Keep the existing narrow UGC allowlist for third-party mirrors. A
    // first-party DASH path need not start with /upgcxcode/ to be identifiable.
    if (!firstParty && !isAllowedBilibiliMediaUrl(raw)) return undefined;
    if (!/\.(?:m4s|mp4|m4a|flv)$/iu.test(url.pathname)) return undefined;
    return url;
  } catch {
    return undefined;
  }
}

function resourceFamily(url: URL): string | undefined {
  // Never decode escaped path separators or fold case. They are not evidence
  // that two different paths name the same resource on a CDN.
  if (/%(?:2f|5c)/iu.test(url.pathname) || /%(?![0-9a-f]{2})/iu.test(url.pathname))
    return undefined;
  return /^(.*)-[0-9]+\.m4s$/u.exec(url.pathname)?.[1] || undefined;
}

export function bilibiliMediaResourceFamily(raw: string): string | undefined {
  const url = trustedMediaUrl(raw);
  return url ? resourceFamily(url) : undefined;
}

/** One synchronous read for grouping and pairing. Signing parameters and CDN
 * host rotation are omitted only AFTER source trust has been established; the
 * caller retains the original URL without modification for preview/download. */
export function readBilibiliSourceIdentity(
  asset: Pick<MediaAsset, 'kind' | 'url' | 'representation'>,
): BilibiliSourceIdentity | undefined {
  if (asset.kind !== 'video' && asset.kind !== 'audio') return undefined;
  const url = trustedMediaUrl(asset.url);
  if (!url) return undefined;
  const representation = asset.representation;
  if (representation) {
    if (representation.provider !== 'bilibili') return undefined;
    const hasBvid = representation.bvid !== undefined;
    const hasCid = representation.cid !== undefined;
    if (hasBvid || hasCid) {
      // Partial or malformed provider evidence is not permission to downgrade
      // to a weaker filename/path inference.
      const bvid = normalizeBilibiliBvid(representation.bvid);
      const cid = normalizeBilibiliNumericId(representation.cid);
      if (
        !bvid ||
        bvid.length > 128 ||
        !cid ||
        cid.length > 64 ||
        typeof representation.key !== 'string' ||
        !representation.key.trim() ||
        representation.key.length > 256 ||
        // Source identity strings must not carry record/control delimiters.
        // eslint-disable-next-line no-control-regex
        /[\u0000-\u001f\u007f]/u.test(representation.key) ||
        (representation.delivery !== 'dash' && representation.delivery !== 'durl')
      )
        return undefined;
      return {
        version: 2,
        basis: 'provider',
        kind: asset.kind,
        // Keep the provider's canonical BVID/CID spelling for the page-assisted
        // fallback. The representation evidence itself is explicitly versioned.
        streamIdentity: `bilibili:${bvid}:${cid}`,
        representationIdentity: JSON.stringify([
          'bilibili',
          2,
          'provider',
          asset.kind,
          bvid,
          cid,
          representation.delivery,
          representation.key,
        ]),
      };
    }
  }
  const family = resourceFamily(url);
  if (!family) return undefined;
  return {
    version: 2,
    basis: 'path',
    kind: asset.kind,
    streamIdentity: `${BILIBILI_PATH_STREAM_PREFIX}${family}`,
    representationIdentity: JSON.stringify(['bilibili', 2, 'path', asset.kind, url.pathname]),
  };
}
