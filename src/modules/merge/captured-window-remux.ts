import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp4OutputFormat,
  Output,
  type EncodedPacket,
} from 'mediabunny';
import type { CapturedBlobRemuxOptions } from './executor';
import { muxCapturedHevcWindow } from './captured-hevc-window';
import {
  CAPTURED_WINDOW_MAX_INPUT_BYTES,
  CAPTURED_WINDOW_MAX_OUTPUT_BYTES,
} from './captured-window-limits';
import { mergeError } from './errors';
import {
  inspectFragmentPresentationTimeline,
  type FragmentPresentationSample,
} from './fragment-presentation-timeline';
import { inspectIsoBmffTimeline } from './iso-bmff-timeline';
import { equalMergeBytes } from './output-blob';
import { prepareCapturedBlobPair } from './probe';
import { withBlobReadScope } from './blob-read-scope';
import { checkMergeAborted, withMergeDeadline } from './runtime-control';

// This path verifies a bounded MP4 in memory before opening the output file.
const MAX_WINDOW_SAMPLES_PER_TRACK = 32_768;
const MICROSECONDS_IN_SECOND = 1_000_000n;

type Kind = 'video' | 'audio';
type Sample = FragmentPresentationSample & { outputDurationTicks: number };

function unproven(): never {
  throw mergeError('TIMELINE_MISMATCH', '无法证明缓存窗口的逐包时间范围，未保存合并文件。', {
    reason: 'PACKET_TIMELINE_MISMATCH',
    stage: 'media-metadata',
    canDownloadSeparately: true,
  });
}

async function proveTrack(
  blob: Blob,
  kind: Kind,
  endMicroseconds: number,
  signal?: AbortSignal,
  reorderedVideo = false,
) {
  const [fragment, container] = await Promise.all([
    inspectFragmentPresentationTimeline(blob, signal, kind, MAX_WINDOW_SAMPLES_PER_TRACK),
    inspectIsoBmffTimeline(blob, signal, kind),
  ]);
  const track = container?.tracks[0];
  if (
    !fragment ||
    container?.tracks.length !== 1 ||
    !track ||
    track.kind !== kind ||
    track.id !== fragment.trackId ||
    track.timescale !== fragment.timescale ||
    (track.edit &&
      (!track.edit.openEnded ||
        (reorderedVideo ? track.edit.mediaTime < 0 : track.edit.mediaTime !== 0) ||
        track.edit.mediaDuration !== 0 ||
        track.edit.emptyDuration !== 0)) ||
    (kind === 'audio' && track.timescale !== 48_000)
  )
    unproven();

  const scaledEnd = BigInt(endMicroseconds) * BigInt(track.timescale);
  if (scaledEnd % MICROSECONDS_IN_SECOND !== 0n) unproven();
  const endTicks = Number(scaledEnd / MICROSECONDS_IN_SECOND);
  if (!Number.isSafeInteger(endTicks) || endTicks <= 0) unproven();
  const mediaTime = track.edit?.mediaTime ?? 0;

  let next = 0;
  const samples: Sample[] = [];
  for (const sample of fragment.samples) {
    checkMergeAborted(signal);
    if (sample.decodeTimestampTicks !== next || (!reorderedVideo && sample.timestampTicks !== next))
      unproven();
    // AAC-LC emits 1024 samples per access unit. An already shortened final
    // sample may describe a partial presentation of that final access unit.
    if (
      kind === 'audio' &&
      (sample.durationTicks > 1024 ||
        (sample.index + 1 !== fragment.samples.length && sample.durationTicks !== 1024))
    )
      unproven();
    if (next < endTicks)
      samples.push({
        ...sample,
        outputDurationTicks: Math.min(endTicks - next, sample.durationTicks),
      });
    next += sample.durationTicks;
  }
  // The verified window can crop a terminal AAC access unit. It must not
  // truncate video or an audio source that ends before the selected window.
  if (!samples.length || next < endTicks || (kind === 'video' && next !== endTicks)) unproven();
  if (reorderedVideo) {
    // Decode deltas are ordered by DTS; display deltas must be checked in PTS order.
    const displayed = [...samples].sort(
      (left, right) => left.timestampTicks - right.timestampTicks,
    );
    const last = displayed.at(-1)!;
    if (
      displayed[0]!.timestampTicks !== mediaTime ||
      last.timestampTicks + last.durationTicks - mediaTime !== endTicks
    )
      unproven();
    const decodeDeltas = samples
      .map((sample) => sample.durationTicks)
      .sort((left, right) => left - right);
    const displayDeltas = displayed
      .map((sample, index) => {
        const following = displayed[index + 1];
        return following ? following.timestampTicks - sample.timestampTicks : sample.durationTicks;
      })
      .sort((left, right) => left - right);
    if (displayDeltas.some((duration, index) => duration !== decodeDeltas[index])) unproven();
  }
  const bytes = new Uint8Array(
    await withMergeDeadline(blob.arrayBuffer(), {
      ...(signal ? { signal } : {}),
      stage: 'media-metadata',
    }),
  );
  return {
    trackId: track.id,
    timescale: track.timescale,
    endTicks,
    mediaTime,
    samples,
    fragment,
    bytes,
  };
}

type TrackProof = Awaited<ReturnType<typeof proveTrack>>;

function payloadIsOriginal(
  packet: EncodedPacket,
  proof: TrackProof,
  sample: FragmentPresentationSample,
): boolean {
  return (
    packet.byteLength === sample.size &&
    equalMergeBytes(
      packet.data,
      proof.bytes.subarray(sample.dataOffset, sample.dataOffset + sample.size),
    )
  );
}

function descriptionBytes(config: VideoDecoderConfig | AudioDecoderConfig): Uint8Array {
  const data = config.description;
  if (!data) return new Uint8Array();
  return ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);
}

function sameDecoderConfig(
  observed: VideoDecoderConfig | AudioDecoderConfig,
  source: VideoDecoderConfig | AudioDecoderConfig,
): boolean {
  if (
    observed.codec !== source.codec ||
    !equalMergeBytes(descriptionBytes(observed), descriptionBytes(source))
  )
    return false;
  if ('numberOfChannels' in source) {
    return (
      'numberOfChannels' in observed &&
      observed.numberOfChannels === source.numberOfChannels &&
      observed.sampleRate === source.sampleRate
    );
  }
  return (
    !('numberOfChannels' in observed) &&
    'codedWidth' in observed &&
    observed.codedWidth === source.codedWidth &&
    observed.codedHeight === source.codedHeight &&
    observed.displayAspectWidth === source.displayAspectWidth &&
    observed.displayAspectHeight === source.displayAspectHeight &&
    observed.colorSpace?.primaries === source.colorSpace?.primaries &&
    observed.colorSpace?.transfer === source.colorSpace?.transfer &&
    observed.colorSpace?.matrix === source.colorSpace?.matrix &&
    observed.colorSpace?.fullRange === source.colorSpace?.fullRange
  );
}

export async function buildCapturedWindowMp4(
  videoBlob: Blob,
  audioBlob: Blob,
  endMicroseconds: number,
  options: CapturedBlobRemuxOptions,
  applyMetadata: (output: Output) => void,
): Promise<Blob> {
  const result = await processCapturedWindow(
    videoBlob,
    audioBlob,
    endMicroseconds,
    options,
    applyMetadata,
  );
  if (typeof result === 'number') unproven();
  return result;
}

/** Verify the original pair before normalization can rewrite packet timestamps.
 * Release the metadata lease before MP3 encoding. Keep the immutable audio
 * snapshot with its proven count, never apply a page duration to another file. */
export async function proveCapturedAudioWindow(
  video: Blob,
  audio: Blob,
  endUs: number,
  signal: AbortSignal,
) {
  const frames = await withBlobReadScope((scope) =>
    processCapturedWindow(scope.own(video), scope.own(audio), endUs, { signal }, null),
  );
  if (typeof frames !== 'number') unproven();
  return Object.freeze({ audio, frames });
}

async function processCapturedWindow(
  videoBlob: Blob,
  audioBlob: Blob,
  endMicroseconds: number,
  options: CapturedBlobRemuxOptions,
  applyMetadata: ((output: Output) => void) | null,
): Promise<Blob | number> {
  options = { ...options };
  if (options.drmSignals) options.drmSignals = [...options.drmSignals];
  if (options.videoDynamicRange) options.videoDynamicRange = { ...options.videoDynamicRange };
  const { signal } = options;
  checkMergeAborted(signal);
  if (
    !Number.isSafeInteger(endMicroseconds) ||
    endMicroseconds <= 0 ||
    videoBlob.size + audioBlob.size > CAPTURED_WINDOW_MAX_INPUT_BYTES ||
    (options.preferredContainer && !['auto', 'mp4'].includes(options.preferredContainer))
  )
    unproven();
  const hevc = /^video\/mp4\s*;\s*codecs="(?:hvc1|hev1)\.[\da-z.]+"$/iu.test(videoBlob.type);
  const [videoProof, audioProof] = await Promise.all([
    proveTrack(videoBlob, 'video', endMicroseconds, signal, hevc),
    proveTrack(audioBlob, 'audio', endMicroseconds, signal),
  ]);
  // Reuse the normal capture admission, including DRM, decoder configuration,
  // source identity, range policy and verification of the first video key packet.
  const prepared = await prepareCapturedBlobPair(videoBlob, audioBlob, {
    ...options,
    preferredContainer: 'mp4',
    allowDolbyVisionPassthrough: false,
  });
  let output: Output | undefined;
  let outputInput: Input | undefined;
  try {
    const step = <T>(task: Promise<T>) =>
      withMergeDeadline(task, {
        ...(signal ? { signal } : {}),
        stage: 'media-metadata',
        onStop: () => {
          prepared.dispose();
          outputInput?.dispose();
        },
      });
    const video = prepared.video.track;
    const audio = prepared.audio.track;
    const [videoConfig, audioConfig, videoCodec, audioCodec, rotation] = await step(
      Promise.all([
        video.getDecoderConfig(),
        audio.getDecoderConfig(),
        video.getCodec(),
        audio.getCodec(),
        video.getRotation(),
      ]),
    );
    if (
      !videoConfig ||
      !audioConfig ||
      videoCodec !== (hevc ? 'hevc' : 'av1') ||
      audioCodec !== 'aac' ||
      audioConfig.codec !== 'mp4a.40.2' ||
      audioConfig.sampleRate !== 48_000 ||
      rotation !== 0 ||
      video.id !== videoProof.trackId ||
      audio.id !== audioProof.trackId ||
      prepared.plan.container !== 'mp4'
    )
      unproven();

    if (hevc) {
      // This window path accepts SDR. Preserve the exact decoder configuration and
      // separately verify that the staged container exposes the same configuration.
      if (
        videoConfig.colorSpace?.transfer !== 'bt709' ||
        options.metadata ||
        options.audioLanguageCode
      )
        unproven();
    }
    if (!applyMetadata) {
      // The decoder consumes this same elementary AAC snapshot. Check the
      // demuxer's timestamps and payloads, including any excluded tail packets.
      const packets = new EncodedPacketSink(audio).packets();
      for (const sample of audioProof.fragment.samples) {
        checkMergeAborted(signal);
        const packet = await step(packets.next());
        if (
          packet.done ||
          packet.value.sequenceNumber !== sample.sequenceNumber ||
          packet.value.timestamp !== sample.timestampTicks / audioProof.timescale ||
          !payloadIsOriginal(packet.value, audioProof, sample)
        )
          unproven();
      }
      if (!(await step(packets.next())).done) unproven();
      return audioProof.endTicks;
    }
    if (hevc) {
      const blob = await muxCapturedHevcWindow(videoProof, audioProof, endMicroseconds, signal);
      outputInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
      const [outputVideo, outputAudio] = await step(
        Promise.all([outputInput.getPrimaryVideoTrack(), outputInput.getPrimaryAudioTrack()]),
      );
      if (!outputVideo || !outputAudio) unproven();
      const [outputVideoConfig, outputAudioConfig] = await step(
        Promise.all([outputVideo.getDecoderConfig(), outputAudio.getDecoderConfig()]),
      );
      if (
        !outputVideoConfig ||
        !outputAudioConfig ||
        !sameDecoderConfig(outputVideoConfig, videoConfig) ||
        !sameDecoderConfig(outputAudioConfig, audioConfig)
      )
        unproven();
      checkMergeAborted(signal);
      return blob;
    }

    const target = new BufferTarget();
    output = new Output({ target, format: new Mp4OutputFormat({ fastStart: false }) });
    const videoSource = new EncodedVideoPacketSource('av1');
    const audioSource = new EncodedAudioPacketSource('aac');
    // The pinned MP4 muxer uses this value to select its integer track clock.
    output.addVideoTrack(videoSource, { frameRate: videoProof.timescale });
    output.addAudioTrack(audioSource, {
      ...(options.audioLanguageCode ? { languageCode: options.audioLanguageCode } : {}),
    });
    applyMetadata(output);
    await step(output.start());
    const pump = async (
      input: typeof video | typeof audio,
      append: (packet: EncodedPacket, first: boolean) => Promise<void>,
      proof: TrackProof,
    ) => {
      const packets = new EncodedPacketSink(input).packets();
      let index = 0;
      for (;;) {
        const value = await step(packets.next());
        if (value.done) break;
        checkMergeAborted(signal);
        const original = proof.fragment.samples[index];
        const packet = value.value;
        if (
          !original ||
          packet.sequenceNumber !== original.sequenceNumber ||
          packet.timestamp !== original.timestampTicks / proof.timescale ||
          !payloadIsOriginal(packet, proof, original)
        )
          unproven();
        const retained = proof.samples[index];
        if (retained) {
          // The crossing AAC packet keeps its original bytes. Only its MP4
          // sample duration shrinks to the proven remaining PCM-frame count.
          const exact = packet.clone({
            duration: retained.outputDurationTicks / proof.timescale,
            sequenceNumber: index,
          });
          await step(append(exact, index === 0));
        }
        index++;
      }
      if (index !== proof.fragment.samples.length) unproven();
    };
    // Collect both owners before leaving the muxer; one rejected track cannot
    // race the other against cancel()/output verification.
    let primaryFailure: { error: unknown } | undefined;
    const stopMux = async (work: Promise<void>) => {
      try {
        await work;
      } catch (error) {
        if (!primaryFailure) {
          primaryFailure = { error };
          prepared.dispose();
          void output?.cancel().catch(() => undefined);
        }
      }
    };
    await Promise.all([
      stopMux(
        pump(
          video,
          (packet, first) =>
            videoSource.add(packet, first ? { decoderConfig: videoConfig } : undefined),
          videoProof,
        ).then(() => videoSource.close()),
      ),
      stopMux(
        pump(
          audio,
          (packet, first) =>
            audioSource.add(packet, first ? { decoderConfig: audioConfig } : undefined),
          audioProof,
        ).then(() => audioSource.close()),
      ),
    ]);
    if (primaryFailure) throw primaryFailure.error;
    await step(output.finalize());
    output = undefined;
    if (!target.buffer || target.buffer.byteLength > CAPTURED_WINDOW_MAX_OUTPUT_BYTES) unproven();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });

    // Verify the staged container before publication: every retained packet,
    // including the crossing payload, and the complete track clocks and spans.
    const timeline = await inspectIsoBmffTimeline(blob, signal);
    if (timeline?.tracks.length !== 2 || timeline.tracks.some((track) => track.edit)) unproven();
    outputInput = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
    const [checkedVideo, checkedAudio] = await step(
      Promise.all([outputInput.getPrimaryVideoTrack(), outputInput.getPrimaryAudioTrack()]),
    );
    if (!checkedVideo || !checkedAudio) unproven();
    const verify = async (
      checked: typeof checkedVideo | typeof checkedAudio,
      proof: TrackProof,
      config: typeof videoConfig | typeof audioConfig,
    ) => {
      const [clock, observed] = await step(
        Promise.all([checked.getTimeResolution(), checked.getDecoderConfig()]),
      );
      if (clock !== proof.timescale || !observed || !sameDecoderConfig(observed, config))
        unproven();
      const sink = new EncodedPacketSink(checked).packets();
      for (const sample of proof.samples) {
        const { done, value } = await step(sink.next());
        if (
          done ||
          value.timestamp !== sample.timestampTicks / clock ||
          value.duration !== sample.outputDurationTicks / clock ||
          !payloadIsOriginal(value, proof, sample)
        )
          unproven();
      }
      if (!(await step(sink.next())).done) unproven();
    };
    await verify(checkedVideo, videoProof, videoConfig);
    await verify(checkedAudio, audioProof, audioConfig);
    checkMergeAborted(signal);
    return blob;
  } finally {
    prepared.dispose();
    outputInput?.dispose();
    await output?.cancel().catch(() => undefined);
  }
}
