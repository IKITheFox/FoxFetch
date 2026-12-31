type VisibilityCallback = (visible: boolean) => void;
interface VisibilityEntry {
  visible: boolean;
  receive: VisibilityCallback;
}
interface VisibilityPool {
  entries: Map<Element, VisibilityEntry>;
  observer?: IntersectionObserver;
  changed: () => void;
}
const pools = new WeakMap<Document, VisibilityPool>();

/** One observer and one visibility listener per UI document, not per card. */
export function observePreviewVisibility(
  element: Element,
  receive: VisibilityCallback,
): () => void {
  const doc = element.ownerDocument;
  let pool = pools.get(doc);
  if (!pool) {
    const entries = new Map<Element, VisibilityEntry>();
    const changed = () => {
      for (const entry of entries.values())
        entry.receive(entry.visible && doc.visibilityState !== 'hidden');
    };
    pool = { entries, changed };
    if (typeof IntersectionObserver !== 'undefined') {
      pool.observer = new IntersectionObserver(
        (updates) => {
          for (const update of updates) {
            const entry = entries.get(update.target);
            if (!entry) continue;
            entry.visible = update.isIntersecting;
            entry.receive(entry.visible && doc.visibilityState !== 'hidden');
          }
        },
        { rootMargin: '96px 0px' },
      );
    }
    pools.set(doc, pool);
    doc.addEventListener('visibilitychange', changed);
  }
  const owner = pool;
  owner.entries.set(element, { visible: !owner.observer, receive });
  if (owner.observer) owner.observer.observe(element);
  else receive(doc.visibilityState !== 'hidden');
  return () => {
    owner.observer?.unobserve(element);
    owner.entries.delete(element);
    if (owner.entries.size === 0) {
      owner.observer?.disconnect();
      doc.removeEventListener('visibilitychange', owner.changed);
      pools.delete(doc);
    }
  };
}
