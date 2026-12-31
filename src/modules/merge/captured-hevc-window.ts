import type { Sample } from 'mp4box';
import { CAPTURED_WINDOW_MAX_OUTPUT_BYTES } from './captured-window-limits';
import { mergeError } from './errors';
import type {
  FragmentPresentationSample,
  FragmentPresentationTimeline,
} from './fragment-presentation-timeline';
import { inspectIsoBmffTimeline } from './iso-bmff-timeline';
import { equalMergeBytes } from './output-blob';
import { checkMergeAborted } from './runtime-control';

interface TrackProof {
  trackId: number;
  timescale: number;
  endTicks: number;
  mediaTime: number;
  bytes: Uint8Array<ArrayBuffer>;
  samples: readonly (FragmentPresentationSample & { outputDurationTicks: number })[];
  fragment: FragmentPresentationTimeline;
}

function invalid(): never {
  throw mergeError('TIMELINE_MISMATCH', '无法证明 HEVC 缓存窗口的输出时间线，未保存合并文件。', {
    reason: 'PACKET_TIMELINE_MISMATCH',
    stage: 'media-metadata',
    canDownloadSeparately: true,
  });
}

function runLengths(values: readonly number[]) {
  const counts: number[] = [];
  const entries: number[] = [];
  for (const value of values) {
    const index = entries.length - 1;
    if (index >= 0 && entries[index] === value) counts[index] = counts[index]! + 1;
    else {
      entries.push(value);
      counts.push(1);
    }
  }
  return { counts, entries };
}

function sameSample(sample: Sample, proof: FragmentPresentationSample, duration: number): boolean {
  return (
    sample.dts === proof.decodeTimestampTicks &&
    sample.cts === proof.timestampTicks &&
    sample.duration === duration &&
    sample.size === proof.size &&
    sample.description_index === 0
  );
}

/** Write a flat MP4 with explicit decode deltas, composition offsets and the source edit. */
export async function muxCapturedHevcWindow(
  video: TrackProof,
  audio: TrackProof,
  endUs: number,
  signal?: AbortSignal,
): Promise<Blob> {
  const { BoxParser, MP4BoxBuffer, VisualSampleEntry, AudioSampleEntry, createFile } =
    await import('mp4box');
  checkMergeAborted(signal);
  const parse = (bytes: Uint8Array<ArrayBuffer>) => {
    if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) invalid();
    const file = createFile(false);
    // MP4Box requires an exact buffer with a file offset and attaches its own view metadata.
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes.buffer, 0));
    file.flush();
    return file;
  };
  const output = createFile().init({
    brands: ['isom', 'iso6', 'mp41'],
    timescale: 1_000_000,
    duration: endUs,
  });
  const sources = [video, audio].map((proof, index) => {
    checkMergeAborted(signal);
    const id = index + 1;
    const isVideo = index === 0;
    const input = parse(proof.bytes);
    const track = input.moov?.traks[0];
    const sourceDescription = track?.mdia.minf.stbl.stsd;
    const descriptions = sourceDescription?.entries;
    const entry = descriptions?.[0];
    const type = entry?.type;
    if (
      input.moov?.traks.length !== 1 ||
      track?.tkhd.track_id !== proof.trackId ||
      !sourceDescription ||
      descriptions?.length !== 1 ||
      entry?.data_reference_index !== 1 ||
      (type !== 'hvc1' && type !== 'hev1' && type !== 'mp4a') ||
      (isVideo ? type !== 'hvc1' && type !== 'hev1' : type !== 'mp4a')
    )
      invalid();
    const sourceSamples = input.getTrackSamplesInfo(proof.trackId);
    if (sourceSamples.length !== proof.fragment.samples.length || !sourceSamples[0]?.is_sync)
      invalid();
    for (const [position, original] of proof.fragment.samples.entries()) {
      const found = sourceSamples[position];
      if (
        !found ||
        !sameSample(found, original, original.durationTicks) ||
        found.offset !== original.dataOffset
      )
        invalid();
    }

    const settings = {
      id,
      type,
      timescale: proof.timescale,
      media_duration: proof.endTicks,
      duration: endUs,
    } as const;
    if (entry instanceof VisualSampleEntry && isVideo) {
      if (
        output.addTrack({ ...settings, hdlr: 'vide', width: entry.width, height: entry.height }) !==
        id
      )
        invalid();
    } else if (entry instanceof AudioSampleEntry && !isVideo) {
      if (
        output.addTrack({
          ...settings,
          hdlr: 'soun',
          channel_count: entry.channel_count,
          samplerate: entry.samplerate,
        }) !== id
      )
        invalid();
    } else invalid();
    const result = output.getTrackById(id);
    if (!result) invalid();
    if (!isVideo) {
      result.tkhd.width = 0;
      result.tkhd.height = 0;
    }
    const edit = result.addBox(new BoxParser.box.edts()).addBox(new BoxParser.box.elst());
    edit.entries = [
      {
        segment_duration: endUs,
        media_time: proof.mediaTime,
        media_rate_integer: 1,
        media_rate_fraction: 0,
      },
    ];
    const table = result.mdia.minf.stbl;
    table.stsd.entries = [entry];
    // The MP4Box HEVC configuration writer can normalize hvcC. Keep the original
    // single local sample entry byte-for-byte, including its decoder record.
    const { start, end } = proof.fragment.sampleDescription;
    // MP4Box's writer reads from the start of the backing buffer.
    const description = proof.bytes.slice(start, end);
    if (description.byteLength !== sourceDescription.size) invalid();
    const serializedDescription = { offset: 0 };
    table.stsd.write = (stream) => {
      serializedDescription.offset = stream.getPosition();
      table.stsd.size = description.byteLength;
      stream.writeUint8Array(description);
    };
    const decode = runLengths(proof.samples.map((sample) => sample.outputDurationTicks));
    table.stts.sample_counts = decode.counts;
    table.stts.sample_deltas = decode.entries;
    if (isVideo) {
      const composition = runLengths(
        proof.samples.map((sample) => sample.timestampTicks - sample.decodeTimestampTicks),
      );
      const offsets = table.addBox(new BoxParser.box.ctts());
      offsets.sample_counts = composition.counts;
      offsets.sample_offsets = composition.entries;
      table.addBox(new BoxParser.box.stss()).sample_numbers = proof.samples.flatMap(
        (sample, position) => (sourceSamples[sample.index]!.is_sync ? [position + 1] : []),
      );
    }
    table.stsc.first_chunk = [1];
    table.stsc.samples_per_chunk = [proof.samples.length];
    table.stsc.sample_description_index = [1];
    table.stsz.sample_size = 0;
    table.stsz.sample_sizes = proof.samples.map((sample) => sample.size);
    table.stco.chunk_offsets = [0];
    return { proof, id, sourceSamples, table, description, serializedDescription };
  });
  const movie = output.moov;
  if (!movie?.boxes || !movie.mvex) invalid();
  movie.boxes = movie.boxes.filter((child) => child !== movie.mvex);
  const headerLength = output.getBuffer().buffer.byteLength;
  const payloadLength = sources.reduce(
    (total, source) =>
      total + source.proof.samples.reduce((bytes, sample) => bytes + sample.size, 0),
    0,
  );
  if (headerLength + payloadLength + 8 > CAPTURED_WINDOW_MAX_OUTPUT_BYTES) invalid();
  const payload = new Uint8Array(payloadLength);
  let cursor = 0;
  for (const { proof, table } of sources) {
    table.stco.chunk_offsets[0] = headerLength + 8 + cursor;
    for (const sample of proof.samples) {
      const data = proof.bytes.subarray(sample.dataOffset, sample.dataOffset + sample.size);
      payload.set(data, cursor);
      cursor += data.byteLength;
    }
  }
  if (cursor !== payloadLength) invalid();
  output.addBox(new BoxParser.box.mdat()).data = payload;
  checkMergeAborted(signal);
  const serialized = output.getBuffer().buffer;
  if (serialized.byteLength !== headerLength + payloadLength + 8) invalid();
  const bytes = new Uint8Array(serialized);
  const result = new Blob([bytes], { type: 'video/mp4' });

  const [timeline, checked] = [await inspectIsoBmffTimeline(result, signal), parse(bytes)];
  if (timeline?.movieTimescale !== 1_000_000 || timeline.fragmented || timeline.tracks.length !== 2)
    invalid();
  let expectedOffset = headerLength + 8;
  for (const { proof, id, sourceSamples, description, serializedDescription } of sources) {
    checkMergeAborted(signal);
    const edit = timeline.tracks.find((track) => track.id === id);
    if (
      !edit ||
      edit.kind !== (id === 1 ? 'video' : 'audio') ||
      edit.timescale !== proof.timescale ||
      !edit.edit ||
      edit.edit.openEnded ||
      edit.edit.emptyDuration !== 0 ||
      edit.edit.mediaTime !== proof.mediaTime ||
      edit.edit.mediaDuration !== endUs
    )
      invalid();
    const samples = checked.getTrackSamplesInfo(id);
    if (samples.length !== proof.samples.length) invalid();
    const staged = checked.getTrackById(id)?.mdia.minf.stbl.stsd;
    const offset = serializedDescription.offset;
    if (
      !staged ||
      staged.entries.length !== 1 ||
      staged.size !== description.byteLength ||
      !equalMergeBytes(description, bytes.subarray(offset, offset + staged.size))
    )
      invalid();
    for (const [position, original] of proof.samples.entries()) {
      const found = samples[position];
      if (
        !found ||
        !sameSample(found, original, original.outputDurationTicks) ||
        found.offset !== expectedOffset ||
        found.is_sync !== sourceSamples[original.index]!.is_sync ||
        !equalMergeBytes(
          bytes.subarray(found.offset, found.offset + found.size),
          proof.bytes.subarray(original.dataOffset, original.dataOffset + original.size),
        )
      )
        invalid();
      expectedOffset += found.size;
    }
  }
  checkMergeAborted(signal);
  return result;
}
