import { MAX_ASSETS_PER_TAB } from '../../shared/constants';
import { observedRootsMatch } from '../../shared/observed-roots';
import {
  isExtensionUiHost,
  isExtensionUiNode,
  isExtensionUiMutation,
} from '../../shared/extension-ui-ownership';
import type { MediaAsset, MediaKind } from '../../shared/types';
import {
  classifyMedia,
  extensionFromMime,
  extensionFromUrl,
  filenameFromUrl,
  mergeMediaAssets,
  stableId,
} from '../../shared/utils';
import { collectInlineSiteMedia, peekInlineSiteMediaCache, siteMediaRouteKey } from './site-media';
import {
  createConsumerObservationBuilder,
  matchesConsumerObservation,
  type ConsumerObservation,
  type ConsumerObservationInput,
} from './consumer-observation';
import {
  DomDiscoveryIndex,
  type DiscoveryCategory,
  type MediaCandidate,
} from './dom-discovery-index';

type QueryRoot = Document | ShadowRoot;
type WakeScanSource = 'hidden-visibility' | 'persisted-resume' | 'history-route-tail';

export interface ScanDocumentOptions {
  /** Agent-internal on-demand read only; never publish these bodies as a snapshot. */
  inlineImageBodies?: boolean;
  frameId?: number;
  now?: () => number;
  performanceEntries?: readonly PerformanceEntry[];
  performanceSince?: number;
}

export interface MediaDetectorOptions extends ScanDocumentOptions {
  debounceMs?: number;
  /** Retain bounded inputs consumed by hidden-document scans for History checks. */
  recordHistoryScanInputs?: boolean;
  /** Explicit document-owned activity proof; unknown/failure keeps normal cadence. */
  isBackgroundIdle?: () => boolean;
  /** How long Resource Timing discoveries survive without being seen again. */
  performanceTtlMs?: number;
  /** URL polling is a fallback for page-world History API calls hidden by an isolated world. */
  navigationPollMs?: number;
  /** A document owner may run full integrity at the existing persisted-resume scan deadline. */
  runPersistedResume?: () => boolean;
  /** Allow the document owner to consume a nearby integrity tick at this scan deadline. */
  runHistoryTailIntegrity?: () => boolean;
  onChange?: (assets: MediaAsset[]) => void;
  onDiff?: (diff: MediaAssetDiff) => void;
}

export interface MediaAssetDiff {
  assets: MediaAsset[];
  added: MediaAsset[];
  updated: MediaAsset[];
  removed: MediaAsset[];
  routeChanged: boolean;
}

function nextPerformanceBoundary(value: number): number {
  return value + Number.EPSILON * Math.max(1, Math.abs(value));
}

const MEDIA_ATTRIBUTES: readonly string[] = [
  'src',
  'srcset',
  'poster',
  'href',
  'style',
  'type',
  'content',
  'property',
  'name',
  'as',
  'rel',
  'media',
  'sizes',
  'width',
  'height',
];
const DOCUMENT_EXTENSIONS = new Set(['html', 'htm', 'xhtml']);
const DEFAULT_DEBOUNCE_MS = 200;
const BACKGROUND_IDLE_SCAN_MS = 2_000;
const DEFAULT_PERFORMANCE_TTL_MS = 5 * 60 * 1_000;
const DEFAULT_NAVIGATION_POLL_MS = 500;
const RELEVANT_DESCENDANT_SELECTOR = [
  'video',
  'audio',
  'source',
  'img',
  'picture',
  'script:not([src])',
  'style',
  'link[href]',
  'a[href]',
  'meta[content]',
  'base',
  '[style]',
].join(',');
const SITE_NAVIGATION_EVENTS = [
  // YouTube Polymer navigation lifecycle.
  'yt-navigate-finish',
  'yt-page-data-updated',
  // Events used by current and older Bilibili player shells. URL polling remains
  // the authoritative fallback because these event names are not a public API.
  'bili-page-change',
  'bili-video-switched',
  'bilibili-player-ready',
] as const;

const BLOB_FALLBACK_NAMES: Readonly<Record<MediaKind, string>> = {
  image: '待解析图片',
  video: '待解析视频',
  audio: '待解析音频',
  playlist: '待解析媒体流',
};

function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function optionalPositive(value: number): number | undefined {
  return isFinitePositive(value) ? value : undefined;
}

function dataMime(url: string): string | undefined {
  if (!url.startsWith('data:')) return undefined;
  const match = /^data:([^;,]+)/i.exec(url);
  return match?.[1]?.toLowerCase();
}

export function resolveMediaUrl(rawUrl: string, baseUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return undefined;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (!['http:', 'https:', 'file:', 'blob:', 'data:'].includes(resolved.protocol)) {
      return undefined;
    }
    return resolved.href;
  } catch {
    return undefined;
  }
}

/** Extract every URL from a CSS image value, including multiple backgrounds. */
export function extractCssUrls(value: string): string[] {
  const urls: string[] = [];
  const expression = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/giu;
  for (const match of value.matchAll(expression)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (url) urls.push(url);
  }
  return urls;
}

/**
 * Parse common srcset syntax without splitting commas contained by data URLs.
 * Descriptors (1x, 640w) are intentionally discarded.
 */
export function extractSrcsetUrls(srcset: string): string[] {
  const urls: string[] = [];
  let cursor = 0;

  while (cursor < srcset.length) {
    while (cursor < srcset.length && /[\s,]/u.test(srcset[cursor] ?? '')) cursor += 1;
    if (cursor >= srcset.length) break;

    const start = cursor;
    const isDataUrl = srcset.slice(cursor, cursor + 5).toLowerCase() === 'data:';
    if (isDataUrl) {
      while (cursor < srcset.length && !/\s/u.test(srcset[cursor] ?? '')) cursor += 1;
    } else {
      while (cursor < srcset.length && !/[\s,]/u.test(srcset[cursor] ?? '')) cursor += 1;
    }

    const url = srcset.slice(start, cursor).trim().replace(/,$/u, '');
    if (url) urls.push(url);

    // Skip descriptors until the candidate separator.
    while (cursor < srcset.length && srcset[cursor] !== ',') cursor += 1;
    if (srcset[cursor] === ',') cursor += 1;
  }

  return urls;
}

export function collectQueryableRoots(root: QueryRoot): QueryRoot[] {
  if (isExtensionUiNode(root)) return [];
  const roots: QueryRoot[] = [root];
  // Native walkers avoid a static all-element NodeList and per-element iterator
  // result objects. Each call starts fresh: attachShadow need not emit a mutation.
  // Structural adapters without an owning Document retain the iterator fallback.
  const cursor = (target: QueryRoot): (() => Element | null) => {
    const doc = target.nodeType === 9 ? (target as Document) : target.ownerDocument;
    if (doc?.createTreeWalker) {
      const walker = doc.createTreeWalker(target, 1 /* SHOW_ELEMENT */);
      return () => walker.nextNode() as Element | null;
    }
    const iterator = target.querySelectorAll('*')[Symbol.iterator]();
    return () => {
      const result = iterator.next();
      return result.done ? null : result.value;
    };
  };
  // Preserve depth-first order without recursion. Keep the ancestry check:
  // a non-owned host may be a light-DOM child of privately owned extension UI.
  const pending = [cursor(root)];
  while (pending.length) {
    const element = pending[pending.length - 1]!();
    if (!element) {
      pending.pop();
      continue;
    }
    const shadow = element.shadowRoot;
    if (!shadow || isExtensionUiHost(element) || isExtensionUiNode(shadow)) continue;
    roots.push(shadow);
    pending.push(cursor(shadow));
  }
  return roots;
}

/** Native DOM inputs may belong to another Window, or retain their original
 * constructor after adoption. Realm constructors are not a node-kind test. */
function isElementNode(node: EventTarget | null): node is Element {
  return (node as Node | null)?.nodeType === 1;
}

function isHtmlElement<K extends keyof HTMLElementTagNameMap>(
  element: Element | null,
  tag: K,
): element is HTMLElementTagNameMap[K] {
  return element?.namespaceURI === 'http://www.w3.org/1999/xhtml' && element.localName === tag;
}

function mediaKindForElement(element: Element): MediaKind | undefined {
  if (isHtmlElement(element, 'img')) return 'image';
  if (isHtmlElement(element, 'video')) return 'video';
  if (isHtmlElement(element, 'audio')) return 'audio';
  if (isHtmlElement(element, 'source')) {
    const parent = element.parentElement;
    if (isHtmlElement(parent, 'picture')) return 'image';
    if (isHtmlElement(parent, 'video')) return 'video';
    if (isHtmlElement(parent, 'audio')) return 'audio';
  }
  return undefined;
}

function imageCandidates(image: HTMLImageElement): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  const width = optionalPositive(image.naturalWidth || image.width);
  const height = optionalPositive(image.naturalHeight || image.height);
  const addImage = (url: string): void => {
    candidates.push({
      url,
      source: 'dom',
      kind: 'image',
      ...(width == null ? {} : { width }),
      ...(height == null ? {} : { height }),
    });
  };
  const selected = image.currentSrc;
  if (selected) addImage(selected);
  const explicit = image.getAttribute('src');
  if (explicit && explicit !== selected) addImage(explicit);
  for (const url of extractSrcsetUrls(image.getAttribute('srcset') ?? '')) addImage(url);
  return candidates;
}

function mediaCandidates(media: HTMLMediaElement): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  const video = isHtmlElement(media, 'video') ? media : undefined;
  const kind: MediaKind = video ? 'video' : 'audio';
  const duration = optionalPositive(media.duration);
  const poster = video?.poster || undefined;
  const width = video ? optionalPositive(video.videoWidth || video.clientWidth) : undefined;
  const height = video ? optionalPositive(video.videoHeight || video.clientHeight) : undefined;
  const addMedia = (url: string, mime?: string): void => {
    candidates.push({
      url,
      source: 'dom',
      kind,
      ...(mime ? { mime } : {}),
      ...(duration == null ? {} : { duration }),
      ...(poster ? { poster } : {}),
      ...(width == null ? {} : { width }),
      ...(height == null ? {} : { height }),
    });
  };
  const explicitSrc = media.getAttribute('src');
  if (explicitSrc) addMedia(explicitSrc);
  // Check and publish the same live read. Identical strings already share
  // every field of this element's candidate, including its provenance.
  const currentSrc = media.currentSrc;
  if (currentSrc && currentSrc !== explicitSrc) {
    // During a same-element SPA switch Chromium updates the `src` attribute
    // synchronously but can retain the previous route in `currentSrc` until
    // `emptied`/`loadedmetadata`. Publishing both briefly creates exactly the
    // mixed old-video/new-video state that makes Bilibili audio pairing fail.
    // When an explicit source exists, it is the route owner's current intent;
    // accept currentSrc only when it resolves to that same resource.
    const base = media.baseURI;
    const resolvedExplicit = explicitSrc ? resolveMediaUrl(explicitSrc, base) : undefined;
    if (!resolvedExplicit || resolveMediaUrl(currentSrc, base) === resolvedExplicit)
      addMedia(currentSrc);
  }
  if (poster) candidates.push({ url: poster, source: 'dom', kind: 'image' });
  return candidates;
}

function sourceCandidates(source: HTMLSourceElement): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  const kind = mediaKindForElement(source);
  const mime = source.type || undefined;
  const addSource = (url: string): void => {
    candidates.push({
      url,
      source: 'dom',
      ...(kind ? { kind } : {}),
      ...(mime ? { mime } : {}),
    });
  };
  const src = source.getAttribute('src');
  if (src) addSource(src);
  for (const url of extractSrcsetUrls(source.getAttribute('srcset') ?? '')) addSource(url);
  return candidates;
}

function backgroundCandidates(
  element: HTMLElement,
  doc: Document,
  onReadFailure?: () => void,
): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  if (isExtensionUiHost(element)) return candidates;
  const view = doc.defaultView;
  const inlineValue = element.style.backgroundImage;
  let computedValue = '';
  if (view) {
    try {
      computedValue = view.getComputedStyle(element).backgroundImage;
      if (typeof computedValue !== 'string') onReadFailure?.();
    } catch {
      // Detached or browser-owned elements may not expose computed styles.
      onReadFailure?.();
    }
  }
  // Only two values can occur here. Exact equality preserves the original Set's
  // insertion order/deduplication without allocating a Set for every DOM node.
  // Read computed style before parsing either value, as in the reference path.
  if (inlineValue) {
    for (const url of extractCssUrls(inlineValue)) {
      candidates.push({ url, source: 'dom', kind: 'image' });
    }
  }
  if (computedValue && computedValue !== 'none' && computedValue !== inlineValue) {
    for (const url of extractCssUrls(computedValue)) {
      candidates.push({ url, source: 'dom', kind: 'image' });
    }
  }
  return candidates;
}

function linkCandidates(link: HTMLAnchorElement | HTMLLinkElement): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  const rawUrl = link.getAttribute('href');
  if (!rawUrl) return candidates;
  const mime = link.getAttribute('type') || undefined;
  let kind = classifyMedia(link.href || rawUrl, mime ?? '');
  if (!kind && isHtmlElement(link, 'link')) {
    const as = link.as.toLowerCase();
    if (as === 'image' || as === 'video' || as === 'audio') kind = as;
  }
  if (!kind) return candidates;
  candidates.push({
    url: rawUrl,
    source: 'link',
    kind,
    ...(mime ? { mime } : {}),
  });
  return candidates;
}

const MEDIA_META_SELECTORS = [
  'meta[property="og:image"]',
  'meta[property="og:video"]',
  'meta[property="og:audio"]',
  'meta[name="twitter:image"]',
  'meta[name="twitter:player:stream"]',
].join(',');
function metaCandidates(meta: HTMLMetaElement): MediaCandidate[] {
  const url = meta.content;
  if (!url) return [];
  const label = `${meta.getAttribute('property') ?? ''} ${meta.name}`.toLowerCase();
  const kind: MediaKind =
    label.includes('video') || label.includes('player')
      ? 'video'
      : label.includes('audio')
        ? 'audio'
        : 'image';
  return [{ url, source: 'link', kind }];
}

/** Query one category at a time. Later selectors must see earlier reads and
 * must not run after the asset limit. No element is stored in this plan. */
const CANDIDATE_PASSES = [
  { selector: 'img', category: 'image', dynamic: true },
  { selector: 'video, audio', category: 'media', dynamic: true },
  { selector: 'source', category: 'source', dynamic: false },
  { selector: '*', category: 'background', dynamic: true },
  { selector: 'a[href], link[href]', category: 'link', dynamic: false },
  { selector: MEDIA_META_SELECTORS, category: 'meta', dynamic: false },
] as const satisfies readonly { selector: string; category: DiscoveryCategory; dynamic: boolean }[];

type CandidatePass = (typeof CANDIDATE_PASSES)[number];

const CONSUMED_GROUP_LABELS: Record<DiscoveryCategory, string> = {
  image: 'scan-image',
  media: 'scan-media',
  source: 'scan-source',
  background: 'scan-background',
  link: 'scan-link',
  meta: 'scan-meta',
};
const INLINE_BODY_URL = /^\s*data:/iu;

type ConsumerBuilder = ReturnType<typeof createConsumerObservationBuilder>;

interface RetainedScanInputs {
  values: readonly unknown[];
  identities: readonly WeakRef<object>[];
}

interface ObservedTimingAppend {
  prior: RetainedScanInputs;
  original: WeakRef<TimingInput>;
  sample: TimingInput;
}

type TimingInput = Pick<PerformanceEntry, 'name' | 'entryType' | 'startTime' | 'duration'> & {
  initiatorType?: string;
  encodedBodySize?: number;
};
const consumerReaders = new WeakMap<object, { reentered: boolean }>();
const issuedFrameScanInputs = new WeakSet<RetainedScanInputs>();
const historyConsumedCarry = new WeakMap<object, object>();
interface RouteScanPreparation {
  callback: (resetBeforeScan: () => void) => undefined;
  active: boolean;
}
interface PreparedMediaScan {
  history: boolean;
  owner: object | undefined;
  incremental: boolean;
  recordInputs: boolean;
}
let routeScanPreparations: WeakMap<object, RouteScanPreparation> | undefined;
try {
  routeScanPreparations = new WeakMap();
} catch {
  // Optional coordination is unavailable; ordinary scans and resets remain.
}
const CONSUMER_MAX_GROUPS = 8192;
const CONSUMER_ASSET_FIELDS = [
  'inlineImage',
  'presentationRole',
  'id',
  'url',
  'pageUrl',
  'pageTitle',
  'frameId',
  'kind',
  'detectedBy',
  'mime',
  'extension',
  'filename',
  'width',
  'height',
  'duration',
  'size',
  'poster',
  'requestHeaders',
  'representation',
  'downloadable',
  'discoveredAt',
  'lastObservedAt',
];
function knownConsumerRecord(
  value: unknown,
  allowed: readonly string[],
  required: readonly string[] = [],
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  return (
    keys.length <= allowed.length &&
    keys.every(
      (key) =>
        typeof key === 'string' &&
        allowed.includes(key) &&
        Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, 'value') &&
        (typeof Object.getOwnPropertyDescriptor(value, key)?.value !== 'number' ||
          Number.isFinite(Object.getOwnPropertyDescriptor(value, key)?.value)),
    ) &&
    required.every((key) => keys.includes(key))
  );
}

/** Read the actual inputs before the ordinary candidate helpers normalize or
 * short-circuit them. In particular, computed-style failure is not an empty
 * background proof merely because the normal scanner tolerates that failure. */
function appendCandidateObservation(
  builder: ConsumerObservationInput,
  group: CandidatePass,
  element: Element,
  doc: Document,
  consumed?: ConsumerBuilder,
): void {
  const finite = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const attribute = (value: unknown): boolean => value === null || typeof value === 'string';
  builder.node('candidate-element', element);
  builder.value('candidate-kind', {
    category: group.category,
    dynamic: group.dynamic,
    name: element.localName,
    namespace: element.namespaceURI,
    baseURI: element.baseURI,
    connected: element.isConnected,
  });
  if (group.category === 'image') {
    const image = element as HTMLImageElement;
    const input = {
      currentSrc: image.currentSrc,
      src: image.getAttribute('src'),
      srcset: image.getAttribute('srcset'),
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      width: image.width,
      height: image.height,
    };
    if (
      typeof input.currentSrc !== 'string' ||
      !attribute(input.src) ||
      !attribute(input.srcset) ||
      ![input.naturalWidth, input.naturalHeight, input.width, input.height].every(finite)
    )
      builder.fail();
    builder.value('image-input', input);
  } else if (group.category === 'media') {
    const media = element as HTMLMediaElement,
      video = isHtmlElement(media, 'video') ? media : undefined;
    const duration = media.duration;
    if (!Number.isFinite(duration)) builder.fail();
    const input = {
      currentSrc: media.currentSrc,
      src: media.getAttribute('src'),
      duration,
      poster: video?.poster,
      videoWidth: video?.videoWidth,
      videoHeight: video?.videoHeight,
      clientWidth: video?.clientWidth,
      clientHeight: video?.clientHeight,
    };
    if (
      typeof input.currentSrc !== 'string' ||
      !attribute(input.src) ||
      (video &&
        (typeof input.poster !== 'string' ||
          ![input.videoWidth, input.videoHeight, input.clientWidth, input.clientHeight].every(
            finite,
          )))
    )
      builder.fail();
    builder.value('media-input', input);
  } else if (group.category === 'source') {
    const source = element as HTMLSourceElement;
    if (source.parentElement) builder.node('source-parent', source.parentElement);
    const input = {
      src: source.getAttribute('src'),
      srcset: source.getAttribute('srcset'),
      type: source.type,
      parentName: source.parentElement?.localName,
      parentNamespace: source.parentElement?.namespaceURI,
    };
    if (!attribute(input.src) || !attribute(input.srcset) || typeof input.type !== 'string')
      builder.fail();
    builder.value('source-input', input);
  } else if (group.category === 'background') {
    if (!isExtensionUiHost(element)) {
      const view = doc.defaultView;
      if (!view) {
        builder.fail();
        return;
      }
      const inline = (element as HTMLElement).style.backgroundImage;
      const computed = view.getComputedStyle(element).backgroundImage;
      if (typeof inline !== 'string' || typeof computed !== 'string') builder.fail();
      builder.value('background-input', { inline, computed });
    }
  } else if (group.category === 'link') {
    const link = element as HTMLAnchorElement | HTMLLinkElement;
    const input = {
      href: link.getAttribute('href'),
      resolved: link.href,
      type: link.getAttribute('type'),
      as: isHtmlElement(link, 'link') ? link.as : undefined,
    };
    if (
      !attribute(input.href) ||
      !attribute(input.type) ||
      typeof input.resolved !== 'string' ||
      (isHtmlElement(link, 'link') && typeof input.as !== 'string')
    )
      builder.fail();
    builder.value('link-input', input);
  } else if (group.category === 'meta') {
    const meta = element as HTMLMetaElement;
    const input = {
      content: meta.content,
      property: meta.getAttribute('property'),
      name: meta.name,
    };
    if (
      typeof input.content !== 'string' ||
      !attribute(input.property) ||
      typeof input.name !== 'string'
    )
      builder.fail();
    builder.value('meta-input', input);
  } else {
    builder.fail();
    return;
  }
  // Exact production category reader, without candidateToAsset, timestamps,
  // DomDiscoveryIndex.read, callbacks, or any registry/cache mutation.
  const candidates = readCandidateGroup(group, element, doc, () => builder.fail());
  builder.value('candidate-values', candidates);
  if (consumed) appendConsumedGroup(consumed, group, element, candidates);
}

function appendConsumedGroup(
  builder: ConsumerBuilder,
  group: CandidatePass,
  element: Element,
  candidates: readonly MediaCandidate[],
): void {
  // The category-specific identity also frames an empty production group.
  builder.node(CONSUMED_GROUP_LABELS[group.category], element);
  if (candidates.length === 0) return;
  // Keep inline image bodies in their existing short-lived scanner path.
  if (
    candidates.some(
      ({ url, poster }) =>
        INLINE_BODY_URL.test(url) || (poster !== undefined && INLINE_BODY_URL.test(poster)),
    )
  )
    builder.fail();
  else builder.value('scan-candidates', candidates);
}

function appendConsumedScript(
  builder: ConsumerBuilder,
  script: HTMLScriptElement,
  text: string,
  cache: ReturnType<typeof peekInlineSiteMediaCache>,
): void {
  if (!cache || cache.text !== text || cache.candidates.length > CONSUMER_MAX_GROUPS) {
    builder.fail();
    return;
  }
  builder.node('scan-inline-script', script);
  builder.value('scan-inline-cache', cache);
}

function readCandidateGroup(
  group: CandidatePass,
  element: Element,
  doc: Document,
  onReadFailure?: () => void,
): MediaCandidate[] {
  switch (group.category) {
    case 'image':
      return imageCandidates(element as HTMLImageElement);
    case 'media':
      return mediaCandidates(element as HTMLMediaElement);
    case 'source':
      return sourceCandidates(element as HTMLSourceElement);
    case 'background':
      return backgroundCandidates(element as HTMLElement, doc, onReadFailure);
    case 'link':
      return linkCandidates(element as HTMLAnchorElement | HTMLLinkElement);
    case 'meta':
      return metaCandidates(element as HTMLMetaElement);
  }
}

function kindFromInitiator(entry: TimingInput): MediaKind | undefined {
  const initiator =
    'initiatorType' in entry && typeof entry.initiatorType === 'string'
      ? entry.initiatorType.toLowerCase()
      : '';
  if (initiator === 'img' || initiator === 'image') return 'image';
  if (initiator === 'video') return 'video';
  if (initiator === 'audio') return 'audio';
  return undefined;
}

function sizeFromPerformanceEntry(entry: TimingInput): number | undefined {
  if (!('encodedBodySize' in entry) || typeof entry.encodedBodySize !== 'number') return undefined;
  return optionalPositive(entry.encodedBodySize);
}

function performanceCandidate(
  entry: TimingInput,
  minimumStartTime: number,
  startTime = entry.startTime,
): MediaCandidate | undefined {
  if (!Number.isFinite(startTime) || startTime < minimumStartTime || !entry.name)
    return undefined;
  const kind = classifyMedia(entry.name) ?? kindFromInitiator(entry);
  if (!kind) return undefined;
  const size = sizeFromPerformanceEntry(entry);
  return {
    url: entry.name,
    source: 'performance',
    kind,
    ...(size == null ? {} : { size }),
  };
}

function readTimingInput(entry: TimingInput): TimingInput | undefined {
  const { name, entryType, startTime, duration } = entry;
  const hasInitiator = 'initiatorType' in entry;
  const hasSize = 'encodedBodySize' in entry;
  const initiatorType = hasInitiator ? entry.initiatorType : undefined;
  const encodedBodySize = hasSize ? entry.encodedBodySize : undefined;
  if (
    typeof name !== 'string' ||
    typeof entryType !== 'string' ||
    !Number.isFinite(startTime) ||
    !Number.isFinite(duration) ||
    (hasInitiator && typeof initiatorType !== 'string') ||
    (hasSize && (typeof encodedBodySize !== 'number' || !Number.isFinite(encodedBodySize)))
  )
    return;
  return {
    name,
    entryType,
    startTime,
    duration,
    ...(hasInitiator ? { initiatorType: initiatorType! } : {}),
    ...(hasSize ? { encodedBodySize: encodedBodySize! } : {}),
  };
}

/** The recorded timing values are also the values used by the owning scan. */
function sampleScanTiming(
  entries: readonly TimingInput[],
  builder?: ConsumerBuilder,
  originals?: TimingInput[],
  accepts?: (original: TimingInput, sampled: TimingInput) => boolean,
  append?: ObservedTimingAppend,
): readonly TimingInput[] | undefined {
  try {
    if (!Array.isArray(entries) || entries.length > CONSUMER_MAX_GROUPS) throw undefined;
    const count = entries.length;
    if (append && !count) throw undefined;
    const sampled: TimingInput[] = [];
    builder?.value('scan-timing-count', append ? count - 1 : count);
    for (let index = 0; index < count; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(entries, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw undefined;
      const original = descriptor.value as TimingInput;
      const entry = readTimingInput(original);
      if (!entry || accepts?.(original, entry) === false) throw undefined;
      // Compare the entire original prefix as before. The one additional
      // native observation has its own identity and exact value proof.
      if (append && index === count - 1) {
        const prior = append.sample;
        if (append.original.deref() !== original || entry.name !== prior.name ||
            entry.entryType !== prior.entryType || entry.initiatorType !== prior.initiatorType ||
            !Object.is(entry.startTime, prior.startTime) || !Object.is(entry.duration, prior.duration) ||
            !Object.is(entry.encodedBodySize, prior.encodedBodySize) || performanceCandidate(entry, 0))
          throw undefined;
        continue;
      }
      builder?.value('scan-timing-entry', entry);
      sampled.push(entry);
      originals?.push(original);
    }
    if (entries.length !== count) throw undefined;
    return sampled;
  } catch {
    builder?.fail();
    return undefined;
  }
}

function sameScanInputValues(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
}

function matchesScanInputs(previous: RetainedScanInputs, fresh: ConsumerObservation): boolean {
  return (
    fresh.complete &&
    sameScanInputValues(previous.values, fresh.values) &&
    previous.identities.length === fresh.identities.length &&
    previous.identities.every((identity, index) => identity.deref() === fresh.identities[index])
  );
}

function sameRetainedScanInputs(previous: RetainedScanInputs, fresh: RetainedScanInputs): boolean {
  return previous.identities.length === fresh.identities.length &&
    sameScanInputValues(previous.values, fresh.values) &&
    previous.identities.every((identity, index) => {
      const live = identity.deref();
      return live !== undefined && live === fresh.identities[index]?.deref();
    });
}

function addPerformanceCandidates(
  entries: readonly PerformanceEntry[],
  candidates: MediaCandidate[],
  minimumStartTime = 0,
): void {
  for (const entry of entries) {
    const candidate = performanceCandidate(entry, minimumStartTime);
    if (candidate) candidates.push(candidate);
  }
}

function candidateToAsset(
  candidate: MediaCandidate,
  doc: Document,
  frameId: number,
  discoveredAt: number,
): MediaAsset | undefined {
  const url = resolveMediaUrl(candidate.url, doc.baseURI || doc.URL);
  if (!url) return undefined;
  const mime = candidate.mime ?? dataMime(url);
  const classifiedKind = classifyMedia(url, mime ?? '');
  if (
    (candidate.kind === 'video' || candidate.kind === 'audio') &&
    !classifiedKind &&
    DOCUMENT_EXTENSIONS.has(extensionFromUrl(url) ?? '')
  ) {
    return undefined;
  }
  const kind = classifiedKind === 'playlist' ? classifiedKind : (candidate.kind ?? classifiedKind);
  if (!kind) return undefined;
  const extension = extensionFromMime(mime) ?? extensionFromUrl(url);
  const filename = url.startsWith('blob:')
    ? BLOB_FALLBACK_NAMES[kind]
    : filenameFromUrl(url, () => `foxfetch-${kind}-${stableId(url)}`);

  return {
    id: stableId(`${kind}:${url}`),
    url,
    pageUrl: doc.URL,
    pageTitle: doc.title || '当前页面',
    frameId,
    kind,
    detectedBy: [candidate.source],
    ...(mime ? { mime } : {}),
    ...(extension ? { extension } : {}),
    filename,
    ...(candidate.width == null ? {} : { width: candidate.width }),
    ...(candidate.height == null ? {} : { height: candidate.height }),
    ...(candidate.duration == null ? {} : { duration: candidate.duration }),
    ...(candidate.size == null ? {} : { size: candidate.size }),
    ...(candidate.poster
      ? {
          poster: resolveMediaUrl(candidate.poster, doc.baseURI || doc.URL) ?? candidate.poster,
        }
      : {}),
    downloadable: !url.startsWith('blob:'),
    ...(kind === 'video' && candidate.source === 'dom' && url.startsWith('blob:')
      ? { presentationRole: 'unresolved-video' as const }
      : {}),
    discoveredAt,
  };
}

export function scanDocument(
  doc: Document = document,
  options: ScanDocumentOptions = {},
): MediaAsset[] {
  return scanQueryableRoots(doc, collectQueryableRoots(doc), options);
}

function scanQueryableRoots(
  doc: Document,
  roots: readonly QueryRoot[],
  options: ScanDocumentOptions,
  index?: DomDiscoveryIndex,
  freshIndexReads = false,
  consumed?: ConsumerBuilder,
): MediaAsset[] {
  const now = options.now ?? Date.now;
  // One indexed snapshot owns one normalization context. The index consumes
  // this callback synchronously and retains only values, never the callback;
  // do not allocate an equivalent closure for every DOM/category group.
  const normalize = index
    ? (candidate: MediaCandidate) => candidateToAsset(candidate, doc, options.frameId ?? 0, 0)
    : undefined;
  function* discovered(): Generator<MediaAsset | undefined> {
    let currentGroup: CandidatePass | undefined;
    let currentElement: Element | undefined;
    let recorded = false;
    let observedGroups = 0;
    // yield* fully consumes each synchronous index reader before advancing the
    // group. The index retains values, never this callback. One callback per
    // snapshot avoids one closure per DOM/category without caching live styles.
    const failRead = consumed ? () => consumed.fail() : undefined;
    const read = () => {
      if (!currentGroup || !currentElement) return [];
      const candidates = readCandidateGroup(currentGroup, currentElement, doc, failRead);
      if (consumed) {
        if (recorded || ++observedGroups > CONSUMER_MAX_GROUPS) consumed.fail();
        else appendConsumedGroup(consumed, currentGroup, currentElement, candidates);
        recorded = true;
      }
      return candidates;
    };
    for (const root of roots) {
      consumed?.node('scan-root', root);
      for (const group of CANDIDATE_PASSES) {
        currentGroup = group;
        for (const element of root.querySelectorAll(group.selector)) {
          currentElement = element;
          if (consumed) recorded = false;
          if (index)
            yield* index.read(
              element,
              group.category,
              read,
              normalize!,
              now,
              freshIndexReads || group.dynamic,
              freshIndexReads,
            );
          else
            for (const candidate of consumed ? read() : readCandidateGroup(group, element, doc))
              yield candidateToAsset(candidate, doc, options.frameId ?? 0, now());
          // Index-only reuse supplies normalized assets without reading this group.
          if (consumed && !recorded) consumed.fail();
        }
      }
    }
    const candidates: MediaCandidate[] = [
      ...collectInlineSiteMedia(
        doc,
        consumed
          ? (script, text, cache) => appendConsumedScript(consumed, script, text, cache)
          : undefined,
      ),
    ];
    const entries =
      options.performanceEntries ?? doc.defaultView?.performance.getEntriesByType('resource') ?? [];
    addPerformanceCandidates(entries, candidates, options.performanceSince);
    for (const candidate of candidates)
      yield candidateToAsset(candidate, doc, options.frameId ?? 0, now());
  }
  const assets = new Map<string, MediaAsset>();
  try {
    for (const asset of discovered()) {
      if (!asset) continue;
      const previous = assets.get(asset.id);
      assets.set(asset.id, previous ? mergeMediaAssets(previous, asset) : asset);
      if (assets.size >= MAX_ASSETS_PER_TAB) {
        consumed?.fail();
        break;
      }
    }
  } finally {
    index?.finish();
  }
  return [...assets.values()]
    .sort((left, right) => right.discoveredAt - left.discoveredAt)
    .map((asset) => (options.inlineImageBodies ? asset : referenceInlineImage(asset, doc)));
}

export const scanMedia = scanDocument;

interface TrackedPerformanceAsset {
  asset: MediaAsset;
  expiresAt: number;
  routeKey: string;
}

function assetSignature(asset: MediaAsset): string {
  return JSON.stringify({
    ...asset,
    detectedBy: [...asset.detectedBy].sort(),
  });
}

function nodeContainsRelevantMedia(node: Node): boolean {
  if (!isElementNode(node) || isExtensionUiNode(node)) return false;
  if (
    node.matches(RELEVANT_DESCENDANT_SELECTOR) ||
    Boolean(node.querySelector(RELEVANT_DESCENDANT_SELECTOR)) ||
    // querySelector does not cross a shadow boundary. Empty roots matter too:
    // observe them now so a later insertion is detected, or disconnect on removal.
    Boolean(node.shadowRoot)
  )
    return true;
  for (const element of node.querySelectorAll('*')) {
    if (element.shadowRoot != null) return true;
  }
  return false;
}

function mutationMayChangeMedia(record: MutationRecord, hasStyleDependencies: boolean): boolean {
  if (isExtensionUiMutation(record)) return false;
  // CSS selectors (including :has/:empty and arbitrary attribute selectors),
  // inherited variables and layout dependencies can affect another subtree.
  // Such records require the full-style fallback, not only scanning their target.
  if (hasStyleDependencies) return true;
  if (record.type === 'attributes') return MEDIA_ATTRIBUTES.includes(record.attributeName ?? '');
  if (record.type === 'characterData')
    return Boolean(record.target.parentElement?.matches('title, script:not([src]), style'));
  // SPA players commonly update <title> after the URL and player source have
  // already changed. The page title is part of every AgentSnapshot, so treating
  // it as snapshot data keeps the popup, side panel and cache filename aligned
  // with the video that is actually playing.
  if (isElementNode(record.target) && record.target.matches('title')) return true;
  if (isElementNode(record.target) && record.target.matches(RELEVANT_DESCENDANT_SELECTOR)) {
    return true;
  }
  for (const nodes of [record.addedNodes, record.removedNodes]) {
    for (const node of nodes) {
      if (
        nodeContainsRelevantMedia(node) ||
        (isElementNode(node) && (node.matches('title') || Boolean(node.querySelector('title'))))
      )
        return true;
    }
  }
  return false;
}

function hasStyleDependencies(root: QueryRoot): boolean {
  if (root.styleSheets?.length || root.adoptedStyleSheets?.length) return true;
  // A stylesheet link may still be loading. ShadowRoot.styleSheets is absent in
  // some test/browser environments; the nodes also cover that fallback.
  for (const element of root.querySelectorAll('style, link[rel~="stylesheet"], [style]')) {
    if (!isExtensionUiNode(element)) return true;
  }
  return false;
}

function performanceEntryKey(entry: TimingInput, startTime: number): string {
  const initiator =
    'initiatorType' in entry && typeof entry.initiatorType === 'string' ? entry.initiatorType : '';
  return [entry.entryType, entry.name, startTime, entry.duration, initiator].join('\u0000');
}

const MAX_PERFORMANCE_KEY_UNITS = 1024 * 1024;

interface PerformanceTimingOverflow {
  detachedExpiresAt: number;
  detachedExpired: boolean;
  nativeEntries: WeakSet<TimingInput>;
}

interface PendingPerformanceKey {
  startTime: number;
  original: TimingInput;
  detachedOverflow: boolean;
  duplicates?: TimingInput[];
}

function firstEntryStartTime(entries: readonly PerformanceEntry[]): number | undefined {
  // Keep the observer batch owned by its caller; navigation only needs its
  // finite minimum, not two additional arrays proportional to the batch.
  let minimum: number | undefined;
  for (const entry of entries) {
    const startTime = entry.startTime;
    if (!Number.isFinite(startTime)) continue;
    minimum = minimum == null ? startTime : Math.min(minimum, startTime);
  }
  return minimum;
}

function discoveryContextKey(doc: Document): string | undefined {
  // Equality affects normalized page metadata, so a lossy hash is not sufficient.
  // Bound the extra retained context; large/escaped contexts use uncached scans.
  const values = [doc.URL, doc.baseURI, doc.title];
  const limit = 16 * 1024;
  if (values.reduce((length, value) => length + value.length, 0) > limit) return undefined;
  const key = JSON.stringify(values);
  return key.length <= limit ? key : undefined;
}

export class MediaDetector {
  private readonly discoveryIndex = new DomDiscoveryIndex();
  private scheduledIncrementalScan = false;
  private discoveryFrameId: number | undefined;
  private scanOwner: object | undefined;
  private consumedScan: RetainedScanInputs | undefined;
  private historyAppend: ObservedTimingAppend | undefined;
  private historyScanActive = false;
  private readonly registry = new Map<string, MediaAsset>();
  private readonly pageSnapshot = new Map<string, MediaAsset>();
  private readonly performanceAssets = new Map<string, TrackedPerformanceAsset>();
  // Keep exact copied keys only at the current watermark and within both budgets.
  // Overflow native entries are remembered without owning their wrappers or URL strings.
  private readonly seenPerformanceEntries = new Map<string, number>();
  private seenPerformanceKeyUnits = 0;
  private performanceTimingOverflow: PerformanceTimingOverflow | undefined;
  // Chrome can deliver an earlier start after a faster request has finished.
  // Keep native receipt identity across watermarks without retaining the rows.
  private seenNativeTiming = new WeakSet<TimingInput>();
  private readonly emittedSnapshot = new Map<string, MediaAsset>();
  private readonly observers = new Map<QueryRoot, MutationObserver>();
  private performanceObserver: PerformanceObserver | undefined;
  private timer: number | undefined;
  private timerBackground = false;
  private timerDeadline = 0;
  private wakeScanSource: WakeScanSource | undefined;
  private persistedLifecycle: 'waiting' | 'claimed' | undefined;
  private performanceExpiryTimer: number | undefined;
  private navigationPollTimer: number | undefined;
  private navigationPollBackground = false;
  private navigationPollDeadline = 0;
  private started = false;
  private hasStyleDependencies = false;
  private lastDocumentUrl: string;
  private routeKey: string;
  private pendingRouteChange = false;
  private hasEmitted = false;
  private emittedPageUrl = '';
  private emittedPageTitle = '';
  private performanceSince = 0;
  private performanceWatermark = 0;
  private lateNativeTimingSince: number | undefined;
  private historyTarget: History | undefined;
  private originalPushState: History['pushState'] | undefined;
  private originalReplaceState: History['replaceState'] | undefined;
  private pushStateWrapper: History['pushState'] | undefined;
  private replaceStateWrapper: History['replaceState'] | undefined;
  private historyNotification: { notify: ((previousUrl?: string) => void) | undefined } | undefined;

  constructor(
    private readonly doc: Document = document,
    private readonly options: MediaDetectorOptions = {},
  ) {
    this.lastDocumentUrl = doc.URL;
    this.routeKey = siteMediaRouteKey(doc.URL);
    this.performanceSince = options.performanceSince ?? 0;
    this.lateNativeTimingSince = Number.isFinite(this.performanceSince) ? this.performanceSince : undefined;
  }

  start(): MediaAsset[] {
    if (!this.started) {
      this.started = true;
      this.observePerformance();
      this.observeNavigation();
    }
    return this.scanNow();
  }

  scanNow(
    observeTiming?: (entries: readonly TimingInput[]) => void,
    observeConsumed?: (current: () => boolean) => void,
  ): MediaAsset[] {
    return this.scanSnapshot(
      this.prepareSnapshot(false, observeConsumed !== undefined),
      observeTiming,
      observeConsumed,
    );
  }

  /** One document-owned synchronous preparation, before any full snapshot.
   * The reset callback expires with this call; a late/duplicate use performs
   * the ordinary full reset instead of suppressing work. Not a quiet proof. */
  configureRoutePreparation(callback: (resetBeforeScan: () => void) => undefined): boolean {
    try {
      if (
        !routeScanPreparations ||
        this.started ||
        typeof callback !== 'function' ||
        routeScanPreparations.has(this)
      )
        return false;
      routeScanPreparations.set(this, { callback, active: false });
      return true;
    } catch {
      return false;
    }
  }

  /** Complete fresh local consumer input, never a scan or a mutation receipt.
   * Double observation detects actual read-time changes; no MutationObserver
   * records are consumed and no absence of notifications authorizes equality. */
  readConsumerObservation(requireConsumed = false): ConsumerObservation {
    const previous = consumerReaders.get(this);
    if (previous) {
      previous.reentered = true;
      return { complete: false };
    }
    const reader = { reentered: false };
    const clock: { last: number | undefined } = { last: undefined };
    const expected = requireConsumed ? this.consumedScan : undefined;
    if (requireConsumed && !expected) return { complete: false };
    consumerReaders.set(this, reader);
    const read = (builder: ConsumerObservationInput): boolean => {
      try {
        if (
          !this.started ||
          this.historyScanActive ||
          !this.doc.defaultView ||
          (expected &&
            (this.consumedScan !== expected ||
              this.timer !== undefined ||
              this.doc.visibilityState !== 'hidden'))
        )
          return false;
        const consumed = expected ? createConsumerObservationBuilder() : undefined;
        consumed?.value('scan-context', discoveryContextKey(this.doc));
        consumed?.value('scan-frame', this.options.frameId ?? 0);
        builder.node('detector', this);
        builder.node('document', this.doc);
        builder.node('window', this.doc.defaultView);
        this.appendConsumerState(builder, clock);
        const roots = collectQueryableRoots(this.doc);
        if (roots.length > CONSUMER_MAX_GROUPS) return false;
        builder.value('roots-count', roots.length);
        let groups = 0;
        for (const root of roots) {
          consumed?.node('scan-root', root);
          builder.node('query-root', root);
          builder.value('root-style-state', {
            styleSheets: root.styleSheets?.length,
            adoptedStyleSheets: root.adoptedStyleSheets?.length,
          });
          for (const group of CANDIDATE_PASSES) {
            for (const element of root.querySelectorAll(group.selector)) {
              if (++groups > CONSUMER_MAX_GROUPS) return false;
              appendCandidateObservation(builder, group, element, this.doc, consumed);
            }
          }
        }
        let scripts = 0;
        for (const script of this.doc.querySelectorAll<HTMLScriptElement>('script:not([src])')) {
          if (++scripts > CONSUMER_MAX_GROUPS) return false;
          builder.node('inline-script', script);
          const text = script.textContent;
          builder.value('inline-script-text', text);
          const cached = peekInlineSiteMediaCache(script);
          if (consumed) appendConsumedScript(consumed, script, text ?? '', cached);
          if (cached) {
            const keys = Reflect.ownKeys(cached);
            if (
              keys.length !== 3 ||
              !['routeKey', 'text', 'candidates'].every((key) => keys.includes(key))
            )
              return false;
            builder.node('inline-script-cache-owner', cached);
            const candidates = Object.getOwnPropertyDescriptor(cached, 'candidates');
            if (
              !candidates ||
              !Object.hasOwn(candidates, 'value') ||
              !Array.isArray(candidates.value) ||
              candidates.value.length > CONSUMER_MAX_GROUPS
            )
              return false;
            for (let position = 0; position < candidates.value.length; position++) {
              const candidate = Object.getOwnPropertyDescriptor(candidates.value, String(position));
              if (
                !candidate ||
                !Object.hasOwn(candidate, 'value') ||
                !knownConsumerRecord(
                  candidate.value,
                  [
                    'url',
                    'source',
                    'kind',
                    'mime',
                    'width',
                    'height',
                    'duration',
                    'size',
                    'representation',
                  ],
                  ['url', 'source', 'kind'],
                )
              )
                return false;
            }
          }
          builder.value('inline-script-cache', cached);
        }
        const explicit = Object.getOwnPropertyDescriptor(this.options, 'performanceEntries');
        if (explicit && !Object.hasOwn(explicit, 'value')) return false;
        const entries =
          explicit?.value ?? this.doc.defaultView.performance.getEntriesByType('resource');
        if (!Array.isArray(entries) || entries.length > CONSUMER_MAX_GROUPS) return false;
        builder.value('performance-count', entries.length);
        consumed?.value('scan-timing-count', entries.length);
        for (let position = 0; position < entries.length; position++) {
          const descriptor = Object.getOwnPropertyDescriptor(entries, String(position));
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
          const original = descriptor.value as TimingInput;
          const entry = readTimingInput(original);
          if (!entry) return false;
          if (this.isUnseenLateNativeTiming(original, entry.startTime)) {
            if (consumed) return false;
            builder.value('unseen-late-native-timing-position', position);
          }
          builder.value('performance-input', entry);
          consumed?.value('scan-timing-entry', entry);
        }
        if (expected && consumed) {
          consumed.value('scan-assets', this.getAssets());
          if (!matchesScanInputs(expected, consumed.finish()) || this.consumedScan !== expected)
            return false;
        }
        this.appendConsumerState(builder, clock);
        return !reader.reentered && (!expected || this.consumedScan === expected);
      } catch {
        return false;
      }
    };
    try {
      const builder = createConsumerObservationBuilder();
      if (!read(builder)) return { complete: false };
      const first = builder.finish();
      if (!first.complete || reader.reentered) return { complete: false };
      const matched = matchesConsumerObservation(first, (expected) => {
        if (!read(expected)) expected.fail();
      });
      return matched && !reader.reentered ? first : { complete: false };
    } finally {
      consumerReaders.delete(this);
    }
  }

  private appendConsumerState(
    builder: ConsumerObservationInput,
    clock: { last: number | undefined },
  ): void {
    if (this.performanceTimingOverflow) {
      // An exact observation cannot enumerate the native weak memberships.
      builder.fail();
      return;
    }
    const preparation = routeScanPreparations?.get(this);
    if (preparation) {
      if (preparation.active !== false || typeof preparation.callback !== 'function') {
        builder.fail();
        return;
      }
      builder.node('route-preparation-callback', preparation.callback);
    } else builder.value('route-preparation-callback', undefined);
    const optionKeys = [
      'inlineImageBodies',
      'frameId',
      'now',
      'performanceEntries',
      'performanceSince',
      'debounceMs',
      'isBackgroundIdle',
      'performanceTtlMs',
      'navigationPollMs',
      'runPersistedResume',
      'runHistoryTailIntegrity',
      'onChange',
      'onDiff',
      'recordHistoryScanInputs',
    ];
    for (const key of Reflect.ownKeys(this.options)) {
      const descriptor = Object.getOwnPropertyDescriptor(this.options, key);
      if (
        typeof key !== 'string' ||
        !optionKeys.includes(key) ||
        !descriptor ||
        !Object.hasOwn(descriptor, 'value')
      ) {
        builder.fail();
        return;
      }
      const value: unknown = descriptor.value;
      if (value !== undefined) {
        if (
          [
            'frameId',
            'performanceSince',
            'debounceMs',
            'performanceTtlMs',
            'navigationPollMs',
          ].includes(key) &&
          (typeof value !== 'number' ||
            !Number.isFinite(value) ||
            value < 0 ||
            (key === 'frameId' && (!Number.isSafeInteger(value) || Object.is(value, -0))))
        ) {
          builder.fail();
          return;
        }
        if (
          [
            'now',
            'isBackgroundIdle',
            'runPersistedResume',
            'runHistoryTailIntegrity',
            'onChange',
            'onDiff',
          ].includes(key) &&
          typeof value !== 'function'
        ) {
          builder.fail();
          return;
        }
        if (
          (key === 'inlineImageBodies' || key === 'recordHistoryScanInputs') &&
          typeof value !== 'boolean'
        ) {
          builder.fail();
          return;
        }
        if (key === 'performanceEntries' && !Array.isArray(value)) {
          builder.fail();
          return;
        }
      }
    }
    const now = this.getNow();
    if (!Number.isFinite(now) || (clock.last !== undefined && now < clock.last)) {
      builder.fail();
      return;
    }
    clock.last = now;
    const view = this.doc.defaultView;
    if (
      !view ||
      typeof view.history.pushState !== 'function' ||
      typeof view.history.replaceState !== 'function'
    ) {
      builder.fail();
      return;
    }
    builder.node('live-history', view.history);
    builder.node('live-history-push', view.history.pushState);
    builder.node('live-history-replace', view.history.replaceState);
    const idle = this.options.isBackgroundIdle;
    if (idle !== undefined) {
      const idleValue: unknown = idle();
      if (typeof idleValue !== 'boolean') {
        builder.fail();
        return;
      }
      builder.value('background-idle-input', idleValue);
    } else builder.value('background-idle-input', undefined);
    const notification = this.historyNotification
      ? Object.getOwnPropertyDescriptor(this.historyNotification, 'notify')
      : undefined;
    if (
      this.historyNotification &&
      (Reflect.ownKeys(this.historyNotification).length !== 1 ||
        !notification ||
        !Object.hasOwn(notification, 'value') ||
        (notification.value !== undefined && typeof notification.value !== 'function'))
    ) {
      builder.fail();
      return;
    }
    builder.value('document-context', {
      url: this.doc.URL,
      baseURI: this.doc.baseURI,
      title: this.doc.title,
      readyState: this.doc.readyState,
      visibility: this.doc.visibilityState,
    });
    builder.value('detector-state', {
      scheduledIncrementalScan: this.scheduledIncrementalScan,
      discoveryFrameId: this.discoveryFrameId,
      historyScanActive: this.historyScanActive,
      timerBackground: this.timerBackground,
      timerDeadline: this.timerDeadline,
      wakeScanSource: this.wakeScanSource,
      persistedLifecycle: this.persistedLifecycle,
      navigationPollBackground: this.navigationPollBackground,
      navigationPollDeadline: this.navigationPollDeadline,
      started: this.started,
      hasStyleDependencies: this.hasStyleDependencies,
      lastDocumentUrl: this.lastDocumentUrl,
      routeKey: this.routeKey,
      pendingRouteChange: this.pendingRouteChange,
      hasEmitted: this.hasEmitted,
      emittedPageUrl: this.emittedPageUrl,
      emittedPageTitle: this.emittedPageTitle,
      performanceSince: this.performanceSince,
      performanceWatermark: this.performanceWatermark,
      lateNativeTimingSince: this.lateNativeTimingSince,
    });
    // Window timers are numbers. Structural/native test hosts can supply an
    // opaque timer owner instead; retain that local identity, never its fields.
    for (const [label, timer] of [
      ['scan-timer', this.timer],
      ['performance-expiry-timer', this.performanceExpiryTimer],
      ['navigation-poll-timer', this.navigationPollTimer],
    ] as const) {
      if (timer !== null && typeof timer === 'object') builder.node(label, timer);
      else builder.value(label, timer);
    }
    for (const [label, owner] of [
      ['scan-owner', this.scanOwner],
      ['performance-observer', this.performanceObserver],
      ['history-target', this.historyTarget],
      ['original-push', this.originalPushState],
      ['original-replace', this.originalReplaceState],
      ['wrapper-push', this.pushStateWrapper],
      ['wrapper-replace', this.replaceStateWrapper],
      ['history-notification', this.historyNotification],
      ['history-notify', notification?.value],
    ] as const) {
      if (owner !== undefined) builder.node(label, owner);
      else builder.value(label, undefined);
    }
    builder.node('options-owner', this.options);
    for (const key of Reflect.ownKeys(this.options)) {
      if (typeof key !== 'string' || !optionKeys.includes(key)) {
        builder.fail();
        return;
      }
      const descriptor = Object.getOwnPropertyDescriptor(this.options, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        builder.fail();
        return;
      }
      if (key === 'performanceEntries') {
        builder.value('performance-source', 'explicit');
        continue;
      }
      const value: unknown = descriptor.value;
      if (typeof value === 'function') builder.node(`option-${key}`, value);
      else builder.value(`option-${key}`, value);
    }
    for (const [label, values] of [
      ['registry', this.registry],
      ['page-snapshot', this.pageSnapshot],
      ['emitted-snapshot', this.emittedSnapshot],
      ['seen-performance', this.seenPerformanceEntries],
      ['performance-assets', this.performanceAssets],
    ] as const) {
      if (
        Object.getPrototypeOf(values) !== Map.prototype ||
        Reflect.ownKeys(values).length !== 0 ||
        values.size > MAX_ASSETS_PER_TAB
      ) {
        builder.fail();
        return;
      }
      builder.value(`${label}-size`, values.size);
      let count = 0;
      for (const [key, value] of values) {
        if (++count > MAX_ASSETS_PER_TAB) {
          builder.fail();
          return;
        }
        builder.value(`${label}-key`, key);
        if (
          (label === 'registry' || label === 'page-snapshot' || label === 'emitted-snapshot') &&
          !knownConsumerRecord(value, CONSUMER_ASSET_FIELDS, [
            'id',
            'url',
            'pageUrl',
            'pageTitle',
            'frameId',
            'kind',
            'detectedBy',
            'downloadable',
            'discoveredAt',
          ])
        ) {
          builder.fail();
          return;
        }
        builder.value(`${label}-value`, value);
        if (label === 'performance-assets') {
          const tracked = value as TrackedPerformanceAsset;
          const expiry = Object.getOwnPropertyDescriptor(tracked, 'expiresAt');
          const route = Object.getOwnPropertyDescriptor(tracked, 'routeKey');
          if (
            Reflect.ownKeys(tracked).length !== 3 ||
            !Object.hasOwn(tracked, 'asset') ||
            !expiry ||
            !Object.hasOwn(expiry, 'value') ||
            !Number.isFinite(expiry.value) ||
            !route ||
            !Object.hasOwn(route, 'value') ||
            typeof route.value !== 'string'
          ) {
            builder.fail();
            return;
          }
          builder.value(
            'performance-eligible',
            route.value === this.routeKey && expiry.value > now,
          );
        }
      }
    }
    if (
      Object.getPrototypeOf(this.observers) !== Map.prototype ||
      Reflect.ownKeys(this.observers).length !== 0 ||
      this.observers.size > CONSUMER_MAX_GROUPS
    ) {
      builder.fail();
      return;
    }
    builder.value('observer-count', this.observers.size);
    let count = 0;
    for (const [root, observer] of this.observers) {
      if (++count > CONSUMER_MAX_GROUPS) {
        builder.fail();
        return;
      }
      builder.node('observer-root', root);
      builder.node('observer-owner', observer);
    }
    this.discoveryIndex.appendReadonlyObservation(builder);
    const after = this.getNow();
    if (!Number.isFinite(after) || after < now) builder.fail();
    clock.last = after;
    let timingCount = 0;
    for (const tracked of this.performanceAssets.values()) {
      if (++timingCount > MAX_ASSETS_PER_TAB) {
        builder.fail();
        return;
      }
      const expiry = Object.getOwnPropertyDescriptor(tracked, 'expiresAt');
      if (
        !expiry ||
        !Object.hasOwn(expiry, 'value') ||
        !Number.isFinite(expiry.value) ||
        expiry.value > now !== expiry.value > after
      )
        builder.fail();
    }
  }

  /** The tracked address has already passed the detector's route boundary. */
  hasCurrentHistoryRoute(pageUrl: string): boolean {
    return (
      this.started &&
      !this.historyScanActive &&
      !this.pendingRouteChange &&
      this.doc.URL === pageUrl &&
      this.lastDocumentUrl === pageUrl
    );
  }

  /** Reuse the current hidden document's retained snapshot and rearm its
   * network expiry as a scan would. Leave queued observer records untouched. */
  reuseCurrentHistoryScan(pageUrl: string): boolean {
    const previous = consumerReaders.get(this);
    if (previous) {
      previous.reentered = true;
      return false;
    }
    const append = this.historyAppend;
    const retained = append?.prior ?? this.consumedScan;
    const view = this.doc.defaultView;
    if (!retained || !view) return false;
    const reader = { reentered: false };
    consumerReaders.set(this, reader);
    const current = () => !reader.reentered &&
      (append ? this.historyAppend === append : this.consumedScan === retained) && this.doc.defaultView === view &&
      this.doc.visibilityState === 'hidden' && this.hasCurrentHistoryRoute(pageUrl) &&
      siteMediaRouteKey(pageUrl) === this.routeKey &&
      this.performanceTimingOverflow === undefined &&
      Object.is(this.options.frameId ?? 0, this.discoveryFrameId) &&
      this.options.now === undefined &&
      this.timer === undefined && !this.timerBackground && !this.scheduledIncrementalScan &&
      this.wakeScanSource === undefined && this.persistedLifecycle === undefined &&
      this.hasEmitted && this.emittedPageUrl === pageUrl && this.emittedPageTitle === this.doc.title &&
      this.emittedSnapshot.size === this.registry.size && this.registry.size < MAX_ASSETS_PER_TAB &&
      this.pageSnapshot.size + this.performanceAssets.size <= MAX_ASSETS_PER_TAB;
    try {
      if (!current()) return false;
      let wall = -Infinity;
      let monotonic = -Infinity;
      const expiryCurrent = () => {
        const at = view.performance.now();
        const now = this.getNow();
        if (!Number.isFinite(at) || !Number.isFinite(now) || at < monotonic || now < wall)
          return false;
        monotonic = at;
        wall = now;
        if (!this.performanceAssets.size) return true;
        if (this.performanceExpiryTimer === undefined) return false;
        for (const tracked of this.performanceAssets.values()) {
          if (tracked.routeKey !== this.routeKey || !Number.isFinite(tracked.expiresAt) ||
              tracked.expiresAt <= now) return false;
        }
        return true;
      };
      if (!expiryCurrent()) return false;
      for (const [id, asset] of this.registry) {
        const emitted = this.emittedSnapshot.get(id);
        if (emitted !== asset && (!emitted || assetSignature(emitted) !== assetSignature(asset)))
          return false;
      }
      if (!this.matchesCurrentScanInputs(retained, view, append) || !current() ||
          !this.matchesCurrentScanInputs(retained, view, append) || !current() || !expiryCurrent() || !current())
        return false;
      this.schedulePerformanceExpiry();
      return current() && expiryCurrent() && current();
    } catch {
      return false;
    } finally {
      consumerReaders.delete(this);
    }
  }

  /** Compare the inputs consumed by the old scan without producing the
   * broader diagnostic snapshots of registries, options and raw DOM fields. */
  private matchesCurrentScanInputs(expected: RetainedScanInputs, view: Window, append?: ObservedTimingAppend): boolean {
    const context = discoveryContextKey(this.doc);
    const roots = collectQueryableRoots(this.doc);
    if (context === undefined || roots.length > CONSUMER_MAX_GROUPS ||
        !observedRootsMatch(this.observers, roots) ||
        roots.some(hasStyleDependencies) !== this.hasStyleDependencies) return false;
    const consumed = createConsumerObservationBuilder();
    consumed.value('scan-context', context);
    consumed.value('scan-frame', this.options.frameId ?? 0);
    const failRead = () => consumed.fail();
    let groups = 0;
    for (const root of roots) {
      consumed.node('scan-root', root);
      for (const group of CANDIDATE_PASSES) {
        for (const element of root.querySelectorAll(group.selector)) {
          if (++groups > CONSUMER_MAX_GROUPS) return false;
          appendConsumedGroup(consumed, group, element, readCandidateGroup(group, element, this.doc, failRead));
        }
      }
    }
    let scripts = 0;
    for (const script of this.doc.querySelectorAll<HTMLScriptElement>('script:not([src])')) {
      if (++scripts > CONSUMER_MAX_GROUPS) return false;
      appendConsumedScript(consumed, script, script.textContent ?? '', peekInlineSiteMediaCache(script));
    }
    const explicit = Object.getOwnPropertyDescriptor(this.options, 'performanceEntries');
    if (explicit && !Object.hasOwn(explicit, 'value')) return false;
    if (!sampleScanTiming(explicit?.value ?? view.performance.getEntriesByType('resource'), consumed,
      undefined, (original, entry) => !this.isUnseenLateNativeTiming(original, entry.startTime), append))
      return false;
    consumed.value('scan-assets', this.getAssets());
    return matchesScanInputs(expected, consumed.finish()) && discoveryContextKey(this.doc) === context;
  }

  /**
   * Same-context History reconciliation still reads every live category and
   * performs timing/registry/publication work. Only admitted, exactly equal
   * candidate groups reuse normalization; this is not a quiet-checkpoint proof.
   */
  scanForSameRouteHistory(): MediaAsset[] {
    const context = discoveryContextKey(this.doc);
    if (
      !this.hasCurrentHistoryRoute(this.doc.URL) ||
      this.options.now != null ||
      siteMediaRouteKey(this.doc.URL) !== this.routeKey ||
      !Object.is(this.options.frameId ?? 0, this.discoveryFrameId) ||
      context == null ||
      !this.discoveryIndex.matchesContext(context)
    )
      return this.scanNow();
    const previous = this.consumedScan;
    const carry = previous && issuedFrameScanInputs.has(previous) && !this.persistedLifecycle
      ? {} : undefined;
    this.historyScanActive = true;
    try {
      const prepared = this.prepareSnapshot(true, false, carry);
      const assets = this.scanSnapshot(prepared);
      const fresh = this.consumedScan;
      // The completed History scan consumed exactly the original receipt's
      // inputs. Keep its identity, without bypassing discovery or publication.
      if (carry && previous && fresh && historyConsumedCarry.get(this) === carry &&
          prepared.history && this.scanOwner === prepared.owner && this.started &&
          this.doc.visibilityState === 'hidden' && !this.persistedLifecycle &&
          sameRetainedScanInputs(previous, fresh)) this.consumedScan = previous;
      return assets;
    } finally {
      if (carry && historyConsumedCarry.get(this) === carry) historyConsumedCarry.delete(this);
      this.historyScanActive = false;
    }
  }

  private retireConsumedScan(): void {
    this.consumedScan = undefined;
    this.historyAppend = undefined;
    if (this.historyScanActive) historyConsumedCarry.delete(this);
  }

  private prepareSnapshot(history: boolean, recordFrameInputs = false, carry?: object): PreparedMediaScan {
    // Only the admitted History read needs an identity. Nested ordinary scans
    // retire it without a lifetime counter or allocations on the default path.
    this.retireConsumedScan();
    const recordInputs =
      (recordFrameInputs || this.options.recordHistoryScanInputs === true) && this.doc.visibilityState === 'hidden';
    const owner = history || recordInputs ? {} : undefined;
    this.scanOwner = owner;
    if (history && recordInputs && carry) historyConsumedCarry.set(this, carry);
    let incremental = !history && this.scheduledIncrementalScan;
    this.scheduledIncrementalScan = false;
    // A complete synchronous snapshot also satisfies work queued before it.
    // Ordinary scans drain only at entry: mutations made while reading or by
    // consumers belong to the next snapshot. An admitted History read checks
    // its pending read-time records below and replays them authoritatively.
    if (this.timer != null) {
      this.doc.defaultView?.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timerBackground = false;
    this.wakeScanSource = undefined;
    for (const observer of this.observers.values()) {
      // Pending page records defeat this admission. The ordinary authoritative
      // path must satisfy them, not only the groups admitted by an older scan.
      if (this.invalidateDiscoveries(observer.takeRecords()) && history) history = false;
    }
    const routeChanged = this.synchronizeNavigation();
    let preparation: RouteScanPreparation | undefined;
    try {
      const candidate = routeScanPreparations?.get(this);
      if (candidate && typeof candidate.callback === 'function' && candidate.active === false)
        preparation = candidate;
    } catch {
      // Unknown optional coordination cannot remove ordinary snapshot work.
    }
    if ((routeChanged || this.pendingRouteChange) && this.started && preparation) {
      const current = preparation;
      let active = true;
      let resetUsed = false;
      current.active = true;
      try {
        current.callback(() => {
          if (active && !resetUsed) {
            resetUsed = true;
            // This source-owned call already owes a complete snapshot below.
            // Keep the actual current-time fence, not just the route watermark.
            this.resetMediaGeneration();
            history = false;
            incremental = false;
          } else this.resetForMediaChange();
        });
      } finally {
        active = false;
        current.active = false;
      }
    }
    return { history, owner, incremental, recordInputs };
  }

  private scanSnapshot(
    prepared: PreparedMediaScan,
    observeTiming?: (entries: readonly TimingInput[]) => void,
    observeConsumed?: (current: () => boolean) => void,
  ): MediaAsset[] {
    const { history, owner, incremental, recordInputs } = prepared;
    const discoveryContext = discoveryContextKey(this.doc);
    const frameId = this.options.frameId ?? 0;
    const consumed =
      recordInputs && discoveryContext !== undefined && owner === this.scanOwner
        ? createConsumerObservationBuilder()
        : undefined;
    consumed?.value('scan-context', discoveryContext);
    consumed?.value('scan-frame', frameId);
    const frameChanged = !Object.is(frameId, this.discoveryFrameId);
    this.discoveryFrameId = frameId;
    this.discoveryIndex.begin(
      discoveryContext ?? '',
      discoveryContext == null || frameChanged || (!incremental && !history),
    );
    const roots = collectQueryableRoots(this.doc);
    this.hasStyleDependencies = roots.some(hasStyleDependencies);
    this.observeRoots(roots);
    // DOM/link/manifest discoveries are a replaceable snapshot. Performance
    // discoveries live in a separate TTL registry so removing a DOM element does
    // not accidentally make a just-observed network request disappear.
    const pageAssets = scanQueryableRoots(
      this.doc,
      roots,
      {
        ...(this.options.frameId == null ? {} : { frameId: this.options.frameId }),
        ...(this.options.now ? { now: this.options.now } : {}),
        performanceEntries: [],
      },
      // Explicit/start scans are the authoritative reference path. The retained
      // index is also used by explicitly gated History scans; this keeps rescan()
      // cost equivalent to the pre-index full scanner and avoids caching partial
      // work when a caller requests a complete snapshot.
      discoveryContext != null && (history || incremental || !this.hasEmitted)
        ? this.discoveryIndex
        : undefined,
      history,
      consumed,
    );
    if (history) {
      let changedDuringRead = false;
      for (const observer of this.observers.values()) {
        const records = observer.takeRecords();
        this.invalidateDiscoveries(records);
        if (records.some((record) => mutationMayChangeMedia(record, this.hasStyleDependencies)))
          changedDuringRead = true;
      }
      if (
        owner !== this.scanOwner ||
        !this.started ||
        discoveryContext == null ||
        !this.discoveryIndex.matchesContext(discoveryContext) ||
        discoveryContext !== discoveryContextKey(this.doc) ||
        !Object.is(frameId, this.options.frameId ?? 0) ||
        changedDuringRead
      ) {
        // Never publish mixed old-context metadata or an already-read subtree
        // changed by a getter/reentrant read. One ordinary scan converges using
        // the existing semantics; mutations in that scan remain queued normally.
        this.scheduledIncrementalScan = false;
        return this.scanNow();
      }
    }
    this.pageSnapshot.clear();
    for (const asset of pageAssets) this.pageSnapshot.set(asset.id, asset);

    const performanceEntries =
      this.options.performanceEntries ??
      this.doc.defaultView?.performance.getEntriesByType('resource') ??
      [];
    const originals: TimingInput[] | undefined =
      consumed || (observeTiming && performanceEntries.length <= 512) ? [] : undefined;
    const sampled = originals ? sampleScanTiming(performanceEntries, consumed, originals) : undefined;
    const timing = sampled ?? performanceEntries;
    this.ingestPerformanceEntries(timing, sampled ? originals : undefined);
    if (this.performanceTimingOverflow) consumed?.fail();
    this.prunePerformanceAssets();
    this.rebuildRegistry();
    const assets = this.getAssets();
    this.consumedScan = undefined;
    consumed?.value('scan-assets', assets);
    this.schedulePerformanceExpiry();
    // Consumer exceptions must not strand retained network discoveries. Arm
    // maintenance first; a consumer that stops the detector cancels it normally.
    this.emitIfChanged(assets, true);
    if (observeTiming && sampled && owner === this.scanOwner && this.started) {
      try { observeTiming(sampled); } catch { /* Observation is optional. */ }
    }
    if (consumed && owner === this.scanOwner && this.started) {
      try {
        const proof = consumed.finish();
        if (
          proof.complete &&
          discoveryContextKey(this.doc) === discoveryContext &&
          Object.is(frameId, this.options.frameId ?? 0)
        ) {
          const references = new WeakMap<object, WeakRef<object>>();
          const identities = proof.identities.map((identity) => {
            const previous = references.get(identity);
            if (previous) return previous;
            const reference = new WeakRef(identity);
            references.set(identity, reference);
            return reference;
          });
          if (owner === this.scanOwner && this.started) {
            const retained = { values: proof.values, identities };
            this.consumedScan = retained;
            if (observeConsumed) {
              // Keep a later observation tied to this scan, without retaining
              // the inputs of a superseded scan through the callback.
              const reference = new WeakRef(retained);
              const read = MediaDetector.prototype.readConsumerObservation;
              observeConsumed(() => {
                const expected = reference.deref();
                return expected !== undefined && this.consumedScan === expected &&
                  this.readConsumerObservation === read && read.call(this, true).complete &&
                  this.consumedScan === expected;
              });
              if (this.consumedScan === retained) issuedFrameScanInputs.add(retained);
            }
          }
        }
      } catch {
        // Optional evidence failure leaves the completed scan and its publication intact.
      }
    }
    return assets;
  }

  rescan(): MediaAsset[] {
    return this.scanNow();
  }

  /** Task/playback admission must not wait behind previously queued idle work. */
  refreshActivity(): void {
    this.scheduleNavigationPoll();
    if (this.timerBackground && !this.isBackgroundIdle()) this.scheduleScan(true);
  }

  /** Reset route-scoped discoveries while preserving the current document's timing origin. */
  markNavigation(): void {
    this.synchronizeNavigation();
    this.scheduleScan(true);
  }

  /**
   * Start a fresh discovery generation when the active player changes without a
   * URL/route change. Resource Timing is document-scoped, so its buffer still
   * contains the previous video's requests unless we advance an explicit
   * boundary here. DOM and inline-manifest assets are rebuilt immediately from
   * the current page; only ambiguous pre-boundary performance entries are
   * discarded.
   */
  resetForMediaChange(): MediaAsset[] {
    this.resetMediaGeneration();
    return this.scanNow();
  }

  private resetMediaGeneration(): void {
    const view = this.doc.defaultView;
    if (this.timer != null) {
      view?.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.wakeScanSource = undefined;
    if (this.performanceExpiryTimer != null) {
      view?.clearTimeout(this.performanceExpiryTimer);
      this.performanceExpiryTimer = undefined;
    }

    this.registry.clear();
    this.retireConsumedScan();
    this.pageSnapshot.clear();
    this.performanceAssets.clear();
    this.resetPerformanceDedupe();

    const currentTiming = view?.performance.now();
    const boundary = Math.max(
      this.performanceWatermark,
      typeof currentTiming === 'number' && Number.isFinite(currentTiming) ? currentTiming : 0,
    );
    this.performanceWatermark = boundary;
    this.performanceSince = nextPerformanceBoundary(boundary);
    this.lateNativeTimingSince = Number.isFinite(currentTiming) ? this.performanceSince : undefined;
  }

  getAssets(): MediaAsset[] {
    // rebuildRegistry owns ordering and the cap. Copy its values once to preserve
    // caller array isolation without recapping an already bounded snapshot.
    return [...this.registry.values()];
  }

  stop(options: { discardSnapshot?: boolean } = {}): void {
    try {
      this.stopObservations();
    } finally {
      // Pausing discovery keeps the readable snapshot. A final Agent teardown
      // has no consumer for these retained maps, even if native cleanup fails.
      if (options.discardSnapshot) {
        this.registry.clear();
        this.pageSnapshot.clear();
        this.performanceAssets.clear();
        this.resetPerformanceDedupe();
        this.seenNativeTiming = new WeakSet();
        this.emittedSnapshot.clear();
        this.hasEmitted = false;
        this.pendingRouteChange = false;
        this.emittedPageUrl = '';
        this.emittedPageTitle = '';
      }
    }
  }

  private stopObservations(): void {
    this.started = false;
    this.retireConsumedScan();
    const errors: unknown[] = [];
    const attempt = (operation: () => void): void => {
      try {
        operation();
      } catch (error) {
        errors.push(error);
      }
    };
    this.discoveryIndex.clear();
    this.timerBackground = false;
    this.wakeScanSource = undefined;
    this.persistedLifecycle = undefined;
    this.scheduledIncrementalScan = false;
    for (const [root, observer] of this.observers) {
      // Retire ownership first so a retained old callback cannot rejoin a
      // restarted detector even when native teardown reports an error.
      this.observers.delete(root);
      attempt(() => observer.disconnect());
      attempt(() => root.removeEventListener('load', this.handleResourceLoad, true));
    }
    this.hasStyleDependencies = false;
    const performanceObserver = this.performanceObserver;
    this.performanceObserver = undefined;
    if (performanceObserver) attempt(() => performanceObserver.disconnect());
    if (this.timer != null) {
      const timer = this.timer;
      this.timer = undefined;
      attempt(() => this.doc.defaultView?.clearTimeout(timer));
    }
    if (this.performanceExpiryTimer != null) {
      const timer = this.performanceExpiryTimer;
      this.performanceExpiryTimer = undefined;
      attempt(() => this.doc.defaultView?.clearTimeout(timer));
    }
    if (this.navigationPollTimer != null) {
      const timer = this.navigationPollTimer;
      this.navigationPollTimer = undefined;
      attempt(() => this.doc.defaultView?.clearTimeout(timer));
    }
    this.stopObservingNavigation(attempt);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1)
      throw new AggregateError(errors, 'Detector teardown failed', { cause: errors[0] });
  }

  private getNow(): number {
    return (this.options.now ?? Date.now)();
  }

  private rebuildRegistry(): void {
    const fresh = new Map<string, MediaAsset>();
    const combine = (asset: MediaAsset): void => {
      const current = fresh.get(asset.id);
      fresh.set(asset.id, current ? mergeMediaAssets(current, asset) : asset);
    };
    for (const asset of this.pageSnapshot.values()) combine(asset);
    for (const tracked of this.performanceAssets.values()) combine(tracked.asset);

    const retained = [...fresh.values()]
      .map((asset) => {
        const previous = this.registry.get(asset.id);
        if (!previous) return asset;
        // `fresh` already combines every currently alive DOM/performance source.
        // Merging the old registry again resurrects removed MIME/poster/geometry
        // and expired network sizes. Only first-discovery time crosses snapshots.
        return {
          ...asset,
          discoveredAt: previous.discoveredAt,
        };
      })
      .sort(
        (left, right) => right.discoveredAt - left.discoveredAt || left.id.localeCompare(right.id),
      )
      .slice(0, MAX_ASSETS_PER_TAB);

    this.registry.clear();
    for (const asset of retained) this.registry.set(asset.id, asset);
  }

  private emitIfChanged(assets: MediaAsset[] = this.getAssets(), isolatePublished = false): void {
    const added: MediaAsset[] = [];
    const updated: MediaAsset[] = [];
    const removed: MediaAsset[] = [];

    for (const asset of assets) {
      const previous = this.emittedSnapshot.get(asset.id);
      if (!previous) added.push(asset);
      else if (assetSignature(previous) !== assetSignature(asset)) updated.push(asset);
    }
    for (const previous of this.emittedSnapshot.values()) {
      if (!this.registry.has(previous.id)) removed.push(previous);
    }

    const changed =
      !this.hasEmitted ||
      this.pendingRouteChange ||
      this.emittedPageUrl !== this.doc.URL ||
      this.emittedPageTitle !== this.doc.title ||
      added.length > 0 ||
      updated.length > 0 ||
      removed.length > 0;
    if (!changed) return;

    const routeChanged = this.pendingRouteChange;
    this.pendingRouteChange = false;
    this.hasEmitted = true;
    this.emittedPageUrl = this.doc.URL;
    this.emittedPageTitle = this.doc.title;
    this.emittedSnapshot.clear();
    for (const asset of assets) this.emittedSnapshot.set(asset.id, asset);
    // A scan returns its array to its caller. Copy for callback ownership only
    // when a change is actually published, including URL/title-only changes.
    const published = isolatePublished ? assets.slice() : assets;
    this.options.onChange?.(published);
    this.options.onDiff?.({ assets: published, added, updated, removed, routeChanged });
  }

  private isBackgroundIdle(): boolean {
    try {
      return this.doc.visibilityState === 'hidden' && this.options.isBackgroundIdle?.() === true;
    } catch {
      return false;
    }
  }

  private scheduleScan(urgent = false, source?: WakeScanSource): void {
    const view = this.doc.defaultView;
    if (!this.started || !view) return;
    const background = !urgent && this.isBackgroundIdle();
    let delay = background
      ? Math.max(BACKGROUND_IDLE_SCAN_MS, this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
      : (this.options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    if (this.timer != null) {
      // Even if the existing deadline stays, a new independent admission
      // makes the timer ineligible for visibility-only retirement/transfer.
      if (this.wakeScanSource !== source) source = undefined;
      this.wakeScanSource = source;
      if (!this.timerBackground || background) return;
      // An upgrade near the original deadline must not postpone that deadline.
      delay = Math.min(delay, Math.max(0, this.timerDeadline - view.performance.now()));
      view.clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timerBackground = background;
    this.wakeScanSource = source;
    this.timerDeadline = view.performance.now() + delay;
    const timer = view.setTimeout(() => {
      // Cancellation can fail during teardown. A surviving old callback must
      // not clear or execute work owned by a restarted/replaced timer.
      if (this.timer !== timer) return;
      this.timer = undefined;
      this.timerBackground = false;
      const wakeSource = this.wakeScanSource;
      this.wakeScanSource = undefined;
      if (this.started) {
        if (wakeSource === 'history-route-tail' && this.doc.visibilityState === 'visible') {
          try {
            if (this.options.runHistoryTailIntegrity?.() === true) return;
          } catch {
            // Failed ownership transfer leaves the ordinary scan due.
          }
          if (!this.started) return;
        }
        if (this.persistedLifecycle === 'waiting' && this.doc.visibilityState === 'visible') {
          this.persistedLifecycle = undefined;
          if (wakeSource === 'persisted-resume') {
            this.persistedLifecycle = 'claimed';
            try {
              if (this.options.runPersistedResume?.() === true) return;
            } catch {
              // Unknown resume ownership keeps ordinary Detector discovery.
            }
            if (this.persistedLifecycle === 'claimed') this.persistedLifecycle = undefined;
            if (!this.started) return;
          }
        }
        this.scheduledIncrementalScan = true;
        try {
          this.scanNow();
        } finally {
          this.scheduledIncrementalScan = false;
        }
      }
    }, delay);
    this.timer = timer;
  }

  private invalidateDiscoveries(records: readonly MutationRecord[]): boolean {
    // Bound subtree invalidation work without retaining an unbounded dirty-node
    // queue. Overflow safely drops the index, not any discoverable resources.
    let subtrees = 0;
    let hasPageMutation = false;
    for (const record of records) {
      if (isExtensionUiMutation(record)) continue;
      hasPageMutation = true;
      if (record.type === 'attributes' && isElementNode(record.target))
        this.discoveryIndex.invalidateForAttribute(record.target);
      if (record.type !== 'childList') continue;
      // Do not copy the entire native batch before enforcing the subtree cap.
      // Preserve added-before-removed order and stop consuming at overflow.
      for (const nodes of [record.addedNodes, record.removedNodes]) {
        for (const node of nodes) {
          if (++subtrees > 32) {
            this.discoveryIndex.clear();
            return true;
          }
          this.discoveryIndex.invalidateSubtree(node);
        }
      }
    }
    return hasPageMutation;
  }

  private observeRoots(queryRoots: readonly QueryRoot[]): void {
    if (!this.started) return;
    if (observedRootsMatch(this.observers, queryRoots)) return;
    const roots = new Set(queryRoots);
    for (const [root, observer] of this.observers) {
      if (roots.has(root)) continue;
      observer.disconnect();
      root.removeEventListener('load', this.handleResourceLoad, true);
      this.observers.delete(root);
    }
    for (const root of roots) {
      if (this.observers.has(root)) continue;
      const Observer = this.doc.defaultView?.MutationObserver ?? MutationObserver;
      const observer = new Observer((records) => {
        if (!this.started || this.observers.get(root) !== observer) return;
        // Owned UI mutations cannot alter page discoveries. Decide ownership
        // while invalidating, before enumerating live stylesheet dependencies.
        // Mixed records and overflow still take the conservative page path.
        if (!this.invalidateDiscoveries(records)) return;
        // CSSOM adoption does not emit a DOM mutation. Check the live lists as
        // well as the last scan's node-based result before filtering records.
        const styled =
          this.hasStyleDependencies ||
          [...this.observers.keys()].some(
            (knownRoot) => knownRoot.styleSheets?.length || knownRoot.adoptedStyleSheets?.length,
          );
        if (records.some((record) => mutationMayChangeMedia(record, styled))) this.scheduleScan();
      });
      observer.observe(root, {
        attributes: true,
        // An attribute allowlist misses page-defined CSS selectors. Unstyled
        // pages still filter non-media attributes in the callback above.
        childList: true,
        characterData: true,
        subtree: true,
      });
      this.observers.set(root, observer);
      root.addEventListener('load', this.handleResourceLoad, true);
    }
  }

  private resetPerformanceDedupe(): void {
    this.seenPerformanceEntries.clear();
    this.seenPerformanceKeyUnits = 0;
    this.performanceTimingOverflow = undefined;
  }

  private rememberPerformanceKey(key: string, startTime: number): boolean {
    if (
      this.seenPerformanceEntries.size >= MAX_ASSETS_PER_TAB ||
      this.seenPerformanceKeyUnits + key.length > MAX_PERFORMANCE_KEY_UNITS
    ) return false;
    this.seenPerformanceEntries.set(key, startTime);
    this.seenPerformanceKeyUnits += key.length;
    return true;
  }

  private isUnseenLateNativeTiming(original: TimingInput, startTime: number): boolean {
    const floor = this.lateNativeTimingSince;
    if (floor === undefined || startTime >= this.performanceWatermark ||
        startTime < floor || startTime < this.performanceSince) return false;
    const NativeResource = this.doc.defaultView?.PerformanceResourceTiming;
    return Boolean(NativeResource && original instanceof NativeResource && !this.seenNativeTiming.has(original));
  }

  private ingestPerformanceEntries(
    entries: readonly TimingInput[],
    originals?: readonly TimingInput[],
    append?: ObservedTimingAppend,
  ): boolean {
    const now = this.getNow();
    const ttl = Math.max(1, this.options.performanceTtlMs ?? DEFAULT_PERFORMANCE_TTL_MS);
    const before = this.performanceWatermark;
    const NativeResource = this.doc.defaultView?.PerformanceResourceTiming;
    // Entries outside the exact ledger still dedupe within this batch. Only
    // the greatest timestamp can need evidence across calls.
    let pending: Map<string, PendingPerformanceKey> | undefined;
    let watermark = before;
    let changed = false;
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]!;
      const startTime = entry.startTime;
      // Invalid clocks cannot authorize route inclusion or be retained as
      // deduplication keys: NaN would survive every watermark comparison.
      if (!Number.isFinite(startTime)) continue;
      watermark = Math.max(watermark, startTime);
      if (startTime < this.performanceSince || !entry.name) continue;
      const original = originals?.[index] ?? entry;
      const lateNative = startTime < before;
      if (lateNative && !this.isUnseenLateNativeTiming(original, startTime)) continue;
      if (NativeResource && original instanceof NativeResource) this.seenNativeTiming.add(original);
      const entryKey = performanceEntryKey(entry, startTime);
      if (this.seenPerformanceEntries.has(entryKey)) continue;
      const queued = pending?.get(entryKey);
      let expiresAt = now + ttl;
      let detachedOverflow = false;
      if (queued || startTime !== before || !this.rememberPerformanceKey(entryKey, startTime)) {
        const overflow = startTime === before ? this.performanceTimingOverflow : undefined;
        const nativeOverflow = overflow && NativeResource && original instanceof NativeResource;
        // A detached copy cannot consume the equal native receipt in the same
        // batch, even if that copy was admitted with a shorter lifetime.
        if (queued && !(queued.detachedOverflow && nativeOverflow)) {
          if (original !== queued.original) (queued.duplicates ??= []).push(original);
          continue;
        }
        if (overflow && !nativeOverflow) {
          // A detached copy beyond the exact budget cannot prove a new receipt.
          // Admit it within the original overflow window without renewing that window.
          expiresAt = Math.min(expiresAt, overflow.detachedExpiresAt);
          if (overflow.detachedExpired || expiresAt <= now) continue;
          detachedOverflow = true;
        }
        (pending ??= new Map()).set(entryKey, { startTime, original, detachedOverflow });
        if (overflow?.nativeEntries.has(original)) continue;
      }
      if (append && this.consumedScan !== append.prior) append = undefined;
      this.retireConsumedScan();

      // Each timing entry produces at most one candidate. Avoid two temporary
      // arrays (including for unrelated requests) on the streaming hot path.
      const candidate = performanceCandidate(entry, this.performanceSince, startTime);
      if (append && !candidate && startTime > before) this.historyAppend = append;
      if (candidate) {
        const raw = candidateToAsset(candidate, this.doc, this.options.frameId ?? 0, now);
        const asset = raw ? referenceInlineImage(raw, this.doc) : undefined;
        if (!asset) continue;
        const previous = this.performanceAssets.get(asset.id);
        const merged = previous ? mergeMediaAssets(previous.asset, asset) : asset;
        this.performanceAssets.set(asset.id, {
          asset: merged,
          expiresAt: (lateNative || detachedOverflow) && previous
            ? Math.max(previous.expiresAt, expiresAt) : expiresAt,
          routeKey: this.routeKey,
        });
        // A new timing entry may only renew the same resource's TTL. Keep that
        // renewal, but do not copy/sort the whole registry or rescan page styles
        // unless the observable resource metadata actually changed.
        if (!previous || assetSignature(previous.asset) !== assetSignature(merged)) changed = true;
      }
    }

    if (this.performanceAssets.size > MAX_ASSETS_PER_TAB) {
      const retained = [...this.performanceAssets.values()]
        .sort(
          (left, right) =>
            right.asset.discoveredAt - left.asset.discoveredAt || right.expiresAt - left.expiresAt,
        )
        .slice(0, MAX_ASSETS_PER_TAB);
      this.performanceAssets.clear();
      for (const tracked of retained) this.performanceAssets.set(tracked.asset.id, tracked);
    }
    // Keep the original boundary throughout the batch so a newer entry does
    // not hide an older sibling. All finite entries advance the watermark.
    if (before !== watermark) {
      this.resetPerformanceDedupe();
      this.performanceWatermark = watermark;
      const carry = append && this.historyAppend === append;
      this.retireConsumedScan();
      if (carry) this.historyAppend = append;
    }
    if (pending) {
      for (const [key, { startTime, original, duplicates }] of pending) {
        if (startTime !== watermark) continue;
        if (before !== watermark && this.rememberPerformanceKey(key, startTime)) continue;
        const overflow = (this.performanceTimingOverflow ??= {
          detachedExpiresAt: now + ttl,
          detachedExpired: false,
          nativeEntries: new WeakSet(),
        });
        if (NativeResource) {
          if (original instanceof NativeResource) overflow.nativeEntries.add(original);
          for (const duplicate of duplicates ?? []) {
            if (duplicate instanceof NativeResource) overflow.nativeEntries.add(duplicate);
          }
        }
      }
    }
    return changed;
  }

  private prunePerformanceAssets(): boolean {
    const now = this.getNow();
    const overflow = this.performanceTimingOverflow;
    if (overflow && now >= overflow.detachedExpiresAt) overflow.detachedExpired = true;
    let changed = false;
    for (const [id, tracked] of this.performanceAssets) {
      if (tracked.routeKey !== this.routeKey || tracked.expiresAt <= now) {
        this.retireConsumedScan();
        this.performanceAssets.delete(id);
        changed = true;
      }
    }
    return changed;
  }

  private schedulePerformanceExpiry(): void {
    const view = this.doc.defaultView;
    if (!view) return;
    if (this.performanceExpiryTimer != null) {
      view.clearTimeout(this.performanceExpiryTimer);
      this.performanceExpiryTimer = undefined;
    }
    if (!this.started) return;
    let nearest = Number.POSITIVE_INFINITY;
    for (const tracked of this.performanceAssets.values()) {
      nearest = Math.min(nearest, tracked.expiresAt);
    }
    if (!Number.isFinite(nearest)) return;
    const delay = Math.max(1, Math.min(2_147_483_647, nearest - this.getNow()));
    const timer = view.setTimeout(() => {
      if (this.performanceExpiryTimer !== timer) return;
      this.performanceExpiryTimer = undefined;
      if (!this.started) return;
      this.prunePerformanceAssets();
      this.rebuildRegistry();
      this.schedulePerformanceExpiry();
      this.emitIfChanged();
    }, delay);
    this.performanceExpiryTimer = timer;
  }

  private observePerformance(): void {
    const Observer = this.doc.defaultView?.PerformanceObserver;
    if (!Observer) return;
    try {
      const observer = new Observer((list) => {
        if (!this.started || this.performanceObserver !== observer) return;
        const entries = list.getEntries();
        const routeChanged = this.synchronizeNavigation(entries);
        let append: ObservedTimingAppend | undefined;
        let sample: TimingInput | undefined;
        const prior = this.consumedScan;
        if (prior && !routeChanged && entries.length === 1 &&
            this.routeKey.startsWith('bilibili:') && !consumerReaders.has(this)) {
          try {
            const entry = entries[0]!;
            const Native = this.doc.defaultView?.PerformanceResourceTiming;
            if (Native && entry instanceof Native && this.doc.visibilityState === 'hidden' &&
                !Object.hasOwn(this.options, 'performanceEntries')) {
              // Use the same values for ordinary ingestion and the optional
              // comparison, even if the first URL is a real media candidate.
              sample = readTimingInput(entry);
              if (sample && sample.entryType === 'resource' && sample.name.length <= 4096 &&
                  /^https:\/\/api\.bilibili\.com\/x\/player\/(?:wbi\/)?playurl\?/u.test(sample.name) &&
                  (sample.initiatorType === 'fetch' || sample.initiatorType === 'xmlhttprequest') &&
                  !performanceCandidate(sample, 0) && this.consumedScan === prior)
                append = { prior, original: new WeakRef(entry), sample };
            }
          } catch { /* Fall back to ordinary ingestion without local reuse. */ }
        }
        const performanceChanged = sample
          ? this.ingestPerformanceEntries([sample], entries, append)
          : this.ingestPerformanceEntries(entries);
        const expired = this.prunePerformanceAssets();
        // Unrelated/duplicate resource callbacks still advance the watermark
        // and prune TTLs, but need not copy/merge/sort the entire media registry.
        if (routeChanged || performanceChanged || expired) this.rebuildRegistry();
        // PerformanceObserver callbacks can be extremely bursty on segmented
        // streams. Coalesce them with DOM mutations into one snapshot scan.
        // A routine network discovery is not evidence of active playback or
        // a task. Honor the Agent's idle proof just as DOM work does; otherwise
        // buffering on paused hidden pages bypasses the 2s merge window.
        // Navigation still needs immediate generation reconciliation, and
        // playback/task admission promotes pending work via refreshActivity.
        if (routeChanged || performanceChanged) this.scheduleScan(routeChanged);
      });
      this.performanceObserver = observer;
      try {
        this.performanceObserver.observe({ type: 'resource', buffered: true });
      } catch {
        this.performanceObserver.observe({ entryTypes: ['resource'] });
      }
    } catch {
      this.performanceObserver?.disconnect();
      this.performanceObserver = undefined;
    }
  }

  private synchronizeNavigation(entries?: readonly PerformanceEntry[]): boolean {
    const nextUrl = this.doc.URL;
    const nextRouteKey = siteMediaRouteKey(nextUrl);
    const routeChanged = nextRouteKey !== this.routeKey;
    if (!routeChanged && nextUrl === this.lastDocumentUrl) return false;

    this.retireConsumedScan();
    this.lastDocumentUrl = nextUrl;
    // The first observer batch can straddle a route change. A late completion
    // needs a start after the observed navigation boundary, not its batch minimum.
    let now: number | undefined;
    try {
      now = this.doc.defaultView?.performance?.now?.();
    } catch {
      // An unavailable optional clock only disables late native admission.
    }
    this.lateNativeTimingSince = typeof now === 'number' && Number.isFinite(now)
      ? nextPerformanceBoundary(Math.max(this.lateNativeTimingSince ?? 0, now)) : undefined;
    if (!routeChanged) return false;

    this.registry.clear();
    this.pageSnapshot.clear();
    this.performanceAssets.clear();
    this.resetPerformanceDedupe();
    this.routeKey = nextRouteKey;
    this.pendingRouteChange = true;
    const firstCurrentEntry = entries ? firstEntryStartTime(entries) : undefined;
    // When the observer is the first code to notice an SPA URL change, its entries are
    // already older than performance.now(). Use the first entry as the inclusive cutoff.
    this.performanceSince = firstCurrentEntry ?? nextPerformanceBoundary(this.performanceWatermark);
    return true;
  }

  private readonly handleNavigationSignal = (): void => {
    this.synchronizeNavigation();
    this.scheduleScan(true);
  };

  private readonly pollNavigation = (): void => {
    // Page-world History API calls may be invisible to an isolated extension
    // world. Poll only the cheap URL string and never rescan an unchanged page.
    if (this.doc.URL === this.lastDocumentUrl) return;
    this.synchronizeNavigation();
    this.scheduleScan(true);
  };

  private scheduleNavigationPoll(): void {
    const view = this.doc.defaultView;
    if (!this.started || !view) return;
    const background = this.isBackgroundIdle();
    const normalDelay = Math.max(100, this.options.navigationPollMs ?? DEFAULT_NAVIGATION_POLL_MS);
    let delay = background ? Math.max(BACKGROUND_IDLE_SCAN_MS, normalDelay) : normalDelay;
    if (this.navigationPollTimer != null) {
      if (this.navigationPollBackground === background) return;
      // Promoting activity must not push an already imminent fallback later.
      if (!background)
        delay = Math.min(delay, Math.max(0, this.navigationPollDeadline - view.performance.now()));
      view.clearTimeout(this.navigationPollTimer);
      this.navigationPollTimer = undefined;
    }
    this.navigationPollBackground = background;
    this.navigationPollDeadline = view.performance.now() + delay;
    const timer = view.setTimeout(() => {
      // A callback retained across stop/restart cannot retire the new timer.
      if (this.navigationPollTimer !== timer) return;
      this.navigationPollTimer = undefined;
      if (!this.started) return;
      try {
        this.pollNavigation();
      } finally {
        // Re-evaluate document-owned activity on every fallback. No interval
        // or second timer survives stop, and unchanged URLs never scan.
        this.scheduleNavigationPoll();
      }
    }, delay);
    this.navigationPollTimer = timer;
  }

  private readonly handleMediaLifecycle = (event: Event): void => {
    const target = event.target;
    if (isElementNode(target) && target.matches('video, audio, source')) {
      this.scheduleNavigationPoll();
      this.scheduleScan(true);
    }
  };

  private readonly handleResourceLoad = (event: Event): void => {
    const target = event.target;
    if (
      isElementNode(target) &&
      !isExtensionUiNode(target) &&
      target.matches('img, link[rel~="stylesheet"]')
    )
      this.scheduleScan();
  };

  private readonly handleResize = (): void => {
    this.scheduleScan();
  };

  private readonly handlePageHide = (event: PageTransitionEvent): void => {
    if (!this.started || !event.persisted || !this.options.runPersistedResume) return;
    this.retireConsumedScan();
    this.persistedLifecycle = 'waiting';
    const view = this.doc.defaultView;
    if (view && this.wakeScanSource === 'hidden-visibility' && this.timer != null) {
      const timer = this.timer;
      this.timer = undefined;
      this.timerBackground = false;
      this.wakeScanSource = undefined;
      try {
        view.clearTimeout(timer);
      } catch {
        // The timer callback checks its identity before doing work.
      }
    }
  };

  private readonly handlePageResume = (event: Event): void => {
    this.scheduleNavigationPoll();
    if (!this.options.runPersistedResume) {
      this.scheduleScan(true);
      return;
    }
    const visibilityEvent = event.type === 'visibilitychange';
    const persistedShow =
      event.type === 'pageshow' && 'persisted' in event && event.persisted === true;
    if (visibilityEvent && this.doc.visibilityState === 'hidden') {
      if (this.persistedLifecycle === 'waiting') {
        if (this.timer != null) this.scheduleScan(true, this.wakeScanSource);
        return;
      }
      this.persistedLifecycle = undefined;
      this.scheduleScan(true, 'hidden-visibility');
    } else if (visibilityEvent || persistedShow) {
      if (this.persistedLifecycle === 'claimed') return;
      this.scheduleScan(
        true,
        this.persistedLifecycle === 'waiting' ? 'persisted-resume' : undefined,
      );
    } else {
      this.scheduleScan(true);
    }
  };

  private observeNavigation(): void {
    const view = this.doc.defaultView;
    if (!view) return;
    view.addEventListener('popstate', this.handleNavigationSignal);
    view.addEventListener('hashchange', this.handleNavigationSignal);
    view.addEventListener('resize', this.handleResize);
    view.addEventListener('pageshow', this.handlePageResume);
    if (this.options.runPersistedResume) view.addEventListener('pagehide', this.handlePageHide);
    this.doc.addEventListener('visibilitychange', this.handlePageResume);
    this.doc.addEventListener('play', this.handleMediaLifecycle, true);
    this.doc.addEventListener('pause', this.handleMediaLifecycle, true);
    for (const eventName of SITE_NAVIGATION_EVENTS) {
      this.doc.addEventListener(eventName, this.handleNavigationSignal);
    }
    this.doc.addEventListener('loadedmetadata', this.handleMediaLifecycle, true);
    this.doc.addEventListener('durationchange', this.handleMediaLifecycle, true);
    this.doc.addEventListener('emptied', this.handleMediaLifecycle, true);

    const historyTarget = view.history;
    this.historyTarget = historyTarget;
    // Page code may wrap ours later. Such wrappers must remain callable after
    // stop, but must not retain a live notification callback to this detector.
    const notification: NonNullable<MediaDetector['historyNotification']> = {
      notify: (previousUrl) => {
        this.synchronizeNavigation();
        const routeTail =
          previousUrl !== undefined &&
          previousUrl !== this.doc.URL &&
          siteMediaRouteKey(previousUrl) !== this.routeKey;
        this.scheduleScan(true, routeTail ? 'history-route-tail' : undefined);
      },
    };
    const tracksHistoryTail = this.options.runHistoryTailIntegrity !== undefined;
    this.historyNotification = notification;
    try {
      const original = historyTarget.pushState;
      const wrapper: History['pushState'] = (
        data: unknown,
        unused: string,
        url?: string | URL | null,
      ): void => {
        const previousUrl =
          tracksHistoryTail && notification.notify ? view.location.href : undefined;
        original.call(historyTarget, data, unused, url);
        notification.notify?.(previousUrl);
      };
      this.originalPushState = original;
      this.pushStateWrapper = wrapper;
      historyTarget.pushState = wrapper;
    } catch {
      this.originalPushState = undefined;
      this.pushStateWrapper = undefined;
    }
    try {
      const original = historyTarget.replaceState;
      const wrapper: History['replaceState'] = (
        data: unknown,
        unused: string,
        url?: string | URL | null,
      ): void => {
        const previousUrl =
          tracksHistoryTail && notification.notify ? view.location.href : undefined;
        original.call(historyTarget, data, unused, url);
        notification.notify?.(previousUrl);
      };
      this.originalReplaceState = original;
      this.replaceStateWrapper = wrapper;
      historyTarget.replaceState = wrapper;
    } catch {
      this.originalReplaceState = undefined;
      this.replaceStateWrapper = undefined;
    }

    this.scheduleNavigationPoll();
  }

  private stopObservingNavigation(attempt: (operation: () => void) => void): void {
    if (this.historyNotification) this.historyNotification.notify = undefined;
    this.historyNotification = undefined;
    const view = this.doc.defaultView;
    if (view) {
      attempt(() => view.removeEventListener('popstate', this.handleNavigationSignal));
      attempt(() => view.removeEventListener('hashchange', this.handleNavigationSignal));
      attempt(() => view.removeEventListener('resize', this.handleResize));
      attempt(() => view.removeEventListener('pageshow', this.handlePageResume));
      if (this.options.runPersistedResume)
        attempt(() => view.removeEventListener('pagehide', this.handlePageHide));
    }
    for (const eventName of SITE_NAVIGATION_EVENTS) {
      attempt(() => this.doc.removeEventListener(eventName, this.handleNavigationSignal));
    }
    attempt(() => this.doc.removeEventListener('loadedmetadata', this.handleMediaLifecycle, true));
    attempt(() => this.doc.removeEventListener('durationchange', this.handleMediaLifecycle, true));
    attempt(() => this.doc.removeEventListener('emptied', this.handleMediaLifecycle, true));
    attempt(() => this.doc.removeEventListener('visibilitychange', this.handlePageResume));
    attempt(() => this.doc.removeEventListener('play', this.handleMediaLifecycle, true));
    attempt(() => this.doc.removeEventListener('pause', this.handleMediaLifecycle, true));

    if (this.historyTarget) {
      try {
        if (
          this.pushStateWrapper &&
          this.originalPushState &&
          this.historyTarget.pushState === this.pushStateWrapper
        ) {
          this.historyTarget.pushState = this.originalPushState;
        }
      } catch {
        // Another isolated-world script may own the current wrapper.
      }
      try {
        if (
          this.replaceStateWrapper &&
          this.originalReplaceState &&
          this.historyTarget.replaceState === this.replaceStateWrapper
        ) {
          this.historyTarget.replaceState = this.originalReplaceState;
        }
      } catch {
        // Another isolated-world script may own the current wrapper.
      }
    }
    this.historyTarget = undefined;
    this.originalPushState = undefined;
    this.originalReplaceState = undefined;
    this.pushStateWrapper = undefined;
    this.replaceStateWrapper = undefined;
  }
}
import { referenceInlineImage } from './inline-images';
