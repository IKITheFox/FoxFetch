import type { MediaAsset, MediaRequestHeaders } from '../../shared/types';
import {
  classifyMedia,
  extensionFromMime,
  extensionFromUrl,
  filenameFromUrl,
  stableId,
} from '../../shared/utils';
import {
  networkMediaResourceIdentity,
  parseNetworkByteRange,
  resolveNetworkMediaCandidates,
  type NetworkMediaObservation,
} from './media-observation';
import {
  clearBilibiliTrackProbeCache,
  isBilibiliTrackProbeCandidate,
  sniffBilibiliNetworkTrack,
} from './bilibili-track-sniffer';
import { isSupportedMediaVideoPage } from '../detector/media-settlement';
import { isBilibiliMediaHost } from '../detector/bilibili-media';
import { siteMediaRouteKey } from '../detector/site-media';
import { runtimePerformance } from '../diagnostics/runtime-performance';

export interface NetworkRequestContext {
  documentId?: string;
  frameId: number;
  /** Stable media route captured when the request began. */
  routeKey?: string;
  /** Media generation captured when the request began. */
  mediaEpoch: number;
}

export type NetworkAssetHandler = (
  tabId: number,
  asset: MediaAsset,
  context: NetworkRequestContext,
) => void | Promise<void>;

export type NetworkObservationHandler = (
  tabId: number,
  observation: NetworkMediaObservation,
  context: Readonly<NetworkRequestContext>,
) => void | Promise<void>;

export type NetworkMediaEpochProvider = (tabId: number) => number | undefined;

/**
 * A document id survives same-document SPA navigation and cannot identify the
 * playing video. Adopt worker-restart quarantine only with a route-bearing URL
 * or an asset independently confirmed by a non-network detector.
 */
export function canAdoptQuarantinedNetworkAsset(
  asset: MediaAsset,
  currentPageUrl: string,
  authoritativeAssetIds: ReadonlySet<string>,
): boolean {
  const exactAuthoritativeAsset =
    authoritativeAssetIds.has(asset.id) ||
    authoritativeAssetIds.has(`url:${networkMediaResourceIdentity(asset.url)}`);
  if (exactAuthoritativeAsset) return true;
  try {
    const assetUrl = new URL(asset.url);
    const hostname = assetUrl.hostname.toLowerCase();
    if (/\.m4s$/iu.test(assetUrl.pathname) && isBilibiliMediaHost(hostname)) {
      // A recommendation prefetch normally inherits the old page Referer, so
      // route equality cannot prove which BVID/CID owns an opaque DASH URL.
      return false;
    }
  } catch {
    // Invalid URLs cannot be Bilibili DASH resources; retain generic policy.
  }
  const currentRouteKey = siteMediaRouteKey(currentPageUrl);
  const explicitRouteUrls = [asset.requestHeaders?.referer, asset.pageUrl].filter(
    (value): value is string => Boolean(value && isSupportedMediaVideoPage(value)),
  );
  return explicitRouteUrls.some((value) => siteMediaRouteKey(value) === currentRouteKey);
}

export function authoritativeNetworkAssetKeys(asset: MediaAsset): readonly string[] {
  return [asset.id, `url:${networkMediaResourceIdentity(asset.url)}`];
}

let registered = false;
interface ObserverOwner {
  handler: NetworkAssetHandler;
  observationHandler: NetworkObservationHandler | undefined;
  mediaEpochProvider: NetworkMediaEpochProvider | undefined;
}
let activeOwner: ObserverOwner | undefined;
// Keep failed removals owned until a later stop/start can retry them. A partial
// installation must never leave an enabled consumer or install duplicate hooks.
let listenerRemovers: Array<() => void> = [];
let cleanupWarningIssued = false;
let requestStartSource: { listenersPresent: () => boolean; coverageLost: boolean } | undefined;
let requestStartCoverageLost = false;
const requestStartsById = new Map<string, {
  tabId: number;
  frameId: number;
  documentId: string | undefined;
  mediaEpoch: number;
}>();
const requestHeadersById = new Map<string, MediaRequestHeaders>();
const requestContextById = new Map<string, Readonly<NetworkRequestContext>>();
const MAX_PENDING_REQUEST_HEADERS = 1_024;

// Optional source-local ownership, not a complete network/Worker credential.
// No URL, request id, header, callback payload or error is copied into it.
let observerKnown = true,
  observerEpoch = 0,
  observerPending = 0,
  observerTransitioning = 0,
  observerLifecycleDepth = 0;
let observerOwnerSource: ObserverOwner | undefined;
let observerOwnerIdentity: object | undefined;
let observerStoppedIdentity: object | undefined;
let observerPromise: PromiseConstructor | undefined;
let observerPromisePrototype: Promise<unknown> | undefined;
let observerResolve: PromiseConstructor['resolve'] | undefined;
let observerThen: typeof Promise.prototype.then | undefined;
let observerCatch: typeof Promise.prototype.catch | undefined;
let observerSpecies: PropertyDescriptor | undefined;
let observerDescriptor: typeof Object.getOwnPropertyDescriptor | undefined;
let observerPrototype: typeof Object.getPrototypeOf | undefined;
let observerApply: typeof Reflect.apply | undefined;
let observerMapPrototype: object | undefined;
let observerMapSize: (() => unknown) | undefined;
try {
  observerStoppedIdentity = Object.freeze({ __proto__: null });
  observerDescriptor = Object.getOwnPropertyDescriptor;
  observerPrototype = Object.getPrototypeOf;
  observerApply = Reflect.apply;
  observerPromise = Promise;
  observerPromisePrototype = Promise.prototype;
  observerResolve = observerDescriptor(Promise, 'resolve')?.value;
  observerThen = observerDescriptor(Promise.prototype, 'then')?.value;
  observerCatch = observerDescriptor(Promise.prototype, 'catch')?.value;
  observerSpecies = observerDescriptor(Promise, Symbol.species);
  observerMapPrototype = observerPrototype(requestContextById) as object;
  observerMapSize = observerDescriptor(observerMapPrototype, 'size')?.get;
  if (
    typeof observerDescriptor !== 'function' ||
    typeof observerPrototype !== 'function' ||
    typeof observerApply !== 'function' ||
    typeof observerResolve !== 'function' ||
    typeof observerThen !== 'function' ||
    typeof observerCatch !== 'function' ||
    typeof observerMapSize !== 'function' ||
    observerPrototype(requestHeadersById) !== observerMapPrototype ||
    observerPrototype(requestStartsById) !== observerMapPrototype ||
    !observerSpecies ||
    typeof observerSpecies.get !== 'function'
  )
    observerKnown = false;
} catch {
  observerKnown = false;
}
function changeObserverOwnership(): void {
  if (observerEpoch >= 9007199254740991) observerKnown = false;
  else observerEpoch++;
}
function beginObserverOwnership(): (() => void) | undefined {
  try {
    if (!observerKnown) return;
    if (observerPending >= 512) {
      observerKnown = false;
      return;
    }
    observerPending++;
    changeObserverOwnership();
    let active = true;
    return () => {
      try {
        if (!active || observerPending <= 0) {
          observerKnown = false;
          return;
        }
        active = false;
        observerPending--;
        changeObserverOwnership();
      } catch {
        observerKnown = false;
      }
    };
  } catch {
    observerKnown = false;
    return;
  }
}
function refreshObserverOwner(): void {
  try {
    if (observerOwnerSource === activeOwner) return;
    observerOwnerSource = activeOwner;
    observerOwnerIdentity = activeOwner
      ? (Object.freeze(Object.create(null)) as object)
      : undefined;
    changeObserverOwnership();
  } catch {
    observerKnown = false;
  }
}
function beginObserverTransition(lifecycle = false): () => void {
  observerTransitioning++;
  if (lifecycle && observerLifecycleDepth++ !== 0) observerKnown = false;
  const finish = beginObserverOwnership();
  return () => {
    refreshObserverOwner();
    if (lifecycle) observerLifecycleDepth--;
    observerTransitioning--;
    finish?.();
  };
}
interface ObserverConsumerWork {
  finish: (() => void) | undefined;
  returned: boolean;
  threw: boolean;
  value: unknown;
  opaqueDiagnostic: boolean;
}
function beginObserverConsumer(): ObserverConsumerWork | undefined {
  try {
    return {
      finish: beginObserverOwnership(),
      returned: false,
      threw: false,
      value: undefined,
      opaqueDiagnostic: false,
    };
  } catch {
    observerKnown = false;
    return;
  }
}
function invokeObserverConsumer(
  callback: () => void | Promise<void>,
  work: ObserverConsumerWork | undefined,
) {
  try {
    const value = callback();
    if (work) {
      work.returned = true;
      work.value = value;
    }
    return value;
  } catch (error) {
    if (work) work.threw = true;
    throw error;
  }
}
function invokeObserverDiagnostic<T>(
  operation: () => T,
  work: ObserverConsumerWork | undefined,
): T {
  try {
    const value = operation();
    if (value !== undefined) {
      observerKnown = false;
      if (work && value !== null && (typeof value === 'object' || typeof value === 'function'))
        work.opaqueDiagnostic = true;
    }
    return value;
  } catch (error) {
    observerKnown = false;
    throw error;
  }
}
function observeObserverNativeVoid<T>(value: T): T {
  if (value !== undefined) observerKnown = false;
  return value;
}
function observeRawConsumerSettlement(
  actual: Promise<void> | undefined,
  work: ObserverConsumerWork | undefined,
): void {
  if (!work) return;
  try {
    const value = work.value;
    work.value = undefined;
    if (work.opaqueDiagnostic) return;
    if (!actual) {
      if (work.threw || (work.returned && value === undefined)) work.finish?.();
      else observerKnown = false;
      return;
    }
    // The original native Promise.resolve ran exactly once. Equality with its
    // original non-void result identifies the ordinary native-Promise case;
    // a thenable/subclass/opaque result is unknown without reading its then.
    if (
      !work.returned ||
      (value !== undefined && value !== actual) ||
      !observerDescriptor ||
      !observerPrototype ||
      !observerApply ||
      !observerPromise ||
      !observerPromisePrototype ||
      !observerThen ||
      observerDescriptor(globalThis, 'Promise')?.value !== observerPromise ||
      observerDescriptor(observerPromise, 'resolve')?.value !== observerResolve ||
      observerDescriptor(observerPromisePrototype, 'then')?.value !== observerThen ||
      observerDescriptor(observerPromisePrototype, 'catch')?.value !== observerCatch ||
      observerDescriptor(observerPromisePrototype, 'constructor')?.value !== observerPromise ||
      observerDescriptor(observerPromise, Symbol.species)?.get !== observerSpecies?.get ||
      observerPrototype(actual) !== observerPromisePrototype ||
      observerDescriptor(actual, 'constructor') ||
      observerDescriptor(actual, 'then') ||
      observerDescriptor(actual, 'catch')
    ) {
      observerKnown = false;
      return;
    }
    const retire = () => {
      // Original catch was registered first. A rejection runs its actual
      // diagnostic before this raw-settlement observer can retire the ticket.
      if (!work.opaqueDiagnostic) work.finish?.();
    };
    const fulfilled = (value: unknown) => {
      if (value !== undefined) {
        observerKnown = false;
        // Original catch's default success path resolves its own result with
        // this value and can assimilate an object again. Do not read its then
        // or refund that opaque tail from raw settlement alone.
        if (value !== null && (typeof value === 'object' || typeof value === 'function')) return;
      }
      retire();
    };
    observerApply(observerThen, actual, [fulfilled, retire]);
  } catch {
    // Never observe the original .catch result: that would hide its original
    // public orphan rejection when the diagnostic throws or returns a failure.
    observerKnown = false;
  }
}

function observerTopologyIsCoherent(): boolean {
  return registered
    ? !!activeOwner && listenerRemovers.length === (requestStartSource ? 6 : 5)
    : !activeOwner && !requestStartSource && listenerRemovers.length === 0;
}

/** Pure O(1) local witness only. Retained request maps are not native-idle
 * evidence, and lost identities never become proof of request completion. */
export function readNetworkObserverHistoryObservation() {
  try {
    if (
      !observerDescriptor ||
      !observerPrototype ||
      !observerApply ||
      !observerMapPrototype ||
      !observerMapSize ||
      observerDescriptor(observerMapPrototype, 'size')?.get !== observerMapSize ||
      observerPrototype(requestHeadersById) !== observerMapPrototype ||
      observerPrototype(requestStartsById) !== observerMapPrototype ||
      observerPrototype(requestContextById) !== observerMapPrototype
    )
      throw undefined;
    // Call only the captured real getter, never a subsequently replaced getter.
    const headerCount: unknown = observerApply(observerMapSize, requestHeadersById, []);
    const contextCount: unknown = observerApply(observerMapSize, requestContextById, []);
    const startCount: unknown = observerApply(observerMapSize, requestStartsById, []);
    if (
      typeof headerCount !== 'number' ||
      !Number.isSafeInteger(headerCount) ||
      headerCount < 0 ||
      typeof contextCount !== 'number' ||
      !Number.isSafeInteger(contextCount) ||
      contextCount < 0 ||
      typeof startCount !== 'number' ||
      !Number.isSafeInteger(startCount) ||
      startCount < 0
    )
      throw undefined;
    const headers = headerCount,
      contexts = contextCount;
    return {
      complete: false as const,
      scope: 'network-observer-local-v1' as const,
      owner: observerOwnerSource === activeOwner ? observerOwnerIdentity : undefined,
      local: {
        known: observerKnown,
        settled:
          observerKnown &&
          observerPending === 0 &&
          observerTransitioning === 0 &&
          headers === 0 &&
          contexts === 0 &&
          startCount === 0 &&
          observerTopologyIsCoherent(),
        epoch: observerEpoch,
        pending: observerPending,
        transitioning: observerTransitioning,
        registered,
        ownerPresent: !!activeOwner,
        removers: listenerRemovers.length,
        requestHeaders: headers,
        requestContexts: contexts,
        requestStarts: startCount,
      },
    };
  } catch {
    observerKnown = false;
    return {
      complete: false as const,
      scope: 'network-observer-local-v1' as const,
      owner: undefined,
      local: {
        known: false,
        settled: false,
        epoch: observerEpoch,
        pending: observerPending,
        transitioning: observerTransitioning,
        registered: false,
        ownerPresent: false,
        removers: 0,
        requestHeaders: 0,
        requestContexts: 0,
        requestStarts: 0,
      },
    };
  }
}

/** Source-owned local fence for the Worker window, including a coherent stop. */
export function readNetworkObserverWorkerScope(requireRegistered = false, requireRequestStarts = false) {
  const { owner, local } = readNetworkObserverHistoryObservation();
  if (!local.known || local.transitioning !== 0 || !observerTopologyIsCoherent() ||
      (requireRegistered && !local.registered)) return;
  if (requireRequestStarts) {
    const registration = requestStartSource;
    if (!registration || registration.coverageLost || requestStartCoverageLost) return;
    let present = false;
    try {
      present = registration.listenersPresent();
    } catch {
      // A failed native check leaves coverage unknown for this registration.
    }
    if (!present) {
      registration.coverageLost = true;
      return;
    }
    // Native checks can overlap a reentrant event or registration change.
    if (registration !== requestStartSource || registration.coverageLost ||
        !observerKnown || observerEpoch !== local.epoch) return;
  }
  const scopeOwner = local.registered ? owner : observerStoppedIdentity;
  if (scopeOwner) return { owner: scopeOwner, epoch: local.epoch, settled: local.settled };
}

/** The local observer has no live registration or retained request work. */
export function readNetworkObserverStoppedScope() {
  const { local } = readNetworkObserverHistoryObservation();
  if (local.settled && !local.registered && !requestStartCoverageLost)
    return { owner: observerStoppedIdentity, epoch: local.epoch, settled: true };
}

function headerValue(
  headers: chrome.webRequest.HttpHeader[] | undefined,
  name: string,
): string | undefined {
  return headers?.find((header) => header.name?.toLowerCase() === name)?.value;
}

function safeHeaderValue(value?: string): string | undefined {
  if (!value || value.length > 16_384 || /[\r\n]/u.test(value)) return undefined;
  return value;
}

function httpUrlHeader(value?: string): string | undefined {
  const safe = safeHeaderValue(value);
  if (!safe) return undefined;
  try {
    const parsed = new URL(safe);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/** Capture only replay-critical headers; Cookie is browser-managed and never retained. */
export function mediaRequestHeadersFromWebRequest(
  headers: chrome.webRequest.HttpHeader[] | undefined,
): MediaRequestHeaders | undefined {
  const referer = httpUrlHeader(headerValue(headers, 'referer'));
  const originValue = httpUrlHeader(headerValue(headers, 'origin'));
  const origin = originValue ? new URL(originValue).origin : undefined;
  const authorization = safeHeaderValue(headerValue(headers, 'authorization'));
  const accept = safeHeaderValue(headerValue(headers, 'accept'));
  if (!referer && !origin && !authorization && !accept) return undefined;
  return {
    ...(referer ? { referer } : {}),
    ...(origin ? { origin } : {}),
    ...(authorization ? { authorization } : {}),
    ...(accept ? { accept } : {}),
  };
}

function readRequestMediaEpoch(owner: ObserverOwner, tabId: number): number {
  try {
    return owner.mediaEpochProvider?.(tabId) ?? -1;
  } catch {
    // Without a request-start generation the consumer must quarantine the asset.
    return -1;
  }
}

function onBeforeRequest(details: chrome.webRequest.OnBeforeRequestDetails): undefined {
  const owner = activeOwner;
  if (!owner || details.tabId < 0) return;
  const finishTransition = beginObserverTransition();
  try {
    const { requestId, tabId, frameId, documentId } = details;
    clearRequestHop(requestId);
    // Chrome can report the same request ID again during redirects. Keep the
    // first owner's generation until a terminal event.
    if (requestStartCoverageLost || requestStartsById.has(requestId)) return;
    if (requestStartsById.size >= MAX_PENDING_REQUEST_HEADERS) {
      // An unrecorded request may appear again after a redirect. Do not assign
      // it a later media epoch when space frees up.
      requestStartCoverageLost = true;
      observerKnown = false;
      return;
    }
    const start = { tabId, frameId, documentId, mediaEpoch: -1 };
    requestStartsById.set(requestId, start);
    const mediaEpoch = readRequestMediaEpoch(owner, tabId);
    if (activeOwner === owner && requestStartsById.get(requestId) === start)
      start.mediaEpoch = mediaEpoch;
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

function onBeforeSendHeaders(
  details: chrome.webRequest.OnBeforeSendHeadersDetails,
): chrome.webRequest.BlockingResponse | undefined {
  const finishTransition = beginObserverTransition();
  try {
    const owner = activeOwner;
    if (details.tabId < 0 || !owner) return undefined;
    if (!/^https?:\/\//iu.test(details.url)) return undefined;
    const start = requestStartsById.get(details.requestId);
    const matchingStart = start?.tabId === details.tabId &&
      start.frameId === details.frameId && start.documentId === details.documentId;
    const mediaEpoch = matchingStart
      ? start.mediaEpoch
      : requestStartSource ? -1 : readRequestMediaEpoch(owner, details.tabId);
    if (activeOwner !== owner) return undefined;
    const requestHeaders = mediaRequestHeadersFromWebRequest(details.requestHeaders);
    if (requestHeaders) requestHeadersById.set(details.requestId, requestHeaders);
    else requestHeadersById.delete(details.requestId);
    const routeUrl = requestHeaders?.referer ?? details.initiator;
    requestContextById.set(
      details.requestId,
      Object.freeze({
        frameId: details.frameId,
        mediaEpoch,
        ...(details.documentId ? { documentId: details.documentId } : {}),
        ...(routeUrl ? { routeKey: siteMediaRouteKey(routeUrl) } : {}),
      }),
    );

    while (requestHeadersById.size > MAX_PENDING_REQUEST_HEADERS) {
      observerKnown = false;
      const oldest = requestHeadersById.keys().next().value as string | undefined;
      if (!oldest) break;
      requestHeadersById.delete(oldest);
    }
    while (requestContextById.size > MAX_PENDING_REQUEST_HEADERS) {
      observerKnown = false;
      const oldest = requestContextById.keys().next().value as string | undefined;
      if (!oldest) break;
      requestContextById.delete(oldest);
    }
    return undefined;
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

function clearRequestHop(requestId: string): void {
  requestHeadersById.delete(requestId);
  requestContextById.delete(requestId);
}

function clearRequestContext(details: { requestId: string }): void {
  const finishTransition = beginObserverTransition();
  try {
    clearRequestHop(details.requestId);
    requestStartsById.delete(details.requestId);
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

function contextForNetworkEvent(details: {
  requestId: string;
  frameId: number;
  documentId?: string;
  initiator?: string;
}): Readonly<NetworkRequestContext> {
  // Never synthesize request-start ownership from the delivery-time provider.
  return (
    requestContextById.get(details.requestId) ??
    Object.freeze({
      frameId: details.frameId,
      mediaEpoch: -1,
      ...(details.documentId ? { documentId: details.documentId } : {}),
      ...(details.initiator ? { routeKey: siteMediaRouteKey(details.initiator) } : {}),
    })
  );
}

export function responseSizeFromHeaders(
  statusCode: number,
  headers: chrome.webRequest.HttpHeader[] | undefined,
): number | undefined {
  const contentRange = headerValue(headers, 'content-range');
  const totalFromRange = /\bbytes\s+\d+-\d+\/(\d+|\*)/iu.exec(contentRange ?? '')?.[1];
  if (totalFromRange && totalFromRange !== '*') {
    const total = Number(totalFromRange);
    if (Number.isFinite(total) && total > 0) return total;
  }
  if (statusCode === 206) return undefined;
  const contentLength = Number(headerValue(headers, 'content-length'));
  return Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
}

function dispatchNetworkObservation(
  details: chrome.webRequest.OnHeadersReceivedDetails,
  observation: NetworkMediaObservation,
  context: Readonly<NetworkRequestContext>,
  owner: ObserverOwner,
): void {
  if (activeOwner !== owner) return;
  if (owner.observationHandler) {
    invokeConsumer('capture', () => owner.observationHandler!(details.tabId, observation, context));
  }
  // A synchronous consumer may stop or replace the subscription. This event
  // belongs to the old owner; do not forward its second half to either owner.
  if (activeOwner !== owner) return;

  if (observation.trackProbePending === true) return;

  // HEAD can enrich capture metadata, but chrome.downloads would replay it as a
  // GET. Non-GET endpoints (notably analytics beacons) are never downloadable.
  if (details.method.toUpperCase() !== 'GET') return;

  const resolved = resolveNetworkMediaCandidates([observation])[0];
  const resolvedKind =
    resolved &&
    resolved.role !== 'unknown' &&
    resolved.confidence !== 'low' &&
    (resolved.kind === 'video' || resolved.kind === 'audio' || resolved.kind === 'playlist')
      ? resolved.kind
      : undefined;
  const assetUrl = resolved?.url ?? details.url;
  const assetMime = resolved?.mime ?? observation.mime;
  const assetSize = resolved?.size ?? observation.size;
  const fallbackKind =
    resolved && resolved.role !== 'unknown' ? classifyMedia(assetUrl, assetMime) : undefined;
  const kind = resolvedKind ?? fallbackKind;
  if (!kind) return;
  const extension = extensionFromMime(assetMime) ?? extensionFromUrl(assetUrl);
  const observedAt = Date.now();
  const asset: MediaAsset = {
    id: stableId(`${kind}:${networkMediaResourceIdentity(details.url)}`),
    url: assetUrl,
    pageUrl: details.initiator ?? '',
    pageTitle: '',
    frameId: details.frameId,
    kind,
    detectedBy: ['network'],
    ...(assetMime ? { mime: assetMime } : {}),
    ...(extension ? { extension } : {}),
    filename: filenameFromUrl(assetUrl, `${kind}-${stableId(assetUrl)}`),
    ...(assetSize == null ? {} : { size: assetSize }),
    ...(observation.requestHeaders ? { requestHeaders: { ...observation.requestHeaders } } : {}),
    downloadable: !details.url.startsWith('blob:'),
    discoveredAt: observedAt,
    lastObservedAt: observedAt,
  };
  invokeConsumer('asset', () =>
    owner.handler(details.tabId, asset, {
      ...context,
    }),
  );
}

function invokeConsumer(kind: 'asset' | 'capture', callback: () => void | Promise<void>): void {
  const consumerWork = beginObserverConsumer();
  let consumerPromise: Promise<void> | undefined;
  // Fixed numeric categories only: no Error, URL, headers or payload retained.
  const failed = () =>
    invokeObserverDiagnostic(
      () =>
        runtimePerformance.count(
          kind === 'asset' ? 'network.assetFailure' : 'network.captureFailure',
        ),
      consumerWork,
    );
  try {
    // Keep the original catch registration first. Its returned Promise remains
    // ignored exactly as before: a diagnostic throw/rejection stays public.
    void (consumerPromise = Promise.resolve(invokeObserverConsumer(callback, consumerWork))).catch(
      failed,
    );
  } catch {
    // A failing optional consumer must not escape the Chrome event callback or
    // suppress another consumer. Never log request URLs or replay headers here.
    failed();
  } finally {
    observeRawConsumerSettlement(consumerPromise, consumerWork);
  }
}

function onHeadersReceived(
  details: chrome.webRequest.OnHeadersReceivedDetails,
): chrome.webRequest.BlockingResponse | undefined {
  const finishTransition = beginObserverTransition();
  try {
    const owner = activeOwner;
    if (details.tabId < 0 || !owner) return undefined;
    if (!/^https?:\/\//i.test(details.url)) return undefined;
    if (details.documentLifecycle && details.documentLifecycle !== 'active') return undefined;
    const mime = headerValue(details.responseHeaders, 'content-type')?.split(';')[0]?.trim();
    const size = responseSizeFromHeaders(details.statusCode, details.responseHeaders);
    const range = parseNetworkByteRange(
      headerValue(details.responseHeaders, 'content-range') ?? '',
    );
    const requestHeaders = requestHeadersById.get(details.requestId);
    const requestContext = contextForNetworkEvent(details);
    const observation: NetworkMediaObservation = {
      requestId: details.requestId,
      url: details.url,
      method: details.method,
      ...(details.initiator ? { initiator: details.initiator } : {}),
      ...(details.documentId ? { documentId: details.documentId } : {}),
      frameId: details.frameId,
      resourceType: details.type,
      ...(mime ? { mime } : {}),
      status: details.statusCode,
      ...(size == null ? {} : { size }),
      time: details.timeStamp,
      ...(range ? { range } : {}),
      ...(requestHeaders ? { requestHeaders: { ...requestHeaders } } : {}),
    };
    if (details.method.toUpperCase() === 'GET' && isBilibiliTrackProbeCandidate(details.url)) {
      dispatchNetworkObservation(
        details,
        {
          ...observation,
          trackProbePending: true,
          ...(observation.range ? { range: { ...observation.range } } : {}),
          ...(observation.requestHeaders
            ? { requestHeaders: { ...observation.requestHeaders } }
            : {}),
        },
        requestContext,
        owner,
      );
      // A raw consumer may synchronously retire this owner. Do not launch its probe.
      if (activeOwner !== owner) return undefined;
      const finishRefinement = beginObserverOwnership();
      try {
        void sniffBilibiliNetworkTrack(details.url, requestHeaders).then(
          (sniffedKind) => {
            try {
              dispatchNetworkObservation(
                details,
                {
                  ...observation,
                  trackProbePending: false,
                  ...(sniffedKind ? { sniffedKind } : {}),
                },
                requestContext,
                owner,
              );
            } catch (error) {
              observerKnown = false;
              throw error;
            } finally {
              finishRefinement?.();
            }
          },
          () => {
            try {
              return dispatchNetworkObservation(
                details,
                { ...observation, trackProbePending: false },
                requestContext,
                owner,
              );
            } catch (error) {
              observerKnown = false;
              throw error;
            } finally {
              finishRefinement?.();
            }
          },
        );
      } catch (error) {
        // A failed original then registration cannot prove the raw probe ended.
        observerKnown = false;
        throw error;
      }
      return undefined;
    }
    dispatchNetworkObservation(details, observation, requestContext, owner);
    return undefined;
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

function onBeforeRedirect(details: chrome.webRequest.OnBeforeRedirectDetails): void {
  const finishTransition = beginObserverTransition();
  try {
    const owner = activeOwner;
    if (details.tabId < 0 || !owner) return;
    const { requestId } = details;
    if (/^data:/i.test(details.redirectUrl)) {
      // Chrome does not report a subsequent completion or error for this hop.
      clearRequestHop(requestId);
      requestStartsById.delete(requestId);
      return;
    }
    const requestHeaders = requestHeadersById.get(requestId);
    const previousContext = requestContextById.get(requestId);
    if (requestStartSource) clearRequestHop(requestId);
    if (!owner.observationHandler) return;
    if (!/^https?:\/\//i.test(details.url) || !/^https?:\/\//i.test(details.redirectUrl)) return;
    if (details.documentLifecycle && details.documentLifecycle !== 'active') return;
    const mime = headerValue(details.responseHeaders, 'content-type')?.split(';')[0]?.trim();
    const size = responseSizeFromHeaders(details.statusCode, details.responseHeaders);
    const range = parseNetworkByteRange(
      headerValue(details.responseHeaders, 'content-range') ?? '',
    );
    const observation: NetworkMediaObservation = {
      requestId: details.requestId,
      url: details.url,
      method: details.method,
      ...(details.initiator ? { initiator: details.initiator } : {}),
      ...(details.documentId ? { documentId: details.documentId } : {}),
      frameId: details.frameId,
      resourceType: details.type,
      ...(mime ? { mime } : {}),
      status: details.statusCode,
      ...(size == null ? {} : { size }),
      time: details.timeStamp,
      ...(range ? { range } : {}),
      ...(requestHeaders ? { requestHeaders: { ...requestHeaders } } : {}),
      redirect: {
        fromUrl: details.url,
        toUrl: details.redirectUrl,
        status: details.statusCode,
        time: details.timeStamp,
      },
    };
    const context = previousContext ?? contextForNetworkEvent(details);
    invokeConsumer('capture', () => owner.observationHandler!(details.tabId, observation, context));
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

export async function hasFullDetectionPermission(): Promise<boolean> {
  return chrome.permissions.contains({
    permissions: ['webRequest'],
    origins: ['http://*/*', 'https://*/*'],
  });
}

export function startNetworkObserver(
  handler: NetworkAssetHandler,
  observationHandler?: NetworkObservationHandler,
  mediaEpochProvider?: NetworkMediaEpochProvider,
): boolean {
  if (
    registered &&
    activeOwner?.handler === handler &&
    activeOwner.observationHandler === observationHandler &&
    activeOwner.mediaEpochProvider === mediaEpochProvider
  )
    return true;
  const finishTransition = beginObserverTransition(true);
  try {
    if (requestStartsById.size) requestStartCoverageLost = true;
    if (requestHeadersById.size || requestContextById.size || requestStartsById.size)
      observerKnown = false;
    activeOwner = undefined;
    clearBilibiliTrackProbeCache();
    requestHeadersById.clear();
    requestContextById.clear();
    requestStartsById.clear();
    const owner: ObserverOwner = { handler, observationHandler, mediaEpochProvider };
    if (registered) {
      activeOwner = owner;
      return true;
    }
    if (!removeOwnedListeners()) return false;
    try {
      // MV3 event listeners must be registered synchronously when the worker starts.
      // Chrome filters delivery until the optional webRequest and host grants exist.
      const native = chrome.webRequest;
      const {
        onHeadersReceived: headers,
        onBeforeRedirect: redirects,
        onBeforeSendHeaders: requests,
        onBeforeRequest: starts,
        onCompleted: completed,
        onErrorOccurred: errors,
      } = native;
      listenerRemovers.push(() =>
        observeObserverNativeVoid(headers.removeListener(onHeadersReceived)),
      );
      observeObserverNativeVoid(
        headers.addListener(onHeadersReceived, { urls: ['http://*/*', 'https://*/*'] }, [
          'responseHeaders',
        ]),
      );
      listenerRemovers.push(() =>
        observeObserverNativeVoid(redirects.removeListener(onBeforeRedirect)),
      );
      observeObserverNativeVoid(
        redirects.addListener(onBeforeRedirect, { urls: ['http://*/*', 'https://*/*'] }, [
          'responseHeaders',
        ]),
      );
      listenerRemovers.push(() =>
        observeObserverNativeVoid(requests.removeListener(onBeforeSendHeaders)),
      );
      observeObserverNativeVoid(
        requests.addListener(onBeforeSendHeaders, { urls: ['http://*/*', 'https://*/*'] }, [
          'requestHeaders',
          'extraHeaders',
        ]),
      );
      listenerRemovers.push(() =>
        observeObserverNativeVoid(completed.removeListener(clearRequestContext)),
      );
      observeObserverNativeVoid(
        completed.addListener(clearRequestContext, {
          urls: ['http://*/*', 'https://*/*'],
        }),
      );
      listenerRemovers.push(() =>
        observeObserverNativeVoid(errors.removeListener(clearRequestContext)),
      );
      observeObserverNativeVoid(
        errors.addListener(clearRequestContext, {
          urls: ['http://*/*', 'https://*/*'],
        }),
      );
      if (starts) {
        listenerRemovers.push(() => observeObserverNativeVoid(starts.removeListener(onBeforeRequest)));
        observeObserverNativeVoid(starts.addListener(onBeforeRequest, {
          urls: ['http://*/*', 'https://*/*'],
        }));
        requestStartSource = {
          coverageLost: false,
          listenersPresent: () =>
            chrome.webRequest === native &&
            native.onBeforeRequest === starts && starts.hasListener(onBeforeRequest) === true &&
            native.onBeforeSendHeaders === requests && requests.hasListener(onBeforeSendHeaders) === true &&
            native.onHeadersReceived === headers && headers.hasListener(onHeadersReceived) === true &&
            native.onBeforeRedirect === redirects && redirects.hasListener(onBeforeRedirect) === true &&
            native.onCompleted === completed && completed.hasListener(clearRequestContext) === true &&
            native.onErrorOccurred === errors && errors.hasListener(clearRequestContext) === true,
        };
      }
      registered = true;
      activeOwner = owner;
      return true;
    } catch {
      removeOwnedListeners();
      return false;
    }
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

export function stopNetworkObserver(): void {
  const finishTransition = beginObserverTransition(true);
  try {
    if (requestStartsById.size) requestStartCoverageLost = true;
    if (requestHeadersById.size || requestContextById.size || requestStartsById.size)
      observerKnown = false;
    activeOwner = undefined;
    clearBilibiliTrackProbeCache();
    registered = false;
    requestStartSource = undefined;
    requestHeadersById.clear();
    requestContextById.clear();
    requestStartsById.clear();
    removeOwnedListeners();
  } catch (error) {
    observerKnown = false;
    throw error;
  } finally {
    finishTransition();
  }
}

function removeOwnedListeners(): boolean {
  const failed: Array<() => void> = [];
  for (const remove of listenerRemovers) {
    try {
      remove();
    } catch {
      failed.push(remove);
    }
  }
  listenerRemovers = failed;
  if (failed.length && !cleanupWarningIssued) {
    invokeObserverDiagnostic(
      () => console.warn('FoxFetch: network listener cleanup deferred.'),
      undefined,
    );
    cleanupWarningIssued = true;
  } else if (!failed.length) {
    cleanupWarningIssued = false;
  }
  return failed.length === 0;
}
