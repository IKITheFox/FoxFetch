/** In-realm ownership only. Never serialize callbacks or private handles into a job record. */
export type PrivatePreparationCleanup = () => Promise<void>;

/** Join concurrent disposal and retry only actions that have not actually succeeded. */
export function createPrivatePreparationCleanup(
  actions: readonly (() => void | Promise<void>)[],
): PrivatePreparationCleanup {
  const slots: Array<{ action?: () => void | Promise<void> }> = actions.map((action) => ({
    action,
  }));
  let flight: Promise<void> | undefined;
  return () => {
    if (flight) return flight;
    if (slots.every((slot) => !slot.action)) return Promise.resolve();
    // Assign the shared promise before invoking any potentially synchronous callback.
    flight = Promise.resolve()
      .then(async () => {
        const results = await Promise.allSettled(
          slots.map(async (slot) => {
            if (!slot.action) return;
            await slot.action();
            delete slot.action;
          }),
        );
        const failures = results
          .filter((result) => result.status === 'rejected')
          .map((result) => result.reason as unknown);
        if (failures.length === 1) throw failures[0];
        if (failures.length) throw new AggregateError(failures, 'TEMPORARY_CLEANUP_FAILED');
      })
      .finally(() => {
        flight = undefined;
      });
    return flight;
  };
}

/** Only for an exact, already-owned private entry; not arbitrary user paths. */
export async function removePrivateEntryIfPresent(
  root: Pick<FileSystemDirectoryHandle, 'removeEntry'>,
  name: string,
  options?: FileSystemRemoveOptions,
): Promise<void> {
  try {
    await root.removeEntry(name, options);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
  }
}

export class YouTubePreparationCleanupError extends Error {
  readonly cleanupErrors: readonly unknown[];
  constructor(
    readonly primaryError: unknown,
    cleanupErrors: readonly unknown[],
    readonly dispose: PrivatePreparationCleanup,
  ) {
    super('TEMPORARY_CLEANUP_FAILED', { cause: primaryError });
    this.name = 'YouTubePreparationCleanupError';
    this.cleanupErrors = Object.freeze([...cleanupErrors]);
  }
}

/** Clean this scope once. A failed child is transferred, not implicitly retried. */
export async function failWithPrivatePreparationCleanup(
  error: unknown,
  cleanup: PrivatePreparationCleanup,
): Promise<never> {
  const inherited = error instanceof YouTubePreparationCleanupError ? error : undefined;
  const pending: PrivatePreparationCleanup[] = inherited ? [inherited.dispose] : [];
  const failures: unknown[] = inherited ? [...inherited.cleanupErrors] : [];
  try {
    await cleanup();
  } catch (cleanupError) {
    pending.push(cleanup);
    if (cleanupError instanceof AggregateError) failures.push(...cleanupError.errors);
    else failures.push(cleanupError);
  }
  const primary = inherited ? inherited.primaryError : error;
  if (pending.length)
    throw new YouTubePreparationCleanupError(
      primary,
      failures,
      createPrivatePreparationCleanup(pending),
    );
  throw primary;
}
