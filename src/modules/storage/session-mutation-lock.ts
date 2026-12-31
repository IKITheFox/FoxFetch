import type { SessionMutationCoordinator } from './session-budget';

// Stable across module copies and extension documents in the same partition.
// All participating writers must use this protocol. Does not coordinate web
// page origins or raw writers that bypass the budget adapter.
export const SESSION_MUTATION_LOCK = 'foxfetch-session-mutation-v1';

/** Origin-wide mutation coordinator. No unsafe fallback, timeout release,
 * timer or persistent record. Local admission stays held while waiting.
 */
export function createSessionMutationLock(
  manager: () => Pick<LockManager, 'request'>,
): SessionMutationCoordinator {
  return <T>(work: () => Promise<T>): Promise<T> => {
    const locks = manager();
    if (!locks?.request) return Promise.reject(new Error('Session mutation lock unavailable'));
    return locks.request(SESSION_MUTATION_LOCK, { mode: 'exclusive' }, () => work());
  };
}
