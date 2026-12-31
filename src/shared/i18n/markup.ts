import { t, subscribeLanguage, type MessageKey } from './index';

/** Only build-time-marked extension labels are touched, never page text or titles. */
export function updateLocalizedMarkup(root: ParentNode): void {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    const previous = node.textContent ?? '';
    const next =
      (previous.match(/^\s*/)?.[0] ?? '') +
      t(node.dataset.i18n as MessageKey) +
      (previous.match(/\s*$/)?.[0] ?? '');
    if (previous !== next) node.textContent = next;
  });
  for (const attribute of ['title', 'aria-label', 'placeholder']) {
    root.querySelectorAll<HTMLElement>(`[data-i18n-${attribute}]`).forEach((node) => {
      const next = t(node.getAttribute(`data-i18n-${attribute}`) as MessageKey);
      if (node.getAttribute(attribute) !== next) node.setAttribute(attribute, next);
    });
  }
}

/** View lifetime only: observing removal does not inspect or translate DOM text. */
export function subscribeViewLanguage(
  element: HTMLElement,
  refresh: () => void,
  onDispose?: () => void,
): () => void {
  let disposed = false;
  let targets: Node[] = [];
  // Observing the document does not cross a shadow boundary. Observe each
  // containing root as well, including ancestor hosts removed in outer shadows.
  const observeRoots = () => {
    const next: Node[] = [element.ownerDocument];
    let root = element.getRootNode();
    while (root.nodeType === 11 && 'host' in root) {
      next.push(root);
      root = (root as ShadowRoot).host.getRootNode();
    }
    if (next.length === targets.length && next.every((root, i) => targets[i] === root)) return;
    observer.disconnect();
    targets = next;
    for (const target of targets) observer.observe(target, { childList: true, subtree: true });
  };
  const check = () => {
    if (disposed) return false;
    if (!element.isConnected) {
      dispose();
      return false;
    }
    observeRoots();
    return true;
  };
  const observer = new MutationObserver(() => {
    check();
  });
  const unsubscribe = subscribeLanguage(() => {
    // A language event may arrive before the removal mutation is delivered.
    if (check()) refresh();
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    const errors: unknown[] = [];
    for (const release of [unsubscribe, () => observer.disconnect()]) {
      try {
        release();
      } catch (error) {
        errors.push(error);
      }
    }
    targets = [];
    try {
      onDispose?.();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Language view disposal failed', { cause: errors[0] });
    }
  };
  try {
    observeRoots();
  } catch (error) {
    let cleanupError: unknown;
    let cleanupFailed = false;
    try {
      dispose();
    } catch (failure) {
      cleanupFailed = true;
      cleanupError = failure;
    }
    if (cleanupFailed) {
      throw new AggregateError([error, cleanupError], 'Language view setup and disposal failed', {
        cause: error,
      });
    }
    throw error;
  }
  return dispose;
}
