import {
  readBilibiliMainDocumentCertificate,
  type BilibiliMainDocumentCertificate,
} from './bilibili-main-document-certificate';

export type BilibiliHistoryMainComparison = 'unknown' | 'unchanged' | 'changed';
export type BilibiliHistoryMainSnapshot = Extract<
  BilibiliMainDocumentCertificate,
  { complete: true }
>;
export type ReadBilibiliHistoryMainInputs = (
  expectedHref: string,
  urlArgument?: unknown,
) => BilibiliHistoryMainSnapshot | undefined;

const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const maxHref = 16_384;

/** Speculation is limited to hidden pages with a paused video. Never coerce a caller's URL. */
export function createStaticBilibiliHistoryMainReader(
  view: Window & typeof globalThis = window,
): ReadBilibiliHistoryMainInputs | undefined {
  try {
    const doc = view.document;
    const { Document, HTMLMediaElement, URL } = view;
    const visibility = descriptor(Document.prototype, 'visibilityState')?.get;
    const paused = descriptor(HTMLMediaElement.prototype, 'paused')?.get;
    const href = descriptor(URL.prototype, 'href')?.get;
    const querySelector = Document.prototype.querySelector;
    if (!visibility || !paused || !href) return;
    return (expectedHref, urlArgument) => {
      try {
        if (
          expectedHref.length > maxHref ||
          view.document !== doc ||
          doc.defaultView !== view ||
          apply(visibility, doc, []) !== 'hidden'
        )
          return;
        if (urlArgument != null && urlArgument !== expectedHref) {
          if (
            typeof urlArgument !== 'string' ||
            urlArgument.length > maxHref ||
            apply(href, new URL(urlArgument, expectedHref), []) !== expectedHref
          )
            return;
        }
        const player = apply(querySelector, doc, ['video']);
        if (!player || apply(paused, player, []) !== true) return;
        const certificate = readBilibiliMainDocumentCertificate(view);
        if (certificate.complete && certificate.pageUrl === expectedHref) return certificate;
      } catch {
        // The native History delegate and original notifications retain their ordinary path.
      }
    };
  } catch {
    return;
  }
}
