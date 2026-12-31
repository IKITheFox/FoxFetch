import { remuxStagedBlobsToFile } from '../merge/executor';
import type {
  FileSystemFileHandleLike,
  FileSystemWritableLike,
  RemuxProgress,
} from '../merge/types';
import type { StreamTargetChunk } from 'mediabunny';
import type { StagedYouTubeSelection } from './sources/staged-selection';
import { verifyYouTubeTrackParameters } from './track-verification';
import type { YouTubePreparationStage } from './preparation-stage';
import { failWithPrivatePreparationCleanup } from './preparation-cleanup';

/** Merge privately first. Publication/download completion remains the job owner's responsibility. */
export async function prepareYouTubeMergedOutput(
  staged: StagedYouTubeSelection,
  options: {
    signal: AbortSignal;
    root?: FileSystemDirectoryHandle;
    onProgress?: (progress: RemuxProgress) => void;
    onStage?: (stage: YouTubePreparationStage) => void;
  },
) {
  const { signal, root: providedRoot, onProgress, onStage } = options;
  const { video, audio } = staged;
  // Candidate fields are scalar; retain immutable File references, not copies of media bodies.
  const plan = {
    ...staged.plan,
    video: { ...staged.plan.video },
    ...(staged.plan.audio ? { audio: { ...staged.plan.audio } } : {}),
  };
  signal.throwIfAborted();
  if (plan.mode !== 'merge' || !plan.container) throw new Error('OUTPUT_MODE_MISMATCH');
  // Recheck files at this boundary; a caller cannot grant validity by supplying a metadata object.
  const sourceParameters = await verifyYouTubeTrackParameters(plan, video, audio, signal);
  signal.throwIfAborted();
  const root = providedRoot ?? (await navigator.storage.getDirectory());
  signal.throwIfAborted();
  const name = `youtube-merged-${crypto.randomUUID()}.${plan.container}`;
  const fileHandle = await root.getFileHandle(name, { create: true });
  let removed = false;
  let removing: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    if (removed) return Promise.resolve();
    if (removing) return removing;
    // Publish ownership before entering native code, and retain failures as retryable.
    removing = Promise.resolve()
      .then(() => root.removeEntry(name))
      .catch((error: unknown) => {
        if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
      })
      .then(() => {
        removed = true;
      })
      .finally(() => {
        removing = undefined;
      });
    return removing;
  };
  const handle: FileSystemFileHandleLike = {
    name,
    getFile: () => fileHandle.getFile(),
    async createWritable() {
      const writer = await fileHandle.createWritable();
      const write = (chunk: StreamTargetChunk) => writer.write(chunk);
      const abort = (reason?: unknown) => writer.abort(reason);
      const stream = new WritableStream<StreamTargetChunk>({
        write,
        close: () => writer.close(),
        abort,
      });
      return Object.assign(stream, { write, abort }) as FileSystemWritableLike;
    },
  };
  try {
    signal.throwIfAborted();
    onStage?.('merging');
    signal.throwIfAborted();
    let file: File | undefined;
    const result = await remuxStagedBlobsToFile(
      video,
      audio,
      handle,
      video.size + audio.size,
      {
        signal,
        outputDisposition: 'temporary',
        preferredContainer: plan.container,
        videoStreamIdentity: plan.videoId,
        audioStreamIdentity: plan.videoId,
        // Explicitly preserve unknown too; container defaults must not assign a language.
        audioLanguageCode: sourceParameters.audioLanguage || 'und',
        ...(onProgress ? { onProgress } : {}),
      },
      (verified) => {
        signal.throwIfAborted();
        // Keep the verified native backing after the executor closes its read scope.
        file = new File([verified], verified.name, {
          type: verified.type,
          lastModified: verified.lastModified,
        });
      },
    );
    signal.throwIfAborted();
    if (result.plan.mode !== 'packet-copy' || result.plan.container !== plan.container)
      throw new Error('OUTPUT_SELECTION_MISMATCH');
    if (!file) throw new Error('OUTPUT_READBACK_FAILED');
    onStage?.('verifying-output');
    signal.throwIfAborted();
    const parameters = await verifyYouTubeTrackParameters(plan, file, file, signal, 'merged');
    signal.throwIfAborted();
    if ((parameters.audioLanguage || 'und') !== (sourceParameters.audioLanguage || 'und'))
      throw new Error('OUTPUT_SELECTION_MISMATCH');
    // Compare the actual full-file rate and packet count before/after remux.
    // Do not force VFR to the manifest's rounded nominal FPS. Allow only 2 ms
    // for the two endpoints being quantized into a millisecond WebM timebase.
    const sourceSpan =
      Math.max(1, sourceParameters.videoPacketCount - 1) / sourceParameters.averageVideoFrameRate;
    const outputSpan =
      Math.max(1, parameters.videoPacketCount - 1) / parameters.averageVideoFrameRate;
    if (
      parameters.videoPacketCount !== sourceParameters.videoPacketCount ||
      !Number.isFinite(sourceSpan) ||
      !Number.isFinite(outputSpan) ||
      Math.abs(sourceSpan - outputSpan) > 0.002001
    )
      throw new Error('OUTPUT_FRAME_RATE_MISMATCH');
    return { file, result, parameters, dispose };
  } catch (error) {
    return failWithPrivatePreparationCleanup(error, dispose);
  }
}
