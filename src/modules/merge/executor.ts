import { withBlobReadScope } from './blob-read-scope';
import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  ConversionCanceledError,
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MkvOutputFormat,
  Mp4OutputFormat,
  Output,
  StreamTarget,
  WebMOutputFormat,
  type AudioCodec,
  type InputAudioTrack,
  type InputVideoTrack,
  type OutputFormat,
  type VideoCodec,
} from 'mediabunny';
import { planCapturedAudioRuns, planCapturedVideoGops } from './captured-timeline';
import { buildCapturedWindowMp4 } from './captured-window-remux';
import {
  createDeferredCommitFileTarget,
  openMergeWritable,
  type DeferredCommitFileTarget,
} from './deferred-file-target';
import { mergeError, MergeError, normalizeMergeError } from './errors';
import { equalMergeBytes as equalBytes } from './output-blob';
import { checkMergeAborted, MERGE_RUNTIME_LIMITS, withMergeDeadline } from './runtime-control';
import {
  createHevcSampleDescriptionView,
  transplantDolbyVisionSampleEntry,
} from './dolby-vision-passthrough';
import {
  assessDolbyVisionPassthroughSource,
  extractIsoBmffDynamicRangeEvidence,
  verifyIsoBmffDynamicRangePreservation,
  type VideoPacketEquivalenceEvidence,
} from './isobmff-dynamic-range';
import { unavailableNativeFfmpegHelper } from './native-ffmpeg-helper';
import { createPrivateMergeOutput } from './private-output';
import { inspectIsoBmffTimeline, type IsoBmffTimeline } from './iso-bmff-timeline';
import {
  inspectFragmentPresentationTimeline,
  type FragmentPresentationTimeline,
} from './fragment-presentation-timeline';
import { restoreFinalPresentationDuration } from './final-presentation-duration';
import { packetTimelineMismatch, validMediaDuration, validPacketTime, type PacketTimeContext } from './packet-timeline';
import { videoConfigurationDiagnostic } from './configuration-diagnostic';
import {
  prepareCapturedBlobPair,
  prepareMergePair,
  estimatedDurationAfterTimelineOrigin,
  sharedTimelineOriginSeconds,
  type CapturedBlobProbeOptions,
  type MergeProbeOptions,
  type PreparedMergePair,
} from './probe';
import type {
  CompletedRemux,
  FileSystemFileHandleLike,
  MergeContainer,
  MergePlan,
  OutputVerification,
  RemuxProgress,
  ResolvedMergeMediaMetadata,
  SeparateTrackMergeRequest,
} from './types';

export interface RemuxOptions extends MergeProbeOptions {
  /** Temporary outputs remain cancellable after native close; final outputs must finish readback. */
  outputDisposition?: 'temporary' | 'final';
  onProgress?: (progress: RemuxProgress) => void;
  metadata?: ResolvedMergeMediaMetadata;
  /** Optional source ISO 639-2/T tag; absent keeps existing callers unchanged. */
  audioLanguageCode?: string;
}

export interface CapturedBlobRemuxOptions
  extends RemuxOptions, Omit<CapturedBlobProbeOptions, 'signal'> {}

export interface CapturedBlobRemuxResult {
  status: 'completed';
  container: MergeContainer;
  extension: MergePlan['extension'];
  mimeType: MergePlan['mimeType'];
  sizeBytes: number;
  durationSeconds: number | null;
}

const STAGED_SCAN_PROGRESS_SHARE = 0.24;
const OUTPUT_VERIFY_BLOB_CACHE_BYTES = 8 * 1024 * 1024;

function stagedLocalProgress(progress: RemuxProgress, downloadedBytes: number): RemuxProgress {
  if (progress.phase === 'probing') {
    return {
      ...progress,
      phase: 'muxing',
      ratio: 0,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: '正在检查本地媒体轨道…',
    };
  }
  if (progress.phase === 'fetching') {
    return {
      ...progress,
      phase: 'muxing',
      ratio:
        progress.ratio == null ? null : Math.min(1, progress.ratio) * STAGED_SCAN_PROGRESS_SHARE,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: '正在整理本地媒体时间线…',
    };
  }
  if (progress.phase === 'muxing') {
    return {
      ...progress,
      ratio:
        progress.ratio == null
          ? null
          : STAGED_SCAN_PROGRESS_SHARE +
            Math.min(1, progress.ratio) * (1 - STAGED_SCAN_PROGRESS_SHARE),
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
    };
  }
  return {
    ...progress,
    readBytes: downloadedBytes,
    totalBytes: downloadedBytes,
  };
}

class ByteRangeCounter {
  private readonly ranges: Array<{ start: number; end: number }> = [];
  private covered = 0;

  add(start: number, end: number): number {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start)
      return this.covered;
    const ranges = this.ranges;
    const tail = ranges[ranges.length - 1];
    if (!tail || start > tail.end) {
      ranges.push({ start, end });
      this.covered += end - start;
      return this.covered;
    }
    if (start >= tail.start) {
      if (end > tail.end) {
        this.covered += end - tail.end;
        tail.end = end;
      }
      return this.covered;
    }
    // Find the first touching half-open range. Subtract replaced lengths
    // before adding the union so intermediate counts stay exact.
    let lo = 0;
    let hi = ranges.length - 1;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (ranges[mid]!.end < start) lo = mid + 1;
      else hi = mid;
    }
    const first = ranges[lo]!;
    if (start >= first.start && end <= first.end) return this.covered;
    let next = lo;
    while (next < ranges.length && ranges[next]!.start <= end) {
      const range = ranges[next++]!;
      this.covered -= range.end - range.start;
      start = Math.min(start, range.start);
      end = Math.max(end, range.end);
    }
    ranges.splice(lo, next - lo, { start, end });
    this.covered += end - start;
    return this.covered;
  }

  get total(): number {
    return this.covered;
  }
}

function subscribeMergeReads(prepared: PreparedMergePair, reportRead: (bytes: number) => void) {
  const video = new ByteRangeCounter();
  const audio = new ByteRangeCounter();
  const removeVideo = prepared.video.source.on('read', ({ start, end }) => {
    reportRead(video.add(start, end) + audio.total);
  });
  try {
    const removeAudio = prepared.audio.source.on('read', ({ start, end }) => {
      reportRead(video.total + audio.add(start, end));
    });
    return (completed: boolean) => {
      const errors: unknown[] = [];
      for (const remove of [removeVideo, removeAudio]) {
        try { remove(); } catch (error) { errors.push(error); }
      }
      if (completed && errors.length) throw errors[0];
    };
  } catch (error) {
    try { removeVideo(); } catch { /* Preserve the subscription failure. */ }
    throw error;
  }
}

function outputFormat(container: MergeContainer): OutputFormat {
  if (container === 'mp4') return new Mp4OutputFormat({ fastStart: false });
  if (container === 'webm') return new WebMOutputFormat();
  return new MkvOutputFormat();
}

function applyOutputMetadata(output: Output, metadata: ResolvedMergeMediaMetadata | undefined) {
  if (!metadata?.title && !metadata?.cover) return;
  output.setMetadataTags({
    ...(metadata.title ? { title: metadata.title } : {}),
    ...(metadata.cover
      ? {
          images: [
            {
              kind: 'coverFront' as const,
              mimeType: metadata.cover.mimeType,
              data: metadata.cover.data,
            },
          ],
        }
      : {}),
  });
}

function report(options: RemuxOptions, progress: RemuxProgress): void {
  options.onProgress?.(progress);
}

/** A private file is not user publication; its owner can still cancel and remove it. */
function afterCommitOptions(options: RemuxOptions): RemuxOptions {
  if (options.outputDisposition === 'temporary') return options;
  const verificationOptions = { ...options };
  delete verificationOptions.signal;
  return verificationOptions;
}

function assertPacketCopy(output: Output, plan: MergePlan): void {
  const videoTracks = output.tracks.filter((track) => track.isVideoTrack());
  const audioTracks = output.tracks.filter((track) => track.isAudioTrack());
  const videoSource = videoTracks[0]?.source;
  const audioSource = audioTracks[0]?.source;
  if (
    videoTracks.length !== 1 ||
    audioTracks.length !== 1 ||
    !(videoSource instanceof EncodedVideoPacketSource) ||
    !(audioSource instanceof EncodedAudioPacketSource)
  ) {
    throw mergeError(
      'TRANSCODE_REQUIRED',
      `${plan.video.codec.toUpperCase()} 与 ${plan.audio.codec.toUpperCase()} 无法直接合并，目前不支持转码。`,
      { canDownloadSeparately: true },
    );
  }
}

const PACKET_TIMESTAMP_EPSILON_SECONDS = 1e-6;
const CAPTURED_AUDIO_FORWARD_GAP_SECONDS = 0.25;

interface CapturedVideoGop {
  packetCount: number;
  startTimestamp: number;
  minTimestamp: number;
  maxTimestamp: number;
  originalIndex: number;
  fingerprint: PacketFingerprint;
}

interface CapturedAudioRun {
  packetCount: number;
  startTimestamp: number;
  minTimestamp: number;
  maxTimestamp: number;
  originalIndex: number;
  fingerprint: PacketFingerprint;
}

interface PacketFingerprint {
  hashA: number;
  hashB: number;
  byteLength: number;
}

function packetEndTimestamp(packet: EncodedPacket, kind: 'video' | 'audio'): number {
  const endTimestamp = packet.timestamp + packet.duration;
  if (
    !Number.isFinite(packet.timestamp) ||
    !Number.isFinite(packet.duration) ||
    packet.duration < 0 ||
    !Number.isFinite(endTimestamp)
  ) {
    throw mergeError(
      'TIMELINE_MISMATCH',
      `${kind === 'video' ? '视频' : '音频'}缓存包含无效的 packet 时间范围。`,
      { canDownloadSeparately: true },
    );
  }
  return endTimestamp;
}

function createPacketFingerprint(): PacketFingerprint {
  return { hashA: 0x811c9dc5, hashB: 0x9747b28c, byteLength: 0 };
}

function fingerprintByte(fingerprint: PacketFingerprint, byte: number): void {
  fingerprint.hashA = Math.imul(fingerprint.hashA ^ byte, 0x01000193) >>> 0;
  fingerprint.hashB = Math.imul(fingerprint.hashB ^ byte, 0x5bd1e995) >>> 0;
  fingerprint.byteLength += 1;
}

function fingerprintInteger(fingerprint: PacketFingerprint, value: number): void {
  const normalized = Math.max(0, Math.trunc(value));
  fingerprintByte(fingerprint, normalized & 0xff);
  fingerprintByte(fingerprint, Math.floor(normalized / 0x100) & 0xff);
  fingerprintByte(fingerprint, Math.floor(normalized / 0x1_0000) & 0xff);
  fingerprintByte(fingerprint, Math.floor(normalized / 0x1_0000_00) & 0xff);
  fingerprintByte(fingerprint, Math.floor(normalized / 0x1_0000_0000) & 0xff);
  fingerprintByte(fingerprint, Math.floor(normalized / 0x1_0000_0000_00) & 0xff);
}

function fingerprintPayload(fingerprint: PacketFingerprint, bytes: Uint8Array): void {
  const length = bytes.byteLength;
  if (length === 0) {
    // As with typed-array iteration, reject detached input even if its length reads as zero.
    bytes.values();
    return;
  }
  let a = fingerprint.hashA;
  let b = fingerprint.hashB;
  for (let index = 0; index < length; index++) {
    const byte = bytes[index]!;
    a = Math.imul(a ^ byte, 0x01000193);
    b = Math.imul(b ^ byte, 0x5bd1e995);
  }
  fingerprint.hashA = a >>> 0;
  fingerprint.hashB = b >>> 0;
  fingerprint.byteLength += length;
}

function fingerprintPacket(fingerprint: PacketFingerprint, packet: EncodedPacket): void {
  fingerprintByte(fingerprint, packet.type === 'key' ? 1 : 0);
  fingerprintInteger(fingerprint, Math.round((packet.timestamp + 3600) * 1_000_000));
  fingerprintInteger(fingerprint, Math.round(packet.duration * 1_000_000));
  fingerprintInteger(fingerprint, packet.byteLength);
  fingerprintPayload(fingerprint, packet.data);
  const alpha = packet.sideData.alpha;
  if (alpha) {
    fingerprintByte(fingerprint, 0xa1);
    fingerprintPayload(fingerprint, alpha);
  }
}

function packetFingerprintString(fingerprint: PacketFingerprint, packetCount: number): string {
  return [
    packetCount,
    fingerprint.byteLength,
    fingerprint.hashA.toString(16).padStart(8, '0'),
    fingerprint.hashB.toString(16).padStart(8, '0'),
  ].join(':');
}

/**
 * Finds video GOP boundaries without retaining every encoded packet. We retain
 * only compact timing/count/hash metadata. The second pass seeks back by the
 * key timestamp and streams packet bytes in the repaired presentation order.
 */
async function scanCapturedVideoGops(
  sink: EncodedPacketSink,
  throwIfCancelled: () => void,
): Promise<CapturedVideoGop[]> {
  const gops: CapturedVideoGop[] = [];
  let current: CapturedVideoGop | null = null;

  for await (const packet of sink.packets(undefined, undefined, { verifyKeyPackets: true })) {
    throwIfCancelled();
    const endTimestamp = packetEndTimestamp(packet, 'video');
    if (packet.type === 'key') {
      current = {
        packetCount: 0,
        startTimestamp: packet.timestamp,
        minTimestamp: packet.timestamp,
        maxTimestamp: endTimestamp,
        originalIndex: gops.length,
        fingerprint: createPacketFingerprint(),
      };
      gops.push(current);
    }

    if (!current) {
      throw mergeError(
        'TIMELINE_MISMATCH',
        '视频缓存从非关键帧开始；无损复制无法保证可解码开头，请保留分轨下载或从更早的关键帧重新捕获。',
        { canDownloadSeparately: true },
      );
    }
    current.packetCount += 1;
    fingerprintPacket(current.fingerprint, packet);
    current.minTimestamp = Math.min(current.minTimestamp, packet.timestamp);
    current.maxTimestamp = Math.max(current.maxTimestamp, endTimestamp);
  }

  return gops;
}

/**
 * Audio packets normally have monotonic PTS. A decrease marks the boundary
 * between independently appended MSE fragments/runs. Keeping just the first
 * packet and count of each run allows a memory-bounded second pass.
 */
async function scanCapturedAudioRuns(
  sink: EncodedPacketSink,
  throwIfCancelled: () => void,
): Promise<CapturedAudioRun[]> {
  const runs: CapturedAudioRun[] = [];
  let current: CapturedAudioRun | null = null;
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  let previousDuration = 0;

  for await (const packet of sink.packets()) {
    throwIfCancelled();
    const endTimestamp = packetEndTimestamp(packet, 'audio');
    const expectedNextTimestamp = previousTimestamp + previousDuration;
    if (
      !current ||
      packet.timestamp + PACKET_TIMESTAMP_EPSILON_SECONDS < previousTimestamp ||
      packet.timestamp - expectedNextTimestamp > CAPTURED_AUDIO_FORWARD_GAP_SECONDS
    ) {
      current = {
        packetCount: 0,
        startTimestamp: packet.timestamp,
        minTimestamp: packet.timestamp,
        maxTimestamp: endTimestamp,
        originalIndex: runs.length,
        fingerprint: createPacketFingerprint(),
      };
      runs.push(current);
    }

    current.packetCount += 1;
    fingerprintPacket(current.fingerprint, packet);
    current.minTimestamp = Math.min(current.minTimestamp, packet.timestamp);
    current.maxTimestamp = Math.max(current.maxTimestamp, endTimestamp);
    previousTimestamp = packet.timestamp;
    previousDuration = Math.max(0, packet.duration);
  }

  return runs;
}

async function packetSequence(
  sink: EncodedPacketSink,
  firstPacket: EncodedPacket,
  packetCount: number,
  visit: (packet: EncodedPacket) => Promise<void>,
): Promise<void> {
  let packet: EncodedPacket | null = firstPacket;
  for (let index = 0; index < packetCount; index += 1) {
    if (!packet) {
      throw mergeError('SOURCE_UNREADABLE', '缓存轨在时间轴整理期间提前结束。', {
        canDownloadSeparately: true,
      });
    }
    await visit(packet);
    if (index + 1 < packetCount) packet = await sink.getNextPacket(packet);
  }
}

interface StagedPacketComparison {
  source: InputVideoTrack | InputAudioTrack;
  timing: Omit<PacketTimeContext, 'packetIndex'>;
  sourceEdit?: FiniteEditCoverage;
}

interface FiniteEditCoverage {
  start: number;
  end: number;
  tolerance: number;
  firstPacketStart: number;
  lastPacketEnd: number;
}

function finiteEditCoverage(
  timeline: IsoBmffTimeline | null | undefined,
  trackId: number,
): FiniteEditCoverage | undefined {
  const track = timeline?.tracks.find((candidate) => candidate.id === trackId);
  const edit = track?.edit;
  if (!timeline || !track || !edit || edit.openEnded) return;
  const tick = 1 / track.timescale;
  // Packet timestamps already include the demuxer's mediaTime subtraction and
  // rounded leading gap. Compare in that clock, without reapplying the offset.
  const start = Math.round((edit.emptyDuration / timeline.movieTimescale) * track.timescale) * tick;
  return {
    start,
    end: start + edit.mediaDuration / timeline.movieTimescale,
    // The muxer rounds the movie duration, DTS and video composition offsets.
    tolerance: 0.5 / timeline.movieTimescale + (track.kind === 'video' ? 2 : 1) * tick,
    firstPacketStart: Infinity,
    lastPacketEnd: -Infinity,
  };
}

function observeEditPacket(coverage: FiniteEditCoverage, packet: EncodedPacket): void {
  // Decode order is not presentation order, and AAC can have a short tail.
  coverage.firstPacketStart = Math.min(coverage.firstPacketStart, packet.timestamp);
  coverage.lastPacketEnd = Math.max(coverage.lastPacketEnd, packet.timestamp + packet.duration);
}

function checkEditCoverage(
  coverage: FiniteEditCoverage,
  kind: 'video' | 'audio',
  source: boolean,
): void {
  const { start, end, firstPacketStart, lastPacketEnd, tolerance } = coverage;
  const floatingError = 8 * Number.EPSILON * Math.max(1, Math.abs(start), Math.abs(end));
  if (
    Number.isFinite(firstPacketStart) &&
    Number.isFinite(lastPacketEnd) &&
    floatingError <= tolerance &&
    firstPacketStart >= start - tolerance - floatingError &&
    lastPacketEnd <= end + tolerance + floatingError
  ) return;
  throw mergeError(
    source ? 'TIMELINE_MISMATCH' : 'OUTPUT_TIMELINE_MISMATCH',
    source ? '来源编辑区间未覆盖完整媒体包，无法保真合并。' : '合并文件的编辑区间截断了媒体包。',
    {
      stage: kind === 'video' ? 'verify-video' : 'verify-audio',
      reason: source ? 'SOURCE_EDIT_LIST_UNSUPPORTED' : 'PACKET_TIMELINE_MISMATCH',
      canDownloadSeparately: true,
    },
  );
}

interface VerificationReportClock {
  lastReportAt?: number;
}

function shouldReportVerificationProgress(
  packetCount: number,
  clock: VerificationReportClock,
): boolean {
  const now = performance.now();
  const timed =
    Number.isFinite(now) &&
    clock.lastReportAt !== undefined &&
    now - clock.lastReportAt >= MERGE_RUNTIME_LIMITS.heartbeatMs;
  if (packetCount !== 1 && packetCount % 256 !== 0 && !timed) return false;
  if (Number.isFinite(now) && (clock.lastReportAt === undefined || now >= clock.lastReportAt)) {
    clock.lastReportAt = now;
  }
  return true;
}

async function* controlledPackets(
  track: InputVideoTrack | InputAudioTrack,
  options: RemuxOptions,
  dispose: () => void,
  progress: VerificationReportClock & { packets: number },
  kind: 'video' | 'audio',
  outputEdit?: FiniteEditCoverage,
  comparison?: StagedPacketComparison,
) {
  const metadataPackets = (input: InputVideoTrack | InputAudioTrack) =>
    new EncodedPacketSink(input).packets(undefined, undefined, { metadataOnly: true });
  const packets = metadataPackets(track);
  const source = comparison && metadataPackets(comparison.source);
  const read = <T>(operation: Promise<T>) =>
    withMergeDeadline(operation, {
      ...(options.signal ? { signal: options.signal } : {}),
      stage: 'verify-output',
      onStop: dispose,
    });
  let count = 0;
  try {
    while (true) {
      checkMergeAborted(options.signal);
      const [packet, original] = source
        ? await read(Promise.all([packets.next(), source.next()]))
        : [await read(packets.next()), undefined];
      if (comparison && original) {
        const timeline =
          !original.done && !packet.done
            ? packetTimelineMismatch(original.value, packet.value, {
                ...comparison.timing,
                packetIndex: count,
              })
            : undefined;
        if (packet.done !== original.done || timeline) {
          throw mergeError('OUTPUT_TIMELINE_MISMATCH', '合并会改变原始轨道时间轴，可以分别保存原轨。', {
            stage: comparison.timing.track === 'video' ? 'verify-video' : 'verify-audio',
            reason: 'PACKET_TIMELINE_MISMATCH',
            canDownloadSeparately: true,
            ...(timeline ? { timeline } : {}),
          });
        }
      }
      if (packet.done) {
        if (comparison?.sourceEdit) checkEditCoverage(comparison.sourceEdit, kind, true);
        if (outputEdit) checkEditCoverage(outputEdit, kind, false);
        return;
      }
      if (comparison?.sourceEdit && original && !original.done)
        observeEditPacket(comparison.sourceEdit, original.value);
      if (outputEdit) observeEditPacket(outputEdit, packet.value);
      count += 1;
      // Both tracks feed the same verification stage. Keep their local index
      // for timeline comparison and report actual work across both readers.
      const checkedPackets = ++progress.packets;
      if (shouldReportVerificationProgress(checkedPackets, progress)) {
        report(options, {
          phase: 'verifying',
          stage: 'verify-output',
          ratio: null,
          packetCount: checkedPackets,
          message: '正在检查视频和音频的播放时间信息。',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      yield packet.value;
    }
  } finally {
    await packets.return();
    await source?.return();
  }
}

function createOutputPacketTimelineCheck(kind: 'video' | 'audio') {
  let packetCount = 0;
  let currentGopMax = Number.NEGATIVE_INFINITY;
  let previousGopMax: number | null = null;
  let previousTimestamp = Number.NEGATIVE_INFINITY;
  return {
    observe(packet: EncodedPacket) {
      if (!validPacketTime(packet)) {
        throw mergeError('OUTPUT_TIMELINE_MISMATCH', '输出包时间戳或时长无效。', {
          canDownloadSeparately: true,
        });
      }
      if (kind === 'audio') {
        if (
          packet.timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS ||
          packet.timestamp + PACKET_TIMESTAMP_EPSILON_SECONDS < previousTimestamp
        ) {
          throw mergeError('OUTPUT_TIMELINE_MISMATCH', '输出音频轨时间戳倒退或为负数。', {
            canDownloadSeparately: true,
          });
        }
        previousTimestamp = packet.timestamp;
      } else {
        if (packet.timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS) {
          throw mergeError('OUTPUT_TIMELINE_MISMATCH', '输出视频轨包含负时间戳。', {
            canDownloadSeparately: true,
          });
        }
        if (packet.type === 'key') {
          if (Number.isFinite(currentGopMax)) previousGopMax = currentGopMax;
          currentGopMax = packet.timestamp;
        } else if (packetCount === 0) {
          throw mergeError('OUTPUT_TIMELINE_MISMATCH', '输出视频轨没有从关键帧开始。', {
            canDownloadSeparately: true,
          });
        }
        if (
          previousGopMax !== null &&
          packet.timestamp + PACKET_TIMESTAMP_EPSILON_SECONDS < previousGopMax
        ) {
          throw mergeError(
            'OUTPUT_TIMELINE_MISMATCH',
            '输出视频 GOP 时间戳倒退（' + packet.timestamp.toFixed(6) + ' < ' + previousGopMax.toFixed(6) + '）。',
            { canDownloadSeparately: true },
          );
        }
        currentGopMax = Math.max(currentGopMax, packet.timestamp);
      }
      packetCount += 1;
    },
    finish() {
      if (packetCount === 0) {
        const track = kind === 'video' ? '视频' : '音频';
        throw mergeError('OUTPUT_TRACK_MISMATCH', '输出' + track + '轨没有媒体 packet。', {
          canDownloadSeparately: true,
        });
      }
    },
  };
}

async function verifyOutputPacketTimeline(
  packets: AsyncIterable<EncodedPacket>,
  kind: 'video' | 'audio',
): Promise<void> {
  const check = createOutputPacketTimelineCheck(kind);
  for await (const packet of packets) check.observe(packet);
  check.finish();
}

interface OutputTimelineObservation {
  readonly blob: Blob;
  readonly timeline: IsoBmffTimeline | null;
}

interface SourceFragmentObservation {
  readonly blob: Blob;
  readonly timeline: FragmentPresentationTimeline | null;
}

interface OutputVerificationReader {
  readonly blob: Blob;
  readonly input: Input;
}

function openVerificationInput(blob: Blob): Input {
  return new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(blob, { maxCacheSize: OUTPUT_VERIFY_BLOB_CACHE_BYTES }),
  });
}

async function verifyOutputBlob(
  file: Blob,
  plan: MergePlan,
  expectedMetadata?: ResolvedMergeMediaMetadata,
  options: RemuxOptions = {},
  stagedSource?: PreparedMergePair,
  outputReader?: OutputVerificationReader,
  checkOutputPackets?: (timing: OutputTimelineObservation) => Promise<void>,
): Promise<OutputVerification> {
  if (file.size <= 0) {
    throw mergeError('OUTPUT_PARSE_FAILED', '生成的文件为空，处理未完成。', {
      canDownloadSeparately: true,
    });
  }

  const borrowed = outputReader?.blob === file ? outputReader.input : undefined;
  const input = borrowed ?? openVerificationInput(file);
  const dispose = () => input.dispose();
  options.signal?.addEventListener('abort', dispose, { once: true });
  const step = <T>(operation: Promise<T>) =>
    withMergeDeadline(operation, {
      ...(options.signal ? { signal: options.signal } : {}),
      stage: 'verify-output',
      onStop: dispose,
    });
  try {
    checkMergeAborted(options.signal);
    if (!(await step(input.canRead()))) {
      throw mergeError('OUTPUT_PARSE_FAILED', '无法重新读取生成的文件，处理未完成。', {
        canDownloadSeparately: true,
      });
    }

    const [format, videoTrack, audioTrack, metadataTags] = await step(
      Promise.all([
        input.getFormat(),
        input.getPrimaryVideoTrack(),
        input.getPrimaryAudioTrack(),
        input.getMetadataTags(),
      ]),
    );
    if (!videoTrack || !audioTrack) {
      throw mergeError('OUTPUT_TRACK_MISMATCH', '生成的文件缺少视频或音频。', {
        canDownloadSeparately: true,
      });
    }

    const [videoCodec, audioCodec, durationSeconds] = await step(
      Promise.all([
        videoTrack.getCodec(),
        audioTrack.getCodec(),
        input.getDurationFromMetadata([videoTrack, audioTrack]),
      ]),
    );
    if (!videoCodec || !audioCodec) {
      throw mergeError('OUTPUT_TRACK_MISMATCH', '输出轨道编码无法识别。', {
        canDownloadSeparately: true,
      });
    }
    if (videoCodec !== plan.video.codec || audioCodec !== plan.audio.codec) {
      throw mergeError(
        'OUTPUT_TRACK_MISMATCH',
        `输出编码与计划不一致（${videoCodec}/${audioCodec}），任务不会标记为成功。`,
        { canDownloadSeparately: true },
      );
    }

    // Read original packet metadata for both tracks alongside the output pass.
    // Flat MP4 can fill a fragment gap, and the flat companion track must also
    // retain its original timeline when this staged pair requires strict proof.
    const timing = plan.container === 'mp4'
      ? await step(inspectIsoBmffTimeline(file, options.signal))
      : null;
    const compare = async (
      kind: 'video' | 'audio',
      output: InputVideoTrack | InputAudioTrack,
    ): Promise<StagedPacketComparison | undefined> => {
      if (!stagedSource) return;
      const source = stagedSource[kind].track;
      const [sourceTimescale, outputTimescale] = await step(
        Promise.all([source.getTimeResolution(), output.getTimeResolution()]),
      );
      const descriptor = timing?.tracks.find((track) => track.id === output.id);
      if (!timing || !descriptor || descriptor.kind !== kind || descriptor.timescale !== outputTimescale) {
        throw mergeError('OUTPUT_TIMELINE_MISMATCH', '无法核对合并文件的分片时间轴。', {
          reason: 'PACKET_TIMELINE_MISMATCH',
          stage: kind === 'video' ? 'verify-video' : 'verify-audio',
          canDownloadSeparately: true,
        });
      }
      const sourceEdit = finiteEditCoverage(stagedSource.finiteEditSources?.[kind], source.id);
      return {
        source,
        ...(sourceEdit && { sourceEdit }),
        timing: {
          track: kind,
          originSeconds: sharedTimelineOriginSeconds(plan.video, plan.audio),
          sourceTimescale,
          outputTimescale,
          outputMovieTimescale: timing.movieTimescale,
          outputUsesEditList: descriptor.edit != null,
        },
      };
    };
    const [videoComparison, audioComparison] = stagedSource
      ? await Promise.all([compare('video', videoTrack), compare('audio', audioTrack)])
      : [];
    if (checkOutputPackets) {
      await checkOutputPackets({ blob: file, timeline: timing });
    } else {
      const verificationProgress: VerificationReportClock & { packets: number } = { packets: 0 };
      await Promise.all([
        verifyOutputPacketTimeline(controlledPackets(videoTrack, options, dispose, verificationProgress,
          'video', finiteEditCoverage(timing, videoTrack.id), videoComparison), 'video'),
        verifyOutputPacketTimeline(controlledPackets(audioTrack, options, dispose, verificationProgress,
          'audio', finiteEditCoverage(timing, audioTrack.id), audioComparison), 'audio'),
      ]);
    }
    const [videoFirstTimestamp, audioFirstTimestamp] = await step(Promise.all([
      videoTrack.getFirstTimestamp(),
      audioTrack.getFirstTimestamp(),
    ]));
    checkMergeAborted(options.signal);
    const expectedOffset = plan.audio.firstTimestampSeconds - plan.video.firstTimestampSeconds;
    const actualOffset = audioFirstTimestamp - videoFirstTimestamp;
    if (!Number.isFinite(expectedOffset) || !Number.isFinite(actualOffset) ||
        Math.abs(actualOffset - expectedOffset) > 0.05) {
      throw mergeError(
        'OUTPUT_AV_OFFSET_MISMATCH',
        `输出音画起点偏移异常（期望 ${expectedOffset.toFixed(3)} 秒，实际 ${actualOffset.toFixed(3)} 秒）。`,
        { canDownloadSeparately: true },
      );
    }

    if (!validMediaDuration(durationSeconds) || !validMediaDuration(plan.estimatedDurationSeconds)) {
      throw mergeError('OUTPUT_TIMELINE_MISMATCH', '输出或预估时长无效。', {
        canDownloadSeparately: true,
      });
    }
    if (durationSeconds !== null && plan.estimatedDurationSeconds !== null) {
      const difference = Math.abs(durationSeconds - plan.estimatedDurationSeconds);
      const tolerance = Math.max(2, Math.min(10, plan.estimatedDurationSeconds * 0.01));
      if (difference > tolerance) {
        throw mergeError(
          'OUTPUT_DURATION_MISMATCH',
          `输出时长与计划相差 ${difference.toFixed(2)} 秒，任务不会标记为成功。`,
          { canDownloadSeparately: true },
        );
      }
    }

    if (expectedMetadata?.title && metadataTags.title !== expectedMetadata.title) {
      throw mergeError('OUTPUT_METADATA_MISMATCH', '输出文件的视频标题元数据验证失败。', {
        canDownloadSeparately: true,
      });
    }
    const embeddedCover = expectedMetadata?.cover
      ? metadataTags.images?.some(
          (image) =>
            image.kind === 'coverFront' &&
            image.mimeType === expectedMetadata.cover?.mimeType &&
            equalBytes(image.data, expectedMetadata.cover.data),
        ) === true
      : false;
    if (expectedMetadata?.cover && !embeddedCover) {
      throw mergeError(
        'OUTPUT_METADATA_MISMATCH',
        'MP4 文件的封面信息未通过检查，暂不能确认保存成功。',
        {
          canDownloadSeparately: true,
        },
      );
    }

    return {
      valid: true,
      sizeBytes: file.size,
      formatName: format.name,
      videoCodec: videoCodec as VideoCodec,
      audioCodec: audioCodec as AudioCodec,
      durationSeconds,
      ...(expectedMetadata
        ? {
            metadata: {
              ...(expectedMetadata.title ? { title: expectedMetadata.title } : {}),
              coverEmbedded: embeddedCover,
            },
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof MergeError) throw error;
    if (error && typeof error === 'object' && 'name' in error && error.name === 'AbortError') {
      throw normalizeMergeError(error);
    }
    throw mergeError('OUTPUT_PARSE_FAILED', '无法解析生成的文件，处理未完成。', {
      cause: error,
      canDownloadSeparately: true,
    });
  } finally {
    options.signal?.removeEventListener('abort', dispose);
    if (!borrowed) input.dispose();
  }
}

function readVerificationFile(handle: FileSystemFileHandleLike, options: RemuxOptions): Promise<File> {
  const { signal } = afterCommitOptions(options);
  checkMergeAborted(signal);
  // The enclosing BlobReadScope still owns the native snapshot acquisition
  // until it settles, even if verification times out first.
  return withMergeDeadline(handle.getFile(), {
    ...(signal ? { signal } : {}),
    stage: 'verify-output',
  });
}

async function verifyOutput(
  handle: FileSystemFileHandleLike,
  plan: MergePlan,
  expectedMetadata?: ResolvedMergeMediaMetadata,
  options: RemuxOptions = {},
  stagedSource?: PreparedMergePair,
): Promise<OutputVerification> {
  return verifyOutputBlob(await readVerificationFile(handle, options), plan, expectedMetadata, options, stagedSource);
}

/**
 * Proves that packet-copy kept the complete encoded stream and its timing. The
 * source timestamp is normalized by the same shared A/V origin used by the
 * muxer; a constant rebasing is therefore allowed, per-packet drift is not.
 */
export async function comparePacketContent(
  sourceBlob: Blob,
  outputBlob: Blob,
  kind: 'video' | 'audio',
  timelineOriginSeconds: number,
  options: RemuxOptions = {},
): Promise<VideoPacketEquivalenceEvidence> {
  return comparePacketContentForSnapshot(sourceBlob, outputBlob, kind, timelineOriginSeconds, options);
}

async function comparePacketContentForSnapshot(
  sourceBlob: Blob,
  outputBlob: Blob,
  kind: 'video' | 'audio',
  timelineOriginSeconds: number,
  options: RemuxOptions,
  outputObservation?: OutputTimelineObservation & { readonly input: Input },
  sourceFragments?: SourceFragmentObservation,
): Promise<VideoPacketEquivalenceEvidence> {
  const sourceInput = openVerificationInput(sourceBlob);
  const borrowed = outputObservation?.blob === outputBlob ? outputObservation : undefined;
  const outputInput = borrowed?.input ?? openVerificationInput(outputBlob);
  const outputTimelineCheck = borrowed ? createOutputPacketTimelineCheck(kind) : undefined;
  let sourcePacketCount = 0;
  let outputPacketCount = 0;
  let sourceBytes = 0;
  let outputBytes = 0;
  const verificationClock: VerificationReportClock = {};
  const stage = kind === 'video' ? 'verify-video' : 'verify-audio';
  const dispose = () => {
    sourceInput.dispose();
    if (!borrowed) outputInput.dispose();
  };
  options.signal?.addEventListener('abort', dispose, { once: true });
  const step = <T>(operation: Promise<T>) =>
    withMergeDeadline(operation, {
      ...(options.signal ? { signal: options.signal } : {}),
      stage,
      onStop: dispose,
    });
  try {
    checkMergeAborted(options.signal);
    const [sourceTrack, outputTrack] = await step(
      Promise.all(
        kind === 'video'
          ? [sourceInput.getPrimaryVideoTrack(), outputInput.getPrimaryVideoTrack()]
          : [sourceInput.getPrimaryAudioTrack(), outputInput.getPrimaryAudioTrack()],
      ),
    );
    if (!sourceTrack || !outputTrack) {
      return {
        equivalent: false,
        mismatch: 'track',
        sourcePacketCount,
        outputPacketCount,
        sourceBytes,
        outputBytes,
      };
    }
    const [sourceTimescale, outputTimescale, sourceTimeline, outputTimeline] = await step(
      Promise.all([
        sourceTrack.getTimeResolution(),
        outputTrack.getTimeResolution(),
        inspectIsoBmffTimeline(sourceBlob, options.signal, kind),
        borrowed
          ? borrowed.timeline
          : inspectIsoBmffTimeline(outputBlob, options.signal, kind),
      ]),
    );
    const outputTrackTimeline = outputTimeline?.tracks.find((track) => track.id === outputTrack.id);
    const sourceTrackTimeline = sourceTimeline?.tracks.find((track) => track.id === sourceTrack.id);
    const sourceCoverage = finiteEditCoverage(sourceTimeline, sourceTrack.id);
    const outputCoverage = finiteEditCoverage(outputTimeline, outputTrack.id);
    const sourceEdit = sourceTrackTimeline?.edit;
    let fragmentTimeline: FragmentPresentationTimeline | null = null;
    if (kind === 'video') {
      // Fragment offsets and packet sequence numbers belong to the inspected
      // Blob. A derived Dolby Vision view must establish its own observation.
      fragmentTimeline = sourceFragments?.blob === sourceBlob
        ? sourceFragments.timeline
        : await inspectFragmentPresentationTimeline(sourceBlob, options.signal);
    }
    if (
      fragmentTimeline &&
      (fragmentTimeline.trackId !== sourceTrack.id ||
        fragmentTimeline.timescale !== sourceTimescale)
    ) {
      throw mergeError('TIMELINE_MISMATCH', '来源分片时间轴与实际视频轨不一致。', {
        stage,
        reason: 'PACKET_TIMELINE_MISMATCH',
      });
    }
    const fullSourceEditOffset =
      sourceEdit && sourceTimeline
        ? (Math.round(
            (sourceEdit.emptyDuration / sourceTimeline.movieTimescale) * sourceTimescale,
          ) -
            sourceEdit.mediaTime) /
          sourceTimescale
        : 0;
    // The source here is deliberately NOT the duration-patched engine view.
    // The pinned demuxer ignores its open-ended edit, so derive the intended
    // movie PTS independently from the original edit's integer-clock mapping.
    const sourceEditOffset = sourceEdit?.openEnded ? fullSourceEditOffset : 0;
    const sourcePackets = new EncodedPacketSink(sourceTrack).packets()[Symbol.asyncIterator]();
    const outputPackets = new EncodedPacketSink(outputTrack).packets()[Symbol.asyncIterator]();
    while (true) {
      checkMergeAborted(options.signal);
      const [source, output] = await step(
        Promise.all([sourcePackets.next(), outputPackets.next()]),
      );
      if (source.done || output.done) {
        const complete =
          source.done === output.done &&
          (!fragmentTimeline || sourcePacketCount === fragmentTimeline.samples.length);
        if (complete) {
          if (sourceCoverage) checkEditCoverage(sourceCoverage, kind, true);
          if (outputCoverage) checkEditCoverage(outputCoverage, kind, false);
          outputTimelineCheck?.finish();
        }
        return {
          equivalent: complete,
          ...(!complete ? { mismatch: 'count' as const } : {}),
          sourcePacketCount,
          outputPacketCount,
          sourceBytes,
          outputBytes,
        };
      }
      outputTimelineCheck?.observe(output.value);
      sourcePacketCount += 1;
      outputPacketCount += 1;
      if (sourceCoverage) observeEditPacket(sourceCoverage, source.value);
      if (outputCoverage) observeEditPacket(outputCoverage, output.value);
      sourceBytes += source.value.byteLength;
      outputBytes += output.value.byteLength;
      const sourceAlpha = source.value.sideData.alpha;
      const outputAlpha = output.value.sideData.alpha;
      const payloadMismatch =
        source.value.type !== output.value.type ||
        source.value.byteLength !== output.value.byteLength ||
        !equalBytes(source.value.data, output.value.data) ||
        Boolean(sourceAlpha) !== Boolean(outputAlpha) ||
        !!(sourceAlpha && outputAlpha && !equalBytes(sourceAlpha, outputAlpha));
      let sourcePresentationDuration = source.value.duration;
      if (fragmentTimeline) {
        const index = sourcePacketCount - 1;
        const nativeSample = fragmentTimeline.samples[index];
        const expectedReadTimestamp = nativeSample
          ? nativeSample.timestampTicks / sourceTimescale +
            (sourceEdit?.openEnded ? 0 : fullSourceEditOffset)
          : NaN;
        const roundoff = 32 * Number.EPSILON * Math.max(1, Math.abs(expectedReadTimestamp));
        if (
          !nativeSample ||
          nativeSample.size !== source.value.byteLength ||
          nativeSample.sequenceNumber !== source.value.sequenceNumber ||
          !Number.isFinite(expectedReadTimestamp) ||
          Math.abs(source.value.timestamp - expectedReadTimestamp) > roundoff
        ) {
          throw mergeError('TIMELINE_MISMATCH', '原始分片样本与读取到的视频包无法一一对应。', {
            stage,
            reason: 'PACKET_TIMELINE_MISMATCH',
          });
        }
        // Only a proven fragment's last presentation sample has different
        // duration semantics in the pinned demuxer. All PTS/payload checks and
        // the final presentation sample's native duration remain strict.
        const crossFragmentDuration = fragmentTimeline.tailOverrides.get(index);
        if (crossFragmentDuration !== undefined) {
          sourcePresentationDuration = crossFragmentDuration / sourceTimescale;
        }
      }
      const timelineMismatch = packetTimelineMismatch(
        {
          timestamp: source.value.timestamp + sourceEditOffset,
          duration: sourcePresentationDuration,
        },
        output.value,
        {
          track: kind,
          packetIndex: sourcePacketCount - 1,
          originSeconds: timelineOriginSeconds,
          sourceTimescale,
          outputTimescale,
          ...(outputTimeline ? { outputMovieTimescale: outputTimeline.movieTimescale } : {}),
          outputUsesEditList: outputTrackTimeline?.edit != null,
        },
      );
      if (payloadMismatch || timelineMismatch) {
        return {
          equivalent: false,
          mismatch: payloadMismatch ? 'payload' : 'timeline',
          ...(!payloadMismatch && timelineMismatch ? { timeline: timelineMismatch } : {}),
          sourcePacketCount,
          outputPacketCount,
          sourceBytes,
          outputBytes,
        };
      }
      if (shouldReportVerificationProgress(sourcePacketCount, verificationClock)) {
        report(options, {
          phase: 'verifying',
          stage,
          ratio: null,
          packetCount: sourcePacketCount,
          message: kind === 'video' ? '正在逐包核对视频及时间轴…' : '正在逐包核对音频及时间轴…',
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', dispose);
    dispose();
  }
}

async function verifyStagedDynamicRangeOutput(
  sourceVideo: Blob,
  sourceAudio: Blob,
  output: Blob,
  completed: Pick<CompletedRemux, 'plan' | 'status'>,
  sourceFragments: SourceFragmentObservation | undefined,
  expectedMetadata?: ResolvedMergeMediaMetadata,
  options: RemuxOptions = {},
): Promise<CompletedRemux> {
  const requirement = completed.plan.dynamicRangeVerification;
  if (!requirement) {
    throw mergeError('DYNAMIC_RANGE_UNVERIFIED', '缺少动态范围复验计划。');
  }

  const [sourceEvidence, outputEvidence] = await Promise.all([
    extractIsoBmffDynamicRangeEvidence(sourceVideo, options.signal),
    extractIsoBmffDynamicRangeEvidence(output, options.signal),
  ]);
  const configuration = {
    source: videoConfigurationDiagnostic(sourceEvidence),
    output: videoConfigurationDiagnostic(outputEvidence),
  };
  let packetSource = sourceVideo;
  let packetOutput = output;
  if (requirement.range === 'Dolby Vision') {
    const compatibilityView = async (
      blob: Blob,
      evidence: typeof sourceEvidence,
    ): Promise<Blob> => {
      const support = assessDolbyVisionPassthroughSource(evidence);
      checkMergeAborted(options.signal);
      if (!support.supported) throw new Error(support.reason);
      return createHevcSampleDescriptionView(blob, options.signal);
    };
    try {
      // The evidence above comes from these exact snapshots. Reuse it for the
      // eligibility gate while still validating the sample-entry view itself.
      [packetSource, packetOutput] = await Promise.all([
        compatibilityView(sourceVideo, sourceEvidence),
        compatibilityView(output, outputEvidence),
      ]);
    } catch (error) {
      checkMergeAborted(options.signal);
      throw mergeError(
        'DYNAMIC_RANGE_UNVERIFIED',
        'Dolby Vision 输出配置无法通过保真读取校验，未发布文件。',
        {
          reason: 'DV_METADATA_MISMATCH',
          stage: 'verify-output',
          configuration,
          canDownloadSeparately: true,
          cause: error,
        },
      );
    }
  }
  const verifyBase = async (
    reader?: OutputVerificationReader,
    checkPackets?: (timing: OutputTimelineObservation) => Promise<void>,
  ) => {
    try {
      return await verifyOutputBlob(
        reader?.blob ?? packetOutput,
        completed.plan,
        expectedMetadata,
        options,
        undefined,
        reader,
        checkPackets,
      );
    } catch (error) {
      const normalized = normalizeMergeError(error);
      throw mergeError(normalized.detail.code, normalized.detail.message, {
        ...normalized.detail,
        configuration,
        cause: error,
      });
    }
  };
  let comparison: [VideoPacketEquivalenceEvidence, VideoPacketEquivalenceEvidence] | undefined;
  let comparisonFailure: { error: unknown } | undefined;
  let baseVerification: OutputVerification;
  try {
    baseVerification = await withBlobReadScope(async (scope) => {
      const outputBlob = scope.own(packetOutput);
      const outputReader = { blob: outputBlob, input: openVerificationInput(outputBlob) };
      const checkPackets = async (timing: OutputTimelineObservation) => {
        const videoBlob = scope.own(packetSource);
        const audioBlob = scope.own(sourceAudio);
        const fragments = sourceFragments?.blob === packetSource
          ? { blob: videoBlob, timeline: sourceFragments.timeline }
          : undefined;
        const origin = sharedTimelineOriginSeconds(completed.plan.video, completed.plan.audio);
        const sibling = new AbortController();
        const comparisonOptions = {
          ...options,
          signal: options.signal ? AbortSignal.any([options.signal, sibling.signal]) : sibling.signal,
        };
        const observation = { ...timing, input: outputReader.input };
        const pending = [
          comparePacketContentForSnapshot(
            videoBlob, outputBlob, 'video', origin, comparisonOptions, observation, fragments,
          ),
          comparePacketContentForSnapshot(
            audioBlob, outputBlob, 'audio', origin, comparisonOptions, observation,
          ),
        ] as const;
        try {
          comparison = await Promise.all(pending);
        } catch (error) {
          comparisonFailure = { error };
          sibling.abort(error);
          await Promise.allSettled(pending);
          throw error;
        }
      };
      try {
        return await verifyBase(outputReader, checkPackets);
      } finally {
        outputReader.input.dispose();
      }
    });
  } catch (error) {
    if (!comparisonFailure) throw error;
    // Retain the ordinary output checks and their diagnostic precedence when
    // a combined comparison fails. The old reader and its native I/O have drained.
    if (!options.signal?.aborted) await verifyBase();
    throw comparisonFailure.error;
  }
  if (!comparison) throw new Error('Missing dynamic-range packet verification');
  const [packets, audioPackets] = comparison;
  if (!packets.equivalent || !audioPackets.equivalent) baseVerification = await verifyBase();
  if (
    !audioPackets.equivalent ||
    audioPackets.sourcePacketCount !== audioPackets.outputPacketCount
  ) {
    throw mergeError(
      'DYNAMIC_RANGE_UNVERIFIED',
      `${requirement.range} 合并输出的 AAC packet 或时间轴与来源不完全等价；未发布文件，可分别保存原始轨道。`,
      {
        reason:
          audioPackets.mismatch === 'timeline'
            ? 'PACKET_TIMELINE_MISMATCH'
            : 'AUDIO_PACKET_MISMATCH',
        stage: 'verify-audio',
        ...(audioPackets.timeline ? { timeline: audioPackets.timeline } : {}),
        configuration,
        canDownloadSeparately: true,
        dynamicRangeCapability: {
          range: requirement.range,
          browserVerifiedMerge: false,
          originalVideoTrackFallback: true,
          nativeHelper: unavailableNativeFfmpegHelper(),
        },
      },
    );
  }
  const proof = verifyIsoBmffDynamicRangePreservation(
    requirement.range,
    sourceEvidence,
    outputEvidence,
    packets,
  );
  if (!proof.preserved) {
    throw mergeError(
      'DYNAMIC_RANGE_UNVERIFIED',
      `${requirement.range} 合并输出未通过动态范围保真验证：${proof.reason} 已验证的原始视频轨仍可分别保存。`,
      {
        reason: packets.equivalent
          ? requirement.range === 'HDR'
            ? 'HDR_METADATA_MISMATCH'
            : 'DV_METADATA_MISMATCH'
          : packets.mismatch === 'timeline'
            ? 'PACKET_TIMELINE_MISMATCH'
            : 'VIDEO_PACKET_MISMATCH',
        stage: packets.equivalent ? 'verify-output' : 'verify-video',
        ...(packets.timeline ? { timeline: packets.timeline } : {}),
        configuration,
        canDownloadSeparately: true,
        dynamicRangeCapability: {
          range: requirement.range,
          browserVerifiedMerge: false,
          originalVideoTrackFallback: true,
          nativeHelper: unavailableNativeFfmpegHelper(),
        },
      },
    );
  }
  return {
    ...completed,
    verification: {
      ...baseVerification,
      dynamicRange: {
        range: requirement.range,
        source: sourceEvidence,
        output: outputEvidence,
        packets,
        audioPackets,
      },
    },
  };
}

/** Internal publication step; not a replacement for the caller's media verification. */
export async function publishVerifiedBlob(
  blob: Blob,
  handle: FileSystemFileHandleLike,
  options: RemuxOptions,
  phase: 'saving' | 'verifying' = 'saving',
): Promise<void> {
  // Callers own a mutable options object; asynchronous file operations must
  // retain the signal and callback that admitted this publication.
  const { signal, onProgress } = options;
  let target: DeferredCommitFileTarget | null = null;
  let writer: WritableStreamDefaultWriter<import('mediabunny').StreamTargetChunk> | null = null;
  let commitStarted = false;
  const checkCancelled = () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  };
  const copyStep = <T>(operation: Promise<T>) =>
    withMergeDeadline(operation, { ...(signal ? { signal } : {}), stage: 'saving' });
  const reportWrite = (ratio: number | null) => {
    onProgress?.({
      phase,
      stage: 'saving',
      ratio,
      message: ratio === null ? '正在保存文件' : '保真复验通过，正在保存文件…',
    });
  };
  try {
    checkCancelled();
    if (phase === 'verifying') {
      // Staged output stays inside verification until the new file is read back.
      reportWrite(null);
      checkCancelled();
    }
    // copyStep owns the write deadline. On failure the real file must receive
    // its abort even if the stream is still waiting for that write.
    target = createDeferredCommitFileTarget(await openMergeWritable(handle, signal), signal, {
      enforceWriteDeadline: false,
    });
    checkCancelled();
    writer = target.stream.getWriter();
    const chunkSize = 4 * 1024 * 1024;
    const size = blob.size;
    for (let position = 0; position < size; position += chunkSize) {
      checkCancelled();
      const end = Math.min(size, position + chunkSize);
      const data = new Uint8Array(
        await copyStep(blob.slice(position, end).arrayBuffer()),
      );
      checkCancelled();
      if (data.byteLength !== end - position) throw new Error('Unexpected verified copy chunk length');
      await copyStep(writer.write({ type: 'write', data, position }));
      checkCancelled();
      reportWrite(end / size);
    }
    checkCancelled();
    await writer.close();
    checkCancelled();
    // No asynchronous gap between the last cancellation check and commit
    // admission. Once native close begins, await its actual result: aborting
    // cannot roll it back or truthfully relabel a commit failure as cancelled.
    commitStarted = true;
    await target.commit();
  } catch (error) {
    const timedOut = !commitStarted && error instanceof MergeError && error.detail.reason === 'PARSER_TIMEOUT';
    const cancelled = !commitStarted && !timedOut &&
      (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError'));
    // Waiting on the stream first would prevent the native abort request
    // from reaching a wedged write. Retain both operations through settlement.
    await Promise.allSettled([target?.abort(error), writer?.abort(error)]);
    if (cancelled) {
      throw mergeError('CANCELLED', '任务已取消，未生成可保存的文件。', {
        cause: error,
        canDownloadSeparately: true,
      });
    }
    throw mergeError('OUTPUT_WRITE_FAILED', '无法将已检查的文件写入所选位置。', {
      cause: error,
      stage: 'saving',
      ...(timedOut && { reason: 'PARSER_TIMEOUT' }),
      canDownloadSeparately: true,
    });
  } finally {
    // close()/abort() settle the stream but do not release the writer lock.
    writer?.releaseLock();
  }
}

async function verifyCopiedBlob(
  blob: Blob,
  target: FileSystemFileHandleLike,
  options: RemuxOptions,
  mismatchMessage: string,
): Promise<File> {
  const { signal } = afterCommitOptions(options);
  const size = blob.size;
  const read = <T>(operation: Promise<T>) =>
    withMergeDeadline(operation, {
      ...(signal ? { signal } : {}),
      stage: 'verify-output',
    });
  const stored = await readVerificationFile(target, options);
  const mismatch = () =>
    mergeError('OUTPUT_WRITE_FAILED', mismatchMessage, {
      stage: 'verify-output',
      canDownloadSeparately: true,
    });
  if (stored.size !== size) throw mismatch();
  const chunkSize = 4 * 1024 * 1024;
  for (let from = 0; from < size; from += chunkSize) {
    checkMergeAborted(signal);
    const end = Math.min(size, from + chunkSize);
    const [expected, actual] = await read(
      Promise.all([
        blob.slice(from, end).arrayBuffer(),
        stored.slice(from, end).arrayBuffer(),
      ]),
    );
    checkMergeAborted(signal);
    if (expected.byteLength !== end - from || actual.byteLength !== end - from ||
        !equalBytes(new Uint8Array(expected), new Uint8Array(actual))) throw mismatch();
  }
  return stored;
}

function needsStagedMp4TimingCheck(prepared: PreparedMergePair): boolean {
  return (
    (prepared.fragmentedSource != null || prepared.finiteEditSources != null) &&
    prepared.plan.container === 'mp4' &&
    !prepared.plan.dynamicRangeVerification
  );
}

async function remuxPreparedPairToFile(
  prepared: PreparedMergePair,
  handle: FileSystemFileHandleLike,
  options: RemuxOptions = {},
  onVerifiedFile?: (file: File) => void,
): Promise<{ completed: CompletedRemux; file: File }> {
  let fileTarget: DeferredCommitFileTarget | null = null;
  let output: Output | null = null;
  let videoConversion: Conversion | null = null;
  let audioConversion: Conversion | null = null;
  let initializing = true;
  let disposed = false;
  const disposeInputs = () => {
    if (disposed) return;
    disposed = true;
    prepared.dispose();
  };
  const initialize = async (pending: Promise<Conversion>): Promise<Conversion> => {
    try {
      return await withMergeDeadline(pending, {
        ...(options.signal ? { signal: options.signal } : {}),
        stage: 'media-metadata',
        onStop: disposeInputs,
      });
    } catch (error) {
      // init has no abort handle. A late composable conversion owns its
      // pumps, but never gets to execute or finalize the shared output.
      void pending.then(late => late.cancel()).catch(() => undefined);
      throw error;
    }
  };
  let cancelPromise: Promise<void> | null = null;
  let cancellationWindowOpen = true;
  let cancellationRequested = false;

  const cancel = (): Promise<void> => {
    cancelPromise ??= Promise.allSettled([
      ...(videoConversion ? [videoConversion.cancel()] : []),
      ...(audioConversion ? [audioConversion.cancel()] : []),
      ...(output ? [output.cancel()] : []),
    ]).then(() => undefined);
    return cancelPromise;
  };
  const onAbort = () => {
    if (!cancellationWindowOpen) return;
    cancellationRequested = true;
    // Mediabunny cannot cancel an output that is already finalizing.
    void fileTarget?.abort(options.signal?.reason);
    disposeInputs();
    // While init is settling, the catch path must see the admitted converter
    // before memoizing cancellation of the shared output and both tracks.
    if (!initializing) void cancel();
  };
  const throwIfCancelled = (): void => {
    if (!options.signal?.aborted) return;
    cancellationRequested = true;
    throw new DOMException('Aborted', 'AbortError');
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfCancelled();
    const writable = await openMergeWritable(handle, options.signal);
    fileTarget = createDeferredCommitFileTarget(writable, options.signal);
    throwIfCancelled();
    const target = new StreamTarget(fileTarget.stream, {
      chunked: true,
      chunkSize: 4 * 1024 * 1024,
    });
    output = new Output({ format: outputFormat(prepared.plan.container), target });

    const videoCodec = prepared.plan.video.codec as VideoCodec;
    const audioCodec = prepared.plan.audio.codec as AudioCodec;
    const timelineOriginSeconds = sharedTimelineOriginSeconds(
      prepared.plan.video,
      prepared.plan.audio,
    );
    videoConversion = await initialize(Conversion.init({
      input: prepared.video.input,
      output,
      tracks: 'all',
      video: (track) =>
        track === prepared.video.track
          ? { codec: videoCodec, forceTranscode: false }
          : { discard: true },
      audio: { discard: true },
      trim: { start: timelineOriginSeconds },
      composable: true,
      showWarnings: false,
    }));
    throwIfCancelled();
    audioConversion = await initialize(Conversion.init({
      input: prepared.audio.input,
      output,
      tracks: 'all',
      video: { discard: true },
      audio: (track) =>
        track === prepared.audio.track
          ? { codec: audioCodec, forceTranscode: false }
          : { discard: true },
      trim: { start: timelineOriginSeconds },
      composable: true,
      showWarnings: false,
    }));
    initializing = false;
    throwIfCancelled();

    if (
      !videoConversion.utilizedTracks.includes(prepared.video.track) ||
      !audioConversion.utilizedTracks.includes(prepared.audio.track)
    ) {
      throw mergeError('CONTAINER_INCOMPATIBLE', '媒体引擎拒绝了所选轨道。', {
        canDownloadSeparately: true,
      });
    }
    assertPacketCopy(output, prepared.plan);
    applyOutputMetadata(output, options.metadata);

    let readBytes = 0;
    const totalBytes = prepared.plan.estimatedInputBytes;
    const conversionRatios: [number, number] = [0, 0];
    let processedSeconds: number | undefined;
    const reportMux = (): void => {
      report(options, {
        phase: 'muxing',
        ratio: (conversionRatios[0] + conversionRatios[1]) / 2,
        ...(processedSeconds === undefined ? {} : { processedSeconds }),
        readBytes,
        ...(totalBytes !== null ? { totalBytes } : {}),
        message: '正在无损合并视频轨与音频轨…',
      });
    };
    const reportRead = (bytes: number): void => {
      readBytes = bytes;
      // Packet reads can get ahead of conversion. Only conversion advances the mux ratio.
      if (output?.state === 'started') {
        reportMux();
        return;
      }
      report(options, {
        phase: 'fetching',
        ratio: totalBytes ? Math.min(1, readBytes / totalBytes) : null,
        readBytes,
        ...(totalBytes !== null ? { totalBytes } : {}),
        message: '正在读取并写入文件。',
      });
    };

    const updateConversionProgress = (index: 0 | 1, ratio: number, trackSeconds: number) => {
      conversionRatios[index] = ratio;
      if (Number.isFinite(trackSeconds)) {
        processedSeconds = Math.max(processedSeconds ?? trackSeconds, trackSeconds);
      }
      reportMux();
    };
    // Mediabunny may scan for missing duration metadata when progress is enabled.
    if (options.onProgress) {
      videoConversion.onProgress = (ratio, seconds) => updateConversionProgress(0, ratio, seconds);
      audioConversion.onProgress = (ratio, seconds) => updateConversionProgress(1, ratio, seconds);
    }

    const unsubscribe = options.onProgress ? subscribeMergeReads(prepared, reportRead) : undefined;
    let converted = false;
    try {
      report(options, { phase: 'fetching', ratio: 0, message: '正在建立媒体读取流…' });
      throwIfCancelled();
      await output.start();
      throwIfCancelled();
      report(options, {
        phase: 'muxing',
        ratio: 0,
        message: '已确认无需转码，正在合并文件。',
      });
      throwIfCancelled();
      // Independent conversions otherwise let a small audio track run far
      // ahead of video. Advance both against the same output timestamps so
      // the MP4 muxer can write nearby chunks without buffering the file.
      const duration = prepared.plan.estimatedDurationSeconds;
      if (prepared.plan.container === 'mp4' && !prepared.plan.dynamicRangeVerification &&
          duration != null && Number.isFinite(duration) && duration > 0) {
        // Bound work even with sparse packets or an inflated duration.
        const limit = Math.min(duration, 6 * 60 * 60);
        for (let until = 0.25; until <= limit; until += 0.25) {
          if (videoConversion.state === 'done' || audioConversion.state === 'done') break;
          await Promise.all([videoConversion.execute({ until }), audioConversion.execute({ until })]);
          throwIfCancelled();
        }
      }
      // An estimate is never an end-of-stream condition. Completed
      // conversions are idempotent and the remaining packets must drain.
      await Promise.all([videoConversion.execute(), audioConversion.execute()]);
      converted = true;
    } finally {
      unsubscribe?.(converted);
    }

    throwIfCancelled();
    report(options, { phase: 'saving', ratio: null, message: '正在完成容器索引并提交文件…' });
    await output.finalize();
    output = null;
    throwIfCancelled();

    // Do not tear down a native commit in flight. Final user files must finish
    // readback; private files remain cancellable through their owner's signal.
    cancellationWindowOpen = false;
    options.signal?.removeEventListener('abort', onAbort);
    await fileTarget.commit();

    report(options, {
      phase: 'verifying',
      ratio: null,
      message: '正在重新读取文件并检查视频和音频。',
    });
    const file = await readVerificationFile(handle, options);
    const verification = await verifyOutputBlob(
      file,
      prepared.plan,
      options.metadata,
      afterCommitOptions(options),
      needsStagedMp4TimingCheck(prepared) ? prepared : undefined,
    );
    onVerifiedFile?.(file);
    return { completed: { status: 'completed', plan: prepared.plan, verification }, file };
  } catch (error) {
    await Promise.all([cancel(), fileTarget?.abort(error)]);
    const failure = normalizeMergeError(error);
    if (
      failure.detail.reason !== 'PARSER_TIMEOUT' &&
      (error instanceof ConversionCanceledError || cancellationRequested)
    ) {
      throw mergeError('CANCELLED', '任务已取消，未生成已验证的完成文件。', {
        cause: error,
        canDownloadSeparately: true,
      });
    }
    throw failure;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    disposeInputs();
  }
}

async function scanCapturedTimeline(
  prepared: PreparedMergePair,
  options: RemuxOptions,
  throwIfCancelled: () => void,
) {
  const totalBytes = prepared.plan.estimatedInputBytes;
  const reportRead = (readBytes: number): void => {
    report(options, {
      phase: 'fetching',
      ratio: totalBytes ? Math.min(1, readBytes / totalBytes) : null,
      readBytes,
      ...(totalBytes !== null ? { totalBytes } : {}),
      message: '正在整理缓存时间轴…',
    });
  };
  const unsubscribe = options.onProgress ? subscribeMergeReads(prepared, reportRead) : undefined;
  let scanned = false;

  try {
    report(options, {
      phase: 'fetching',
      ratio: 0,
      message: '正在识别并整理缓存中的 GOP 与音频区间…',
    });
    const videoSink = new EncodedPacketSink(prepared.video.track);
    const audioSink = new EncodedPacketSink(prepared.audio.track);
    const [videoGops, audioRuns, videoDecoderConfig, audioDecoderConfig, rotation] =
      await Promise.all([
        scanCapturedVideoGops(videoSink, throwIfCancelled),
        scanCapturedAudioRuns(audioSink, throwIfCancelled),
        prepared.video.track.getDecoderConfig(),
        prepared.audio.track.getDecoderConfig(),
        prepared.video.track.getRotation(),
      ]);
    scanned = true;
    return { videoSink, audioSink, videoGops, audioRuns, videoDecoderConfig, audioDecoderConfig, rotation };
  } finally {
    unsubscribe?.(scanned);
  }
}

/** Preserve Math.min semantics without making every GOP/run a call argument. */
function capturedTimelineMinimum(
  video: readonly { value: { minTimestamp: number } }[],
  audio: readonly { value: { minTimestamp: number } }[],
): number {
  let minimum = Infinity;
  for (const { value } of video) minimum = Math.min(minimum, value.minTimestamp);
  for (const { value } of audio) minimum = Math.min(minimum, value.minTimestamp);
  return minimum;
}

/**
 * Captured MSE blobs need a stricter packet-copy path than ordinary URL inputs.
 * SourceBuffer may append a later fragment and then an earlier fragment after a
 * seek (for example 0 -> 20 -> 15 seconds). Conversion preserves that physical
 * order, which makes the muxer reject the regressing GOP. This path performs a
 * memory-bounded discovery pass and then streams packets in repaired timeline
 * order without decoding or re-encoding either track.
 */
async function remuxCapturedPreparedPairToFile(
  prepared: PreparedMergePair,
  handle: FileSystemFileHandleLike,
  sourceVideo: Blob,
  sourceAudio: Blob,
  options: RemuxOptions = {},
): Promise<CompletedRemux> {
  let fileTarget: DeferredCommitFileTarget | null = null;
  let output: Output | null = null;
  let cancelPromise: Promise<void> | null = null;
  let cancellationWindowOpen = true;
  let cancellationRequested = false;

  const cancel = (): Promise<void> => {
    cancelPromise ??= Promise.allSettled(output ? [output.cancel()] : []).then(() => undefined);
    return cancelPromise;
  };
  const onAbort = () => {
    if (!cancellationWindowOpen) return;
    cancellationRequested = true;
    void fileTarget?.abort(options.signal?.reason);
    prepared.dispose();
    void cancel();
  };
  const throwIfCancelled = (): void => {
    if (!options.signal?.aborted) return;
    cancellationRequested = true;
    throw new DOMException('Aborted', 'AbortError');
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    throwIfCancelled();
    const { videoSink, audioSink, videoGops, audioRuns, videoDecoderConfig, audioDecoderConfig, rotation } =
      await scanCapturedTimeline(prepared, options, throwIfCancelled);
    throwIfCancelled();

    const videoPlan = planCapturedVideoGops(
      videoGops.map((gop) => ({
        value: gop,
        originalIndex: gop.originalIndex,
        startTimestamp: gop.startTimestamp,
        maxTimestamp: gop.maxTimestamp,
        fingerprint: packetFingerprintString(gop.fingerprint, gop.packetCount),
      })),
    );
    const audioPlan = planCapturedAudioRuns(
      audioRuns.map((run) => ({
        value: run,
        originalIndex: run.originalIndex,
        startTimestamp: run.startTimestamp,
        maxTimestamp: run.maxTimestamp,
        fingerprint: packetFingerprintString(run.fingerprint, run.packetCount),
      })),
    );
    if (videoPlan.conflictingOverlapCount > 0 || audioPlan.conflictingOverlapCount > 0) {
      throw mergeError(
        'TIMELINE_MISMATCH',
        `检测到 ${videoPlan.conflictingOverlapCount} 个视频 GOP、${audioPlan.conflictingOverlapCount} 个音频区间发生内容不同的时间重叠；为避免丢帧或音画错位，不会把它当作重复缓存。`,
        { canDownloadSeparately: true },
      );
    }
    if (videoPlan.ordered.length === 0 || audioPlan.ordered.length === 0) {
      throw mergeError(
        videoPlan.ordered.length === 0 ? 'VIDEO_TRACK_MISSING' : 'AUDIO_TRACK_MISSING',
        '缓存轨没有可安全复制的完整媒体 packet。',
        { canDownloadSeparately: true },
      );
    }

    const timelineOrigin = capturedTimelineMinimum(videoPlan.ordered, audioPlan.ordered);
    if (!Number.isFinite(timelineOrigin)) {
      throw mergeError('TIMELINE_MISMATCH', '缓存轨缺少有效时间戳。', {
        canDownloadSeparately: true,
      });
    }
    const repairedPlan: MergePlan = {
      ...prepared.plan,
      estimatedDurationSeconds: estimatedDurationAfterTimelineOrigin(
        prepared.plan.video,
        prepared.plan.audio,
        timelineOrigin,
      ),
      warnings: [
        ...prepared.plan.warnings,
        '本地缓存已按共同时间原点整理；视频 GOP 与音频区间保持原始相对时间。',
      ],
    };

    const writable = await openMergeWritable(handle, options.signal);
    fileTarget = createDeferredCommitFileTarget(writable, options.signal);
    throwIfCancelled();
    const target = new StreamTarget(fileTarget.stream, {
      chunked: true,
      chunkSize: 4 * 1024 * 1024,
    });
    output = new Output({ format: outputFormat(prepared.plan.container), target });

    const videoSource = new EncodedVideoPacketSource(prepared.plan.video.codec as VideoCodec);
    const audioSource = new EncodedAudioPacketSource(prepared.plan.audio.codec as AudioCodec);
    output.addVideoTrack(videoSource, {
      rotation,
      ...(videoDecoderConfig ? { decoderConfig: videoDecoderConfig } : {}),
    });
    output.addAudioTrack(audioSource, {
      ...(audioDecoderConfig ? { decoderConfig: audioDecoderConfig } : {}),
      ...(options.audioLanguageCode ? { languageCode: options.audioLanguageCode } : {}),
    });

    applyOutputMetadata(output, options.metadata);

    await output.start();
    report(options, {
      phase: 'muxing',
      ratio: 0,
      message:
        videoPlan.droppedDuplicateCount + audioPlan.droppedDuplicateCount > 0
          ? `已按原始时间轴排序，并去除 ${videoPlan.droppedDuplicateCount} 个重复 GOP、${audioPlan.droppedDuplicateCount} 个重复音频区间。`
          : '已按原始播放顺序整理数据，正在合并文件。',
    });

    let processedSeconds = 0;
    let lastReportedSeconds = 0;
    const reportPacket = (endTimestamp: number): void => {
      processedSeconds = Math.max(processedSeconds, endTimestamp);
      if (processedSeconds - lastReportedSeconds < 0.25) return;
      lastReportedSeconds = processedSeconds;
      report(options, {
        phase: 'muxing',
        ratio:
          repairedPlan.estimatedDurationSeconds && repairedPlan.estimatedDurationSeconds > 0
            ? Math.min(1, processedSeconds / repairedPlan.estimatedDurationSeconds)
            : null,
        processedSeconds,
        message: '正在按修复后的共同时间轴无损合并…',
      });
    };

    const pumpVideo = async (): Promise<void> => {
      let sequenceNumber = 0;
      let firstPacket = true;
      try {
        for (const plannedGop of videoPlan.ordered) {
          throwIfCancelled();
          const startPacket = await videoSink.getKeyPacket(plannedGop.startTimestamp, {
            verifyKeyPackets: true,
          });
          if (
            !startPacket ||
            Math.abs(startPacket.timestamp - plannedGop.startTimestamp) >
              PACKET_TIMESTAMP_EPSILON_SECONDS
          ) {
            throw mergeError('SOURCE_UNREADABLE', '无法重新定位已排序的视频 GOP。', {
              canDownloadSeparately: true,
            });
          }
          await packetSequence(
            videoSink,
            startPacket,
            plannedGop.value.packetCount,
            async (packet) => {
              throwIfCancelled();
              const timestamp = packet.timestamp - timelineOrigin;
              if (timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS) {
                throw mergeError('TIMELINE_MISMATCH', '视频缓存包含无法归一化的负时间戳。', {
                  canDownloadSeparately: true,
                });
              }
              const repairedPacket = packet.clone({
                timestamp: Math.max(0, timestamp),
                sequenceNumber,
              });
              sequenceNumber += 1;
              await videoSource.add(
                repairedPacket,
                firstPacket && videoDecoderConfig
                  ? { decoderConfig: videoDecoderConfig }
                  : undefined,
              );
              firstPacket = false;
              reportPacket(repairedPacket.timestamp + repairedPacket.duration);
            },
          );
        }
      } finally {
        videoSource.close();
      }
    };

    const pumpAudio = async (): Promise<void> => {
      let sequenceNumber = 0;
      let firstPacket = true;
      try {
        for (const plannedRun of audioPlan.ordered) {
          throwIfCancelled();
          const startPacket = await audioSink.getPacket(plannedRun.startTimestamp);
          if (
            !startPacket ||
            Math.abs(startPacket.timestamp - plannedRun.startTimestamp) >
              PACKET_TIMESTAMP_EPSILON_SECONDS
          ) {
            throw mergeError('SOURCE_UNREADABLE', '无法重新定位已排序的音频区间。', {
              canDownloadSeparately: true,
            });
          }
          await packetSequence(
            audioSink,
            startPacket,
            plannedRun.value.packetCount,
            async (packet) => {
              throwIfCancelled();
              const timestamp = packet.timestamp - timelineOrigin;
              if (timestamp < -PACKET_TIMESTAMP_EPSILON_SECONDS) {
                throw mergeError('TIMELINE_MISMATCH', '音频缓存包含无法归一化的负时间戳。', {
                  canDownloadSeparately: true,
                });
              }
              const repairedPacket = packet.clone({
                timestamp: Math.max(0, timestamp),
                sequenceNumber,
              });
              sequenceNumber += 1;
              await audioSource.add(
                repairedPacket,
                firstPacket && audioDecoderConfig
                  ? { decoderConfig: audioDecoderConfig }
                  : undefined,
              );
              firstPacket = false;
              reportPacket(repairedPacket.timestamp + repairedPacket.duration);
            },
          );
        }
      } finally {
        audioSource.close();
      }
    };

    await Promise.all([pumpVideo(), pumpAudio()]);
    throwIfCancelled();
    report(options, { phase: 'saving', ratio: null, message: '正在完成容器索引并提交文件…' });
    await output.finalize();
    output = null;
    throwIfCancelled();

    cancellationWindowOpen = false;
    options.signal?.removeEventListener('abort', onAbort);
    await fileTarget.commit();

    report(options, {
      phase: 'verifying',
      ratio: null,
      message: '正在重新读取文件并检查视频和音频。',
    });
    if (repairedPlan.dynamicRangeVerification) {
      // Verify one committed snapshot against both original tracks. A repaired
      // sequence that cannot prove packet equivalence must not be published.
      const readback = afterCommitOptions(options);
      return await verifyStagedDynamicRangeOutput(
        sourceVideo,
        sourceAudio,
        await readVerificationFile(handle, readback),
        { status: 'completed', plan: repairedPlan },
        undefined,
        options.metadata,
        readback,
      );
    }
    const verification = await verifyOutput(
      handle,
      repairedPlan,
      options.metadata,
      afterCommitOptions(options),
    );
    return { status: 'completed', plan: repairedPlan, verification };
  } catch (error) {
    await cancel();
    await fileTarget?.abort(error);
    const failure = normalizeMergeError(error);
    if (cancellationRequested && failure.detail.reason !== 'PARSER_TIMEOUT') {
      throw mergeError('CANCELLED', '任务已取消，未生成已验证的完成文件。', {
        cause: error,
        canDownloadSeparately: true,
      });
    }
    throw failure;
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
    prepared.dispose();
  }
}

export async function remuxSeparateTracksToFile(
  request: SeparateTrackMergeRequest,
  handle: FileSystemFileHandleLike,
  options: RemuxOptions = {},
): Promise<CompletedRemux> {
  options = { ...options };
  request = structuredClone(request);
  report(options, {
    phase: 'probing',
    ratio: null,
    message: '正在重新确认来源、DRM 与轨道信息…',
  });
  const prepared = await prepareMergePair(request, options);
  const { completed } = await remuxPreparedPairToFile(prepared, handle, options);
  return completed;
}

export async function remuxCapturedBlobsToFile(
  videoBlob: Blob,
  audioBlob: Blob,
  handle: FileSystemFileHandleLike,
  options: CapturedBlobRemuxOptions = {},
): Promise<CapturedBlobRemuxResult> {
  options = { ...options };
  return withBlobReadScope(async (scope) => {
    videoBlob = scope.own(videoBlob);
    audioBlob = scope.own(audioBlob);
    handle = scope.handle(handle);
    report(options, {
      phase: 'probing',
      ratio: null,
      message: '正在检查本地缓存轨、DRM 与时间轴…',
    });
    const prepared = await prepareCapturedBlobPair(videoBlob, audioBlob, options);
    const completed = await remuxCapturedPreparedPairToFile(
      prepared, handle, videoBlob, audioBlob, options,
    );
    return {
      status: 'completed',
      container: completed.plan.container,
      extension: completed.plan.extension,
      mimeType: completed.plan.mimeType,
      sizeBytes: completed.verification.sizeBytes,
      durationSeconds: completed.verification.durationSeconds,
    };
  });
}

/** Remux a complete, provenance-checked MP4 append window to a staging file. */
export {
  CAPTURED_WINDOW_MAX_INPUT_BYTES,
  CAPTURED_WINDOW_MAX_OUTPUT_BYTES,
} from './captured-window-limits';

export async function remuxCapturedWindowToFile(
  videoBlob: Blob,
  audioBlob: Blob,
  handle: FileSystemFileHandleLike,
  endMicroseconds: number,
  options: CapturedBlobRemuxOptions = {},
): Promise<CapturedBlobRemuxResult> {
  options = { ...options };
  return withBlobReadScope(async (scope) => {
    try {
      const blob = scope.own(
        await buildCapturedWindowMp4(
          scope.own(videoBlob),
          scope.own(audioBlob),
          endMicroseconds,
          options,
          (output) => applyOutputMetadata(output, options.metadata),
        ),
      );
      const target = scope.handle(handle);
      await publishVerifiedBlob(blob, target, options);
      await verifyCopiedBlob(blob, target, options, '窗口合并文件写入后的字节校验失败。');
      return {
        status: 'completed',
        container: 'mp4',
        extension: '.mp4',
        mimeType: 'video/mp4',
        sizeBytes: blob.size,
        durationSeconds: endMicroseconds / 1_000_000,
      };
    } catch (error) {
      throw normalizeMergeError(error);
    }
  });
}

/**
 * Remuxes complete URL representations that have already been downloaded in
 * source order to local durable storage. These are ordinary media files, not
 * append-order MSE captures, so they must preserve every source packet and must
 * not pass through captured-fragment overlap repair. Local inspection and
 * packet-copy are projected onto one continuous mux phase; the preceding
 * network download remains a separate fetching phase.
 *
 * The output callback receives the exact final File while its read scope is
 * open. A later consumer needs a native Blob derived during that callback.
 */
export async function remuxStagedBlobsToFile(
  videoBlob: Blob,
  audioBlob: Blob,
  handle: FileSystemFileHandleLike,
  downloadedBytes: number,
  options: CapturedBlobRemuxOptions = {},
  onVerifiedOutput?: (file: File) => void,
): Promise<CompletedRemux> {
  options = { ...options };
  return withBlobReadScope(async (scope) => {
    videoBlob = scope.own(videoBlob);
    audioBlob = scope.own(audioBlob);
    handle = scope.handle(handle);
    report(options, {
      phase: 'muxing',
      stage: 'local-media-preparation',
      ratio: 0,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: '下载完成，正在检查本地媒体轨道…',
    });
    const { onProgress, ...forwardedOptions } = options;
    const remuxOptions: RemuxOptions = {
      ...forwardedOptions,
      ...(onProgress
        ? {
            onProgress: (progress: RemuxProgress) =>
              onProgress(stagedLocalProgress(progress, downloadedBytes)),
          }
        : {}),
    };
    const prepared = await prepareCapturedBlobPair(videoBlob, audioBlob, {
      ...options,
      ...remuxOptions,
      allowDolbyVisionPassthrough: true,
    });

    let fragmentTimeline: FragmentPresentationTimeline | null = null;
    try {
      if (prepared.plan.dynamicRangeVerification) {
        fragmentTimeline = await inspectFragmentPresentationTimeline(videoBlob, options.signal);
      }
    } catch (error) {
      prepared.dispose();
      throw error;
    }
    const sourceFragments: SourceFragmentObservation = { blob: videoBlob, timeline: fragmentTimeline };
    const isDolbyVision = prepared.plan.dynamicRangeVerification?.range === 'Dolby Vision';
    if (isDolbyVision || fragmentTimeline) {
      const dynamicRange = prepared.plan.dynamicRangeVerification!;
      let privateOutput: Awaited<ReturnType<typeof createPrivateMergeOutput>> | null = null;
      let handedToRemuxer = false;
      try {
        privateOutput = await createPrivateMergeOutput();
        const privateHandle = scope.handle(privateOutput.handle);
        handedToRemuxer = true;
        const { completed, file } = await remuxPreparedPairToFile(
          prepared,
          privateHandle,
          { ...remuxOptions, outputDisposition: 'temporary' },
        );
        // Restore metadata from the exact snapshot checked by the base remux.
        const temporaryBlob = file.slice(0, file.size, 'video/mp4');
        let restoredBlob: Blob = temporaryBlob;
        try {
          if (isDolbyVision) {
            report(options, {
              phase: 'verifying',
              stage: 'dv-restore',
              ratio: null,
              message: '正在恢复并检查 Dolby Vision 配置…',
            });
            restoredBlob = await transplantDolbyVisionSampleEntry(
              videoBlob,
              temporaryBlob,
              options.signal,
            );
          }
        } catch (error) {
          checkMergeAborted(options.signal);
          throw mergeError(
            'DYNAMIC_RANGE_UNVERIFIED',
            '无法安全恢复 Dolby Vision 视频样本项；未发布合并文件，可分别保存原始轨道。',
            {
              reason: 'DV_RESTORE_FAILED',
              stage: 'dv-restore',
              cause: error,
              canDownloadSeparately: true,
              dynamicRangeCapability: {
                range: 'Dolby Vision',
                browserVerifiedMerge: false,
                originalVideoTrackFallback: true,
                nativeHelper: unavailableNativeFfmpegHelper(),
              },
            },
          );
        }
        if (fragmentTimeline) {
          const sourceTimeline = await inspectIsoBmffTimeline(videoBlob, options.signal, 'video');
          const edit = sourceTimeline?.tracks.find(
            (track) => track.id === fragmentTimeline.trackId,
          )?.edit;
          const editOffset =
            edit && sourceTimeline
              ? (Math.round(
                  (edit.emptyDuration / sourceTimeline.movieTimescale) * fragmentTimeline.timescale,
                ) -
                  edit.mediaTime) /
                fragmentTimeline.timescale
              : 0;
          const origin = sharedTimelineOriginSeconds(prepared.plan.video, prepared.plan.audio);
          const final = fragmentTimeline.finalPresentation;
          report(options, {
            phase: 'verifying',
            stage: 'verify-video',
            ratio: null,
            message: '正在保留最后呈现帧的原始结束时间…',
          });
          restoredBlob = await restoreFinalPresentationDuration(
            restoredBlob,
            {
              sampleIndex: final.index,
              sampleCount: fragmentTimeline.samples.length,
              timescale: fragmentTimeline.timescale,
              durationTicks: final.durationTicks,
              timestampSeconds:
                final.timestampTicks / fragmentTimeline.timescale + editOffset - origin,
            },
            options.signal,
          );
        }
        report(options, {
          phase: 'verifying',
          ratio: null,
          readBytes: downloadedBytes,
          totalBytes: downloadedBytes,
          message: '正在复验动态范围配置、完整视频包与呈现时间轴…',
        });
        let verified: CompletedRemux;
        try {
          verified = await verifyStagedDynamicRangeOutput(
            videoBlob,
            audioBlob,
            restoredBlob,
            completed,
            sourceFragments,
            options.metadata,
            options,
          );
        } catch (error) {
          const normalized = normalizeMergeError(error);
          if (error instanceof MergeError || normalized.detail.code === 'CANCELLED')
            throw normalized;
          throw mergeError(
            'DYNAMIC_RANGE_UNVERIFIED',
            `${dynamicRange.range} 合并输出无法完成严格复验；未发布文件，可分别保存原始轨道。`,
            {
              reason: 'VERIFICATION_INCOMPLETE',
              stage: 'verify-output',
              cause: error,
              canDownloadSeparately: true,
              dynamicRangeCapability: {
                range: dynamicRange.range,
                browserVerifiedMerge: false,
                originalVideoTrackFallback: true,
                nativeHelper: unavailableNativeFfmpegHelper(),
              },
            },
          );
        }
        // The user-visible destination is not opened until all strict evidence
        // checks above have succeeded.
        await publishVerifiedBlob(restoredBlob, handle, options, 'verifying');
        report(options, {
          phase: 'verifying',
          stage: 'verify-output',
          ratio: null,
          readBytes: downloadedBytes,
          totalBytes: downloadedBytes,
          message: '正在复核最终保存的动态范围视频文件…',
        });
        try {
          const file = await readVerificationFile(handle, options);
          const result = await verifyStagedDynamicRangeOutput(
            videoBlob,
            audioBlob,
            file,
            verified,
            sourceFragments,
            options.metadata,
            afterCommitOptions(options),
          );
          onVerifiedOutput?.(file);
          return result;
        } catch (error) {
          const normalized = normalizeMergeError(error);
          if (error instanceof MergeError || normalized.detail.code === 'CANCELLED')
            throw normalized;
          throw mergeError(
            'OUTPUT_VERIFY_FAILED',
            `最终保存的 ${dynamicRange.range} 文件未通过读回复验，任务不会标记为成功。`,
            {
              cause: error,
              canDownloadSeparately: true,
              reason: 'OUTPUT_READBACK_FAILED',
              stage: 'verify-output',
            },
          );
        }
      } finally {
        if (!handedToRemuxer) prepared.dispose();
        await scope.close();
        await privateOutput?.remove().catch(() => undefined);
      }
    }

    if (needsStagedMp4TimingCheck(prepared) && remuxOptions.outputDisposition !== 'temporary') {
      let privateOutput: Awaited<ReturnType<typeof createPrivateMergeOutput>> | undefined;
      try {
        privateOutput = await createPrivateMergeOutput();
        const { completed, file: verifiedFile } = await remuxPreparedPairToFile(
          prepared,
          scope.handle(privateOutput.handle),
          { ...remuxOptions, outputDisposition: 'temporary' },
        );
        await publishVerifiedBlob(verifiedFile, handle, options, 'verifying');
        report(options, {
          phase: 'verifying',
          stage: 'verify-output',
          ratio: null,
          message: '正在核对保存文件与已验证的媒体。',
        });
        const file = await verifyCopiedBlob(verifiedFile, handle, options, '合并文件写入后的字节校验失败。');
        onVerifiedOutput?.(file);
        return completed;
      } finally {
        prepared.dispose();
        await scope.close();
        await privateOutput?.remove().catch(() => undefined);
      }
    }
    const { completed, file } = await remuxPreparedPairToFile(
      prepared,
      handle,
      remuxOptions,
      prepared.plan.dynamicRangeVerification ? undefined : onVerifiedOutput,
    );
    if (!completed.plan.dynamicRangeVerification) return completed;

    report(options, {
      phase: 'verifying',
      ratio: null,
      readBytes: downloadedBytes,
      totalBytes: downloadedBytes,
      message: `正在核对 ${completed.plan.dynamicRangeVerification.range} 配置、色彩元数据与视频 packet…`,
    });
    const result = await verifyStagedDynamicRangeOutput(
      videoBlob,
      audioBlob,
      file,
      completed,
      sourceFragments,
      options.metadata,
      afterCommitOptions(options),
    );
    onVerifiedOutput?.(file);
    return result;
  });
}
