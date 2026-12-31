/** Settle local cancellation without claiming that the native guard was stopped.
 * Retain handlers on its late outcome; no deadline, persistence or shared queue.
 */
export function awaitYouTubeIdentityCheck(
  signal: AbortSignal,
  assertCurrent: () => Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      cleanup();
      reject(new Error('DOWNLOAD_CANCELED'));
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
      return;
    }
    try {
      Promise.resolve(assertCurrent()).then(
        () => {
          cleanup();
          resolve();
        },
        (error) => {
          cleanup();
          reject(error);
        },
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
