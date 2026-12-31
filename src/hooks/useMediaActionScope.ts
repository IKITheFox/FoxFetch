import { useCallback, useLayoutEffect, useMemo, useReducer, useState } from 'react';
import type { ActiveTabInfo, TabMediaState } from '../shared/types';
import { siteMediaRouteKey } from '../modules/detector/site-media';

// Scan timestamps, progress and titles are not action identity. A new media
// generation is, including a return to an earlier URL (A -> B -> A).
export function mediaActionContext(activeTab?: ActiveTabInfo, state?: TabMediaState): string {
  const media = state?.activeMedia;
  return JSON.stringify([
    activeTab?.tabId,
    activeTab ? siteMediaRouteKey(activeTab.url) : undefined,
    state?.tabId,
    state ? siteMediaRouteKey(state.pageUrl) : undefined,
    state?.mediaEpoch,
    state?.providerIdentity,
    media?.routeKey,
    media?.mediaEpoch,
    media?.frameId,
    media?.elementId,
    media?.lifecycleGeneration,
    // Same URL/epoch/element numbers may belong to a recreated Agent document.
    // Only identity goes here: playback time/progress must not revoke feedback.
    state?.mediaElements.map(element => [element.frameId, element.elementId,
      element.lifecycleGeneration, element.documentKey]),
  ]);
}

export function useMediaFeedbackGuard(context: string) {
  const owner = useMemo(() => ({ context, live: false, generation: 0 }), [context]);
  useLayoutEffect(() => {
    owner.live = true;
    owner.generation += 1;
    return () => {
      owner.live = false;
    };
  }, [owner]);
  return useCallback(() => {
    const generation = owner.generation;
    return () => owner.live && owner.generation === generation;
  }, [owner]);
}

export function useMediaActionScope(context: string) {
  const owner = useMemo(
    () => ({ context, live: false, pending: new Map<string, object>() }),
    [context],
  );
  const [, redraw] = useReducer((version: number) => version + 1, 0);
  const [feedback, setFeedback] = useState<{ owner: typeof owner; text: string | undefined }>();

  useLayoutEffect(() => {
    owner.live = true;
    return () => {
      owner.live = false;
      // Only local feedback ownership is released. Background jobs are not
      // cancelled when the popup closes or the displayed page changes.
      owner.pending.clear();
    };
  }, [owner]);

  return {
    notice: feedback?.owner === owner ? feedback.text : undefined,
    setNotice(text?: string) {
      if (owner.live) setFeedback({ owner, text });
    },
    isPending: (key: string) => owner.pending.has(key),
    busy: owner.pending.size > 0,
    begin(keys: string[]) {
      // Admission is synchronous: disabling a button on the next React render
      // alone cannot guard two clicks in the same event batch. Overlapping
      // batches are rejected atomically, never silently partially submitted.
      if (!owner.live || keys.length === 0 || keys.some((key) => owner.pending.has(key)))
        return undefined;
      const ownedKeys = [...new Set(keys)];
      const token = {};
      for (const key of ownedKeys) owner.pending.set(key, token);
      redraw();
      return {
        isCurrent: () => owner.live && ownedKeys.every((key) => owner.pending.get(key) === token),
        finish() {
          let changed = false;
          for (const key of ownedKeys) {
            if (owner.pending.get(key) !== token) continue;
            owner.pending.delete(key);
            changed = true;
          }
          if (owner.live && changed) redraw();
        },
      };
    },
  };
}
