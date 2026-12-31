import {
  saveYouTubeDirectoryOutput,
  verifyYouTubeDirectoryOutput,
  type YouTubeDirectoryAllocation,
} from './directory-output';
import {
  YouTubeDirectoryJournal,
  type DirectoryCheckpoint,
  type YouTubeDirectoryWriteRecord,
} from './directory-journal';

/** The owner must first wait for its writer to settle. This checks an existing
 * allocation only; missing records/files never authorize replacement writes. */
export async function recheckJournaledYouTubeDirectoryOutput(
  request: Parameters<typeof saveJournaledYouTubeDirectoryOutput>[0],
  verifiedFile: Blob,
  options: Parameters<typeof saveJournaledYouTubeDirectoryOutput>[2],
): Promise<YouTubeDirectoryAllocation> {
  options = { ...options };
  const expected = { ...request };
  options.signal.throwIfAborted();
  const record = await options.journal.get(expected.jobId, expected.kind);
  if (!record) throw new Error('DIRECTORY_RECORD_UNAVAILABLE');
  if (
    record.handleId !== expected.handleId ||
    record.requestedName !== expected.requestedName ||
    record.size !== expected.size
  )
    throw new Error('DIRECTORY_JOURNAL_IDENTITY_CHANGED');
  if (!record.actualName || record.phase === 'intent' || record.phase === 'removed')
    throw new Error('DIRECTORY_ALLOCATION_UNCONFIRMED');
  // Archive observations never prove current bytes. Reserve an uncertain hot
  // owner and revision before touching the file, retaining the old receipt.
  const checkpoint = await options.journal.beginRecheck(record);
  const allocation = {
    handleId: record.handleId,
    fileName: record.actualName,
    size: record.size,
  };
  try {
    await verifyYouTubeDirectoryOutput(allocation, verifiedFile, {
      signal: options.signal,
      requestedName: expected.requestedName,
      ...(options.store ? { store: options.store } : {}),
    });
    options.signal.throwIfAborted();
    await options.journal.checkpoint(
      { ...checkpoint.record, phase: 'verified' },
      checkpoint.revision,
    );
    return allocation;
  } catch (error) {
    // A previous verified checkpoint is not proof that the file still matches.
    await options.journal.checkpoint(
      { ...checkpoint.record, phase: 'unknown' },
      checkpoint.revision,
    );
    throw error;
  }
}

/** Internal task adapter. Existing records must be reconciled, never blindly retried. */
export async function saveJournaledYouTubeDirectoryOutput(
  request: Pick<
    YouTubeDirectoryWriteRecord,
    'jobId' | 'kind' | 'handleId' | 'requestedName' | 'size'
  >,
  verifiedFile: Blob,
  options: {
    journal: YouTubeDirectoryJournal;
    signal: AbortSignal;
    store?: Parameters<typeof saveYouTubeDirectoryOutput>[4]['store'];
    /** Live unstarted retry may create intent, but may never bootstrap a reset DB. */
    allowInitialize?: boolean;
  },
): Promise<YouTubeDirectoryAllocation> {
  options = { ...options };
  const intent: YouTubeDirectoryWriteRecord = { ...request, phase: 'intent' };
  options.signal.throwIfAborted();
  if (!(verifiedFile instanceof Blob) || verifiedFile.size !== intent.size)
    throw new Error('DIRECTORY_SOURCE_SIZE_INVALID');
  // Atomic within the journal's queue: only one caller may reserve this output.
  const checkpoint = await options.journal.reserveSave(intent, options.allowInitialize !== false);
  return writeReservedDirectoryOutput(checkpoint, verifiedFile, options);
}

/** Explicit retry of an already reconciled removal, never an automatic fallback
 * from uncertain saving. The atomic reservation fences every old callback. */
export async function retryJournaledYouTubeDirectoryOutput(
  previous: YouTubeDirectoryWriteRecord,
  verifiedFile: Blob,
  options: Parameters<typeof saveJournaledYouTubeDirectoryOutput>[2],
): Promise<YouTubeDirectoryAllocation> {
  options = { ...options };
  options.signal.throwIfAborted();
  if (!(verifiedFile instanceof Blob) || verifiedFile.size !== previous.size)
    throw new Error('DIRECTORY_SOURCE_SIZE_INVALID');
  const checkpoint = await options.journal.retryCheckpoint(previous);
  return writeReservedDirectoryOutput(checkpoint, verifiedFile, options);
}

/** Continue only a still-unallocated live reservation, with a fresh CAS token. */
export async function resumeJournaledYouTubeDirectoryOutput(
  previous: YouTubeDirectoryWriteRecord,
  verifiedFile: Blob,
  options: Parameters<typeof saveJournaledYouTubeDirectoryOutput>[2],
): Promise<YouTubeDirectoryAllocation> {
  options = { ...options };
  options.signal.throwIfAborted();
  if (!(verifiedFile instanceof Blob) || verifiedFile.size !== previous.size)
    throw new Error('DIRECTORY_SOURCE_SIZE_INVALID');
  const checkpoint = await options.journal.resumeIntent(previous);
  return writeReservedDirectoryOutput(checkpoint, verifiedFile, options);
}

async function writeReservedDirectoryOutput(
  checkpoint: DirectoryCheckpoint,
  verifiedFile: Blob,
  options: Parameters<typeof saveJournaledYouTubeDirectoryOutput>[2],
): Promise<YouTubeDirectoryAllocation> {
  const intent = checkpoint.record;
  let current = intent;
  let revision = checkpoint.revision;
  try {
    const result = await saveYouTubeDirectoryOutput(
      { handleId: intent.handleId },
      intent.requestedName,
      verifiedFile,
      intent.size,
      {
        signal: options.signal,
        ...(options.store ? { store: options.store } : {}),
        validateAllocation: async (allocation) => {
          const claimed = await options.journal.checkpoint(
            { ...intent, actualName: allocation.fileName, phase: 'allocated' },
            revision,
          );
          current = claimed.record;
          revision = claimed.revision;
        },
        // The single name/checkpoint claim already settled outside the writer's
        // cleanup domain. Do not issue another fallible CAS that could delete
        // a concurrently owned or committed entry.
        recordAllocation: async () => undefined,
        recordRemoval: async (allocation) => {
          const removed: YouTubeDirectoryWriteRecord = {
            ...intent,
            actualName: allocation.fileName,
            phase: 'removed',
          };
          const committed = await options.journal.checkpoint(removed, revision);
          revision = committed.revision;
          current = removed;
        },
      },
    );
    current = { ...current, phase: 'verified' };
    const committed = await options.journal.checkpoint(current, revision);
    revision = committed.revision;
    return result;
  } catch (error) {
    // Failure or cancellation alone does not prove removal. Preserve even an
    // uncertain allocation for the owner's later read-only reconciliation.
    if (current.phase !== 'removed')
      await options.journal.checkpoint({ ...current, phase: 'unknown' }, revision);
    throw error;
  }
}
