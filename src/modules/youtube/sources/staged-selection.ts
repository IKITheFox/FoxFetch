import type { YouTubeSelectionPlan } from '../selection';
import type { YouTubePreparationStage } from '../preparation-stage';
import { verifyYouTubeTrackParameters, type YouTubeTrackVerification } from '../track-verification';
import { acquireSabrTracks, type SabrAcquisitionRequest, type SabrTrackEvidence } from './sabr';
import { bindYouTubeSabrSelection, type SelectedSabrFormat } from './selection-binding';
import {
  createPrivatePreparationCleanup,
  failWithPrivatePreparationCleanup,
  removePrivateEntryIfPresent,
} from '../preparation-cleanup';

export interface StagedYouTubeSelection {
  readonly plan: YouTubeSelectionPlan;
  readonly video: File;
  readonly audio: File;
  readonly evidence: { video: SabrTrackEvidence; audio: SabrTrackEvidence };
  readonly parameters: YouTubeTrackVerification;
  dispose(): Promise<void>;
}

/** Complete selected tracks in private storage. Never publish partial files as successful output. */
export async function stageYouTubeSabrSelection(
  plan: YouTubeSelectionPlan,
  videoId: string,
  session: Omit<SabrAcquisitionRequest, 'video' | 'audio' | 'formats'> & {
    formats: SelectedSabrFormat[];
  },
  options: {
    signal: AbortSignal;
    root?: FileSystemDirectoryHandle;
    fetch?: typeof fetch;
    onProgress?: (bytes: number) => void;
    onDiagnostic?: (code: string, value: number) => void;
    onNetwork?: (event: import('./sabr-transport').SabrNetworkEvent) => void;
    onSegments?: (progress: import('./segment-progress').SegmentProgress | null) => void;
    onTotal?: (bytes: number | null) => void;
    onStage?: (stage: YouTubePreparationStage) => void;
  },
): Promise<StagedYouTubeSelection> {
  // Hold native handle/signal/callback identities, not the caller's mutable
  // option container. All protocol/plan fields below are typed flat metadata.
  options = { ...options };
  const signal = options.signal;
  signal.throwIfAborted();
  plan = Object.freeze({
    ...plan,
    ...(plan.video ? { video: Object.freeze({ ...plan.video }) } : {}),
    ...(plan.audio ? { audio: Object.freeze({ ...plan.audio }) } : {}),
  });
  session = {
    ...session,
    clientInfo: { ...session.clientInfo },
    formats: session.formats.map((format) => ({ ...format })),
  };
  const selected = bindYouTubeSabrSelection(plan, videoId, session.formats);
  // SABR segment lengths do not prove the size of the assembled selected tracks.
  options.onTotal?.(null);
  signal.throwIfAborted();
  const root = options.root ?? (await navigator.storage.getDirectory());
  signal.throwIfAborted();
  const name = `youtube-selected-${crypto.randomUUID()}`;
  const directory = await root.getDirectoryHandle(name, { create: true });
  const dispose = createPrivatePreparationCleanup([
    () => removePrivateEntryIfPresent(root, name, { recursive: true }),
  ]);
  const streams: FileSystemWritableFileStream[] = [];
  try {
    signal.throwIfAborted();
    const videoHandle = await directory.getFileHandle('video.track', { create: true });
    signal.throwIfAborted();
    const audioHandle = await directory.getFileHandle('audio.track', { create: true });
    signal.throwIfAborted();
    const video = await videoHandle.createWritable();
    streams.push(video);
    signal.throwIfAborted();
    const audio = await audioHandle.createWritable();
    streams.push(audio);
    signal.throwIfAborted();
    options.onStage?.('downloading');
    signal.throwIfAborted();
    const evidence = await acquireSabrTracks(
      { ...session, ...selected },
      {
        video,
        audio,
        segmentDirectory: directory,
        signal,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.onSegments ? { onSegments: options.onSegments } : {}),
        ...(options.onNetwork ? { onNetwork: options.onNetwork } : {}),
        ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
      },
    );
    signal.throwIfAborted();
    const snapshots = [
      Promise.resolve().then(() => videoHandle.getFile()),
      Promise.resolve().then(() => audioHandle.getFile()),
    ] as const;
    const [videoFile, audioFile] = await Promise.all(snapshots).catch(async (error: unknown) => {
      // Keep the directory until both native reads settle, preserving the first failure.
      await Promise.allSettled(snapshots);
      throw error;
    });
    signal.throwIfAborted();
    if (videoFile.size !== evidence.video.bytes || audioFile.size !== evidence.audio.bytes)
      throw new Error('SEGMENT_MISSING');
    options.onStage?.('verifying-source');
    signal.throwIfAborted();
    const parameters = await verifyYouTubeTrackParameters(plan, videoFile, audioFile, signal);
    signal.throwIfAborted();
    return { plan, video: videoFile, audio: audioFile, evidence, parameters, dispose };
  } catch (error) {
    // Some failures happen before the acquisition reader owns both streams.
    await Promise.allSettled(streams.map((stream) => Promise.resolve().then(() => stream.abort())));
    return failWithPrivatePreparationCleanup(error, dispose);
  }
}
