import { withMediaBufferBudget } from './buffer-budget';
import { checkMergeAborted, mergeAbortReason, withMergeDeadline } from './runtime-control';

export interface MetadataReadRange {
  blob: Blob;
  start: number;
  end: number;
}

export interface MetadataReadSession {
  readonly signal: AbortSignal;
  /** Return scalars/Blob refs only, never the read buffers or any of their views. */
  consume<T>(
    ranges: readonly MetadataReadRange[],
    parse: (buffers: readonly Uint8Array<ArrayBuffer>[]) => T,
  ): Promise<T>;
}

/**
 * Extension-origin Worker ONLY. Reserve once per task, reuse locally for each
 * read, and resolve/reject only AFTER all physical reads/parsers have settled.
 * Cancellation stops new reads immediately, but Blob.arrayBuffer cannot be
 * interrupted. Owners must await this function before releasing source files,
 * export slots or Worker lifetime. A hung native read retains its bounded lease
 * until settlement or actual Worker termination; a deadline is not completion.
 */
export async function withMetadataReadSession<T>(
  bytes: number,
  work: (reader: MetadataReadSession) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  checkMergeAborted(signal);
  const controller = new AbortController();
  const fail = (reason: unknown) => controller.abort(reason);
  const abort = () => fail(mergeAbortReason(signal));
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  let entered!: () => void, rejected!: (reason: unknown) => void;
  const admission = new Promise<void>((resolve, reject) => {
    entered = resolve;
    rejected = reject;
  });
  const pending = new Set<Promise<unknown>>();
  let inFlight = 0,
    closed = true;
  const reader: MetadataReadSession = {
    signal: controller.signal,
    async consume<U>(
      ranges: readonly MetadataReadRange[],
      parse: (buffers: readonly Uint8Array<ArrayBuffer>[]) => U,
    ) {
      controller.signal.throwIfAborted();
      if (closed) throw new Error('Metadata read session is not active.');
      const owned = ranges.map(({ blob, start, end }) => {
        if (
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start < 0 ||
          end <= start ||
          end > blob.size
        )
          throw new RangeError('Metadata read range is invalid.');
        return { blob, start, end };
      });
      // Adding a large absolute end to the running total first can lose a byte.
      const size = owned.reduce((total, range) => total + (range.end - range.start), 0);
      if (!Number.isSafeInteger(size) || size <= 0 || inFlight + size > bytes)
        throw new RangeError('Metadata read exceeds its reserved window.');
      // Reserve ALL sibling bytes synchronously, before starting any read.
      inFlight += size;
      const physical = (async () => {
        try {
          // Headers/moov/moof are single reads. Do not create a sibling array
          // and several extra Promise continuations for every small header.
          // This branch has the same charge, deadline and physical ownership.
          if (owned.length === 1) {
            const range = owned[0]!;
            controller.signal.throwIfAborted();
            const buffer = await range.blob.slice(range.start, range.end).arrayBuffer();
            controller.signal.throwIfAborted();
            if (buffer.byteLength !== size)
              throw new Error('Metadata read returned an unexpected length.');
            return await parse([new Uint8Array(buffer)]);
          }
          const outcomes = await Promise.allSettled(
            owned.map((range) => {
              try {
                controller.signal.throwIfAborted();
                return range.blob
                  .slice(range.start, range.end)
                  .arrayBuffer()
                  .catch((error) => {
                    fail(error);
                    throw error;
                  });
              } catch (error) {
                // A synchronous slice/read failure must still drain siblings
                // already started before the failing member.
                fail(error);
                return Promise.reject(error);
              }
            }),
          );
          controller.signal.throwIfAborted();
          const buffers = outcomes.map((outcome, index) => {
            if (outcome.status === 'rejected') throw outcome.reason;
            if (outcome.value.byteLength !== owned[index]!.end - owned[index]!.start)
              throw new Error('Metadata read returned an unexpected length.');
            return new Uint8Array(outcome.value);
          });
          // Async parsers also keep the charge until their real settlement.
          return await parse(buffers);
        } finally {
          inFlight -= size;
        }
      })();
      pending.add(physical);
      void physical.then(
        () => pending.delete(physical),
        (error) => {
          pending.delete(physical);
          fail(error);
        },
      );
      return withMergeDeadline(physical, {
        signal: controller.signal,
        stage: 'decoder-config',
        onStop: fail,
      });
    },
  };
  const task = withMediaBufferBudget(bytes, controller.signal, async () => {
    closed = false;
    entered();
    try {
      const result = await work(reader);
      closed = true;
      // Include accidentally unawaited reads. They cannot escape the owner.
      await Promise.allSettled([...pending]);
      controller.signal.throwIfAborted();
      return result;
    } catch (error) {
      fail(error);
      throw mergeAbortReason(controller.signal);
    } finally {
      closed = true;
      await Promise.allSettled([...pending]);
    }
  });
  void task.catch((error) => {
    rejected(error);
    fail(error);
  });
  try {
    // Bound queue admission, not the total duration of progressing parsing.
    await withMergeDeadline(admission, {
      signal: controller.signal,
      stage: 'decoder-config',
      onStop: fail,
    });
    return await task;
  } finally {
    // Even admission cancellation can race actual entry. Never let the outer
    // cache Worker see terminal completion before the physical owner settles.
    await task.catch(() => undefined);
    signal?.removeEventListener('abort', abort);
  }
}
