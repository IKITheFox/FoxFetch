import { useCallback, useLayoutEffect, useMemo, useReducer } from 'react';

/** A selection token belongs to one deliberate selection in one media view. */
export function useResourceSelection(context: string) {
  const owner = useMemo(
    () => ({ context, live: false, entries: new Map<string, object>() }),
    [context],
  );
  const [, redraw] = useReducer((version: number) => version + 1, 0);
  useLayoutEffect(() => {
    owner.live = true;
    return () => {
      owner.live = false;
      owner.entries.clear();
    };
  }, [owner]);
  const retain = useCallback(
    (validIds: ReadonlySet<string>) => {
      if (!owner.live) return;
      let changed = false;
      for (const id of owner.entries.keys()) {
        if (!validIds.has(id)) {
          owner.entries.delete(id);
          changed = true;
        }
      }
      if (changed) redraw();
    },
    [owner],
  );
  return {
    selected: new Set(owner.entries.keys()),
    retain,
    select(ids: readonly string[], checked: boolean) {
      if (!owner.live) return;
      let changed = false;
      for (const id of ids) {
        if (checked && !owner.entries.has(id)) {
          owner.entries.set(id, {});
          changed = true;
        } else if (!checked && owner.entries.delete(id)) changed = true;
      }
      if (changed) redraw();
    },
    clear() {
      if (!owner.live || !owner.entries.size) return;
      owner.entries.clear();
      redraw();
    },
    snapshot(ids: readonly string[]) {
      const submitted = new Map(
        ids.flatMap((id) => {
          const token = owner.entries.get(id);
          return token ? [[id, token] as const] : [];
        }),
      );
      return (completedIds: readonly string[]) => {
        if (!owner.live) return;
        let changed = false;
        for (const id of completedIds) {
          const token = submitted.get(id);
          if (token && owner.entries.get(id) === token) {
            owner.entries.delete(id);
            changed = true;
          }
        }
        if (changed) redraw();
      };
    },
  };
}
