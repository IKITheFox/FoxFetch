import type { StagedYouTubeSelection } from './sources/staged-selection';
import { verifyYouTubeTrackParameters } from './track-verification';

function wrap(blob: Blob, kind: 'video' | 'audio', format: string): File {
  const extension =
    format === 'WebM' ? 'webm' : format === 'MP4' ? (kind === 'audio' ? 'm4a' : 'mp4') : undefined;
  if (!extension) throw new Error('SOURCE_FORMAT_UNSUPPORTED');
  const mime = `${kind}/${extension === 'webm' ? 'webm' : 'mp4'}`;
  return new File([blob], `${kind}.${extension}`, { type: mime });
}

/** Preserve complete original containers. No video conversion or MP3 audio fallback. */
export async function prepareYouTubeSeparateOutputs(
  staged: StagedYouTubeSelection,
  signal: AbortSignal,
) {
  const { plan, video, audio } = staged;
  let formats: { video: string; audio: string } | undefined;
  const parameters = await verifyYouTubeTrackParameters(
    plan,
    video,
    audio,
    signal,
    'separate',
    (video, audio) => {
      formats = { video, audio };
    },
  );
  signal.throwIfAborted();
  if (!formats) throw new Error('SOURCE_FORMAT_UNSUPPORTED');
  // Original staged files remain owned by the caller until both saves finish.
  return {
    video: wrap(video, 'video', formats.video),
    audio: wrap(audio, 'audio', formats.audio),
    parameters,
  };
}
