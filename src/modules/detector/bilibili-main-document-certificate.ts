import {
  readBilibiliMainWorldCertificate,
  readBilibiliMainWorldEvidence,
  type BilibiliMainWorldCertificate,
} from './bilibili-main-world-certificate';
import type { MainWorldMediaManifestSnapshot } from './main-world-media';

export type BilibiliMainDocumentCertificate =
  | { complete: false }
  | {
      schema: 'foxfetch-bilibili-main-document-certificate';
      version: 1;
      complete: true;
      pageUrl: string;
      timeOrigin: number;
      certificate: Extract<BilibiliMainWorldCertificate, { complete: true }>;
    };

type CompleteDocumentCertificate = Extract<BilibiliMainDocumentCertificate, { complete: true }>;
export type BilibiliMainDocumentEvidence =
  | { complete: false }
  | Readonly<{
      document: CompleteDocumentCertificate;
      manifest: MainWorldMediaManifestSnapshot;
    }>;

export interface BilibiliPageRequestObservation {
  pageUrl: string;
  timeOrigin: number;
  fetch: number;
  xhr: number;
}

/** Serialized MAIN diagnostic. Unchanged calls are not proof of an idle page. */
export function readBilibiliPageRequestObservation(nonce: string, begin: boolean): BilibiliPageRequestObservation | undefined {
  try {
    const doc = window.document, location = window.location, timing = window.performance;
    const pageUrl = location.href, timeOrigin = timing.timeOrigin;
    const slot = '__foxfetchBilibiliManifestCaptureStateV2__';
    const state = Object.getOwnPropertyDescriptor(window, slot)?.value;
    const fetch = state?.fetch, xhr = state?.xhr;
    const current = () => window.document === doc && doc.defaultView === window && doc.URL === pageUrl &&
      window.location === location && location.href === pageUrl && window.performance === timing &&
      Number.isFinite(timeOrigin) && timeOrigin > 0 && Object.is(timing.timeOrigin, timeOrigin) &&
      Object.getOwnPropertyDescriptor(window, slot)?.value === state && state?.fetch === fetch && state.xhr === xhr &&
      fetch?.wrapped === window.fetch && xhr?.prototype === window.XMLHttpRequest.prototype &&
      xhr.open === xhr.prototype.open && xhr.send === xhr.prototype.send;
    if (!current()) return;
    const fetchStarts: unknown = fetch.readRequestStarts?.(nonce, begin);
    const xhrStarts: unknown = xhr.readRequestStarts?.(nonce, begin);
    const count = (value: unknown): value is number => typeof value === 'number' &&
      Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
    if (!count(fetchStarts) || !count(xhrStarts) || !current()) return;
    return { pageUrl, timeOrigin, fetch: fetchStarts, xhr: xhrStarts };
  } catch {
    return undefined;
  }
}

/** Bundled MAIN entry boundary, not an executeScript.func with lost imports.
 * This is one fresh observation, not a future mutation fence or a pristine
 * page/intrinsic guarantee. Native frame/document/request binding belongs to
 * the Worker receiving InjectionResult, never to page-supplied fields. */
export function readBilibiliMainDocumentCertificate(
  scope: Window = window,
): BilibiliMainDocumentCertificate {
  return observeBilibiliMainDocument(scope, false);
}

export function readBilibiliMainDocumentEvidence(
  scope: Window = window,
): BilibiliMainDocumentEvidence {
  return observeBilibiliMainDocument(scope, true);
}

function observeBilibiliMainDocument(
  scope: Window,
  includeManifest: false,
): BilibiliMainDocumentCertificate;
function observeBilibiliMainDocument(
  scope: Window,
  includeManifest: true,
): BilibiliMainDocumentEvidence;
function observeBilibiliMainDocument(
  scope: Window,
  includeManifest: boolean,
): BilibiliMainDocumentCertificate | BilibiliMainDocumentEvidence {
  try {
    const doc = scope.document,
      location = scope.location,
      performance = scope.performance;
    const pageUrl = location.href,
      timeOrigin = performance.timeOrigin;
    if (
      typeof pageUrl !== 'string' ||
      !Number.isFinite(timeOrigin) ||
      timeOrigin < 0 ||
      Object.is(timeOrigin, -0) ||
      doc.defaultView !== scope ||
      doc.URL !== pageUrl
    )
      return { complete: false };
    const request = { pageUrl, globals: scope };
    const evidence = includeManifest ? readBilibiliMainWorldEvidence(request) : undefined;
    const certificate = evidence?.complete
      ? evidence.certificate
      : (evidence ?? readBilibiliMainWorldCertificate(request));
    if (
      !certificate.complete ||
      scope.document !== doc ||
      scope.location !== location ||
      scope.performance !== performance ||
      location.href !== pageUrl ||
      doc.URL !== pageUrl ||
      !Object.is(performance.timeOrigin, timeOrigin)
    )
      return { complete: false };
    const document: CompleteDocumentCertificate = Object.freeze({
      schema: 'foxfetch-bilibili-main-document-certificate',
      version: 1,
      complete: true,
      pageUrl,
      timeOrigin,
      certificate,
    });
    return evidence?.complete ? Object.freeze({ document, manifest: evidence.manifest }) : document;
  } catch {
    return { complete: false };
  }
}
