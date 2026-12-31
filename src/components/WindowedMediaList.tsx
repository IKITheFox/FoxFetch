import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { t } from '../shared/i18n';

const THRESHOLD = 200;
const GAP = 8;
const OVERSCAN = 4;
const FOCUSABLE =
  'button:not(:disabled),input:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]';

/** Window only uniform file cards, not variable-height product/task cards.
 * Keeps full data in the caller and offers a full-DOM accessibility/find mode.
 * Unexpected variable row heights safely fall back to the ordinary grid.
 */
export function WindowedMediaList<T extends { id: string }>({
  items,
  renderItem,
}: {
  items: readonly T[];
  renderItem: (item: T) => ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [showAll, setShowAll] = useState(false);
  // Keep only a token for the input that required fallback, not its assets.
  const layout = useMemo(() => ({ count: items.length }), [items]);
  const [mixedLayout, setMixedLayout] = useState<object>();
  const [rowHeight, setRowHeight] = useState(80);
  const measuredHeight = useRef(80);
  const scrollAdjustment = useRef(0);
  const [range, setRange] = useState({ start: 0, end: 20 });
  const [focusedId, setFocusedId] = useState<string>();
  const pendingFocus = useRef<
    { id: string; from: string; origin: Element; last: boolean } | undefined
  >(undefined);
  const large = items.length > THRESHOLD;
  const windowed = large && !showAll && !mixedLayout && typeof ResizeObserver !== 'undefined';
  const stride = rowHeight + GAP;
  const focusedIndex = focusedId == null ? -1 : items.findIndex((item) => item.id === focusedId);
  const start = Math.min(range.start, Math.max(0, items.length - 1));
  const end = Math.min(items.length, Math.max(start + 1, range.end));
  const indices = windowed
    ? Array.from({ length: end - start }, (_, offset) => start + offset)
    : items.map((_, index) => index);
  if (windowed && focusedIndex >= 0 && !indices.includes(focusedIndex)) {
    indices.push(focusedIndex);
    indices.sort((a, b) => a - b);
  }

  useLayoutEffect(() => {
    const node = host.current;
    const view = node?.ownerDocument.defaultView;
    if (!node || !view || !windowed) return;
    let frame = 0;
    let disposed = false;
    const update = () => {
      frame = 0;
      if (disposed) return;
      const top = node.getBoundingClientRect().top;
      const first = Math.max(0, Math.min(items.length - 1, Math.floor(-top / stride) - OVERSCAN));
      const last = Math.min(
        items.length,
        Math.max(first + 1, Math.ceil((view.innerHeight - top) / stride) + OVERSCAN),
      );
      setRange((old) =>
        old.start === first && old.end === last ? old : { start: first, end: last },
      );
    };
    const schedule = () => {
      if (!disposed && !frame) frame = view.requestAnimationFrame(update);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(node);
    // Earlier siblings can change the list's viewport offset without resizing it.
    if (node.parentElement) observer.observe(node.parentElement);
    view.addEventListener('scroll', schedule, { passive: true, capture: true });
    view.addEventListener('resize', schedule);
    update();
    return () => {
      disposed = true;
      observer.disconnect();
      view.removeEventListener('scroll', schedule, true);
      view.removeEventListener('resize', schedule);
      if (frame) view.cancelAnimationFrame(frame);
    };
  }, [items.length, stride, windowed]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!node || !windowed) return;
    let disposed = false;
    const observer = new ResizeObserver(() => {
      if (disposed) return;
      const heights = [...node.querySelectorAll<HTMLElement>('[data-media-list-row]')]
        .map((row) => row.getBoundingClientRect().height)
        .filter((height) => height > 0);
      if (!heights.length) return;
      if (Math.max(...heights) - Math.min(...heights) > 0.5) setMixedLayout(layout);
      else {
        const next = heights[0]!;
        const previous = measuredHeight.current;
        if (next !== previous) {
          // Preserve the visible row when responsive CSS changes every card's
          // height. Browser scroll anchoring is disabled for absolute rows.
          const anchor = Math.min(
            items.length,
            Math.max(0, Math.floor(-node.getBoundingClientRect().top / (previous + GAP))),
          );
          scrollAdjustment.current += anchor * (next - previous);
          measuredHeight.current = next;
          setRowHeight(next);
        }
      }
    });
    for (const row of node.querySelectorAll('[data-media-list-row]')) observer.observe(row);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [start, end, focusedIndex, items.length, layout, windowed]);

  useLayoutEffect(() => {
    const node = host.current;
    if (!node || !mixedLayout || showAll || !large || typeof ResizeObserver === 'undefined') return;
    // Observe only the full grid. A new data set or a later layout change
    // must prove all rows uniform before unmounting any of them. Ignore the
    // initial notification for the grid we just fell back to, to avoid a loop.
    let initial = mixedLayout === layout;
    let disposed = false;
    const observer = new ResizeObserver(() => {
      if (disposed) return;
      if (initial) {
        initial = false;
        return;
      }
      const rows = node.children;
      if (rows.length !== layout.count) return;
      let min = Infinity,
        max = 0;
      for (const row of rows) {
        const height = row.getBoundingClientRect().height;
        if (!Number.isFinite(height) || height <= 0) return;
        min = Math.min(min, height);
        max = Math.max(max, height);
        if (max - min > 0.5) return;
      }
      if (disposed) return;
      measuredHeight.current = max;
      setRowHeight(max);
      setMixedLayout(undefined);
    });
    observer.observe(node);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [large, layout, mixedLayout, showAll]);

  useLayoutEffect(() => {
    const adjustment = scrollAdjustment.current;
    scrollAdjustment.current = 0;
    if (adjustment && windowed)
      host.current?.ownerDocument.defaultView?.scrollBy({ top: adjustment, behavior: 'instant' });
  }, [rowHeight, windowed]);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target || !host.current) return;
    pendingFocus.current = undefined;
    const doc = host.current.ownerDocument;
    if (
      !windowed ||
      (doc.activeElement !== target.origin &&
        (target.origin.isConnected || doc.activeElement !== doc.body))
    )
      return;
    const from = items.findIndex((item) => item.id === target.from);
    if (from < 0 || items[from + (target.last ? -1 : 1)]?.id !== target.id) return;
    // Compare data values, not selector interpolation of arbitrary asset IDs.
    const row = [...host.current.querySelectorAll<HTMLElement>('[data-media-list-row]')].find(
      (element) => element.dataset.mediaListRow === target.id,
    );
    if (!row) return;
    const controls = [...row.querySelectorAll<HTMLElement>(FOCUSABLE)];
    // A temporarily unavailable resource may have no enabled controls.
    // Give the row one programmatic stop without adding another Tab stop.
    const control = (target.last ? controls.at(-1) : controls[0]) ?? row;
    control.focus({ preventScroll: true });
    if (doc.activeElement === control) row.scrollIntoView({ block: 'center', behavior: 'instant' });
  });

  useEffect(
    () => () => {
      pendingFocus.current = undefined;
    },
    [],
  );

  return (
    <div className="windowed-media-list">
      {large ? (
        <button
          className="windowed-media-list__mode"
          type="button"
          aria-pressed={showAll}
          onClick={() => {
            // Leaving explicit full mode must still check an earlier fallback.
            if (showAll && mixedLayout) setMixedLayout({});
            setShowAll((value) => !value);
          }}
        >
          {t(showAll ? 'resources.windowed' : 'resources.showAll')}
        </button>
      ) : null}
      <div
        ref={host}
        role="list"
        className={windowed ? 'windowed-media-list__viewport' : 'media-grid'}
        data-windowed={windowed}
        style={windowed ? { height: Math.max(0, items.length * stride - GAP) } : undefined}
        onFocusCapture={(event) => {
          const row = (event.target as Element).closest<HTMLElement>('[data-media-list-row]');
          if (row) setFocusedId(row.dataset.mediaListRow);
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setFocusedId(undefined);
        }}
        onKeyDownCapture={(event) => {
          if (!windowed || event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey)
            return;
          const row = (event.target as Element).closest<HTMLElement>('[data-media-list-row]');
          if (!row) return;
          const controls = [...row.querySelectorAll<HTMLElement>(FOCUSABLE)];
          const boundary = event.shiftKey ? controls[0] : controls.at(-1);
          if (event.target === row) {
            if (!event.shiftKey && controls.length) return;
          } else if (event.target !== boundary) return;
          const index = items.findIndex((item) => item.id === row.dataset.mediaListRow);
          if (index < 0) return;
          const next = items[index + (event.shiftKey ? -1 : 1)];
          if (!next) return; // Native Tab leaves the entire list at its real edges.
          event.preventDefault();
          pendingFocus.current = {
            id: next.id,
            from: items[index]!.id,
            origin: event.target as Element,
            last: event.shiftKey,
          };
          setFocusedId(next.id);
        }}
      >
        {indices.map((index) => {
          const item = items[index]!;
          return (
            <div
              key={item.id}
              role="listitem"
              // Removing tabindex before focus transfers makes Chrome blur to the body.
              tabIndex={windowed ? -1 : undefined}
              aria-posinset={index + 1}
              aria-setsize={items.length}
              data-media-list-row={item.id}
              className={windowed ? 'windowed-media-list__row' : undefined}
              style={windowed ? { transform: `translateY(${index * stride}px)` } : undefined}
            >
              {renderItem(item)}
            </div>
          );
        })}
      </div>
    </div>
  );
}
