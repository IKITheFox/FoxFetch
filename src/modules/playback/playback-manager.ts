import { DEFAULT_SETTINGS } from '../../shared/constants';
import { observedRootsMatch } from '../../shared/observed-roots';
import {
  isExtensionUiHost,
  isExtensionUiMutation,
  isExtensionUiNode,
} from '../../shared/extension-ui-ownership';
import type {
  ActiveMediaFingerprint,
  MediaElementInfo,
  PlaybackCommand,
  PlaybackCommandResult,
  PlaybackSettings,
} from '../../shared/types';
import { clampRate, stableId } from '../../shared/utils';
import { collectQueryableRoots } from '../detector';
import { siteMediaRouteKey } from '../detector/site-media';
import { isYouTubePage } from '../youtube/inspection';
import {
  createConsumerObservationBuilder,
  matchesConsumerObservation,
  type ConsumerObservation,
  type ConsumerObservationInput,
} from '../detector/consumer-observation';
import {
  TemporaryTransport,
  type TemporaryTransportDirection,
  type TemporaryTransportResult,
} from './temporary-transport';

interface TrackedMedia {
  elementId: string;
  lifecycleGeneration: number;
  emptiedGeneration: number;
  sourceIdentity: string;
  /** Route on which this DOM/source lifecycle was admitted. */
  ownerRouteKey: string;
  /** Route session on which this DOM/source lifecycle was admitted. */
  ownerRouteGeneration: number;
  awaitingMetadata: boolean;
  /** A fresh post-route MediaSource object URL is safe to bind before it contains metadata. */
  preMetadataRouteAdmission: boolean;
  /** Last fully settled lifecycle that may have raced just before a route edge. */
  lastSettledLifecycleAt: number;
  lastSettledLifecycleGeneration: number;
  lastSettledLifecycleRouteGeneration: number;
  lastActiveAt: number;
  lastTimeUpdateAt: number;
  lockWindowStartedAt: number;
  lockCorrections: number;
  correctionTimer: number | undefined;
  listeners: Array<{ type: string; listener: EventListener }>;
}

const PRE_ROUTE_LIFECYCLE_CONFIRM_WINDOW_MS = 2_500;
const IDLE_ROOT_DISCOVERY_MS = 250;

const playbackObservationReads = new WeakMap<object, { reentered: boolean }>();
const playbackRefreshEmissions = new WeakMap<object, { timer: number; laterWork: boolean }>();
const PLAYBACK_OBSERVATION_FIELDS = [
  'doc',
  'options',
  'geometryObserver',
  'sizeObserver',
  'geometry',
  'tracked',
  'desiredRates',
  'observers',
  'settings',
  'started',
  'refreshTimer',
  'refreshTimerIdle',
  'refreshDeadline',
  'fullRefreshPending',
  'emitTimer',
  'emitOnlyNotifyChanges',
  'lastPublication',
  'lastPublishedCallback',
  'publishingElements',
  'sequence',
  'routeKey',
  'routeGeneration',
  'awaitingRouteGeneration',
  'temporaryTransport',
  'pictureInPictureCommand',
  'pendingConsumerOperations',
  'handleViewportChange',
  'handleVisibilityChange',
] as const;
const PLAYBACK_TRACKED_FIELDS = [
  'elementId',
  'lifecycleGeneration',
  'emptiedGeneration',
  'sourceIdentity',
  'ownerRouteKey',
  'ownerRouteGeneration',
  'awaitingMetadata',
  'preMetadataRouteAdmission',
  'lastSettledLifecycleAt',
  'lastSettledLifecycleGeneration',
  'lastSettledLifecycleRouteGeneration',
  'lastActiveAt',
  'lastTimeUpdateAt',
  'lockWindowStartedAt',
  'lockCorrections',
  'correctionTimer',
  'listeners',
] as const;
function playbackIncomplete(): never {
  throw new Error('Incomplete playback consumer observation');
}
const playbackFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
const playbackCounter = (value: unknown): value is number =>
  playbackFinite(value) && Number.isSafeInteger(value) && value >= 0;

/** Private data fields have no consumer-authorized accessor. Native DOM
 * accessors are read separately and compared across complete fresh passes. */
function playbackOwnData(
  value: object,
  allowed: readonly string[],
  required: readonly string[] = [],
  plain = true,
) {
  const prototype = Object.getPrototypeOf(value);
  if (plain && prototype !== Object.prototype && prototype !== null) playbackIncomplete();
  const keys = Reflect.ownKeys(value);
  if (keys.length > 256) playbackIncomplete();
  const data: Record<string, unknown> = Object.create(null);
  const flags: unknown[] = [];
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) playbackIncomplete();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)
      playbackIncomplete();
    data[key] = descriptor.value;
    flags.push([key, descriptor.enumerable, descriptor.writable, descriptor.configurable]);
  }
  if (required.some((key) => !Object.hasOwn(data, key))) playbackIncomplete();
  return { data, flags };
}

function playbackRect(rect: DOMRect) {
  const result = {
    x: rect.x,
    y: rect.y,
    left: rect.left,
    top: rect.top,
    right: rect.right,
    bottom: rect.bottom,
    width: rect.width,
    height: rect.height,
  };
  if (
    Object.values(result).some((value) => !playbackFinite(value)) ||
    result.width < 0 ||
    result.height < 0 ||
    result.right < result.left ||
    result.bottom < result.top
  )
    playbackIncomplete();
  return result;
}

/** Bounded current roots in the same depth-first order as collectQueryableRoots.
 * No observer registration, query cache, route admission or DOM write occurs. */
function playbackFreshRoots(doc: Document, node: (label: string, value: object) => void) {
  if (isExtensionUiNode(doc)) playbackIncomplete();
  const roots: Array<Document | ShadowRoot> = [doc];
  const seen = new Set<object>([doc]);
  const cursor = (root: Document | ShadowRoot) => doc.createTreeWalker(root, 1);
  const pending = [cursor(doc)];
  let visited = 0;
  while (pending.length) {
    const element = pending[pending.length - 1]!.nextNode() as Element | null;
    if (!element) {
      pending.pop();
      continue;
    }
    if (
      ++visited > 8192 ||
      seen.has(element) ||
      element.nodeType !== 1 ||
      element.ownerDocument !== doc
    )
      playbackIncomplete();
    seen.add(element);
    node('tree.element', element);
    const shadow = element.shadowRoot;
    if (shadow === null) continue;
    if (
      !shadow ||
      shadow.nodeType !== 11 ||
      shadow.host !== element ||
      shadow.ownerDocument !== doc ||
      shadow.mode !== 'open'
    )
      playbackIncomplete();
    if (isExtensionUiHost(element) || isExtensionUiNode(shadow)) continue;
    if (seen.has(shadow) || pending.length >= 16) playbackIncomplete();
    seen.add(shadow);
    node('tree.shadow', shadow);
    roots.push(shadow);
    pending.push(cursor(shadow));
  }
  return roots;
}

/** Unknown/large changed subtrees keep the full media-refresh fallback. */
function mutationMayChangePlayers(record: MutationRecord): boolean {
  if (record.type !== 'childList') return true;
  const relevant = (element: Element) =>
    /^(video|audio|source|title)$/i.test(element.localName) || Boolean(element.shadowRoot);
  if (record.target.nodeType === 1 && relevant(record.target as Element)) return true;
  let visited = 0;
  for (const list of [record.addedNodes, record.removedNodes]) {
    for (const changed of list) {
      const pending: Node[] = [changed];
      while (pending.length) {
        if (++visited > 256) return true;
        const node = pending.pop()!;
        if (isExtensionUiNode(node)) continue;
        if (node.nodeType === 1 && relevant(node as Element)) return true;
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (visited + pending.length >= 256) return true;
          pending.push(child);
        }
      }
    }
  }
  return false;
}

export function createActiveMediaFingerprint(
  pageUrl: string,
  mediaEpoch: number,
  media: MediaElementInfo,
): ActiveMediaFingerprint {
  return {
    routeKey: siteMediaRouteKey(pageUrl),
    mediaEpoch,
    elementId: media.elementId,
    lifecycleGeneration: media.lifecycleGeneration,
    frameId: media.frameId,
    kind: media.kind,
    title: media.title,
    ...(media.sourceUrl ? { sourceUrl: media.sourceUrl } : {}),
    ...(media.duration == null ? {} : { duration: media.duration }),
    ...(media.width == null ? {} : { width: media.width }),
    ...(media.height == null ? {} : { height: media.height }),
  };
}

export function activeMediaIdentityKey(media: ActiveMediaFingerprint): string {
  return [
    media.routeKey,
    media.frameId,
    media.kind,
    media.elementId,
    media.lifecycleGeneration,
    media.sourceUrl ?? '',
  ].join('\u0000');
}

export function sameActiveMediaIdentity(
  left: ActiveMediaFingerprint | undefined,
  right: ActiveMediaFingerprint | undefined,
  includeEpoch = true,
): boolean {
  if (!left || !right) return left === right;
  return (
    (!includeEpoch || left.mediaEpoch === right.mediaEpoch) &&
    activeMediaIdentityKey(left) === activeMediaIdentityKey(right)
  );
}

export interface PlaybackManagerOptions {
  settings?: Partial<PlaybackSettings>;
  frameId?: number;
  now?: () => number;
  onChange?: (elements: MediaElementInfo[], refreshOwner?: object) => void;
  onShowController?: () => void;
  onToggleController?: () => void;
}

function sameMediaElements(
  before: readonly MediaElementInfo[],
  after: readonly MediaElementInfo[],
): boolean {
  return (
    before.length === after.length &&
    after.every((element, index) => {
      const previous = before[index]!;
      const keys = Object.keys(element) as Array<keyof MediaElementInfo>;
      return (
        keys.length === Object.keys(previous).length &&
        keys.every(
          (key) =>
            Object.prototype.hasOwnProperty.call(previous, key) &&
            Object.is(element[key], previous[key]),
        )
      );
    })
  );
}

function isManagerOptions(
  value: PlaybackManagerOptions | Partial<PlaybackSettings>,
): value is PlaybackManagerOptions {
  return (
    'settings' in value ||
    'frameId' in value ||
    'now' in value ||
    'onChange' in value ||
    'onShowController' in value ||
    'onToggleController' in value
  );
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function resolvedUrl(rawUrl: string, doc: Document): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl, doc.baseURI || doc.URL).href;
  } catch {
    return rawUrl;
  }
}

export function visibleArea(element: Element, view: Window): number {
  const rect = element.getBoundingClientRect();
  const viewportWidth = Math.max(0, view.innerWidth || view.document.documentElement.clientWidth);
  const viewportHeight = Math.max(
    0,
    view.innerHeight || view.document.documentElement.clientHeight,
  );
  const width = Math.max(0, Math.min(rect.right, viewportWidth) - Math.max(rect.left, 0));
  const height = Math.max(0, Math.min(rect.bottom, viewportHeight) - Math.max(rect.top, 0));
  return Math.round(width * height);
}

function setPreservesPitch(media: HTMLMediaElement, enabled: boolean): void {
  const compatible = media as HTMLMediaElement & {
    webkitPreservesPitch?: boolean;
    mozPreservesPitch?: boolean;
  };
  try {
    compatible.preservesPitch = enabled;
  } catch {
    // Older engines may expose a read-only standard property.
  }
  try {
    if ('webkitPreservesPitch' in compatible) compatible.webkitPreservesPitch = enabled;
    if ('mozPreservesPitch' in compatible) compatible.mozPreservesPitch = enabled;
  } catch {
    // Vendor aliases are best-effort fallbacks.
  }
}

export class PlaybackManager {
  // Synchronous layout reads can load unrelated page CSS images and attribute
  // their mixed-content warnings to this extension. Browser observations avoid
  // forcing layout from the frequently polled playback snapshot.
  private geometryObserver: IntersectionObserver | undefined;
  private sizeObserver: ResizeObserver | undefined;
  private readonly geometry = new WeakMap<
    Element,
    { width: number; height: number; area: number }
  >();
  private readonly tracked = new Map<HTMLMediaElement, TrackedMedia>();
  private readonly desiredRates = new WeakMap<HTMLMediaElement, number>();
  private readonly observers = new Map<Document | ShadowRoot, MutationObserver>();
  private settings: PlaybackSettings;
  private started = false;
  private refreshTimer: number | undefined;
  private refreshTimerIdle = false;
  private refreshDeadline = 0;
  private fullRefreshPending = false;
  private emitTimer: number | undefined;
  private emitOnlyNotifyChanges = true;
  private lastPublication:
    | {
        pageUrl: string;
        pageTitle: string;
        routeGeneration: number;
        elements: MediaElementInfo[];
      }
    | undefined;
  private lastPublishedCallback: PlaybackManagerOptions['onChange'];
  private publishingElements = false;
  private sequence = 0;
  private readonly options: PlaybackManagerOptions;
  private routeKey: string;
  private routeGeneration = 0;
  private awaitingRouteGeneration: number | undefined;
  private temporaryTransport: TemporaryTransport | undefined;
  private pictureInPictureCommand = 0;
  /** Charge actual awaited work until settlement, including after stop/restart.
   * Invalid accounting poisons optional evidence rather than becoming idle. */
  private pendingConsumerOperations = 0;

  constructor(
    private readonly doc: Document = document,
    options: PlaybackManagerOptions | Partial<PlaybackSettings> = {},
  ) {
    this.options = isManagerOptions(options) ? options : { settings: options };
    this.routeKey = siteMediaRouteKey(this.doc.URL);
    this.settings = {
      ...DEFAULT_SETTINGS.playback,
      ...this.options.settings,
      defaultRate: clampRate(
        this.options.settings?.defaultRate ?? DEFAULT_SETTINGS.playback.defaultRate,
      ),
    };
  }

  start(): MediaElementInfo[] {
    if (!this.started) {
      this.started = true;
      this.doc.addEventListener('visibilitychange', this.handleVisibilityChange);
      this.doc.defaultView?.addEventListener('resize', this.handleViewportChange, {
        passive: true,
      });
      this.doc.defaultView?.addEventListener('scroll', this.handleViewportChange, {
        capture: true,
        passive: true,
      });
    }
    return this.refresh();
  }

  stop(): void {
    void this.endTemporaryTransport();
    this.started = false;
    this.geometryObserver?.disconnect();
    this.sizeObserver?.disconnect();
    this.geometryObserver = undefined;
    this.sizeObserver = undefined;
    for (const observer of this.observers.values()) observer.disconnect();
    this.observers.clear();
    for (const media of [...this.tracked.keys()]) this.detach(media);
    const view = this.doc.defaultView;
    view?.removeEventListener('resize', this.handleViewportChange);
    view?.removeEventListener('scroll', this.handleViewportChange, true);
    this.doc.removeEventListener('visibilitychange', this.handleVisibilityChange);
    if (this.refreshTimer != null) view?.clearTimeout(this.refreshTimer);
    if (this.emitTimer != null) view?.clearTimeout(this.emitTimer);
    this.refreshTimer = undefined;
    this.refreshTimerIdle = false;
    this.fullRefreshPending = false;
    this.emitTimer = undefined;
    this.emitOnlyNotifyChanges = true;
    playbackRefreshEmissions.delete(this);
    this.lastPublication = undefined;
    this.lastPublishedCallback = undefined;
  }

  refresh(
    onlyNotifyChanges = false,
    onUnchanged?: (elements: readonly MediaElementInfo[]) => void,
    refreshOwner?: object,
  ): MediaElementInfo[] {
    if (!this.started) return [];
    const view = this.doc.defaultView;
    const timer = this.emitTimer;
    const covered = view && timer !== undefined && this.emitOnlyNotifyChanges &&
      !this.publishingElements && !playbackRefreshEmissions.has(this)
      ? { timer, laterWork: false } : undefined;
    if (covered) playbackRefreshEmissions.set(this, covered);
    try {
      this.synchronizeRouteBoundary();
      const roots = collectQueryableRoots(this.doc);
      this.observeRoots(roots);
      const present = new Set<HTMLMediaElement>();
      for (const root of roots) {
        for (const media of root.querySelectorAll<HTMLMediaElement>('video, audio')) {
          present.add(media);
          if (!this.tracked.has(media)) this.attach(media);
          else this.synchronizeMediaIdentity(media, this.tracked.get(media)!);
        }
      }
      for (const media of this.tracked.keys()) {
        if (!present.has(media)) this.detach(media);
      }
      const elements = this.getMediaElements();
      this.publishElements(elements, onlyNotifyChanges, onUnchanged, refreshOwner);
      // An existing changes-only emit would read this same projection. Keep
      // its original timer if any discovery or consumer queued later work.
      if (covered && playbackRefreshEmissions.get(this) === covered && !covered.laterWork &&
          this.emitTimer === covered.timer && this.emitOnlyNotifyChanges && this.started &&
          this.doc.defaultView === view && this.lastPublishedCallback === this.options.onChange) {
        this.emitTimer = undefined;
        view?.clearTimeout(covered.timer);
      }
      return elements;
    } finally {
      if (covered && playbackRefreshEmissions.get(this) === covered)
        playbackRefreshEmissions.delete(this);
    }
  }

  getMediaElements(): MediaElementInfo[] {
    const view = this.doc.defaultView;
    if (!view) return [];
    return this.currentMediaEntries()
      .map(([media, tracked]) => this.toInfo(media, tracked, view))
      .sort((left, right) => {
        return (
          right.visibleArea - left.visibleArea ||
          (left.paused !== right.paused ? (left.paused ? 1 : -1) : 0) ||
          right.lastActiveAt - left.lastActiveAt
        );
      });
  }

  /** Detached projection from the last successful delivery to the current consumer. */
  readPublishedElements(): MediaElementInfo[] | undefined {
    const publication = this.lastPublication;
    const callback = this.lastPublishedCallback;
    if (!publication || !callback || !this.started || this.publishingElements) return;
    const current = () => {
      if (this.doc.URL !== publication.pageUrl || this.doc.title !== publication.pageTitle)
        return false;
      const onChange = Object.getOwnPropertyDescriptor(this.options, 'onChange');
      return (
        onChange &&
        Object.hasOwn(onChange, 'value') &&
        onChange.value === callback &&
        this.started &&
        !this.publishingElements &&
        this.routeGeneration === publication.routeGeneration &&
        this.lastPublication === publication &&
        this.lastPublishedCallback === callback
      );
    };
    try {
      if (!current()) return;
      // Each MediaElementInfo contains only scalar values.
      const elements = publication.elements.map((element) => ({ ...element }));
      if (current()) return elements;
    } catch {
      // Unreadable ownership leaves the optional projection unavailable.
    }
  }

  /** Local, read-only evidence of the actual playback consumer. Never invokes
   * route admission, the cached geometry getter, publication, observers or
   * timers. Two fresh bounded passes must agree. This is observed stability,
   * not pristine DOM/accessor provenance or a promise about future events.
   * The History mode also matches the last successful synchronous delivery.
   * The optional callback lets a caller bracket another synchronous read. */
  readConsumerObservation(
    requirePublished = false,
    between?: (first: ConsumerObservation) => void,
  ): ConsumerObservation {
    if (!this || typeof this !== 'object') return { complete: false };
    const nested = playbackObservationReads.get(this);
    if (nested) {
      nested.reentered = true;
      return { complete: false };
    }
    const token = { reentered: false };
    playbackObservationReads.set(this, token);
    let previousClock: number | undefined, previousPerformanceClock: number | undefined;
    const capture = (builder: ConsumerObservationInput): void => {
      let identities = 0,
        work = 0,
        textUnits = 0;
      const value = (label: string, data: unknown) => {
        if (++work > 65536) playbackIncomplete();
        builder.value(label, data);
      };
      const list = (label: string, ...cells: unknown[]) => {
        if (++work > 65536) playbackIncomplete();
        builder.primitiveList(label, ...cells);
      };
      const rows = (label: string, width: number, cells: readonly unknown[]) => {
        if (++work > 65536) playbackIncomplete();
        builder.primitiveRows(label, width, ...cells);
      };
      const node = (label: string, data: object) => {
        if (++identities > 8192) playbackIncomplete();
        builder.node(label, data);
      };
      const text = (data: unknown): string => {
        if (typeof data !== 'string' || (textUnits += data.length) > 1024 * 1024)
          playbackIncomplete();
        return data;
      };
      const callable = (label: string, data: unknown, optional = false) => {
        value(`${label}.present`, data !== undefined);
        if (data === undefined && optional) return;
        if (typeof data !== 'function') playbackIncomplete();
        node(label, data);
      };
      const attributes = (element: Element) => {
        const result: unknown[] = [],
          list = element.attributes;
        if (!playbackCounter(list.length) || list.length > 256) playbackIncomplete();
        for (let index = 0; index < list.length; index++) {
          const item = list.item(index);
          if (!item || ++work > 65536) playbackIncomplete();
          result.push(item.namespaceURI, text(item.name), text(item.value));
        }
        return result;
      };
      const ranges = (range: TimeRanges) => {
        const result: number[] = [],
          length = range.length;
        if (!playbackCounter(length) || length > 1024) playbackIncomplete();
        callable('range.start', range.start);
        callable('range.end', range.end);
        let previousEnd = 0;
        for (let index = 0; index < length; index++) {
          const start = range.start(index),
            end = range.end(index);
          if (
            !playbackFinite(start) ||
            !playbackFinite(end) ||
            start < previousEnd ||
            end < start ||
            ++work > 65536
          )
            playbackIncomplete();
          result.push(start, end);
          previousEnd = end;
        }
        return result;
      };
      const styled = new Map<Element, boolean>();
      const style = (element: Element, full: boolean, styleView: Window) => {
        if (styled.get(element) === true || (styled.has(element) && !full)) return;
        styled.set(element, full);
        node('style.element', element);
        const computed = styleView.getComputedStyle(element);
        callable('style.item', computed.item);
        callable('style.getPropertyValue', computed.getPropertyValue);
        callable('style.getPropertyPriority', computed.getPropertyPriority);
        const names = full
          ? undefined
          : [
              'display',
              'visibility',
              'opacity',
              'content-visibility',
              'overflow',
              'overflow-x',
              'overflow-y',
              'clip',
              'clip-path',
              'transform',
              'position',
              'z-index',
              'contain',
            ];
        const length = names?.length ?? computed.length;
        if (!playbackCounter(length) || length > 4096) playbackIncomplete();
        const fields: unknown[] = [];
        for (let index = 0; index < length; index++) {
          if (++work > 65536) playbackIncomplete();
          const name = text(names?.[index] ?? computed.item(index));
          if (!name) playbackIncomplete();
          fields.push(
            name,
            text(computed.getPropertyValue(name)),
            text(computed.getPropertyPriority(name)),
          );
        }
        rows(full ? 'style.full' : 'style.ancestor', 3, fields);
      };
      const own = playbackOwnData(
        this,
        PLAYBACK_OBSERVATION_FIELDS,
        [
          'doc',
          'options',
          'geometry',
          'tracked',
          'desiredRates',
          'observers',
          'settings',
          'started',
          'refreshTimerIdle',
          'refreshDeadline',
          'fullRefreshPending',
          'emitOnlyNotifyChanges',
          'sequence',
          'routeKey',
          'routeGeneration',
          'pictureInPictureCommand',
          'pendingConsumerOperations',
          'handleViewportChange',
          'handleVisibilityChange',
        ],
        false,
      );
      value('manager.ownDescriptors', own.flags);
      if (
        !(this.tracked instanceof Map) ||
        !(this.observers instanceof Map) ||
        !(this.geometry instanceof WeakMap) ||
        !(this.desiredRates instanceof WeakMap)
      )
        playbackIncomplete();
      node('manager', this);
      node('tracked.map', this.tracked);
      node('observers.map', this.observers);
      node('geometry.map', this.geometry);
      node('rates.map', this.desiredRates);
      const scalarNames = [
        'started',
        'refreshTimer',
        'refreshTimerIdle',
        'refreshDeadline',
        'fullRefreshPending',
        'emitTimer',
        'emitOnlyNotifyChanges',
        'sequence',
        'routeKey',
        'routeGeneration',
        'awaitingRouteGeneration',
        'pictureInPictureCommand',
        'pendingConsumerOperations',
      ] as const;
      value(
        'manager.scalars',
        Object.fromEntries(scalarNames.map((name) => [name, own.data[name]])),
      );
      if (
        this.started !== true ||
        typeof this.refreshTimerIdle !== 'boolean' ||
        typeof this.fullRefreshPending !== 'boolean' ||
        typeof this.emitOnlyNotifyChanges !== 'boolean' ||
        !playbackFinite(this.refreshDeadline) ||
        this.refreshDeadline < 0 ||
        !playbackCounter(this.sequence) ||
        !playbackCounter(this.routeGeneration) ||
        !playbackCounter(this.pictureInPictureCommand) ||
        !playbackCounter(this.pendingConsumerOperations)
      )
        playbackIncomplete();
      if (
        this.refreshTimer !== undefined ||
        this.emitTimer !== undefined ||
        this.fullRefreshPending ||
        this.refreshTimerIdle ||
        this.awaitingRouteGeneration !== undefined ||
        this.temporaryTransport !== undefined ||
        this.pendingConsumerOperations !== 0
      )
        playbackIncomplete();
      callable('manager.viewportListener', this.handleViewportChange);
      callable('manager.visibilityListener', this.handleVisibilityChange);
      for (const [label, observer] of [
        ['geometry.observer', this.geometryObserver],
        ['geometry.resizeObserver', this.sizeObserver],
      ] as const) {
        if (observer === undefined) continue;
        if (!observer || typeof observer !== 'object') playbackIncomplete();
        node(label, observer);
        callable(`${label}.observe`, observer.observe);
        callable(`${label}.unobserve`, observer.unobserve);
        callable(`${label}.disconnect`, observer.disconnect);
      }
      list(
        'geometry.observersPresent',
        this.geometryObserver !== undefined,
        this.sizeObserver !== undefined,
      );
      const settings = playbackOwnData(
        this.settings,
        ['defaultRate', 'lockRate', 'preservesPitch', 'seekStep', 'showController'],
        ['defaultRate', 'lockRate', 'preservesPitch', 'seekStep', 'showController'],
      );
      if (
        !playbackFinite(settings.data.defaultRate) ||
        settings.data.defaultRate <= 0 ||
        !playbackFinite(settings.data.seekStep) ||
        settings.data.seekStep < 0 ||
        ['lockRate', 'preservesPitch', 'showController'].some(
          (key) => typeof settings.data[key] !== 'boolean',
        )
      )
        playbackIncomplete();
      node('settings.object', this.settings);
      value('settings.data', settings);
      const options = playbackOwnData(this.options, [
        'settings',
        'frameId',
        'now',
        'onChange',
        'onShowController',
        'onToggleController',
      ]);
      node('options.object', this.options);
      value('options.ownDescriptors', options.flags);
      value('options.settings', options.data.settings);
      value('options.frameId', options.data.frameId);
      if (options.data.frameId !== undefined && !playbackCounter(options.data.frameId))
        playbackIncomplete();
      for (const key of ['now', 'onChange', 'onShowController', 'onToggleController'])
        callable(`options.${key}`, options.data[key], true);
      const publication = this.lastPublication;
      const publishedCallback = this.lastPublishedCallback;
      if (
        requirePublished &&
        (this.publishingElements ||
          !publication ||
          publication.routeGeneration !== this.routeGeneration ||
          !publishedCallback ||
          publishedCallback !== options.data.onChange)
      )
        playbackIncomplete();
      value('lastPublication', publication);
      if (publication) node('lastPublication.object', publication);
      const doc = this.doc,
        view = doc.defaultView;
      if (!view || view.document !== doc || !doc.documentElement) playbackIncomplete();
      node('document', doc);
      node('window', view);
      node('documentElement', doc.documentElement);
      callable('document.walker', doc.createTreeWalker);
      callable('document.getElementById', doc.getElementById);
      callable('window.computedStyle', view.getComputedStyle);
      callable('window.IntersectionObserver', view.IntersectionObserver, true);
      callable('window.ResizeObserver', view.ResizeObserver, true);
      callable('native.HTMLVideoElement', HTMLVideoElement);
      callable('native.HTMLMediaElement', HTMLMediaElement);
      const nowBefore = this.now(),
        performanceBefore = view.performance.now();
      if (
        !playbackFinite(nowBefore) ||
        nowBefore < 0 ||
        Object.is(nowBefore, -0) ||
        !playbackFinite(performanceBefore) ||
        performanceBefore < 0 ||
        (previousClock !== undefined && nowBefore < previousClock) ||
        (previousPerformanceClock !== undefined && performanceBefore < previousPerformanceClock)
      )
        playbackIncomplete();
      node('clock.performance', view.performance);
      callable('clock.performanceNow', view.performance.now);
      if (!options.data.now) callable('clock.DateNow', Date.now);
      const pageUrl = text(doc.URL),
        baseURI = text(doc.baseURI),
        title = text(doc.title);
      if (
        !pageUrl ||
        !baseURI ||
        !['visible', 'hidden'].includes(doc.visibilityState) ||
        siteMediaRouteKey(pageUrl) !== this.routeKey
      )
        playbackIncomplete();
      const viewport = {
        innerWidth: view.innerWidth,
        innerHeight: view.innerHeight,
        clientWidth: doc.documentElement.clientWidth,
        clientHeight: doc.documentElement.clientHeight,
      };
      if (Object.values(viewport).some((item) => !playbackFinite(item) || item < 0))
        playbackIncomplete();
      value('document.state', {
        pageUrl,
        baseURI,
        title,
        visibility: doc.visibilityState,
        viewport,
      });
      const roots = playbackFreshRoots(doc, node);
      value('roots.count', roots.length);
      if (!observedRootsMatch(this.observers, roots)) playbackIncomplete();
      const present = new Set<HTMLMediaElement>();
      for (const root of roots) {
        const observer = this.observers.get(root)!;
        node('root', root);
        node('root.observer', observer);
        callable('root.query', root.querySelectorAll);
        callable('root.observer.observe', observer.observe);
        callable('root.observer.disconnect', observer.disconnect);
        callable('root.observer.takeRecords', observer.takeRecords);
        const found = root.querySelectorAll<HTMLMediaElement>('video, audio');
        if (!playbackCounter(found.length) || found.length > 8192) playbackIncomplete();
        value('root.mediaCount', found.length);
        for (const media of found) {
          if (present.has(media) || !this.tracked.has(media)) playbackIncomplete();
          present.add(media);
          node('root.media', media);
        }
      }
      if (present.size !== this.tracked.size || present.size > 8192) playbackIncomplete();
      const youtube = isYouTubePage(pageUrl) ? doc.getElementById('movie_player') : null;
      value('youtube.containerPresent', youtube !== null);
      if (youtube) {
        node('youtube.container', youtube);
        value('youtube.class', youtube.getAttribute('class'));
        const ad = [
          youtube.classList.contains('ad-showing'),
          youtube.classList.contains('ad-interrupting'),
        ];
        list('youtube.ad', ...ad);
        if (ad.some(Boolean)) playbackIncomplete();
      }
      const pip = (doc as Document & { pictureInPictureElement?: Element | null })
        .pictureInPictureElement;
      value('pip.present', pip !== undefined && pip !== null);
      value('pip.supported', 'pictureInPictureElement' in doc);
      if (pip) {
        if (pip.nodeType !== 1) playbackIncomplete();
        node('pip.element', pip);
      }
      callable(
        'pip.exit',
        (doc as Document & { exitPictureInPicture?: () => Promise<void> }).exitPictureInPicture,
        true,
      );
      const projected: Array<{ media: HTMLMediaElement; info: MediaElementInfo }> = [];
      let latestActivityClock = 0;
      for (const [media, tracked] of this.tracked) {
        if (!present.has(media) || !media.isConnected || media.ownerDocument !== doc)
          playbackIncomplete();
        node('tracked.media', media);
        node('tracked.record', tracked);
        const trackedOwn = playbackOwnData(
          tracked,
          PLAYBACK_TRACKED_FIELDS,
          PLAYBACK_TRACKED_FIELDS,
        );
        const { listeners, ...trackedScalars } = trackedOwn.data;
        if (
          typeof tracked.elementId !== 'string' ||
          !tracked.elementId ||
          typeof tracked.sourceIdentity !== 'string' ||
          typeof tracked.ownerRouteKey !== 'string' ||
          !playbackCounter(tracked.lifecycleGeneration) ||
          tracked.lifecycleGeneration < 1 ||
          !playbackCounter(tracked.emptiedGeneration) ||
          !playbackCounter(tracked.ownerRouteGeneration) ||
          typeof tracked.awaitingMetadata !== 'boolean' ||
          typeof tracked.preMetadataRouteAdmission !== 'boolean' ||
          !playbackCounter(tracked.lastSettledLifecycleGeneration) ||
          !Number.isSafeInteger(tracked.lastSettledLifecycleRouteGeneration) ||
          tracked.lastSettledLifecycleRouteGeneration < -1 ||
          !playbackCounter(tracked.lockCorrections) ||
          [
            tracked.lastSettledLifecycleAt,
            tracked.lastActiveAt,
            tracked.lastTimeUpdateAt,
            tracked.lockWindowStartedAt,
          ].some((item) => !playbackFinite(item) || item < 0)
        )
          playbackIncomplete();
        value('tracked.data', trackedScalars);
        value('tracked.descriptors', trackedOwn.flags);
        latestActivityClock = Math.max(
          latestActivityClock,
          tracked.lastSettledLifecycleAt,
          tracked.lastActiveAt,
          tracked.lastTimeUpdateAt,
          tracked.lockWindowStartedAt,
        );
        if (
          tracked.awaitingMetadata ||
          tracked.preMetadataRouteAdmission ||
          tracked.correctionTimer !== undefined ||
          !Array.isArray(listeners) ||
          listeners.length > 256
        )
          playbackIncomplete();
        const listenerKeys = Reflect.ownKeys(listeners);
        if (
          listenerKeys.length !== listeners.length + 1 ||
          listenerKeys.some(
            (key, index) => key !== (index === listeners.length ? 'length' : String(index)),
          )
        )
          playbackIncomplete();
        node('tracked.listenerArray', listeners);
        callable('tracked.listenerIterator', listeners[Symbol.iterator]);
        value('tracked.listenerCount', listeners.length);
        for (let index = 0; index < listeners.length; index++) {
          const descriptor = Object.getOwnPropertyDescriptor(listeners, String(index));
          if (!descriptor || !Object.hasOwn(descriptor, 'value')) playbackIncomplete();
          const listener = playbackOwnData(
            descriptor.value as object,
            ['type', 'listener'],
            ['type', 'listener'],
          );
          value('tracked.listenerType', text(listener.data.type));
          callable('tracked.listener', listener.data.listener);
        }
        value('desiredRate.present', this.desiredRates.has(media));
        const desired = this.desiredRates.get(media);
        if (!playbackFinite(desired) || desired <= 0) playbackIncomplete();
        value('desiredRate', desired);
        callable('media.bounds', media.getBoundingClientRect);
        callable('media.attributes', media.getAttribute);
        callable('media.query', media.querySelectorAll);
        callable('media.play', media.play);
        callable('media.pause', media.pause);
        callable('media.requestPiP', (media as HTMLVideoElement).requestPictureInPicture, true);
        rows('media.attributes', 3, attributes(media));
        const attrs = {
          src: media.getAttribute('src'),
          poster: media.getAttribute('poster'),
          aria: media.getAttribute('aria-label'),
          title: media.getAttribute('title'),
        };
        if (Object.values(attrs).some((item) => item !== null && typeof item !== 'string'))
          playbackIncomplete();
        const raw = {
          currentSrc: media.currentSrc,
          duration: media.duration,
          currentTime: media.currentTime,
          playbackRate: media.playbackRate,
          defaultPlaybackRate: media.defaultPlaybackRate,
          volume: media.volume,
          paused: media.paused,
          muted: media.muted,
          ended: media.ended,
          seeking: media.seeking,
          readyState: media.readyState,
          networkState: media.networkState,
        };
        if (
          typeof raw.currentSrc !== 'string' ||
          !playbackFinite(raw.currentTime) ||
          raw.currentTime < 0 ||
          !playbackFinite(raw.playbackRate) ||
          raw.playbackRate <= 0 ||
          !playbackFinite(raw.defaultPlaybackRate) ||
          raw.defaultPlaybackRate <= 0 ||
          !playbackFinite(raw.volume) ||
          raw.volume < 0 ||
          raw.volume > 1 ||
          !playbackCounter(raw.readyState) ||
          raw.readyState < 1 ||
          raw.readyState > 4 ||
          !playbackCounter(raw.networkState) ||
          raw.networkState > 3 ||
          [raw.paused, raw.muted, raw.ended, raw.seeking].some(
            (item) => typeof item !== 'boolean',
          ) ||
          !(raw.duration === Infinity || (playbackFinite(raw.duration) && raw.duration >= 0)) ||
          !raw.paused ||
          raw.seeking ||
          media.error !== null
        )
          playbackIncomplete();
        value('media.native', raw);
        value('media.sourceAttributes', attrs);
        const sourceObject = media.srcObject;
        value('media.srcObjectPresent', sourceObject !== null);
        if (sourceObject === undefined) playbackIncomplete();
        if (sourceObject !== null) node('media.srcObject', sourceObject);
        const freshSourceIdentity = resolvedUrl(raw.currentSrc || attrs.src || '', doc) ?? '';
        if (
          (!freshSourceIdentity && sourceObject === null) ||
          freshSourceIdentity !== tracked.sourceIdentity
        )
          playbackIncomplete();
        rows('media.buffered', 2, ranges(media.buffered));
        rows('media.seekable', 2, ranges(media.seekable));
        const pitch: Record<string, unknown> = {};
        for (const key of [
          'preservesPitch',
          'webkitPreservesPitch',
          'mozPreservesPitch',
          'disablePictureInPicture',
        ]) {
          const supported = key in media,
            setting = (media as unknown as Record<string, unknown>)[key];
          if (supported && typeof setting !== 'boolean') playbackIncomplete();
          pitch[key] = [supported, setting];
        }
        value('media.capabilities', pitch);
        const sources = media.querySelectorAll('source');
        if (sources.length > 8192) playbackIncomplete();
        value('media.sourceCount', sources.length);
        for (const source of sources) {
          node('media.sourceNode', source);
          rows('media.sourceNodeAttributes', 3, attributes(source));
          list('media.sourceNative', text(source.src), text(source.type), text(source.media));
        }
        const fresh = playbackRect(media.getBoundingClientRect());
        const vw = Math.max(0, viewport.innerWidth || viewport.clientWidth),
          vh = Math.max(0, viewport.innerHeight || viewport.clientHeight);
        const area = Math.round(
          Math.max(0, Math.min(fresh.right, vw) - Math.max(fresh.left, 0)) *
            Math.max(0, Math.min(fresh.bottom, vh) - Math.max(fresh.top, 0)),
        );
        if (!playbackFinite(area)) playbackIncomplete();
        value('geometry.fresh', fresh);
        value('geometry.visibleArea', area);
        const cached = this.geometry.get(media);
        value('geometry.cachedPresent', this.geometry.has(media));
        if (cached) {
          const snapshot = playbackOwnData(
            cached,
            ['width', 'height', 'area'],
            ['width', 'height', 'area'],
          );
          if (Object.values(snapshot.data).some((item) => !playbackFinite(item) || item < 0))
            playbackIncomplete();
          node('geometry.cachedObject', cached);
          value('geometry.cached', snapshot);
        }
        if (view.IntersectionObserver && (!cached || !this.geometryObserver)) playbackIncomplete();
        const geometry = view.IntersectionObserver
          ? cached!
          : { width: fresh.width, height: fresh.height, area };
        style(media, true, view);
        const ancestors = new Set<Node>();
        let parent: Node | null = media.parentNode;
        while (parent && parent !== doc) {
          if (ancestors.has(parent) || ancestors.size >= 256) playbackIncomplete();
          ancestors.add(parent);
          node('media.ancestor', parent);
          if (parent.nodeType === 1) style(parent as Element, false, view);
          parent =
            parent.parentNode ?? (parent.nodeType === 11 ? (parent as ShadowRoot).host : null);
        }
        const isVideo = media instanceof HTMLVideoElement;
        list('media.kind', media.namespaceURI, media.localName, isVideo);
        const videoWidth = isVideo ? (media as HTMLVideoElement).videoWidth : undefined;
        const videoHeight = isVideo ? (media as HTMLVideoElement).videoHeight : undefined;
        if (
          isVideo &&
          ![videoWidth, videoHeight].every((item) => playbackFinite(item) && item >= 0)
        )
          playbackIncomplete();
        list('media.videoDimensions', videoWidth, videoHeight);
        const owned = this.isOwnedByCurrentRoute(tracked),
          inYoutube = !youtube || youtube.contains(media);
        list('media.admission', owned, inYoutube);
        if (owned && inYoutube) {
          const sourceUrl = resolvedUrl(raw.currentSrc || attrs.src || '', doc),
            poster = isVideo ? resolvedUrl(attrs.poster ?? '', doc) : undefined;
          const width = (isVideo ? videoWidth : 0) || geometry.width || undefined;
          const height = (isVideo ? videoHeight : 0) || geometry.height || undefined;
          projected.push({
            media,
            info: {
              elementId: tracked.elementId,
              lifecycleGeneration: tracked.lifecycleGeneration,
              frameId: this.options.frameId ?? 0,
              kind: isVideo ? 'video' : 'audio',
              title: attrs.aria || attrs.title || title || (isVideo ? '视频' : '音频'),
              ...(sourceUrl ? { sourceUrl } : {}),
              ...(poster ? { poster } : {}),
              ...(Number.isFinite(raw.duration) ? { duration: raw.duration } : {}),
              currentTime: Math.max(0, raw.currentTime),
              playbackRate: raw.playbackRate,
              volume: raw.volume,
              muted: raw.muted,
              ended: raw.ended,
              paused: raw.paused,
              ...(width === undefined ? {} : { width }),
              ...(height === undefined ? {} : { height }),
              visibleArea: geometry.area,
              lastActiveAt: tracked.lastActiveAt,
            },
          });
        }
      }
      projected.sort(
        (a, b) =>
          b.info.visibleArea - a.info.visibleArea ||
          (a.info.paused !== b.info.paused ? (a.info.paused ? 1 : -1) : 0) ||
          b.info.lastActiveAt - a.info.lastActiveAt,
      );
      const elements = projected.map((entry) => entry.info);
      if (
        requirePublished &&
        (!publication ||
          this.publishingElements ||
          this.lastPublication !== publication ||
          this.lastPublishedCallback !== publishedCallback ||
          publication.routeGeneration !== this.routeGeneration ||
          publication.pageUrl !== pageUrl ||
          publication.pageTitle !== title ||
          !sameMediaElements(publication.elements, elements))
      )
        playbackIncomplete();
      value('projection', elements);
      for (const entry of projected) node('projection.media', entry.media);
      const selected =
        pip instanceof HTMLMediaElement && projected.some((entry) => entry.media === pip)
          ? pip
          : projected[0]?.media;
      value('selection.present', selected !== undefined);
      if (selected) node('selection.media', selected);
      const nowAfter = this.now(),
        performanceAfter = view.performance.now();
      if (
        !playbackFinite(nowAfter) ||
        nowAfter < nowBefore ||
        nowAfter < latestActivityClock ||
        !playbackFinite(performanceAfter) ||
        performanceAfter < performanceBefore ||
        token.reentered
      )
        playbackIncomplete();
      previousClock = nowAfter;
      previousPerformanceClock = performanceAfter;
    };
    try {
      if (Object.getPrototypeOf(this) !== PlaybackManager.prototype) return { complete: false };
      const builder = createConsumerObservationBuilder();
      capture(builder);
      const first = builder.finish();
      if (!first.complete || token.reentered) return { complete: false };
      between?.(first);
      if (token.reentered) return { complete: false };
      return matchesConsumerObservation(first, capture) && !token.reentered
        ? first
        : { complete: false };
    } catch {
      return { complete: false };
    } finally {
      playbackObservationReads.delete(this);
    }
  }

  /** Conservative busy check without projection/sorting or route admission changes. */
  hasPlayingMedia(): boolean {
    for (const media of this.tracked.keys()) {
      if (media.isConnected && !media.paused && !media.ended) return true;
    }
    return false;
  }

  /** Read the existing video owner. Unknown or transitioning players use ordinary discovery. */
  isCurrentPausedHistoryVideo(expected: ActiveMediaFingerprint): boolean {
    if (
      !this.started ||
      expected.kind !== 'video' ||
      expected.routeKey !== this.routeKey ||
      !expected.sourceUrl ||
      this.awaitingRouteGeneration === this.routeGeneration
    ) {
      return false;
    }
    for (const [media, tracked] of this.tracked) {
      if (tracked.elementId !== expected.elementId) continue;
      const declaredSource = media.getAttribute('src');
      return (
        media.localName === 'video' &&
        media.isConnected &&
        media.ownerDocument === this.doc &&
        this.isOwnedByCurrentRoute(tracked) &&
        tracked.lifecycleGeneration === expected.lifecycleGeneration &&
        !tracked.awaitingMetadata &&
        !tracked.preMetadataRouteAdmission &&
        media.paused &&
        !media.ended &&
        !media.seeking &&
        media.readyState >= 1 &&
        !!media.currentSrc &&
        !!declaredSource &&
        resolvedUrl(declaredSource, this.doc) === expected.sourceUrl &&
        this.mediaSourceIdentity(media) === expected.sourceUrl &&
        tracked.sourceIdentity === expected.sourceUrl
      );
    }
    return false;
  }

  /** Commands and snapshots must agree about which player is currently eligible. */
  private currentMediaEntries(elementId?: string): Array<[HTMLMediaElement, TrackedMedia]> {
    if (!this.started) return [];
    this.synchronizeRouteBoundary();
    const youtubePlayer = isYouTubePage(this.doc.URL)
      ? this.doc.getElementById('movie_player')
      : null;
    if (
      youtubePlayer?.classList.contains('ad-showing') ||
      youtubePlayer?.classList.contains('ad-interrupting')
    )
      return [];
    const awaitingCurrentRoute = this.awaitingRouteGeneration === this.routeGeneration;
    const admittedEntries: Array<[HTMLMediaElement, TrackedMedia]> = [];
    for (const [media, tracked] of this.tracked) {
      // A settled route needs only the explicitly selected entry. During a
      // handoff, keep the full admission pass before resolving an explicit id.
      if (elementId && !awaitingCurrentRoute && tracked.elementId !== elementId) continue;
      if (
        !media.isConnected ||
        media.ownerDocument !== this.doc ||
        !this.isOwnedByCurrentRoute(tracked) ||
        (youtubePlayer && !youtubePlayer.contains(media)) ||
        (awaitingCurrentRoute && tracked.awaitingMetadata && !tracked.preMetadataRouteAdmission)
      )
        continue;
      admittedEntries.push([media, tracked]);
      if (elementId && !awaitingCurrentRoute) break;
    }

    // During an SPA switch, an old player can remain visible for several
    // seconds. Visibility is not evidence that it belongs to the new route.
    // Leave the route empty until a new node is attached or the reused node
    // completes a real post-route lifecycle/source/metadata transition.
    if (awaitingCurrentRoute) {
      if (admittedEntries.length === 0) return [];
      this.awaitingRouteGeneration = undefined;
    }

    return elementId && awaitingCurrentRoute
      ? admittedEntries.filter(([, tracked]) => tracked.elementId === elementId)
      : admittedEntries;
  }

  /**
   * Start a same-document route handoff without assigning retained media to the
   * destination route. Duplicate observations for the same route are harmless.
   */
  beginRouteTransition(pageUrl = this.doc.URL): boolean {
    return this.synchronizeRouteBoundary(pageUrl);
  }

  isAwaitingRoutePlayer(): boolean {
    this.synchronizeRouteBoundary();
    return this.awaitingRouteGeneration === this.routeGeneration;
  }

  /**
   * Bilibili can settle a reused player's new source immediately before its
   * History route changes. A current-route BVID/CID manifest is the extra proof
   * required to admit that recent lifecycle; visibility alone never calls this.
   */
  confirmCurrentRoutePlayerFromManifest(maxAgeMs = PRE_ROUTE_LIFECYCLE_CONFIRM_WINDOW_MS): boolean {
    this.synchronizeRouteBoundary();
    if (this.awaitingRouteGeneration !== this.routeGeneration) return false;
    const now = this.now();
    const view = this.doc.defaultView;
    const generation = this.routeGeneration;
    const eligible = (media: HTMLMediaElement, tracked: TrackedMedia) =>
      media.isConnected && media.ownerDocument === this.doc &&
      !tracked.awaitingMetadata &&
      tracked.lastSettledLifecycleGeneration === tracked.lifecycleGeneration &&
      tracked.lastSettledLifecycleRouteGeneration === generation - 1 &&
      tracked.lastSettledLifecycleAt > 0 &&
      now - tracked.lastSettledLifecycleAt >= 0 &&
      now - tracked.lastSettledLifecycleAt <= Math.max(0, maxAgeMs);
    // Pick the largest live player in one pass. Avoid a geometry read for
    // a sole candidate and preserve insertion order for exact ties.
    let candidate: [HTMLMediaElement, TrackedMedia] | undefined;
    let area: number | undefined;
    // Geometry reads can reenter discovery. Newly attached nodes must not
    // join this manifest decision or extend iteration indefinitely.
    for (const entry of Array.from(this.tracked)) {
      if (!eligible(...entry)) continue;
      if (!candidate) {
        candidate = entry;
        continue;
      }
      area ??= view ? this.mediaGeometry(candidate[0], view).area : 0;
      const next = view ? this.mediaGeometry(entry[0], view).area : 0;
      if (next > area || (next === area &&
          entry[1].lastSettledLifecycleAt > candidate[1].lastSettledLifecycleAt)) {
        candidate = entry;
        area = next;
      }
    }
    if (!candidate || !eligible(...candidate) ||
        this.tracked.get(candidate[0]) !== candidate[1] ||
        this.routeGeneration !== generation || this.awaitingRouteGeneration !== generation ||
        this.synchronizeRouteBoundary()) return false;
    this.admitToCurrentRoute(candidate[1]);
    candidate[1].lastActiveAt = now;
    return true;
  }

  getState(): MediaElementInfo[] {
    return this.getMediaElements();
  }

  getSettings(): PlaybackSettings {
    return { ...this.settings };
  }

  isNearEnd(elementId?: string, toleranceSeconds = 2): boolean {
    const media = this.selectTarget(elementId);
    if (!media || !Number.isFinite(media.duration) || media.duration <= 0) return false;
    const tolerance = Math.max(0.25, toleranceSeconds);
    return media.ended || media.currentTime >= Math.max(0, media.duration - tolerance);
  }

  /**
   * Resolve the exact tracked DOM node behind a sanitized controller entry.
   *
   * Cache auto-advance protection binds to both the opaque element id and its
   * lifecycle generation so a long-lived SPA cannot accidentally carry a
   * terminal playback lock into the next video that reuses the same element.
   */
  getControlledMediaElement(
    elementId?: string,
    lifecycleGeneration?: number,
  ): HTMLMediaElement | undefined {
    const media = this.selectTarget(elementId);
    if (!media) return undefined;
    const tracked = this.tracked.get(media);
    if (
      !tracked ||
      (lifecycleGeneration != null && tracked.lifecycleGeneration !== lifecycleGeneration)
    ) {
      return undefined;
    }
    return media;
  }

  applySettings(settings: PlaybackSettings | Partial<PlaybackSettings>): MediaElementInfo[] {
    const previous = this.settings;
    const hadTransport = this.temporaryTransport !== undefined;
    void this.endTemporaryTransport();
    this.settings = {
      ...this.settings,
      ...settings,
      defaultRate: clampRate(settings.defaultRate ?? this.settings.defaultRate),
    };
    for (const media of this.tracked.keys()) {
      setPreservesPitch(media, this.settings.preservesPitch);
      // A global preference applies to future media, not the current user's rate.
      if (this.settings.lockRate)
        this.applyRate(media, this.desiredRates.get(media) ?? media.playbackRate);
    }
    const elements = this.getMediaElements();
    // A settings receipt can arrive after the initial playback publication.
    // Reuse only a successfully delivered, identical paused projection. Keep
    // the original timer for any actual media event already awaiting delivery.
    const changesOnly =
      !hadTransport && !this.temporaryTransport && !this.settings.lockRate &&
      previous.lockRate === this.settings.lockRate &&
      previous.defaultRate === this.settings.defaultRate &&
      previous.preservesPitch === this.settings.preservesPitch &&
      previous.seekStep === this.settings.seekStep &&
      previous.showController === this.settings.showController &&
      this.routeKey.startsWith('bilibili:') && this.doc.visibilityState === 'hidden' &&
      elements.length > 0 && elements.every(element => element.paused) &&
      this.started && !this.publishingElements && !!this.lastPublishedCallback &&
      this.lastPublishedCallback === this.options.onChange &&
      this.lastPublication?.routeGeneration === this.routeGeneration;
    this.publishElements(elements, changesOnly);
    return elements;
  }

  async execute(command: PlaybackCommand, elementId?: string): Promise<PlaybackCommandResult> {
    this.beginConsumerOperation();
    try {
      if (command.action === 'showController') {
        this.options.onShowController?.();
        return { applied: this.options.onShowController != null };
      }
      if (command.action === 'toggleController') {
        this.options.onToggleController?.();
        return { applied: true };
      }

      // Restoration is synchronous; no late play() completion may overwrite
      // this explicit command. A slider choice always wins over a hold lease.
      void this.endTemporaryTransport();

      const media = this.selectTarget(elementId);
      if (!media) return { applied: false };
      const tracked = this.tracked.get(media);
      if (tracked) tracked.lastActiveAt = this.now();

      switch (command.action) {
        case 'setRate': {
          if (command.lockRate != null) this.settings.lockRate = command.lockRate;
          if (command.preservesPitch != null) {
            this.settings.preservesPitch = command.preservesPitch;
          }
          const rate = clampRate(command.rate);
          this.desiredRates.set(media, rate);
          setPreservesPitch(media, this.settings.preservesPitch);
          const applied = this.applyRate(media, rate);
          this.emitNow();
          return { applied, actualRate: media.playbackRate };
        }
        case 'adjustRate': {
          const current = this.desiredRates.get(media) ?? finiteOr(media.playbackRate, 1);
          const rate = clampRate(current + command.delta);
          this.desiredRates.set(media, rate);
          setPreservesPitch(media, this.settings.preservesPitch);
          const applied = this.applyRate(media, rate);
          this.emitNow();
          return { applied, actualRate: media.playbackRate };
        }
        case 'resetRate': {
          this.desiredRates.set(media, 1);
          const applied = this.applyRate(media, 1);
          this.emitNow();
          return { applied, actualRate: media.playbackRate };
        }
        case 'togglePlay': {
          const isCurrent = this.commandTargetGuard(media);
          try {
            if (media.paused) {
              const playResult = media.play();
              if (playResult) await playResult;
            } else {
              media.pause();
            }
            if (!isCurrent()) return { applied: false };
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            if (!isCurrent()) return { applied: false };
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'pause': {
          try {
            // Idempotent by design. Cache completion can race a delayed media
            // snapshot, so this must never turn an already-paused player back on.
            if (!media.paused) media.pause();
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'seekBy': {
          try {
            const maximum = Number.isFinite(media.duration)
              ? Math.max(0, media.duration)
              : Infinity;
            media.currentTime = Math.min(maximum, Math.max(0, media.currentTime + command.seconds));
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'seekTo': {
          try {
            const maximum = Number.isFinite(media.duration)
              ? Math.max(0, media.duration)
              : Infinity;
            if (command.pause && !media.paused) media.pause();
            media.currentTime = Math.min(maximum, Math.max(0, command.seconds));
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'seekToBufferedEnd': {
          try {
            const current = this.commandTargetGuard(media, false);
            // HTMLMediaElement.buffered returns a new, normalized snapshot.
            // Its last range has the greatest end, even across seek gaps.
            const buffered = media.buffered;
            const length = buffered.length;
            if (!Number.isSafeInteger(length) || length <= 0)
              return { applied: false, actualRate: media.playbackRate };
            const bufferedEnd = buffered.end(length - 1);
            const mediaDuration = media.duration;
            const duration = Number.isFinite(mediaDuration)
              ? Math.max(0, mediaDuration)
              : bufferedEnd;
            const safetyMargin = Math.max(0, command.safetyMargin ?? 0.2);
            const target = Math.max(0, Math.min(duration, bufferedEnd) - safetyMargin);
            const position = media.currentTime;
            if (!Number.isFinite(bufferedEnd) || !Number.isFinite(target) ||
                !Number.isFinite(position) || target <= position + 0.05 || !current()) {
              return { applied: false, actualRate: media.playbackRate };
            }
            media.currentTime = target;
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'setVolume': {
          try {
            media.volume = Math.min(1, Math.max(0, command.volume));
            this.emitNow();
            return { applied: true, actualRate: media.playbackRate };
          } catch {
            return { applied: false, actualRate: media.playbackRate };
          }
        }
        case 'toggleMute': {
          media.muted = !media.muted;
          this.emitNow();
          return { applied: true, actualRate: media.playbackRate };
        }
        case 'togglePictureInPicture': {
          const commandGeneration = ++this.pictureInPictureCommand;
          const targetIsCurrent = this.commandTargetGuard(media);
          const isCurrent = () =>
            this.pictureInPictureCommand === commandGeneration && targetIsCurrent();
          const applied = await this.togglePictureInPicture(media, isCurrent);
          if (!isCurrent()) return { applied: false };
          this.emitNow();
          return { applied, actualRate: media.playbackRate };
        }
      }
    } finally {
      this.endConsumerOperation();
    }
  }

  async executeCommand(
    command: PlaybackCommand,
    elementId?: string,
  ): Promise<PlaybackCommandResult> {
    return this.execute(command, elementId);
  }

  async beginTemporaryTransport(
    direction: TemporaryTransportDirection,
    elementId?: string,
  ): Promise<TemporaryTransportResult> {
    this.beginConsumerOperation();
    try {
      void this.endTemporaryTransport();
      const media = this.selectTarget(elementId);
      const tracked = media ? this.tracked.get(media) : undefined;
      if (!media || !tracked || !media.isConnected) {
        return { applied: false, reason: '尚未找到当前可控制的视频。' };
      }
      const lifecycleGeneration = tracked.lifecycleGeneration;
      const routeGeneration = this.routeGeneration;
      const routeKey = this.routeKey;
      const sourceIdentity = this.mediaSourceIdentity(media);
      const sourceAttribute = media.getAttribute('src');
      const sourceObject = media.srcObject;
      if (tracked.correctionTimer != null) {
        this.doc.defaultView?.clearTimeout(tracked.correctionTimer);
        tracked.correctionTimer = undefined;
      }
      const transport = new TemporaryTransport(media, direction, {
        isCurrent: () =>
          media.isConnected &&
          this.tracked.get(media) === tracked &&
          tracked.lifecycleGeneration === lifecycleGeneration &&
          this.routeGeneration === routeGeneration &&
          this.routeKey === routeKey &&
          siteMediaRouteKey(this.doc.URL) === routeKey &&
          this.mediaSourceIdentity(media) === sourceIdentity &&
          media.getAttribute('src') === sourceAttribute &&
          media.srcObject === sourceObject,
        ...(this.options.now ? { now: this.options.now } : {}),
        onChange: () => this.scheduleEmit(),
        onInvalidated: () => {
          if (this.temporaryTransport === transport) this.temporaryTransport = undefined;
          this.scheduleEmit();
        },
      });
      // Claim the slot before play() can yield, including before ratechange.
      this.temporaryTransport = transport;
      const result = await transport.start();
      if (!result.applied && this.temporaryTransport === transport) {
        this.temporaryTransport = undefined;
      }
      return result;
    } finally {
      this.endConsumerOperation();
    }
  }

  async endTemporaryTransport(options: { restore?: boolean } = {}): Promise<void> {
    const transport = this.temporaryTransport;
    if (!transport) return;
    // Keep ownership during synchronous rate restoration so lockRate cannot
    // enqueue a competing correction for the original actual rate.
    transport.end(options);
    if (this.temporaryTransport === transport) this.temporaryTransport = undefined;
  }

  hasTemporaryTransport(): boolean {
    return this.temporaryTransport?.isActive() ?? false;
  }

  private beginConsumerOperation(): void {
    const count = this.pendingConsumerOperations;
    this.pendingConsumerOperations =
      playbackCounter(count) && count < Number.MAX_SAFE_INTEGER ? count + 1 : NaN;
  }

  private endConsumerOperation(): void {
    const count = this.pendingConsumerOperations;
    this.pendingConsumerOperations = playbackCounter(count) && count > 0 ? count - 1 : NaN;
  }

  private readonly handleViewportChange = (): void => {
    this.scheduleEmit(true);
  };

  private readonly handleVisibilityChange = (): void => {
    if (this.doc.visibilityState === 'visible' && this.refreshTimerIdle)
      this.scheduleRefresh(false);
  };

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private attach(media: HTMLMediaElement): void {
    const tracked: TrackedMedia = {
      elementId: `foxfetch-media-${stableId(`${this.doc.URL}:${media.tagName}:${this.sequence++}`)}`,
      lifecycleGeneration: 1,
      emptiedGeneration: 0,
      sourceIdentity: this.mediaSourceIdentity(media),
      ownerRouteKey: this.routeKey,
      ownerRouteGeneration: this.routeGeneration,
      awaitingMetadata: false,
      preMetadataRouteAdmission: false,
      lastSettledLifecycleAt: 0,
      lastSettledLifecycleGeneration: 0,
      lastSettledLifecycleRouteGeneration: -1,
      lastActiveAt: this.now(),
      lastTimeUpdateAt: 0,
      lockWindowStartedAt: 0,
      lockCorrections: 0,
      correctionTimer: undefined,
      listeners: [],
    };
    this.tracked.set(media, tracked);
    this.desiredRates.set(media, this.settings.defaultRate);
    setPreservesPitch(media, this.settings.preservesPitch);
    if (this.settings.defaultRate !== 1 || this.settings.lockRate) {
      this.applyRate(media, this.settings.defaultRate);
    }

    const activeEvents = [
      'play',
      'playing',
      'pause',
      'ended',
      'error',
      'seeking',
      'seeked',
      'volumechange',
    ];
    for (const type of activeEvents) {
      this.listen(media, tracked, type, () => {
        tracked.lastActiveAt = this.now();
        if ((type === 'play' || type === 'playing') && this.refreshTimerIdle)
          this.scheduleRefresh(false);
        this.scheduleEmit();
      });
    }
    const beginMediaLifecycle = (): void => {
      if (tracked.correctionTimer !== undefined) {
        this.doc.defaultView?.clearTimeout(tracked.correctionTimer);
        tracked.correctionTimer = undefined;
      }
      this.synchronizeRouteBoundary();
      if (!tracked.awaitingMetadata) tracked.lifecycleGeneration += 1;
      const sourceIdentity = this.mediaSourceIdentity(media);
      const sourceChanged = Boolean(sourceIdentity && sourceIdentity !== tracked.sourceIdentity);
      // Browsers commonly clear currentSrc between `emptied` and
      // `loadedmetadata`. Keep the last non-empty identity so the refresh that
      // runs in between does not count the same lifecycle twice.
      if (sourceIdentity) tracked.sourceIdentity = sourceIdentity;
      this.admitToCurrentRoute(tracked);
      tracked.awaitingMetadata = true;
      tracked.preMetadataRouteAdmission =
        this.awaitingRouteGeneration === this.routeGeneration &&
        sourceChanged &&
        sourceIdentity.startsWith('blob:');
      this.scheduleEmit();
    };
    this.listen(media, tracked, 'emptied', () => {
      tracked.emptiedGeneration += 1;
      beginMediaLifecycle();
    });
    this.listen(media, tracked, 'loadstart', beginMediaLifecycle);
    this.listen(media, tracked, 'loadedmetadata', () => {
      this.synchronizeRouteBoundary();
      const sourceIdentity = this.mediaSourceIdentity(media);
      let lifecycleSettled = tracked.awaitingMetadata;
      if (tracked.awaitingMetadata) {
        if (sourceIdentity) tracked.sourceIdentity = sourceIdentity;
      } else {
        const sourceChanged = sourceIdentity !== tracked.sourceIdentity;
        if (!this.isOwnedByCurrentRoute(tracked) || sourceChanged) {
          tracked.lifecycleGeneration += 1;
          lifecycleSettled = true;
        }
        tracked.sourceIdentity = sourceIdentity;
      }
      this.admitToCurrentRoute(tracked);
      tracked.awaitingMetadata = false;
      tracked.preMetadataRouteAdmission = false;
      if (lifecycleSettled) {
        tracked.lastSettledLifecycleAt = this.now();
        tracked.lastSettledLifecycleGeneration = tracked.lifecycleGeneration;
        tracked.lastSettledLifecycleRouteGeneration = this.routeGeneration;
      }
      this.scheduleEmit();
    });
    for (const type of ['durationchange', 'enterpictureinpicture', 'leavepictureinpicture']) {
      this.listen(media, tracked, type, () => this.scheduleEmit());
    }
    this.listen(media, tracked, 'timeupdate', () => {
      const current = this.now();
      if (current - tracked.lastTimeUpdateAt < 250) return;
      tracked.lastTimeUpdateAt = current;
      this.scheduleEmit();
    });
    this.listen(media, tracked, 'ratechange', () => {
      tracked.lastActiveAt = this.now();
      this.correctLockedRate(media, tracked);
      this.scheduleEmit();
    });
    this.listen(media, tracked, 'pointerdown', () => {
      tracked.lastActiveAt = this.now();
      this.scheduleEmit();
    });
  }

  private detach(media: HTMLMediaElement): void {
    this.geometryObserver?.unobserve(media);
    this.sizeObserver?.unobserve(media);
    this.geometry.delete(media);
    if (this.temporaryTransport?.media === media) {
      void this.endTemporaryTransport({ restore: false });
    }
    const tracked = this.tracked.get(media);
    if (!tracked) return;
    for (const { type, listener } of tracked.listeners) {
      media.removeEventListener(type, listener);
    }
    if (tracked.correctionTimer != null) {
      this.doc.defaultView?.clearTimeout(tracked.correctionTimer);
    }
    this.tracked.delete(media);
  }

  private mediaSourceIdentity(media: HTMLMediaElement): string {
    return resolvedUrl(media.currentSrc || media.getAttribute('src') || '', this.doc) ?? '';
  }

  private synchronizeMediaIdentity(media: HTMLMediaElement, tracked: TrackedMedia): void {
    this.synchronizeRouteBoundary();
    const sourceIdentity = this.mediaSourceIdentity(media);
    if (tracked.awaitingMetadata) {
      // `emptied` already advanced the lifecycle. Only remember a resolved
      // non-empty source here; loadedmetadata will commit the final identity.
      const sourceChanged = Boolean(sourceIdentity && sourceIdentity !== tracked.sourceIdentity);
      if (sourceIdentity) tracked.sourceIdentity = sourceIdentity;
      if (
        this.awaitingRouteGeneration === this.routeGeneration &&
        sourceChanged &&
        sourceIdentity.startsWith('blob:')
      ) {
        tracked.preMetadataRouteAdmission = true;
        this.admitToCurrentRoute(tracked);
      }
      return;
    }
    if (sourceIdentity === tracked.sourceIdentity) return;
    const previousSourceIdentity = tracked.sourceIdentity;
    tracked.sourceIdentity = sourceIdentity;
    tracked.lifecycleGeneration += 1;
    this.admitToCurrentRoute(tracked);
    tracked.awaitingMetadata = true;
    tracked.preMetadataRouteAdmission =
      this.awaitingRouteGeneration === this.routeGeneration &&
      Boolean(sourceIdentity) &&
      sourceIdentity !== previousSourceIdentity &&
      sourceIdentity.startsWith('blob:');
  }

  private synchronizeRouteBoundary(pageUrl = this.doc.URL): boolean {
    const nextRouteKey = siteMediaRouteKey(pageUrl);
    if (nextRouteKey === this.routeKey) return false;
    void this.endTemporaryTransport({ restore: false });
    this.routeKey = nextRouteKey;
    this.routeGeneration += 1;
    this.awaitingRouteGeneration = this.routeGeneration;
    for (const tracked of this.tracked.values()) tracked.preMetadataRouteAdmission = false;
    return true;
  }

  private admitToCurrentRoute(tracked: TrackedMedia): void {
    tracked.ownerRouteKey = this.routeKey;
    tracked.ownerRouteGeneration = this.routeGeneration;
  }

  private isOwnedByCurrentRoute(tracked: TrackedMedia): boolean {
    return (
      tracked.ownerRouteKey === this.routeKey &&
      tracked.ownerRouteGeneration === this.routeGeneration
    );
  }

  private listen(
    media: HTMLMediaElement,
    tracked: TrackedMedia,
    type: string,
    callback: () => void,
  ): void {
    const listener: EventListener = () => callback();
    media.addEventListener(type, listener);
    tracked.listeners.push({ type, listener });
  }

  private observeRoots(queryRoots: readonly (Document | ShadowRoot)[]): void {
    if (!this.started) return;
    if (observedRootsMatch(this.observers, queryRoots)) return;
    const roots = new Set(queryRoots);
    for (const [root, observer] of this.observers) {
      if (roots.has(root)) continue;
      observer.disconnect();
      this.observers.delete(root);
    }
    for (const root of roots) {
      if (this.observers.has(root)) continue;
      const Observer = this.doc.defaultView?.MutationObserver ?? MutationObserver;
      const observer = new Observer((records) => {
        if (!this.started || this.observers.get(root) !== observer) return;
        const pageRecords = records.filter((record) => !isExtensionUiMutation(record));
        if (pageRecords.length) this.scheduleRefresh(pageRecords.some(mutationMayChangePlayers));
      });
      observer.observe(root, {
        attributes: true,
        attributeFilter: ['src', 'poster'],
        childList: true,
        subtree: true,
      });
      this.observers.set(root, observer);
    }
  }

  private scheduleRefresh(fullRefresh = true): void {
    const view = this.doc.defaultView;
    if (!this.started || !view) return;
    this.fullRefreshPending ||= fullRefresh;
    const idle =
      !this.fullRefreshPending && this.doc.visibilityState === 'hidden' && !this.hasPlayingMedia();
    let delay = idle ? IDLE_ROOT_DISCOVERY_MS : 30;
    if (this.refreshTimer != null) {
      if (!this.refreshTimerIdle || idle) return;
      // Necessary work may upgrade a slow root-only check, never postpone its
      // original deadline or leave a second callback behind.
      delay = Math.min(delay, Math.max(0, this.refreshDeadline - view.performance.now()));
      view.clearTimeout(this.refreshTimer);
    }
    this.refreshTimerIdle = idle;
    this.refreshDeadline = view.performance.now() + delay;
    const timer = view.setTimeout(() => {
      // A dispatched callback can survive cancellation. Only its current
      // timer owns the pending refresh, including after an upgrade/restart.
      if (this.refreshTimer !== timer) return;
      this.refreshTimer = undefined;
      this.refreshTimerIdle = false;
      const needsFullRefresh = this.fullRefreshPending;
      this.fullRefreshPending = false;
      if (!this.started) return;
      // attachShadow() itself does not emit a DOM mutation. Preserve discovery
      // after unrelated page mutations, but do not reproject/publish unchanged
      // players when their roots and connected membership remain identical.
      if (
        !needsFullRefresh &&
        observedRootsMatch(this.observers, collectQueryableRoots(this.doc)) &&
        [...this.tracked.keys()].every((media) => media.isConnected)
      )
        return;
      this.refresh(true);
    }, delay);
    this.refreshTimer = timer;
  }

  private scheduleEmit(onlyNotifyChanges = false): void {
    const view = this.doc.defaultView;
    if (!this.started || !view) return;
    if (this.emitTimer != null) {
      const covered = playbackRefreshEmissions.get(this);
      if (covered?.timer === this.emitTimer) covered.laterWork = true;
      // A media event must retain its notification even if geometry scheduled
      // this timer first. Never postpone or create a second callback.
      this.emitOnlyNotifyChanges &&= onlyNotifyChanges;
      return;
    }
    this.emitOnlyNotifyChanges = onlyNotifyChanges;
    const timer = view.setTimeout(() => {
      if (this.emitTimer !== timer) return;
      this.emitTimer = undefined;
      const changesOnly = this.emitOnlyNotifyChanges;
      this.emitOnlyNotifyChanges = true;
      if (this.started) this.emitNow(changesOnly);
    }, 30);
    this.emitTimer = timer;
  }

  private emitNow(onlyNotifyChanges = false): MediaElementInfo[] {
    const elements = this.getMediaElements();
    this.publishElements(elements, onlyNotifyChanges);
    return elements;
  }

  private publishElements(
    elements: MediaElementInfo[],
    onlyNotifyChanges: boolean,
    onUnchanged?: (elements: readonly MediaElementInfo[]) => void,
    refreshOwner?: object,
  ): void {
    const previous = this.lastPublication;
    if (
      onlyNotifyChanges &&
      previous &&
      previous.pageUrl === this.doc.URL &&
      previous.pageTitle === this.doc.title &&
      sameMediaElements(previous.elements, elements)
    ) {
      // A nested refresh cannot confirm its enclosing delivery. Do not
      // recursively invoke the consumer for the same projection either.
      if (this.publishingElements) return;
      const callback = Object.getOwnPropertyDescriptor(this.options, 'onChange');
      if (
        callback && Object.hasOwn(callback, 'value') &&
        this.lastPublishedCallback && callback.value === this.lastPublishedCallback &&
        this.lastPublication === previous &&
        previous.routeGeneration === this.routeGeneration &&
        this.started
      ) {
        if (onUnchanged && elements.every((element) => element.paused)) onUnchanged(elements);
        return;
      }
    }
    const reentrant = this.publishingElements;
    this.publishingElements = true;
    this.lastPublishedCallback = undefined;
    let publication: typeof this.lastPublication;
    try {
      // Keep the original detached body before invoking the mutable callback.
      // Oversized collections still publish all elements, without evidence.
      publication =
        elements.length <= 256
          ? {
              pageUrl: this.doc.URL,
              pageTitle: this.doc.title,
              routeGeneration: this.routeGeneration,
              elements: elements.map((element) => ({ ...element })),
            }
          : undefined;
      this.lastPublication = publication;
      const callback = this.options.onChange;
      if (callback == null) return;
      const delivery = Reflect.apply(callback, this.options, refreshOwner ? [elements, refreshOwner] : [elements]);
      if (
        !reentrant &&
        publication &&
        this.lastPublication === publication &&
        delivery === undefined
      )
        this.lastPublishedCallback = callback;
    } catch (error) {
      if (this.lastPublication === publication) this.lastPublication = undefined;
      throw error;
    } finally {
      this.publishingElements = reentrant;
    }
  }

  private applyRate(media: HTMLMediaElement, rate: number): boolean {
    const clamped = clampRate(rate);
    this.desiredRates.set(media, clamped);
    try {
      media.defaultPlaybackRate = clamped;
    } catch {
      // Some media implementations reject extreme default rates but accept playbackRate.
    }
    try {
      media.playbackRate = clamped;
    } catch {
      return false;
    }
    return Math.abs(media.playbackRate - clamped) < 0.001;
  }

  private correctLockedRate(media: HTMLMediaElement, tracked: TrackedMedia): void {
    if (!this.settings.lockRate) return;
    if (this.temporaryTransport?.media === media) return;
    const desired = this.desiredRates.get(media) ?? this.settings.defaultRate;
    if (Math.abs(media.playbackRate - desired) < 0.001 || tracked.correctionTimer != null) return;

    const current = this.now();
    if (current - tracked.lockWindowStartedAt >= 1_000) {
      tracked.lockWindowStartedAt = current;
      tracked.lockCorrections = 0;
    }
    // Prevent hostile pages from creating an unbounded synchronous ratechange loop.
    if (tracked.lockCorrections >= 12) return;
    tracked.lockCorrections += 1;
    const view = this.doc.defaultView;
    if (!view) return;
    const targetCurrent = this.commandTargetGuard(media, false);
    const timer = view.setTimeout(() => {
      if (tracked.correctionTimer !== timer) return;
      tracked.correctionTimer = undefined;
      if (
        this.doc.defaultView === view &&
        targetCurrent() &&
        this.settings.lockRate &&
        this.temporaryTransport?.media !== media
      )
        this.applyRate(media, this.desiredRates.get(media) ?? this.settings.defaultRate);
    }, 0);
    tracked.correctionTimer = timer;
  }

  private selectTarget(elementId?: string): HTMLMediaElement | undefined {
    const entries = this.currentMediaEntries(elementId);
    if (elementId) return entries[0]?.[0];

    const pipElement = (this.doc as Document & { pictureInPictureElement?: Element | null })
      .pictureInPictureElement;
    if (pipElement instanceof HTMLMediaElement && entries.some(([media]) => media === pipElement)) {
      return pipElement;
    }

    const view = this.doc.defaultView;
    return entries.sort(([leftMedia, left], [rightMedia, right]) => {
      if (view) {
        const visibleDifference =
          this.mediaGeometry(rightMedia, view).area - this.mediaGeometry(leftMedia, view).area;
        if (visibleDifference !== 0) return visibleDifference;
      }
      if (leftMedia.paused !== rightMedia.paused) return leftMedia.paused ? 1 : -1;
      return right.lastActiveAt - left.lastActiveAt;
    })[0]?.[0];
  }

  private commandTargetGuard(media: HTMLMediaElement, allowInitialLoad = true): () => boolean {
    const tracked = this.tracked.get(media)!;
    const lifecycleGeneration = tracked.lifecycleGeneration;
    const routeGeneration = this.routeGeneration;
    const routeKey = this.routeKey;
    const sourceIdentity = this.mediaSourceIdentity(media);
    // currentSrc can still name the previous resource while a new src is loading.
    const sourceAttribute = media.getAttribute('src');
    const sourceObject = media.srcObject;
    const emptiedGeneration = tracked.emptiedGeneration;
    // play() may start the first load before its queued loadstart event arrives.
    // Admit only that single settled initial load, not a reset/replacement.
    const initialLoad =
      allowInitialLoad &&
      media.readyState === 0 &&
      lifecycleGeneration === 1 &&
      !tracked.awaitingMetadata &&
      Boolean(sourceIdentity || sourceObject);
    return () =>
      this.started &&
      media.isConnected &&
      this.tracked.get(media) === tracked &&
      (tracked.lifecycleGeneration === lifecycleGeneration ||
        (initialLoad &&
          tracked.lifecycleGeneration === lifecycleGeneration + 1 &&
          !tracked.awaitingMetadata)) &&
      tracked.emptiedGeneration === emptiedGeneration &&
      this.routeGeneration === routeGeneration &&
      this.routeKey === routeKey &&
      siteMediaRouteKey(this.doc.URL) === routeKey &&
      this.mediaSourceIdentity(media) === sourceIdentity &&
      media.getAttribute('src') === sourceAttribute &&
      media.srcObject === sourceObject &&
      this.currentMediaEntries(tracked.elementId).some(([entry]) => entry === media);
  }

  private toInfo(media: HTMLMediaElement, tracked: TrackedMedia, view: Window): MediaElementInfo {
    const isVideo = media instanceof HTMLVideoElement;
    const sourceUrl = resolvedUrl(media.currentSrc || media.getAttribute('src') || '', this.doc);
    const duration =
      Number.isFinite(media.duration) && media.duration >= 0 ? media.duration : undefined;
    const rect = this.mediaGeometry(media, view);
    const width = isVideo
      ? finiteOr(media.videoWidth, 0) || finiteOr(rect.width, 0) || undefined
      : finiteOr(rect.width, 0) || undefined;
    const height = isVideo
      ? finiteOr(media.videoHeight, 0) || finiteOr(rect.height, 0) || undefined
      : finiteOr(rect.height, 0) || undefined;
    const poster = isVideo ? resolvedUrl(media.getAttribute('poster') ?? '', this.doc) : undefined;

    return {
      elementId: tracked.elementId,
      lifecycleGeneration: tracked.lifecycleGeneration,
      frameId: this.options.frameId ?? 0,
      kind: isVideo ? 'video' : 'audio',
      title:
        media.getAttribute('aria-label') ||
        media.getAttribute('title') ||
        this.doc.title ||
        (isVideo ? '视频' : '音频'),
      ...(sourceUrl ? { sourceUrl } : {}),
      ...(poster ? { poster } : {}),
      ...(duration == null ? {} : { duration }),
      currentTime: Math.max(0, finiteOr(media.currentTime, 0)),
      playbackRate: finiteOr(media.playbackRate, 1),
      volume: Math.min(1, Math.max(0, finiteOr(media.volume, 1))),
      muted: media.muted,
      ended: media.ended,
      paused: media.paused,
      ...(width == null ? {} : { width }),
      ...(height == null ? {} : { height }),
      visibleArea: rect.area,
      lastActiveAt: tracked.lastActiveAt,
    };
  }

  private mediaGeometry(media: HTMLMediaElement, view: Window) {
    const Observer = this.doc.defaultView?.IntersectionObserver;
    // Legacy engines/test DOMs without observation retain their existing path.
    if (!Observer) {
      const rect = media.getBoundingClientRect();
      return { width: rect.width, height: rect.height, area: visibleArea(media, view) };
    }
    const previous = this.geometry.get(media);
    if (previous) return previous;
    if (!this.geometryObserver) {
      const observer = new Observer(
        (entries) => {
          if (this.geometryObserver !== observer) return;
          let observed = false;
          for (const entry of entries) {
            if (!this.tracked.has(entry.target as HTMLMediaElement)) continue;
            observed = true;
            this.geometry.set(entry.target, {
              width: entry.boundingClientRect.width,
              height: entry.boundingClientRect.height,
              area: entry.isIntersecting
                ? Math.round(entry.intersectionRect.width * entry.intersectionRect.height)
                : 0,
            });
          }
          if (observed) this.scheduleEmit(true);
        },
        { threshold: Array.from({ length: 101 }, (_, index) => index / 100) },
      );
      this.geometryObserver = observer;
      const SizeObserver = this.doc.defaultView?.ResizeObserver;
      if (SizeObserver) {
        const sizeObserver = new SizeObserver((entries) => {
          if (this.sizeObserver !== sizeObserver) return;
          for (const entry of entries) {
            // Reobserve resized media to obtain an updated viewport intersection,
            // even when its intersection ratio remains exactly one.
            if (!this.tracked.has(entry.target as HTMLMediaElement)) continue;
            this.geometryObserver?.unobserve(entry.target);
            this.geometryObserver?.observe(entry.target);
          }
        });
        this.sizeObserver = sizeObserver;
      }
    }
    const initial = { width: 0, height: 0, area: 0 };
    this.geometry.set(media, initial);
    this.geometryObserver.observe(media);
    this.sizeObserver?.observe(media);
    return initial;
  }

  private async togglePictureInPicture(
    media: HTMLMediaElement,
    isCurrent: () => boolean,
  ): Promise<boolean> {
    if (!(media instanceof HTMLVideoElement)) return false;
    const pipDocument = this.doc as Document & {
      pictureInPictureElement?: Element | null;
      exitPictureInPicture?: () => Promise<void>;
    };
    const pipVideo = media as HTMLVideoElement & {
      requestPictureInPicture?: () => Promise<unknown>;
    };
    try {
      if (pipDocument.pictureInPictureElement === media) {
        if (!pipDocument.exitPictureInPicture) return false;
        await pipDocument.exitPictureInPicture();
        return isCurrent();
      }
      if (media.disablePictureInPicture || !pipVideo.requestPictureInPicture) return false;
      if (pipDocument.pictureInPictureElement && pipDocument.exitPictureInPicture) {
        await pipDocument.exitPictureInPicture();
        if (!isCurrent()) return false;
      }
      await pipVideo.requestPictureInPicture();
      return isCurrent();
    } catch {
      return false;
    }
  }
}
