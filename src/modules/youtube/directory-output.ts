import {
  ExtensionDirectoryHandleStore,
  verifyDirectoryPermission,
  verifyDirectoryFileSnapshots,
  writeVerifiedBlobToDirectory,
  type FileSystemDirectoryHandleLike,
  type StoredDirectoryHandle,
  type WrittenDirectoryFile,
} from '../downloads/directory-handle-store';
import { validateDownloadFilename } from '../downloads/download-target';
import { validateYouTubeAllocatedFilename } from './allocated-filename';

type DirectoryLookup = { get(handleId: string): Promise<StoredDirectoryHandle | undefined> };

function readDirectoryRecord(handleId: string, lookup?: DirectoryLookup) {
  return lookup
    ? lookup.get(handleId)
    : new ExtensionDirectoryHandleStore().get(handleId, { closeAfterRead: true });
}

function resolvedDirectory(
  record: StoredDirectoryHandle | undefined,
  handleId: string,
): FileSystemDirectoryHandleLike {
  // Bind the capability, not a mutable container returned by an injected lookup.
  const handle = record?.handle;
  if (!handle || record?.metadata.handleId !== handleId || record.metadata.name !== handle.name)
    throw new Error('DIRECTORY_TARGET_UNAVAILABLE');
  return handle;
}

function assertYouTubeDirectoryId(handleId: string): void {
  if (
    !/^youtube-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
      handleId,
    )
  )
    throw new Error('DIRECTORY_TARGET_INVALID');
}

export interface YouTubeDirectoryTarget {
  /** An opaque YouTube-specific handle identity, never a filesystem path. */
  handleId: string;
}

export interface YouTubeDirectoryAllocation extends WrittenDirectoryFile {
  handleId: string;
}

/** Revalidate an already-bound task target; this never grants page authority or
 * requests permission. The caller authenticates and fixes the target at start. */
export async function assertYouTubeDirectoryAccess(
  target: YouTubeDirectoryTarget,
  options: { signal: AbortSignal; assertCurrent: () => Promise<void>; store?: DirectoryLookup },
): Promise<void> {
  const handleId = target.handleId;
  const { signal, assertCurrent, store: lookup } = options;
  assertYouTubeDirectoryId(handleId);
  signal.throwIfAborted();
  await assertCurrent();
  signal.throwIfAborted();
  const record = await readDirectoryRecord(handleId, lookup);
  signal.throwIfAborted();
  const directory = resolvedDirectory(record, handleId);
  if ((await verifyDirectoryPermission(directory)) !== 'granted')
    throw new Error('DIRECTORY_PERMISSION_REQUIRED');
  signal.throwIfAborted();
  await assertCurrent();
  signal.throwIfAborted();
}

/** Read-only verification against a still-owned, already-verified source Blob.
 * Never create, delete or repair a file while deciding whether it was saved. */
export async function verifyYouTubeDirectoryOutput(
  allocation: YouTubeDirectoryAllocation,
  verifiedFile: Blob,
  options: { signal: AbortSignal; requestedName: string; store?: DirectoryLookup },
): Promise<void> {
  const { handleId, fileName, size } = allocation;
  const { signal, requestedName, store: lookup } = options;
  assertYouTubeDirectoryId(handleId);
  validateYouTubeAllocatedFilename(requestedName, fileName);
  if (
    !(verifiedFile instanceof Blob) ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    verifiedFile.size !== size
  )
    throw new Error('DIRECTORY_SOURCE_SIZE_INVALID');
  signal.throwIfAborted();
  const record = await readDirectoryRecord(handleId, lookup);
  signal.throwIfAborted();
  const directory = resolvedDirectory(record, handleId);
  await verifyResolvedDirectoryOutput(directory, { fileName, size }, requestedName, verifiedFile, signal);
}

/** Verify against the already bound directory, without resolving the same key
 * again after commit (that key might now refer to another capability). */
async function verifyResolvedDirectoryOutput(
  directory: FileSystemDirectoryHandleLike,
  allocation: WrittenDirectoryFile,
  requestedName: string,
  verifiedFile: Blob,
  signal: AbortSignal,
): Promise<void> {
  const { fileName, size } = allocation;
  validateYouTubeAllocatedFilename(requestedName, fileName);
  if ((await verifyDirectoryPermission(directory)) !== 'granted')
    throw new Error('DIRECTORY_PERMISSION_REQUIRED');
  signal.throwIfAborted();
  if (!directory.getFileHandle) throw new Error('DIRECTORY_READ_UNAVAILABLE');
  const handle = await directory.getFileHandle(fileName);
  const saved = await handle.getFile();
  if (saved.size !== size) throw new Error('DIRECTORY_OUTPUT_MISMATCH');
  const verification = await verifyDirectoryFileSnapshots(handle, verifiedFile, saved, signal);
  if (verification === 'mismatch') throw new Error('DIRECTORY_OUTPUT_MISMATCH');
  if (verification === 'changed') throw new Error('DIRECTORY_OUTPUT_CHANGED');
}

/** Internal extension-origin adapter. The task owner must persist allocations
 * and keep them when status/cleanup is unknown; this is not a UI download grant. */
export async function saveYouTubeDirectoryOutput(
  target: YouTubeDirectoryTarget,
  filename: string,
  verifiedFile: Blob,
  expectedBytes: number,
  options: {
    signal: AbortSignal;
    /** Cross-context ownership claim before the writer gains cleanup authority. */
    validateAllocation?: (allocation: YouTubeDirectoryAllocation) => Promise<void>;
    recordAllocation: (allocation: YouTubeDirectoryAllocation) => Promise<void>;
    recordRemoval?: (allocation: YouTubeDirectoryAllocation) => Promise<void>;
    store?: DirectoryLookup;
  },
): Promise<YouTubeDirectoryAllocation> {
  // Capture the chosen target before an asynchronous lookup; later UI changes
  // must not redirect an already-started save.
  const handleId = target.handleId;
  const { signal, validateAllocation, recordAllocation, recordRemoval, store: lookup } = options;
  assertYouTubeDirectoryId(handleId);
  const requestedName = validateDownloadFilename(filename);
  if (
    !(verifiedFile instanceof Blob) ||
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0 ||
    verifiedFile.size !== expectedBytes
  )
    throw new Error('DIRECTORY_SOURCE_SIZE_INVALID');
  signal.throwIfAborted();
  const record = await readDirectoryRecord(handleId, lookup);
  signal.throwIfAborted();
  const directory = resolvedDirectory(record, handleId);
  // Query only: permission prompts require an explicit picker user gesture.
  if ((await verifyDirectoryPermission(directory)) !== 'granted')
    throw new Error('DIRECTORY_PERMISSION_REQUIRED');
  signal.throwIfAborted();
  const result = await writeVerifiedBlobToDirectory(
    directory,
    requestedName,
    verifiedFile,
    expectedBytes,
    {
      signal,
      validateAllocation: async (file) => {
        validateYouTubeAllocatedFilename(requestedName, file.fileName);
        await validateAllocation?.({ handleId, ...file });
      },
      onAllocated: async (file) => {
        validateYouTubeAllocatedFilename(requestedName, file.fileName);
        await recordAllocation({ handleId, ...file });
      },
      ...(recordRemoval
        ? {
            onRemoved: async (file: WrittenDirectoryFile) => {
              validateYouTubeAllocatedFilename(requestedName, file.fileName);
              await recordRemoval({ handleId, ...file });
            },
          }
        : {}),
    },
  );
  // The writer has already committed. A late cancel must not relabel that
  // output as canceled; finish read-only verification without deleting it.
  await verifyResolvedDirectoryOutput(
    directory,
    result,
    requestedName,
    verifiedFile,
    new AbortController().signal,
  );
  return { handleId, ...result };
}
