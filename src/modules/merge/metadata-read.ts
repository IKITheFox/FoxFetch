import { checkMergeAborted, withMergeDeadline } from './runtime-control';

/**
 * Blob.arrayBuffer cannot be physically cancelled. Stop waiting on cancellation
 * or the existing parser deadline, observe its late settlement, and never start
 * the caller's next parsing/read phase with a cancelled result.
 */
export async function readMergeMetadata(
  blob: Blob,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<ArrayBuffer> {
  checkMergeAborted(signal);
  const bytes = await withMergeDeadline(blob.slice(start, end).arrayBuffer(), {
    ...(signal ? { signal } : {}),
    stage: 'decoder-config',
  });
  checkMergeAborted(signal);
  return bytes;
}
