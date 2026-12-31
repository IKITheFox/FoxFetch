import type { StreamTargetChunk } from 'mediabunny';
import { checkMergeAborted, withMergeDeadline } from './runtime-control';
import type { FileSystemFileHandleLike, FileSystemWritableLike } from './types';

export interface DeferredCommitFileTarget {
  stream: WritableStream<StreamTargetChunk>;
  /** Exclusive end of the furthest successful positional write, including header rewrites. */
  readonly writtenExtent: number;
  commit(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

type TargetState =
  'writing' | 'target-closed' | 'committing' | 'committed' | 'aborting' | 'aborted';

export async function openMergeWritable(
  handle: FileSystemFileHandleLike,
  signal?: AbortSignal,
  stage: 'saving' | 'storage' = 'saving',
): Promise<FileSystemWritableLike> {
  checkMergeAborted(signal);
  const opening = handle.createWritable();
  try {
    const writable = await withMergeDeadline(opening, {
      ...(signal ? { signal } : {}),
      stage,
    });
    checkMergeAborted(signal);
    return writable;
  } catch (error) {
    // Opening may still acquire an OS handle after the logical deadline.
    await opening.then((late) => late.abort(error)).catch(() => undefined);
    throw error;
  }
}

/**
 * Keeps File System Access API writes uncommitted while Mediabunny owns its target stream.
 *
 * StreamTarget closes the stream passed to it from both finalize() and cancel(). Passing the
 * FileSystemWritableFileStream directly would therefore publish a partial file on cancellation.
 * This bridge consumes that close locally; the caller must explicitly commit or abort the real
 * file stream after Mediabunny has released it.
 */
export function createDeferredCommitFileTarget(
  writable: FileSystemWritableLike,
  signal?: AbortSignal,
  { enforceWriteDeadline = true }: { enforceWriteDeadline?: boolean } = {},
): DeferredCommitFileTarget {
  let state: TargetState = 'writing';
  let commitPromise: Promise<void> | null = null;
  let abortPromise: Promise<void> | null = null;
  let pendingWrite: Promise<void> | undefined;
  let writtenExtent = 0;

  const stream = new WritableStream<StreamTargetChunk>({
    write: (chunk) => {
      const end = chunk.position + chunk.data.byteLength;
      // Publish ownership before native dispatch, including reentrant aborts.
      const issued = Promise.resolve().then(() => {
        checkMergeAborted(signal);
        if (state !== 'writing') {
          throw new DOMException(
            'Cannot write after the media target has closed.',
            'InvalidStateError',
          );
        }
        return writable.write(chunk);
      });
      pendingWrite = issued;
      const release = () => {
        if (pendingWrite === issued) pendingWrite = undefined;
      };
      void issued.then(() => {
        writtenExtent = Math.max(writtenExtent, end);
        release();
      }, release);
      return enforceWriteDeadline
        ? withMergeDeadline(issued, { stage: 'saving', onStop: abort })
        : issued;
    },
    close: () => {
      if (state === 'writing') state = 'target-closed';
    },
    // Stream cancellation must retire the same real-file owner as explicit
    // cleanup; normal media close still remains deferred until commit/abort.
    abort: (reason) => abort(reason),
  });

  const abort = (reason?: unknown): Promise<void> => {
    if (state === 'committed') return Promise.resolve();
    if (state === 'aborted') return Promise.resolve();
    if (state === 'aborting') return abortPromise ?? Promise.resolve();
    if (state === 'committing') {
      return Promise.reject(
        new DOMException('The output file is already being committed.', 'InvalidStateError'),
      );
    }

    state = 'aborting';
    // Request native stop immediately and retain ownership until both operations settle.
    const stopping = Promise.resolve().then(() => writable.abort(reason));
    abortPromise = Promise.allSettled([pendingWrite, stopping]).then(() => {
      state = 'aborted';
    });
    return abortPromise;
  };

  const commit = (): Promise<void> => {
    if (state === 'committed') return Promise.resolve();
    if (state === 'committing') return commitPromise ?? Promise.resolve();
    if (state === 'aborted' || state === 'aborting') {
      return Promise.reject(
        new DOMException('Cannot commit an aborted output file.', 'InvalidStateError'),
      );
    }
    if (state !== 'target-closed') {
      return Promise.reject(
        new DOMException(
          'The media target must finish before the output can be committed.',
          'InvalidStateError',
        ),
      );
    }

    state = 'committing';
    commitPromise = Promise.resolve()
      .then(() => writable.close())
      .then(
        () => {
          state = 'committed';
        },
        async (error: unknown) => {
          state = 'aborting';
          abortPromise = Promise.resolve()
            .then(() => writable.abort(error))
            .catch(() => undefined);
          await abortPromise;
          state = 'aborted';
          throw error;
        },
      );
    return commitPromise;
  };

  return {
    stream,
    commit,
    abort,
    get writtenExtent() {
      return writtenExtent;
    },
  };
}
