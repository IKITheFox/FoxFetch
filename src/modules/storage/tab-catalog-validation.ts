import * as z from 'zod/mini';
import { MAX_ASSETS_PER_TAB } from '../../shared/constants';
import type { MediaAsset, TabMediaState } from '../../shared/types';

const text = z.string();
const number = z.number();
const integer = z.int();
const boolean = z.boolean();
const optional = z.optional;
const range = z.enum(['SDR', 'HDR', 'Dolby Vision', 'unknown']);
const support = z.enum(['supported', 'unsupported', 'unknown']);
const boundedArray = <T extends z.ZodMiniType>(item: T) =>
  z.array(item).check(z.maxLength(MAX_ASSETS_PER_TAB));
const representation = z.looseObject({
  provider: z.literal('bilibili'),
  key: text,
  delivery: z.enum(['dash', 'durl']),
  bvid: optional(text),
  cid: optional(text),
  id: optional(number),
  qn: optional(number),
  quality: optional(number),
  codecid: optional(number),
  codecs: optional(text),
  codecProfile: optional(text),
  dolbyVisionProfile: optional(number),
  frameRate: optional(text),
  bandwidth: optional(number),
  description: optional(text),
  newDescription: optional(text),
  displayDescription: optional(text),
  superscript: optional(text),
  dynamicRange: optional(range),
  dynamicRangeEvidence: optional(
    boundedArray(
      z.looseObject({
        source: z.enum([
          'explicit-field',
          'quality-number',
          'codec',
          'initialization-segment',
          'official-description',
          'default-sdr',
          'conflict',
        ]),
        range,
        detail: optional(text),
      }),
    ),
  ),
  capabilities: optional(
    z.looseObject({
      advertised: boolean,
      delivered: boolean,
      decodable: support,
      remuxable: support,
    }),
  ),
  audioType: optional(z.enum(['AAC', 'Dolby', 'FLAC', 'unknown'])),
  sourceIndex: optional(integer),
});
const asset = z.looseObject({
  id: text,
  url: text,
  pageUrl: text,
  pageTitle: text,
  frameId: integer,
  kind: z.enum(['image', 'video', 'audio', 'playlist']),
  detectedBy: boundedArray(z.enum(['dom', 'performance', 'network', 'link', 'manifest'])),
  downloadable: boolean,
  discoveredAt: number,
  lastObservedAt: optional(number),
  mime: optional(text),
  extension: optional(text),
  filename: optional(text),
  width: optional(number),
  height: optional(number),
  duration: optional(number),
  size: optional(number),
  poster: optional(text),
  presentationRole: optional(z.literal('unresolved-video')),
  inlineImage: optional(z.looseObject({ token: text, pageUrl: text, tabId: optional(integer) })),
  requestHeaders: optional(
    z.looseObject({
      referer: optional(text),
      origin: optional(text),
      authorization: optional(text),
      accept: optional(text),
    }),
  ),
  representation: optional(representation),
});
const media = z.looseObject({
  elementId: text,
  documentKey: optional(text),
  lifecycleGeneration: integer,
  frameId: integer,
  kind: z.enum(['video', 'audio']),
  title: text,
  sourceUrl: optional(text),
  poster: optional(text),
  duration: optional(number),
  currentTime: number,
  playbackRate: number,
  volume: number,
  paused: boolean,
  muted: optional(boolean),
  ended: optional(boolean),
  width: optional(number),
  height: optional(number),
  visibleArea: number,
  lastActiveAt: number,
});
const activeMedia = z.looseObject({
  routeKey: text,
  mediaEpoch: integer,
  elementId: text,
  lifecycleGeneration: integer,
  frameId: integer,
  kind: z.enum(['video', 'audio']),
  title: text,
  sourceUrl: optional(text),
  duration: optional(number),
  width: optional(number),
  height: optional(number),
});
const artwork = z.looseObject({
  url: text,
  source: z.literal('page-metadata'),
  pageIdentity: text,
  mediaEpoch: integer,
  elementId: text,
  lifecycleGeneration: integer,
  frameId: integer,
  titleKey: text,
  providerIdentity: optional(text),
});
const sourceCapture = z.looseObject({
  id: text,
  tabId: integer,
  blobAssetId: text,
  status: z.enum([
    'permission_required',
    'reload_required',
    'recovery_required',
    'waiting_for_playback',
    'capturing',
    'analyzing',
    'resolved',
    'failed',
    'cancelled',
  ]),
  startedAt: number,
  updatedAt: number,
  observationCount: integer,
  candidateCount: integer,
  directAssetId: optional(text),
  videoAssetId: optional(text),
  audioAssetId: optional(text),
  message: optional(text),
  error: optional(text),
});
const youtube = z.looseObject({
  version: z.literal(1),
  pageType: z.enum(['watch', 'shorts', 'live', 'embed', 'other']),
  videoId: optional(text),
  title: optional(text),
  thumbnail: optional(text),
  duration: optional(number),
  status: z.enum([
    'waiting',
    'identified',
    'advertisement',
    'unplayable',
    'unsupported-page',
    'disabled',
  ]),
  transports: boundedArray(z.enum(['direct', 'signed', 'sabr', 'dash', 'hls', 'drm'])),
  completeDownloadVerified: z.literal(false),
  candidates: boundedArray(
    z.looseObject({
      id: text,
      kind: z.enum(['video', 'audio']),
      composition: z.enum(['muxed', 'separate']),
      mime: text,
      width: optional(number),
      height: optional(number),
      fps: optional(number),
      duration: optional(number),
      size: optional(number),
      language: optional(text),
      audioTrackId: optional(text),
      audioTrackName: optional(text),
      sourceVersion: optional(text),
      sourceTags: optional(text),
      defaultAudio: optional(boolean),
      dynamicRange: z.enum(['HDR-declared', 'unknown']),
      source: z.enum(['direct-candidate', 'signed', 'drm', 'unavailable']),
    }),
  ),
});
const metadata = z.looseObject({
  tabId: integer,
  pageUrl: text,
  pageTitle: text,
  scannedAt: number,
  status: z.enum(['idle', 'scanning', 'ready', 'error']),
  mediaElements: boundedArray(media),
  mediaEpoch: optional(integer),
  activeMedia: optional(activeMedia),
  providerIdentity: optional(text),
  artwork: optional(artwork),
  sourceCapture: optional(sourceCapture),
  youtube: optional(youtube),
  error: optional(text),
});
const assets = boundedArray(asset);

/** Native storage data only. Bound traversal work, refuse accessors/cycles and
 * exotic values before schema parsing. Enumeration/string storage allocation
 * already exists and is not a physical heap budget. Unknown data fields stay
 * intact in the caller's value; parsed copies are never used as projections.
 */
function dataTree(value: unknown): boolean {
  const stack: Array<{ value: unknown; depth: number } | { exit: object }> = [
    { value, depth: 0 },
  ];
  // Shared acyclic metadata is valid producer data. Only an ancestor on the
  // current DFS path forms a cycle; every alias still spends traversal budget.
  const active = new WeakSet<object>();
  let pendingNodes = 1;
  let visited = 0;
  while (stack.length) {
    const item = stack.pop()!;
    if ('exit' in item) {
      active.delete(item.exit);
      continue;
    }
    pendingNodes--;
    if (++visited > 50_000 || item.depth > 16) return false;
    const current = item.value;
    if (current == null || typeof current === 'string' || typeof current === 'boolean') continue;
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return false;
      continue;
    }
    if (typeof current !== 'object' || active.has(current)) return false;
    active.add(current);
    const prototype = Object.getPrototypeOf(current);
    const isArray = Array.isArray(current);
    if (!isArray && prototype !== Object.prototype && prototype !== null)
      return false;
    // Schema parsers iterate logical length. Holes cannot be charged by
    // counting own keys alone, even when named metadata fills the gap.
    const remaining = 50_000 - visited - pendingNodes;
    const length = isArray ? Object.getOwnPropertyDescriptor(current, 'length')?.value : 0;
    if (isArray && (!Number.isSafeInteger(length) || length < 0 || length + 1 > remaining))
      return false;
    const keys = Reflect.ownKeys(current);
    if (keys.length > remaining || (isArray && keys.length <= length)) return false;
    let indices = 0;
    stack.push({ exit: current });
    for (const key of keys) {
      if (typeof key !== 'string') return false;
      if (isArray && key === String(indices)) indices++;
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !('value' in descriptor)) return false;
      stack.push({ value: descriptor.value, depth: item.depth + 1 });
      pendingNodes++;
    }
    if (isArray && indices !== length) return false;
  }
  return true;
}
export function validTabCatalogMetadata(value: unknown): value is Omit<TabMediaState, 'assets'> {
  return dataTree(value) && metadata.safeParse(value).success;
}
export function validTabCatalogAssets(value: unknown): value is MediaAsset[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_ASSETS_PER_TAB &&
    dataTree(value) &&
    assets.safeParse(value).success
  );
}

/** Validate a private full-state producer snapshot with one shared tree budget.
 * Keep the same domain schemas, but do not walk assets again as unknown metadata.
 * Native persisted head/catalog boundaries still use their separate validators.
 */
export function validTabCatalogState(value: unknown): value is TabMediaState {
  if (!dataTree(value) || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { assets: resourceList, ...state } = value as Record<string, unknown>;
  return metadata.safeParse(state).success && assets.safeParse(resourceList).success;
}
