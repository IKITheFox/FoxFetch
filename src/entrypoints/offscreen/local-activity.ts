export type TrackOffscreenOperation = <T>(actual: Promise<T>) => Promise<T>;

/** Activity visible to this offscreen document only. Does not establish native
 * document identity, persistent resource retirement or complete Worker coverage. */
export function createOffscreenLocalActivity() {
  const pending = { merge: 0, youtube: 0 };
  let revision = 0;
  let known = true;

  function changed() {
    if (revision === Number.MAX_SAFE_INTEGER) known = false;
    else revision++;
  }

  function track<T>(owner: keyof typeof pending, actual: Promise<T>): Promise<T> {
    if (pending.merge + pending.youtube >= 512) {
      known = false;
      return actual;
    }
    pending[owner]++;
    changed();
    const settle = () => {
      if (pending[owner] === 0) known = false;
      else pending[owner]--;
      changed();
    };
    try {
      // Observe the original native promise without assimilating a thenable or
      // changing the promise, deadline or result seen by the ordinary caller.
      void Promise.prototype.then.call(actual, settle, settle);
    } catch {
      known = false;
      settle();
    }
    return actual;
  }

  return {
    trackMerge<T>(actual: Promise<T>): Promise<T> {
      return track('merge', actual);
    },
    trackYouTube<T>(actual: Promise<T>): Promise<T> {
      return track('youtube', actual);
    },
    read(mergeOwned: number, youtubeOwned: number) {
      const valid =
        known &&
        [mergeOwned, youtubeOwned].every(
          (value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0),
        );
      return {
        complete: false as const,
        known: valid,
        settled:
          valid &&
          pending.merge === 0 &&
          pending.youtube === 0 &&
          mergeOwned === 0 &&
          youtubeOwned === 0,
        revision,
        pending: { ...pending },
        owned: valid ? { merge: mergeOwned, youtube: youtubeOwned } : undefined,
      };
    },
  };
}
