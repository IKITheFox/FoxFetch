import type { MediaElementInfo } from '../../shared/types';

type RestartOwner = Pick<
  MediaElementInfo,
  'elementId' | 'lifecycleGeneration' | 'frameId' | 'kind' | 'sourceUrl'
>;

function samePlayer(left: RestartOwner, right: RestartOwner): boolean {
  return (
    left.elementId === right.elementId &&
    left.lifecycleGeneration === right.lifecycleGeneration &&
    left.frameId === right.frameId &&
    left.kind === right.kind &&
    left.sourceUrl === right.sourceUrl
  );
}

/**
 * Pick the page's main media for a post-reload rewind. Video is preferred to
 * audio, and the largest visible player wins over recency/playing heuristics.
 */
export function selectRestartTarget(
  elements: readonly MediaElementInfo[],
  owner?: RestartOwner,
): MediaElementInfo | undefined {
  if (owner) return elements.find((element) => samePlayer(element, owner));
  let best: MediaElementInfo | undefined;
  for (const element of elements) {
    if (!best || (element.kind === 'video' && best.kind !== 'video')) best = element;
    else if (
      element.kind === best.kind &&
      (element.visibleArea > best.visibleArea ||
        (element.visibleArea === best.visibleArea &&
          (element.paused !== best.paused
            ? !element.paused
            : element.lastActiveAt > best.lastActiveAt)))
    )
      best = element;
  }
  return best;
}

function nearZero(value: number, tolerance: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= Math.max(0, tolerance);
}

export function isRestartTargetReset(
  elements: readonly MediaElementInfo[],
  elementId: string,
  toleranceSeconds = 0.25,
): boolean {
  const target = elements.find((element) => element.elementId === elementId);
  return !!target && target.paused && nearZero(target.currentTime, toleranceSeconds);
}

/**
 * Determine whether the main media was already at its beginning when capture
 * started. Unlike a forced restart, playback does not need to be paused here.
 */
export function isMainMediaAtBeginning(
  elements: readonly MediaElementInfo[],
  toleranceSeconds = 0.25,
  owner?: RestartOwner,
): boolean {
  const target = selectRestartTarget(elements, owner);
  return !!target && nearZero(target.currentTime, toleranceSeconds);
}

export interface RestartAtBeginningPollingOptions {
  owner?: RestartOwner;
  /** A reload can start before the first player is admitted. */
  getOwner?: () => RestartOwner | undefined;
  /** Display projections may normalize missing or invalid native time to zero. */
  confirmPosition?: (target: MediaElementInfo) => boolean;
  watchSeek?: (callback: () => void, delayMs: number) => () => void;
  getElements: () => readonly MediaElementInfo[];
  refresh: () => void;
  seek: (elementId: string) => Promise<boolean>;
  onUpdate?: (elements: readonly MediaElementInfo[]) => void;
  /** Called only after the same main player has remained paused near zero. */
  onStableReset?: (elementId: string) => void;
  /** Called once when the bounded stabilization window expires. */
  onTimeout?: () => void;
  isCurrent: () => boolean;
  now: () => number;
  schedule: (callback: () => void, delayMs: number) => void;
  retryIntervalMs?: number;
  timeoutMs?: number;
  stableWindowMs?: number;
}

/**
 * Keep the main player paused at zero for a short, bounded stabilization
 * window. Video sites commonly restore watch history after their player has
 * mounted, so the first successful seek is not enough. Polling ends only when
 * the selected player has stayed reset for the full stable window or the hard
 * timeout is reached.
 */
export function pollRestartAtBeginning(options: RestartAtBeginningPollingOptions): void {
  const startedAt = options.now();
  const retryIntervalMs = Math.max(100, options.retryIntervalMs ?? 250);
  const timeoutMs = Math.max(0, options.timeoutMs ?? 12_000);
  const stableWindowMs = Math.max(0, options.stableWindowMs ?? 4_500);
  const owner = options.owner && { ...options.owner };
  const choose = (elements: readonly MediaElementInfo[]) => {
    const current = owner ?? options.getOwner?.();
    return !current && options.getOwner ? undefined : selectRestartTarget(elements, current);
  };
  let selected: RestartOwner | undefined;
  let stableSince: number | undefined;
  let finished = false;

  const finishTimeout = (): void => {
    if (finished || !options.isCurrent()) return;
    finished = true;
    options.onTimeout?.();
  };

  const canContinue = (): boolean => {
    if (finished || !options.isCurrent()) return false;
    if (options.now() - startedAt >= timeoutMs) {
      finishTimeout();
      return false;
    }
    return true;
  };

  const scheduleNext = (): void => {
    if (finished || !options.isCurrent()) return;
    const now = options.now();
    const remainingMs = timeoutMs - (now - startedAt);
    if (remainingMs <= 0) {
      finishTimeout();
      return;
    }
    const stableRemainingMs =
      stableSince == null ? Infinity : Math.max(0, stableWindowMs - (now - stableSince));
    const delayMs = Math.min(retryIntervalMs, remainingMs, stableRemainingMs);
    options.schedule(run, Math.max(0, delayMs));
  };

  const attempt = async (): Promise<void> => {
    if (!canContinue()) return;
    options.refresh();
    // Refresh publishes synchronously and can advance the owning media epoch.
    if (!canContinue()) return;

    let elements = options.getElements();
    const target = choose(elements);
    if (!canContinue()) return;
    if (target) {
      if (!selected || !samePlayer(selected, target)) {
        selected = { ...target };
        stableSince = undefined;
      }

      const reset = (candidate: MediaElementInfo) =>
        candidate.paused &&
        nearZero(candidate.currentTime, 0.25) &&
        (!options.confirmPosition || options.confirmPosition(candidate));
      let confirmed = reset(target);
      if (!confirmed) {
        stableSince = undefined;
        if (!canContinue()) return;
        const stopWatch = options.watchSeek?.(
          finishTimeout,
          Math.max(0, timeoutMs - (options.now() - startedAt)),
        );
        try {
          await options.seek(target.elementId);
        } catch {
          // A player may reject seeks until metadata is ready; retry in-window.
        } finally {
          stopWatch?.();
        }
        if (!canContinue()) return;
        options.refresh();
        if (!canContinue()) return;
        elements = options.getElements();
        if (!canContinue()) return;
        options.onUpdate?.(elements);
        if (!canContinue()) return;
        const refreshed = choose(elements);
        if (!refreshed || !samePlayer(selected, refreshed)) {
          stableSince = undefined;
          scheduleNext();
          return;
        }
        confirmed = reset(refreshed);
      }

      if (!canContinue()) return;
      if (confirmed) {
        const now = options.now();
        stableSince ??= now;
        if (now - stableSince >= stableWindowMs) {
          if (options.isCurrent()) {
            finished = true;
            options.onStableReset?.(target.elementId);
          }
          return;
        }
      } else {
        stableSince = undefined;
      }
    } else {
      selected = undefined;
      stableSince = undefined;
    }

    scheduleNext();
  };

  function run(): void {
    void attempt().catch(() => {
      // A failed observation breaks continuity. Retry only for the original
      // owner and deadline, never counting the gap as stable playback.
      stableSince = undefined;
      if (finished || !options.isCurrent()) return;
      try {
        scheduleNext();
      } catch {
        // When the scheduler itself is unavailable, release the paused
        // capture without claiming a confirmed rewind.
        finishTimeout();
      }
    });
  }

  run();
}
