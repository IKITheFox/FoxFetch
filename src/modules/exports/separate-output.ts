import { withBlobReadScope } from '../merge/blob-read-scope';
import { LameWindowIndex, windowIndex } from './mp3-window-index';
import { prepareAvcIndex } from './avc-fragment-index';
import type { proveCapturedAudioWindow } from '../merge/captured-window-remux';
import { registerMp3Encoder } from '@mediabunny/mp3-encoder';
import {
  ALL_FORMATS,
  BlobSource,
  canEncodeAudio,
  Conversion,
  ConversionCanceledError,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  Mp3OutputFormat,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  type AudioCodec,
  type AudioSample,
  type InputAudioTrack,
  type InputVideoTrack,
  type OutputFormat,
  type VideoCodec,
} from 'mediabunny';

import {
  createDeferredCommitFileTarget,
  detectIsoBmffBlobDrm,
  mergeError,
  MergeError,
  normalizeMergeError,
  openMergeWritable,
  prepareCapturedAudioTrack,
  prepareCapturedVideoTrack,
  type CapturedBlobProbeOptions,
  type FileSystemFileHandleLike,
  type MergeFailureDetail,
  type RemuxProgress,
  type ResolvedMergeMediaMetadata,
} from '../merge';
import { extractIsoBmffDynamicRangeEvidence } from '../merge/isobmff-dynamic-range';
import { equalMergeBytes } from '../merge/output-blob';
import { validMediaDuration, validPacketTime } from '../merge/packet-timeline';
import { withMergeDeadline } from '../merge/runtime-control';
import { exportOriginalAudioTrack } from './original-audio';
import { digestOriginalTrackChunk, ORIGINAL_TRACK_CHUNK_BYTES } from './original-track-digest';
import type {
  CompletedStandardSeparateExport,
  CompletedStandardSeparateOutput,
  StandardSeparateOutputKind,
  StandardSeparateOutputOutcome,
  StandardSeparateOutputVerification,
  VerifiedSeparateFileSink,
} from './types';

export interface StandardSeparateOutputHandles {
  video: FileSystemFileHandleLike;
  audio: FileSystemFileHandleLike;
}

export interface StandardSeparateExportOptions extends CapturedBlobProbeOptions {
  /** Pair export defaults to original; the legacy cache-track entry defaults to MP3. */
  audioOutput?: 'original' | 'mp3';
  onProgress?: (progress: RemuxProgress) => void;
  metadata?: ResolvedMergeMediaMetadata;
  onVerifiedOutput?: VerifiedSeparateFileSink;
}

const STANDARD_VIDEO_CODECS = new Set<VideoCodec>(['avc', 'hevc', 'av1']);
const VERIFY_BLOB_CACHE_BYTES = 8 * 1024 * 1024;
const PACKET_TIMESTAMP_EPSILON_SECONDS = 1e-6;
const MP3_BITRATE = 192_000;
// Registration is persistent within the Worker, including subsequent exports.
let registeredLame = false;
const MP3_SAMPLE_RATES = [8_000, 11_025, 12_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000];

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

function expectedDuration(
  durationSeconds: number | null,
  firstTimestampSeconds: number,
): number | null {
  if (durationSeconds === null || !Number.isFinite(durationSeconds)) return null;
  return Math.max(0, durationSeconds - Math.max(0, firstTimestampSeconds));
}

function durationTolerance(durationSeconds: number): number {
  return Math.max(2, Math.min(10, durationSeconds * 0.01));
}

async function verifyVideoTimeline(
  track: InputVideoTrack,
  expectedFirstTimestampSeconds = 0,
): Promise<void> {
  const sink = new EncodedPacketSink(track);
  let packetCount = 0;
  let currentGopMax = Number.NEGATIVE_INFINITY;
  let previousGopMax: number | null = null;

  for await (const packet of sink.packets(undefined, undefined, {
    verifyKeyPackets: true,
  })) {
    if (
      !validPacketTime(packet) ||
      !Number.isFinite(expectedFirstTimestampSeconds) ||
      packet.timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS
    ) {
      throw mergeError('OUTPUT_TIMELINE_MISMATCH', '单轨 MP4 时间戳或时长无效。');
    }
    if (packet.type === 'key') {
      if (
        packetCount === 0 &&
        Math.abs(packet.timestamp - expectedFirstTimestampSeconds) >
          PACKET_TIMESTAMP_EPSILON_SECONDS
      ) {
        throw mergeError('OUTPUT_TIMELINE_MISMATCH', '单轨 MP4 的首关键帧与预期时间起点不一致。');
      }
      previousGopMax = packetCount === 0 ? null : currentGopMax;
      currentGopMax = packet.timestamp;
    }
    if (packetCount === 0 && packet.type !== 'key') {
      throw mergeError('OUTPUT_TRACK_MISMATCH', '单轨 MP4 未从可独立解码的关键帧开始。');
    }
    if (
      previousGopMax !== null &&
      packet.timestamp + PACKET_TIMESTAMP_EPSILON_SECONDS < previousGopMax
    ) {
      throw mergeError('OUTPUT_TIMELINE_MISMATCH', '单轨 MP4 的 GOP 时间戳发生倒退。');
    }
    currentGopMax = Math.max(currentGopMax, packet.timestamp);
    packetCount += 1;
  }

  if (packetCount === 0) {
    throw mergeError('OUTPUT_TRACK_MISMATCH', '单轨 MP4 没有媒体 packet。');
  }
}

async function verifyAudioTimeline(track: InputAudioTrack): Promise<number> {
  const sink = new EncodedPacketSink(track);
  let packetCount = 0;
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  for await (const packet of sink.packets(undefined, undefined, { metadataOnly: true })) {
    if (
      !validPacketTime(packet) ||
      packet.timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS ||
      packet.timestamp + PACKET_TIMESTAMP_EPSILON_SECONDS < previousTimestamp
    ) {
      throw mergeError('OUTPUT_TIMELINE_MISMATCH', 'MP3 输出时间戳倒退或时间信息无效。');
    }
    previousTimestamp = packet.timestamp;
    packetCount += 1;
  }
  if (packetCount === 0) throw mergeError('OUTPUT_TRACK_MISMATCH', 'MP3 输出没有音频帧。');
  return packetCount;
}

async function verifyStandardOutput(
  handle: FileSystemFileHandleLike,
  writtenExtent: number,
  kind: StandardSeparateOutputKind,
  expectedCodec: VideoCodec | AudioCodec,
  expectedDurationSeconds: number | null,
  expectedMetadata?: ResolvedMergeMediaMetadata,
  expectedFirstTimestampSeconds = 0,
  onVerifiedOutput?: VerifiedSeparateFileSink,
  index?: ReturnType<typeof windowIndex>,
  indexedVideo?: Awaited<ReturnType<typeof prepareAvcIndex>>,
): Promise<StandardSeparateOutputVerification> {
  const file = await handle.getFile();
  if (file.size <= 0) throw mergeError('OUTPUT_PARSE_FAILED', '标准分轨输出为空。');
  await indexedVideo?.verify(file);

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(file, { maxCacheSize: VERIFY_BLOB_CACHE_BYTES }),
  });
  try {
    if (!(await input.canRead()))
      throw mergeError('OUTPUT_PARSE_FAILED', '标准分轨输出无法重新打开。');
    const [format, tracks, videoTrack, audioTrack, metadataTags] = await Promise.all([
      input.getFormat(),
      input.getTracks(),
      input.getPrimaryVideoTrack(),
      input.getPrimaryAudioTrack(),
      input.getMetadataTags(),
    ]);
    if (tracks.length !== 1) {
      throw mergeError('OUTPUT_TRACK_MISMATCH', '标准分轨输出必须且只能包含一条媒体轨。');
    }

    const track = kind === 'video' ? videoTrack : audioTrack;
    if (!track || (kind === 'video' ? audioTrack !== null : videoTrack !== null)) {
      throw mergeError(
        'OUTPUT_TRACK_MISMATCH',
        kind === 'video' ? 'MP4 输出不是纯视频单轨文件。' : 'MP3 输出不是纯音频单轨文件。',
      );
    }
    const [codec, durationSeconds] = await Promise.all([
      track.getCodec(),
      input.getDurationFromMetadata([track]),
    ]);
    if (codec !== expectedCodec) {
      throw mergeError(
        'OUTPUT_TRACK_MISMATCH',
        `标准分轨输出编码不符（期望 ${expectedCodec}，实际 ${codec ?? '未知'}）。`,
      );
    }
    if (kind === 'video')
      await verifyVideoTimeline(track as InputVideoTrack, expectedFirstTimestampSeconds);
    else {
      const frames = await verifyAudioTimeline(track as InputAudioTrack);
      if (
        index &&
        (frames !== index.frames ||
          file.size !== index.size ||
          !equalMergeBytes(
            index.header,
            new Uint8Array(
              await withMergeDeadline(file.slice(0, index.header.length).arrayBuffer(), {
                stage: 'storage',
              }),
            ),
          ))
      )
        throw mergeError('OUTPUT_TIMELINE_MISMATCH', 'MP3 窗口索引与写入后的音频帧不一致。');
    }

    if (!validMediaDuration(durationSeconds) || !validMediaDuration(expectedDurationSeconds)) {
      throw mergeError('OUTPUT_TIMELINE_MISMATCH', '标准分轨输出或预期时长无效。');
    }
    if (durationSeconds !== null && expectedDurationSeconds !== null) {
      const difference = Math.abs(durationSeconds - expectedDurationSeconds);
      if (difference > durationTolerance(expectedDurationSeconds)) {
        throw mergeError(
          'OUTPUT_DURATION_MISMATCH',
          `标准分轨输出时长与来源相差 ${difference.toFixed(2)} 秒。`,
        );
      }
    }
    if (expectedMetadata?.title && metadataTags.title !== expectedMetadata.title) {
      throw mergeError('OUTPUT_METADATA_MISMATCH', '标准分轨输出的标题元数据验证失败。');
    }
    if (kind === 'video' && expectedMetadata?.cover) {
      const expectedCover = expectedMetadata.cover;
      const coverEmbedded = metadataTags.images?.some((image) => {
        if (
          image.kind !== 'coverFront' ||
          image.mimeType !== expectedCover.mimeType ||
          image.data.byteLength !== expectedCover.data.byteLength
        ) {
          return false;
        }
        return image.data.every((byte, index) => byte === expectedCover.data[index]);
      });
      if (!coverEmbedded) {
        throw mergeError('OUTPUT_METADATA_MISMATCH', '视频 MP4 未通过封面元数据复验。');
      }
    }
    if (!Number.isSafeInteger(writtenExtent) || writtenExtent !== file.size) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '标准分轨文件大小与实际写入范围不一致。');
    }
    onVerifiedOutput?.(kind, file);
    return {
      valid: true,
      sizeBytes: file.size,
      formatName: format.name,
      codec,
      durationSeconds,
    };
  } catch (error) {
    if (error instanceof MergeError) throw error;
    throw mergeError(
      'OUTPUT_PARSE_FAILED',
      `标准分轨输出解析失败${error instanceof Error && error.message ? `：${error.message}` : ''}。`,
      { cause: error },
    );
  } finally {
    input.dispose();
  }
}

interface ExecuteConversionOptions {
  indexVideo?: NonNullable<Awaited<ReturnType<typeof prepareAvcIndex>>>;
  lameIndex?: LameWindowIndex;
  verifyBeforeCommit?: () => ReturnType<typeof windowIndex>;
  kind: StandardSeparateOutputKind;
  input: Input;
  handle: FileSystemFileHandleLike;
  format: OutputFormat;
  configure: (output: Output) => Promise<Conversion>;
  validate: (conversion: Conversion, output: Output) => void;
  expectedCodec: VideoCodec | AudioCodec;
  expectedDurationSeconds: number | null;
  expectedFirstTimestampSeconds?: number;
  signal?: AbortSignal;
  onProgress?: (ratio: number, processedSeconds: number) => void;
  metadata?: ResolvedMergeMediaMetadata;
  onVerifiedOutput?: VerifiedSeparateFileSink;
}

async function executeConversion(
  options: ExecuteConversionOptions,
): Promise<StandardSeparateOutputVerification> {
  let output: Output | null = null;
  let conversion: Conversion | null = null;
  let fileTarget: ReturnType<typeof createDeferredCommitFileTarget> | null = null;
  let cancellationRequested = false;
  let cancellationWindowOpen = true;
  // Cancellation can happen before an asynchronous acquisition completes.
  // Memoize each acquired resource, not a snapshot of the whole operation.
  const cancellations = new Map<Conversion | Output, Promise<void>>();
  const cancel = async (): Promise<void> => {
    const pending: Promise<void>[] = [];
    for (const resource of [conversion, output]) {
      if (!resource) continue;
      let cancellation = cancellations.get(resource);
      if (!cancellation) {
        cancellation = Promise.resolve().then(() => resource.cancel());
        cancellations.set(resource, cancellation);
      }
      pending.push(cancellation);
    }
    // Isolate synchronous throws as well as rejections so one failed cleanup
    // cannot skip the sibling resource or replace the primary failure.
    await Promise.allSettled(pending);
  };
  const onAbort = () => {
    if (!cancellationWindowOpen) return;
    cancellationRequested = true;
    void cancel();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfAborted(options.signal);
    const writable = await openMergeWritable(options.handle, options.signal);
    fileTarget = createDeferredCommitFileTarget(writable);
    throwIfAborted(options.signal);
    const target = new StreamTarget(
      options.indexVideo?.wrap(fileTarget.stream) ?? options.lameIndex?.wrap(fileTarget.stream) ?? fileTarget.stream,
      {
        chunked: true,
        chunkSize: 4 * 1024 * 1024,
      },
    );
    output = new Output({ format: options.format, target });
    conversion = await options.configure(output);
    throwIfAborted(options.signal);
    options.validate(conversion, output);
    if (options.metadata?.title || options.metadata?.cover) {
      output.setMetadataTags({
        ...(options.metadata.title ? { title: options.metadata.title } : {}),
        ...(options.kind === 'video' && options.metadata.cover
          ? {
              images: [
                {
                  kind: 'coverFront' as const,
                  mimeType: options.metadata.cover.mimeType,
                  data: options.metadata.cover.data,
                },
              ],
            }
          : {}),
      });
    }
    conversion.onProgress = (ratio, seconds) => options.onProgress?.(ratio, seconds);
    throwIfAborted(options.signal);
    await output.start();
    throwIfAborted(options.signal);
    await conversion.execute();
    throwIfAborted(options.signal);
    await output.finalize();
    output = null;
    throwIfAborted(options.signal);
    const index = options.verifyBeforeCommit?.();
    if (index) {
      const patch = writable.write({ type: 'write', position: index.position, data: index.data });
      try {
        await withMergeDeadline(patch, {
          stage: 'saving',
          ...(options.signal ? { signal: options.signal } : {}),
          onStop: (reason) => {
            void fileTarget?.abort(reason).catch(() => undefined);
          },
        });
      } finally {
        await patch.catch(() => undefined);
      }
      throwIfAborted(options.signal);
    }
    cancellationWindowOpen = false;
    options.signal?.removeEventListener('abort', onAbort);
    await fileTarget.commit();
    return verifyStandardOutput(
      options.handle,
      fileTarget.writtenExtent,
      options.kind,
      options.expectedCodec,
      options.expectedDurationSeconds,
      options.metadata,
      options.expectedFirstTimestampSeconds,
      options.onVerifiedOutput,
      index,
      options.indexVideo,
    );
  } catch (error) {
    await cancel();
    await fileTarget?.abort(error);
    const failure = normalizeMergeError(error);
    if (
      failure.detail.reason !== 'PARSER_TIMEOUT' &&
      (error instanceof ConversionCanceledError || cancellationRequested)
    ) {
      throw mergeError('CANCELLED', '分别导出已取消，未提交未验证的文件。', { cause: error });
    }
    throw failure;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function exportVideo(
  blob: Blob,
  handle: FileSystemFileHandleLike,
  options: StandardSeparateExportOptions,
  onProgress: (ratio: number, seconds: number) => void,
  preserveSourceTimestamps = false,
): Promise<CompletedStandardSeparateOutput> {
  const prepared = await prepareCapturedVideoTrack(blob, options);
  try {
    const codec = prepared.probe.codec as VideoCodec;
    if (!STANDARD_VIDEO_CODECS.has(codec)) {
      throw mergeError(
        'CONTAINER_INCOMPATIBLE',
        `${codec.toUpperCase()} 不能在“不转码”约束下导出为标准 MP4；未生成伪 MP4。`,
      );
    }
    const indexVideo = preserveSourceTimestamps && codec === 'avc' && !options.metadata
      ? await prepareAvcIndex(blob, prepared.probe.firstTimestampSeconds, options.signal)
      : undefined;
    const verification = await executeConversion({
      ...(indexVideo ? { indexVideo } : {}),
      kind: 'video',
      input: prepared.input,
      handle,
      format: new Mp4OutputFormat(indexVideo
        ? { fastStart: 'fragmented', minimumFragmentDuration: 2 }
        : { fastStart: false }),
      expectedCodec: codec,
      expectedDurationSeconds: preserveSourceTimestamps
        ? prepared.probe.durationSeconds
        : expectedDuration(prepared.probe.durationSeconds, prepared.probe.firstTimestampSeconds),
      expectedFirstTimestampSeconds: preserveSourceTimestamps
        ? prepared.probe.firstTimestampSeconds
        : 0,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.metadata ? { metadata: options.metadata } : {}),
      ...(options.onVerifiedOutput ? { onVerifiedOutput: options.onVerifiedOutput } : {}),
      onProgress,
      configure: (output) =>
        Conversion.init({
          input: prepared.input,
          output,
          tracks: 'all',
          // Pair export copies original audio bytes, including its source clock.
          // Do not independently zero only the video and lose the A/V offset.
          // The legacy standalone/explicit-MP3 paths keep their existing origin.
          ...(preserveSourceTimestamps ? { trim: { start: 0 } } : {}),
          video: (track) =>
            track === prepared.track ? { codec, forceTranscode: false } : { discard: true },
          audio: { discard: true },
          composable: true,
          showWarnings: false,
        }),
      validate: (conversion, output) => {
        const videoTracks = output.tracks.filter((track) => track.isVideoTrack());
        if (
          !conversion.utilizedTracks.includes(prepared.track) ||
          videoTracks.length !== 1 ||
          !(videoTracks[0]?.source instanceof EncodedVideoPacketSource)
        ) {
          throw mergeError(
            'TRANSCODE_REQUIRED',
            `${codec.toUpperCase()} 视频不能无损转封装为 MP4；未生成伪 MP4。`,
          );
        }
      },
    });
    return {
      status: 'completed',
      kind: 'video',
      extension: '.mp4',
      mimeType: 'video/mp4',
      sourceCodec: codec,
      outputCodec: codec,
      outputMode: 'standard-remux',
      verification,
    };
  } finally {
    prepared.input.dispose();
  }
}

async function fingerprintOriginalVideoCopy(
  left: Blob,
  right: Blob,
  signal?: AbortSignal,
): Promise<string[] | undefined> {
  if (left.size !== right.size) return;
  const digests: string[] = [];
  for (let offset = 0; offset < left.size; offset += ORIGINAL_TRACK_CHUNK_BYTES) {
    throwIfAborted(signal);
    const end = Math.min(left.size, offset + ORIGINAL_TRACK_CHUNK_BYTES);
    const [leftBytes, rightBytes] = await Promise.all([
      left.slice(offset, end).arrayBuffer(),
      right.slice(offset, end).arrayBuffer(),
    ]);
    if (
      leftBytes.byteLength !== end - offset ||
      !equalMergeBytes(new Uint8Array(leftBytes), new Uint8Array(rightBytes))
    ) {
      return;
    }
    digests.push(
      await withMergeDeadline(digestOriginalTrackChunk(rightBytes), {
        ...(signal ? { signal } : {}),
        stage: 'verify-output',
      }),
    );
  }
  return digests;
}

export async function exportOriginalVideoTrack(
  blob: Blob,
  handle: FileSystemFileHandleLike,
  options: StandardSeparateExportOptions,
  evidence: Awaited<ReturnType<typeof extractIsoBmffDynamicRangeEvidence>>,
  onProgress: (ratio: number, seconds: number) => void = () => undefined,
): Promise<CompletedStandardSeparateOutput> {
  const signal = options.signal;
  throwIfAborted(signal);
  if (options.drmSignals && options.drmSignals.length > 0) {
    throw mergeError('DRM_PROTECTED', '检测到加密或 DRM 信号；不会保存受保护的原始轨。', {
      canDownloadSeparately: false,
      drmSignals: options.drmSignals,
    });
  }
  const drmSignals = await detectIsoBmffBlobDrm(blob);
  throwIfAborted(signal);
  if (drmSignals.length > 0) {
    throw mergeError('DRM_PROTECTED', '检测到加密或 DRM 信号；不会保存受保护的原始轨。', {
      canDownloadSeparately: false,
      drmSignals,
    });
  }
  const sampleEntry = evidence.sampleEntryType?.toLowerCase();
  const structuralCodec: VideoCodec | undefined =
    sampleEntry === 'hvc1' ||
    sampleEntry === 'hev1' ||
    sampleEntry === 'dvh1' ||
    sampleEntry === 'dvhe'
      ? 'hevc'
      : sampleEntry === 'avc1' || sampleEntry === 'avc3'
        ? 'avc'
        : undefined;
  let prepared: Awaited<ReturnType<typeof prepareCapturedVideoTrack>> | null = null;
  try {
    prepared = await prepareCapturedVideoTrack(blob, options);
  } catch (error) {
    const normalized = normalizeMergeError(error);
    if (
      normalized.detail.code === 'DRM_PROTECTED' ||
      normalized.detail.code === 'CANCELLED' ||
      normalized.detail.reason === 'PARSER_TIMEOUT' ||
      !structuralCodec
    )
      throw normalized;
    // A raw fallback must not depend on the remux engine understanding dvcC/dvvC.
    // The structured sample entry, DRM scan, exact copy, and boundary signature
    // remain the verification authority for this branch.
  }
  let fileTarget: ReturnType<typeof createDeferredCommitFileTarget> | null = null;
  try {
    throwIfAborted(signal);
    const codec = (prepared?.probe.codec as VideoCodec | undefined) ?? structuralCodec;
    if (!codec) throw mergeError('CODEC_UNKNOWN', '原始视频轨编码无法识别。');
    const sourceHeader = new Uint8Array(await blob.slice(0, 4_096).arrayBuffer());
    throwIfAborted(signal);
    if (!hasMp4Signature(sourceHeader)) {
      throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '原始视频轨不是有效的 ISO-BMFF/MP4 文件。');
    }
    const writable = await openMergeWritable(handle, signal);
    fileTarget = createDeferredCommitFileTarget(writable);
    throwIfAborted(signal);
    const writer = fileTarget.stream.getWriter();
    try {
      for (let offset = 0; offset < blob.size; offset += ORIGINAL_TRACK_CHUNK_BYTES) {
        throwIfAborted(signal);
        const end = Math.min(blob.size, offset + ORIGINAL_TRACK_CHUNK_BYTES);
        const data = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
        throwIfAborted(signal);
        if (data.byteLength !== end - offset) {
          throw mergeError('OUTPUT_WRITE_FAILED', '无法读取完整的原始视频字节以写入文件。', {
            stage: 'saving',
          });
        }
        await writer.write({ type: 'write', position: offset, data });
        throwIfAborted(signal);
        onProgress(blob.size > 0 ? end / blob.size : 1, 0);
      }
      throwIfAborted(signal);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      throw error;
    } finally {
      writer.releaseLock();
    }
    throwIfAborted(signal);
    await fileTarget.commit();
    const file = await handle.getFile();
    const originalVideoChunkSha256 = await fingerprintOriginalVideoCopy(blob, file, signal);
    if (!originalVideoChunkSha256) {
      throw mergeError(
        'OUTPUT_VERIFY_FAILED',
        '写入后的视频内容与原始视频不一致，未生成可保存的文件。',
        { stage: 'verify-output' },
      );
    }
    const outputHeader = new Uint8Array(await file.slice(0, 4_096).arrayBuffer());
    if (!hasMp4Signature(outputHeader)) {
      throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '原始视频轨写入后 MP4 文件头验证失败。');
    }
    const outputEvidence = await extractIsoBmffDynamicRangeEvidence(file, signal);
    if (JSON.stringify(outputEvidence) !== JSON.stringify(evidence)) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '原始视频轨写入后动态范围结构证据发生变化。');
    }
    const verification: StandardSeparateOutputVerification = {
      valid: true,
      sizeBytes: file.size,
      formatName: 'ISO BMFF (byte-for-byte original track)',
      codec,
      durationSeconds: prepared?.probe.durationSeconds ?? null,
    };
    options.onVerifiedOutput?.('video', file);
    return {
      status: 'completed',
      kind: 'video',
      extension: '.mp4',
      mimeType: 'video/mp4',
      sourceCodec: codec,
      outputCodec: codec,
      outputMode: 'original-track',
      verification: {
        ...verification,
        sourceBytesPreserved: true,
        dynamicRange: evidence,
        originalVideoChunkSha256,
      },
    };
  } catch (error) {
    await fileTarget?.abort(error);
    throw normalizeMergeError(error);
  } finally {
    prepared?.input.dispose();
  }
}

function nearestMp3SampleRate(sampleRate: number): number {
  return MP3_SAMPLE_RATES.reduce((nearest, candidate) =>
    Math.abs(candidate - sampleRate) < Math.abs(nearest - sampleRate) ? candidate : nearest,
  );
}

export function exportWindowAudio(
  proof: Awaited<ReturnType<typeof proveCapturedAudioWindow>>,
  handle: FileSystemFileHandleLike,
  signal: AbortSignal,
): Promise<CompletedStandardSeparateOutput> {
  throwIfAborted(signal);
  return withBlobReadScope((scope) =>
    exportAudio(
      scope.own(proof.audio),
      scope.handle(handle),
      { signal },
      () => undefined,
      proof.frames,
    ),
  );
}

async function exportAudio(
  blob: Blob,
  handle: FileSystemFileHandleLike,
  options: StandardSeparateExportOptions,
  onProgress: (ratio: number, seconds: number) => void,
  windowFrames?: number,
): Promise<CompletedStandardSeparateOutput> {
  const prepared = await prepareCapturedAudioTrack(blob, options);
  try {
    const sourceCodec = prepared.probe.codec as AudioCodec;
    const [sourceChannels, sourceSampleRate] = await Promise.all([
      prepared.track.getNumberOfChannels(),
      prepared.track.getSampleRate(),
    ]);
    const numberOfChannels = Math.max(1, Math.min(2, sourceChannels));
    const sampleRate = nearestMp3SampleRate(sourceSampleRate);
    const mismatch = (): never => {
      throw mergeError('TIMELINE_MISMATCH', '音频采样未精确覆盖已验证的缓存窗口，未提交 MP3。');
    };
    let processed = 0;
    if (
      windowFrames !== undefined &&
      (!Number.isSafeInteger(windowFrames) ||
        windowFrames <= 0 ||
        sourceCodec !== 'aac' ||
        sourceSampleRate !== 48_000 ||
        prepared.probe.firstTimestampSeconds !== 0)
    )
      mismatch();
    // Conversion trims the crossing AAC packet before process(). Reject
    // gaps before the encoder can conceal them with automatic silence.
    const observe = (sample: AudioSample) => {
      if (
        windowFrames === undefined ||
        sample.sampleRate !== sampleRate ||
        Math.round(sample.timestamp * sampleRate) !== processed ||
        sample.numberOfFrames <= 0 ||
        processed + sample.numberOfFrames > windowFrames
      )
        mismatch();
      processed += sample.numberOfFrames;
      return sample;
    };
    const encoderOptions = { numberOfChannels, sampleRate, bitrate: MP3_BITRATE };
    if (!(await canEncodeAudio('mp3', encoderOptions))) {
      registerMp3Encoder();
      registeredLame = true;
    }
    if (!(await canEncodeAudio('mp3', encoderOptions))) {
      throw mergeError('TRANSCODE_REQUIRED', '当前浏览器无法启动 MP3 编码器；未生成改后缀音频。');
    }

    let index: ReturnType<typeof windowIndex> | undefined;
    const lameIndex =
      windowFrames !== undefined && registeredLame
        ? new LameWindowIndex(numberOfChannels)
        : undefined;
    const verification = await executeConversion({
      ...(lameIndex ? { lameIndex } : {}),
      kind: 'audio',
      input: prepared.input,
      handle,
      format: new Mp3OutputFormat(
        windowFrames === undefined
          ? {}
          : {
              onXingFrame(data, position) {
                if (index) mismatch();
                index = windowIndex(data, position);
              },
            },
      ),
      expectedCodec: 'mp3',
      ...(windowFrames !== undefined
        ? {
            verifyBeforeCommit: () => {
              if (processed !== windowFrames || !index) return mismatch();
              return lameIndex ? lameIndex.finish(index, processed) : index;
            },
          }
        : {}),
      expectedDurationSeconds:
        windowFrames !== undefined
          ? windowFrames / sampleRate
          : expectedDuration(prepared.probe.durationSeconds, prepared.probe.firstTimestampSeconds),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.metadata?.title ? { metadata: { title: options.metadata.title } } : {}),
      ...(options.onVerifiedOutput ? { onVerifiedOutput: options.onVerifiedOutput } : {}),
      onProgress,
      configure: (output) =>
        Conversion.init({
          input: prepared.input,
          output,
          tracks: 'all',
          ...(windowFrames !== undefined
            ? { trim: { start: 0, end: windowFrames / sampleRate } }
            : {}),
          video: { discard: true },
          audio: (track) =>
            track === prepared.track
              ? sourceCodec === 'mp3'
                ? { codec: 'mp3', forceTranscode: false }
                : {
                    codec: 'mp3',
                    numberOfChannels,
                    sampleRate,
                    bitrate: MP3_BITRATE,
                    forceTranscode: true,
                    ...(windowFrames !== undefined ? { process: observe } : {}),
                  }
              : { discard: true },
          composable: true,
          showWarnings: false,
        }),
      validate: (conversion, output) => {
        const audioTracks = output.tracks.filter((track) => track.isAudioTrack());
        if (!conversion.utilizedTracks.includes(prepared.track) || audioTracks.length !== 1) {
          const reason = conversion.discardedTracks.find(
            (discarded) => discarded.track === prepared.track,
          )?.reason;
          throw mergeError(
            'TRANSCODE_REQUIRED',
            `${sourceCodec.toUpperCase()} 音频无法解码并转换为 MP3${reason ? `（${reason}）` : ''}；未生成改后缀音频。`,
          );
        }
      },
    });
    return {
      status: 'completed',
      kind: 'audio',
      extension: '.mp3',
      mimeType: 'audio/mpeg',
      sourceCodec,
      outputCodec: 'mp3',
      outputMode: 'audio-transcode',
      verification,
    };
  } finally {
    prepared.input.dispose();
  }
}

/**
 * Converts one captured elementary track into its real standard download
 * container. The returned metadata is only produced after the output has been
 * reopened and verified; callers must discard the handle when this throws.
 */
export async function exportStandardSeparateTrack(
  blob: Blob,
  kind: StandardSeparateOutputKind,
  handle: FileSystemFileHandleLike,
  downloadedBytes: number,
  options: StandardSeparateExportOptions = {},
): Promise<CompletedStandardSeparateOutput> {
  options = { ...options };
  return withBlobReadScope(async (scope) => {
    blob = scope.own(blob);
    handle = scope.handle(handle);
    throwIfAborted(options.signal);
    const report = (ratio: number, processedSeconds: number) => {
      options.onProgress?.({
        phase: 'muxing',
        ratio,
        processedSeconds,
        readBytes: downloadedBytes,
        totalBytes: downloadedBytes,
        message:
          kind === 'video'
            ? '正在无损转封装缓存视频轨为 MP4…'
            : options.audioOutput === 'original'
              ? '正在逐字节保存原音轨…'
              : '正在将缓存音频轨转码为 MP3…',
      });
    };
    if (kind === 'audio')
      return options.audioOutput === 'original'
        ? exportOriginalAudioTrack(blob, handle, options, report)
        : exportAudio(blob, handle, options, report);
    const evidence = await extractIsoBmffDynamicRangeEvidence(blob, options.signal);
    const preserveOriginal =
      options.videoDynamicRange?.range === 'HDR' ||
      options.videoDynamicRange?.range === 'Dolby Vision' ||
      evidence.classification === 'HDR' ||
      evidence.classification === 'Dolby Vision';
    return preserveOriginal
      ? exportOriginalVideoTrack(blob, handle, options, evidence, report)
      : exportVideo(blob, handle, options, report);
  });
}

function failedOutcome(
  kind: StandardSeparateOutputKind,
  error: unknown,
): StandardSeparateOutputOutcome {
  return { status: 'failed', kind, failure: normalizeMergeError(error).detail };
}

/**
 * Produces independently verified standard files. Each branch is isolated so
 * an unsupported decoder/codec on one branch does not discard a valid sibling
 * output. Cancellation remains atomic and discards both branches.
 */
export async function exportStandardSeparateOutputs(
  videoBlob: Blob,
  audioBlob: Blob,
  handles: StandardSeparateOutputHandles,
  downloadedBytes: number,
  options: StandardSeparateExportOptions = {},
): Promise<CompletedStandardSeparateExport> {
  options = { ...options };
  const transcodeAudio = options.audioOutput === 'mp3';
  return exportSeparateOutputs(
    videoBlob,
    audioBlob,
    handles,
    downloadedBytes,
    options,
    transcodeAudio,
    transcodeAudio ? exportAudio : exportOriginalAudioTrack,
  );
}

/** Saves a pair with its original audio codec and bytes, without an encoder. */
export async function exportOriginalSeparateOutputs(
  videoBlob: Blob,
  audioBlob: Blob,
  handles: StandardSeparateOutputHandles,
  downloadedBytes: number,
  options: Omit<StandardSeparateExportOptions, 'audioOutput'> = {},
): Promise<CompletedStandardSeparateExport> {
  return exportSeparateOutputs(
    videoBlob,
    audioBlob,
    handles,
    downloadedBytes,
    { ...options },
    false,
    exportOriginalAudioTrack,
  );
}

function exportSeparateOutputs(
  videoBlob: Blob,
  audioBlob: Blob,
  handles: StandardSeparateOutputHandles,
  downloadedBytes: number,
  options: StandardSeparateExportOptions,
  transcodeAudio: boolean,
  writeAudio: typeof exportAudio,
): Promise<CompletedStandardSeparateExport> {
  return withBlobReadScope(async (scope) => {
    videoBlob = scope.own(videoBlob);
    audioBlob = scope.own(audioBlob);
    handles = { video: scope.handle(handles.video), audio: scope.handle(handles.audio) };
    throwIfAborted(options.signal);
    const outcomes: StandardSeparateOutputOutcome[] = [];
    const branchRatios: [number, number] = [0, 0];
    const reportBranch = (index: 0 | 1, label: string) => (ratio: number, seconds: number) => {
      branchRatios[index] = Math.max(branchRatios[index], Math.max(0, Math.min(1, ratio)));
      options.onProgress?.({
        phase: 'muxing',
        ratio: (branchRatios[0] + branchRatios[1]) / 2,
        processedSeconds: seconds,
        readBytes: downloadedBytes,
        totalBytes: downloadedBytes,
        message: label,
      });
    };

    options.onProgress?.({
      phase: 'muxing',
      ratio: 0,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: transcodeAudio
        ? '下载完成，正在生成标准 MP4 与 MP3…'
        : '下载完成，正在生成视频文件并逐字节保留原音轨…',
    });

    try {
      const videoEvidence = await extractIsoBmffDynamicRangeEvidence(videoBlob, options.signal);
      const preserveOriginalVideo =
        options.videoDynamicRange?.range === 'HDR' ||
        options.videoDynamicRange?.range === 'Dolby Vision' ||
        videoEvidence.classification === 'HDR' ||
        videoEvidence.classification === 'Dolby Vision';
      outcomes.push(
        await (preserveOriginalVideo
          ? exportOriginalVideoTrack(
              videoBlob,
              handles.video,
              options,
              videoEvidence,
              reportBranch(0, '正在逐字节保存原始 HDR/Dolby Vision 视频轨…'),
            )
          : exportVideo(
              videoBlob,
              handles.video,
              options,
              reportBranch(0, '正在无损转封装视频轨为 MP4…'),
              !transcodeAudio,
            )),
      );
      branchRatios[0] = 1;
    } catch (error) {
      throwIfAborted(options.signal);
      outcomes.push(failedOutcome('video', error));
      branchRatios[0] = 1;
    }

    try {
      outcomes.push(
        await writeAudio(
          audioBlob,
          handles.audio,
          options,
          reportBranch(
            1,
            transcodeAudio
              ? '正在转码音频轨为 MP3…'
              : '正在逐字节保存原音轨（AAC/M4A 或原生 MP3）…',
          ),
        ),
      );
      branchRatios[1] = 1;
    } catch (error) {
      throwIfAborted(options.signal);
      outcomes.push(failedOutcome('audio', error));
      branchRatios[1] = 1;
    }

    throwIfAborted(options.signal);
    options.onProgress?.({
      phase: 'saving',
      ratio: 1,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: '标准分轨已写入临时存储，正在核验提交结果…',
    });
    options.onProgress?.({
      phase: 'verifying',
      ratio: 1,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: '标准分轨验证完成，正在交给浏览器保存…',
    });

    const tuple = outcomes as [StandardSeparateOutputOutcome, StandardSeparateOutputOutcome];
    const successCount = tuple.filter((outcome) => outcome.status === 'completed').length;
    return {
      status: successCount === 2 ? 'completed' : successCount === 1 ? 'partial' : 'failed',
      outcomes: tuple,
    };
  });
}

function hasMp4Signature(header: Uint8Array): boolean {
  return (
    header.byteLength >= 8 &&
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70
  );
}

// Preserve the existing public import path while hosts use the narrow boundary module.
export { prepareVerifiedStandardSeparateBlob } from './verified-output-blob';

export function summarizeStandardSeparateFailures(
  result: CompletedStandardSeparateExport,
): MergeFailureDetail | null {
  const failures = result.outcomes.filter(
    (outcome): outcome is Extract<StandardSeparateOutputOutcome, { status: 'failed' }> =>
      outcome.status === 'failed',
  );
  if (failures.length === 0) return null;
  return {
    code: failures[0]!.failure.code,
    message: failures
      .map(
        (outcome) =>
          `${outcome.kind === 'video' ? '视频 MP4' : '音频'}：${outcome.failure.message}`,
      )
      .join('；'),
    retryable: failures.some((outcome) => outcome.failure.retryable),
    canDownloadSeparately: true,
  };
}
