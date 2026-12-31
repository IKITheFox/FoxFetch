import type { CachePublicationLease } from '../../modules/resolver/mse-cache-ownership';

export const TERMINAL_CLEANUP_RETRY_DELAY_MS = 1_000;
export const TERMINAL_CLEANUP_RETRY_BATCH = 4;

/** Callers retain their original 8 publication / 128 reader reservations until
 * onReleased. Only proven-terminal leases enter this queue; no Blob, URL, ID
 * reconstruction, autonomous timer or durable-format migration is involved. */
export function createTerminalCleanupQueue() {
  type Ticket = {
    inFlight: Promise<void> | undefined;
    retryAt: number;
    released: boolean;
  };
  const pending = new Map<CachePublicationLease, Ticket>();
  let retriesInFlight = 0;

  const own = (
    original: CachePublicationLease,
    onReleased: () => void | Promise<void>,
  ): CachePublicationLease => {
    const ticket: Ticket = { inFlight: undefined, retryAt: 0, released: false };
    const owner: CachePublicationLease = {
      finish: () => {
        if (ticket.inFlight) return ticket.inFlight;
        if (ticket.released) return Promise.resolve();
        pending.set(owner, ticket);
        // Publish the promise before invoking the lease: explicit release and
        // activity retry join even if the original implementation reenters.
        const attempt = Promise.resolve().then(async () => {
          await original.finish();
          ticket.released = true;
          pending.delete(owner);
          await onReleased();
        });
        ticket.inFlight = attempt;
        void attempt.then(
          () => {
            if (ticket.inFlight === attempt) ticket.inFlight = undefined;
          },
          () => {
            if (ticket.inFlight === attempt) ticket.inFlight = undefined;
            if (!ticket.released) ticket.retryAt = performance.now() + TERMINAL_CLEANUP_RETRY_DELAY_MS;
          },
        );
        return attempt;
      },
    };
    return owner;
  };

  const retryOnActivity = (): void => {
    const now = performance.now();
    if (!Number.isFinite(now)) return;
    let visited = 0;
    let attempts = 0;
    const available = pending.size;
    for (const [owner, ticket] of pending) {
      if (
        visited++ >= available ||
        attempts >= TERMINAL_CLEANUP_RETRY_BATCH ||
        retriesInFlight >= TERMINAL_CLEANUP_RETRY_BATCH
      )
        break;
      if (ticket.inFlight || ticket.retryAt > now) continue;
      // Rotate only selected owners so one repeatedly failing lease does not
      // monopolize the bounded batch. No continuation recursively drains it.
      pending.delete(owner);
      pending.set(owner, ticket);
      attempts++;
      retriesInFlight++;
      void (async () => {
        try {
          await owner.finish();
        } catch {
          // The exact lease and its existing capacity reservation stay owned.
        } finally {
          retriesInFlight--;
        }
      })();
    }
  };

  return { own, retryOnActivity };
}
