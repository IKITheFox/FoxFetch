import type { MediaAsset } from '../../shared/types';
import { inlineImageDigest } from './inline-image-digest';
import { createThumbnailCache } from './thumbnail-cache';
import { createPreviewQueue } from '../media-products/preview-queue';

export interface InlineImageObservation {
  readonly token: string;
  readonly pageUrl: string;
}
interface InlineEntry {
  length: number;
  id: string;
  observation: InlineImageObservation;
  digest: Promise<string>;
  digestAbort: AbortController;
  preview?: { promise: Promise<string>; cancel: () => void };
}
interface InlinePool {
  pageUrl: string;
  generation: object;
  entries: Map<string, InlineEntry>;
  byIdentity: Map<string, string>;
}
const pools = new WeakMap<Document, InlinePool>();
// These limits apply to one content-script execution context, not the entire extension.
const thumbnails = createThumbnailCache();
const previewWork = createPreviewQueue(2, 1000);
const identity = (id: string, length: number) => JSON.stringify([id, length]);

// Opaque identity has no numeric overflow or reuse. Observers can compare it,
// but neither this marker nor id/length is proof of exact source-body equality.
const newGeneration = (): object => Object.freeze({});

function invalidate(value: InlinePool, token: string, expected?: InlineEntry): void {
  const entry = value.entries.get(token);
  if (!entry || (expected && entry !== expected)) return;
  value.entries.delete(token);
  const key = identity(entry.id, entry.length);
  if (value.byIdentity.get(key) === token) value.byIdentity.delete(key);
  value.generation = newGeneration();
  thumbnails.remove(token);
  entry.digestAbort.abort();
  entry.preview?.cancel();
}

async function digest(url: string, signal: AbortSignal): Promise<string> {
  return inlineImageDigest(url, { signal });
}

function pool(doc: Document) {
  let value = pools.get(doc);
  if (!value || value.pageUrl !== doc.URL) {
    if (value) for (const token of value.entries.keys()) invalidate(value, token);
    value = {
      pageUrl: doc.URL, generation: newGeneration(), entries: new Map(), byIdentity: new Map(),
    };
    pools.set(doc, value);
  }
  return value;
}

/** Read-only pool lifecycle marker. Unknown/stale documents never create a pool. */
export function getInlineImageGeneration(doc: Document): object | undefined {
  const value = pools.get(doc);
  return value?.pageUrl === doc.URL ? value.generation : undefined;
}

/**
 * Observe only an existing live id/length reference in the current document.
 * This is NOT exact raw URI identity: same-size changed data can have this token
 * until normal digest-before-download validation expires it. No body is copied,
 * digest started, token issued, pool replaced or stale entry reclaimed here.
 */
export function observeExistingInlineImage(
  asset: Pick<MediaAsset, 'id' | 'kind' | 'url'>,
  doc: Document,
): InlineImageObservation | undefined {
  if (asset.kind !== 'image' || !/^data:image\//i.test(asset.url)) return undefined;
  const value = pools.get(doc);
  if (!value || value.pageUrl !== doc.URL) return undefined;
  const token = value.byIdentity.get(identity(asset.id, asset.url.length));
  const entry = token === undefined ? undefined : value.entries.get(token);
  if (
    !entry || entry.id !== asset.id || entry.length !== asset.url.length ||
    entry.digestAbort.signal.aborted
  ) return undefined;
  return entry.observation;
}

/** Bodies stay in the originating content script, never in resource snapshots. */
export function referenceInlineImage(asset: MediaAsset, doc: Document): MediaAsset {
  if (asset.kind !== 'image' || !/^data:image\//i.test(asset.url))
    return stripPersistedImageBody(asset);
  const value = pool(doc);
  const key = identity(asset.id, asset.url.length);
  let token = value.byIdentity.get(key);
  if (!token) {
    if (value.entries.size >= 1000) invalidate(value, value.entries.keys().next().value!);
    token = [...crypto.getRandomValues(new Uint8Array(16))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    // Only the digest survives. The original body is rediscovered in the page on demand.
    const digestAbort = new AbortController();
    const issuedToken = token;
    const entry: InlineEntry = {
      id: asset.id,
      length: asset.url.length,
      observation: Object.freeze({ token, pageUrl: value.pageUrl }),
      digest: digest(asset.url, digestAbort.signal).catch(() => {
        // A failed initial identity must not remain attached to future scans.
        // There is no automatic retry loop; the next explicit scan issues a new token.
        invalidate(value, issuedToken, entry);
        return '';
      }),
      digestAbort,
    };
    value.entries.set(token, entry);
    value.byIdentity.set(key, token);
    value.generation = newGeneration();
  }
  const result = {
    ...asset,
    url: '',
    inlineImage: { token, pageUrl: doc.URL },
    downloadable: true,
  };
  delete result.poster;
  return result;
}

export async function readInlineImage(
  doc: Document,
  token: string,
  pageUrl: string,
  preview: boolean,
  scan: () => MediaAsset[],
): Promise<string> {
  const value = pool(doc);
  const entry = value.entries.get(token);
  if (pageUrl !== doc.URL || !entry) throw new Error('图片引用已失效，请重新扫描原页面。');
  const currentUrl = () =>
    scan().find(
      (asset) =>
        asset.id === entry.id && asset.kind === 'image' && asset.url.length === entry.length,
    )?.url;
  const assertCurrent = (url?: string) => {
    if (
      doc.URL !== pageUrl ||
      pools.get(doc) !== value ||
      value.entries.get(token) !== entry ||
      !url ||
      currentUrl() !== url
    ) {
      invalidate(value, token, entry);
      throw new Error('原图片已变化或不在页面中，请重新扫描。');
    }
  };
  const read = async () => {
    const url = currentUrl();
    if (
      !url ||
      !/^data:image\//i.test(url) ||
      (await digest(url, entry.digestAbort.signal)) !== (await entry.digest)
    ) {
      invalidate(value, token, entry);
      throw new Error('原图片已变化或不在页面中，请重新扫描。');
    }
    // A digest is asynchronous on HTTPS. Recheck both the document and the current source.
    assertCurrent(url);
    if (!preview) return url;
    const cached = thumbnails.get(token);
    if (cached !== undefined) return cached;
    const img = new Image();
    const signal = entry.digestAbort.signal;
    // This image belongs only to this preview. Detach obsolete source bytes as
    // soon as the token expires, but keep awaiting decode's real settlement so
    // cancellation cannot over-admit work into the shared preview queue.
    const detachSource = () => { img.src = ''; };
    signal.addEventListener('abort', detachSource, { once: true });
    let canvas: HTMLCanvasElement | undefined;
    try {
      signal.throwIfAborted();
      img.src = url;
      await img.decode();
      assertCurrent(url);
      const scale = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
      canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法生成缩略图，仍可下载原图。');
      context.drawImage(img, 0, 0, canvas.width, canvas.height);
      const thumbnail = canvas.toDataURL('image/webp', 0.8);
      if (thumbnail.length > 128 * 1024) throw new Error('缩略图过大，仍可下载原图。');
      thumbnails.set(token, thumbnail);
      return thumbnail;
    } finally {
      signal.removeEventListener('abort', detachSource);
      detachSource();
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  };
  // Original downloads do not wait behind preview work and are never placed in the LRU.
  if (!preview) return read();
  if (!entry.preview) {
    let failure: unknown;
    let cancel = () => {};
    const promise = new Promise<string>((resolve, reject) => {
      const unsubscribe = previewWork.subscribe(
        token,
        async () => {
          try {
            return await read();
          } catch (error) {
            failure = error;
            return undefined;
          }
        },
        (result) => {
          if (result === undefined) reject(failure ?? new Error('图片预览繁忙，请稍后重试。'));
          else resolve(result);
        },
      );
      cancel = () => {
        unsubscribe();
        reject(new Error('图片引用已失效，请重新扫描原页面。'));
      };
    });
    const flight = { promise, cancel };
    entry.preview = flight;
    const clear = () => {
      if (entry.preview === flight) delete entry.preview;
    };
    void promise.then(clear, clear);
  }
  return entry.preview.promise;
}

/** Legacy bodies cannot be rebound without the originating document. Fail closed until rescan. */
export function stripPersistedImageBody(asset: MediaAsset): MediaAsset {
  let next = asset;
  if (asset.kind === 'image' && /^data:image\//i.test(asset.url)) {
    next = {
      ...asset,
      url: '',
      inlineImage: { token: '', pageUrl: asset.pageUrl },
      downloadable: false,
    };
  }
  if (next.poster && /^data:/i.test(next.poster)) {
    next = { ...next };
    delete next.poster;
  }
  return next;
}
