import {
  parseBilibiliInitialIdentity,
  type BilibiliInitialIdentity,
} from './bilibili-initial-identity';

export const BILIBILI_INITIAL_IDENTITY_KEY = '__foxfetchBilibiliInitialIdentityV1__';
const INSTALLED = '__foxfetchBilibiliInitialIdentityCaptureV1__';

/** Capture only parser-time JSON, before the site removes its initialization
 * script or converts identity properties to getters. Late injection is inert. */
export function installBilibiliInitialIdentityCapture(scope: Window = window): () => void {
  const doc = scope.document;
  if (doc.readyState !== 'loading' || Object.hasOwn(scope, INSTALLED)) return () => undefined;
  let route: URL;
  try {
    route = new URL(scope.location.href);
  } catch {
    return () => undefined;
  }
  const bvid = /^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/u.exec(route.pathname)?.[1]?.toUpperCase();
  if (!bvid || !(route.hostname === 'bilibili.com' || route.hostname.endsWith('.bilibili.com')))
    return () => undefined;
  let stopped = false,
    invalid = false,
    visited = 0,
    chars = 0;
  let identity: BilibiliInitialIdentity | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    const failures: unknown[] = [];
    for (const release of [
      () => observer.disconnect(),
      () => clearTimeout(timer),
      () => doc.removeEventListener('DOMContentLoaded', finish),
      () => scope.removeEventListener('pagehide', onPageHide),
    ]) {
      try { release(); } catch (error) { failures.push(error); }
    }
    identity = undefined;
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Initial identity cleanup failed');
  };
  const onPageHide = (event: PageTransitionEvent) => {
    if (event.isTrusted === true && event.currentTarget === scope) stop();
  };
  const inspect = (node: Node) => {
    if (stopped || ++visited > 4096) {
      invalid = true;
      stop();
      return;
    }
    const script =
      node.nodeName === 'SCRIPT'
        ? node
        : node.parentNode?.nodeName === 'SCRIPT'
          ? node.parentNode
          : undefined;
    if (!script) return;
    const text = script.textContent ?? '';
    // Reinspect parser chunks/replacements under the aggregate budget. Keep no
    // script nodes or text bodies after this synchronous inspection.
    if (!text) return;
    chars += text.length;
    if (chars > 4 * 1024 * 1024 || text.length > 1024 * 1024) {
      invalid = true;
      stop();
      return;
    }
    const parsed = parseBilibiliInitialIdentity(text);
    if (!parsed) return;
    if (parsed.bvid !== bvid || (identity && JSON.stringify(identity) !== JSON.stringify(parsed))) {
      invalid = true;
      stop();
      return;
    }
    identity = parsed;
  };
  const consume = (records: MutationRecord[]) => {
    for (const record of records) {
      inspect(record.target);
      for (const node of record.addedNodes) {
        inspect(node);
        if (stopped) return;
      }
      for (const node of record.removedNodes) {
        inspect(node);
        if (stopped) return;
      }
      if (stopped) return;
    }
  };
  const finish = () => {
    if (stopped || doc.readyState === 'loading') return;
    consume(observer.takeRecords());
    const captured = identity;
    if (!stopped && !invalid && captured && scope.document === doc) {
      try {
        if (!Object.hasOwn(scope, BILIBILI_INITIAL_IDENTITY_KEY)) {
          Object.defineProperty(scope, BILIBILI_INITIAL_IDENTITY_KEY, {
            value: Object.freeze({
              version: 1,
              documentUrl: route.origin + route.pathname,
              identity: captured,
            }),
            configurable: true,
          });
        }
      } catch {
        /* An occupied page-owned name is not authority to overwrite it. */
      }
    }
    stop();
  };
  const observer = new MutationObserver(consume);
  const timer = setTimeout(stop, 10_000);
  try {
    observer.observe(doc, { childList: true, subtree: true });
    doc.addEventListener('DOMContentLoaded', finish);
    scope.addEventListener('pagehide', onPageHide);
    // Only a complete installation may suppress a later retry.
    try {
      Object.defineProperty(scope, INSTALLED, { value: true });
    } catch {
      stop();
      return () => undefined;
    }
  } catch (error) {
    let cleanupFailed = false, cleanupFailure: unknown;
    try { stop(); } catch (cleanupError) { cleanupFailed = true; cleanupFailure = cleanupError; }
    if (cleanupFailed)
      throw new AggregateError([error, cleanupFailure], 'Initial identity setup failed', { cause: error });
    throw error;
  }
  return stop;
}
