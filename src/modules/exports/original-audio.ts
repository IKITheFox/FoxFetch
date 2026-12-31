import { EncodedPacketSink, Mp3InputFormat, Mp4InputFormat } from 'mediabunny';
import {
  createDeferredCommitFileTarget,
  detectIsoBmffBlobDrm,
  mergeError,
  normalizeMergeError,
  openMergeWritable,
  prepareCapturedAudioTrack,
  type CapturedBlobProbeOptions,
  type FileSystemFileHandleLike,
} from '../merge';
import { inspectIsoBmffTimeline } from '../merge/iso-bmff-timeline';
import { equalMergeBytes } from '../merge/output-blob';
import { checkMergeAborted, withMergeDeadline } from '../merge/runtime-control';
import { digestOriginalTrackChunk, ORIGINAL_TRACK_CHUNK_BYTES } from './original-track-digest';
import type {
  CompletedStandardSeparateOutput,
  OriginalAudioTrackEvidence,
  VerifiedSeparateFileSink,
} from './types';

/**
 * The logical deadline stops further work, but is not proof that native OPFS
 * stopped. Keep the raw promise owned until it settles;
 * a permanently blocked native operation must be terminated by the job host.
 */
async function ownedNativeAudioStep<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
  onStop?: (reason: unknown) => Promise<void>,
): Promise<T> {
  let stopCleanup: Promise<void> | undefined;
  const stop = (reason: unknown) => {
    if (stopCleanup) return;
    try {
      stopCleanup = Promise.resolve(onStop?.(reason)).catch(() => undefined);
    } catch {
      stopCleanup = Promise.resolve();
    }
  };
  try {
    const result = await withMergeDeadline(operation, {
      ...(signal ? { signal } : {}),
      stage: 'storage',
      onStop: stop,
    });
    checkMergeAborted(signal);
    return result;
  } catch (error) {
    stop(error);
    await operation.catch(() => undefined);
    await stopCleanup;
    throw error;
  }
}

/** Structural and full-packet validation; no decoder or encoder is requested. */
export async function inspectOriginalAudioTrack(
  blob: Blob,
  options: CapturedBlobProbeOptions = {},
  verifyChunk?: (index: number, digest: string) => void,
): Promise<OriginalAudioTrackEvidence> {
  options = { ...options };
  checkMergeAborted(options.signal);
  const prepared = await prepareCapturedAudioTrack(blob, options);
  const dispose = () => prepared.input.dispose();
  const step = <T>(promise: Promise<T>) =>
    withMergeDeadline(promise, {
      ...(options.signal ? { signal: options.signal } : {}),
      stage: 'verify-audio',
      onStop: dispose,
    });
  try {
    const [format, tracks, codec, sampleRate, numberOfChannels] = await step(
      Promise.all([
        prepared.input.getFormat(),
        prepared.input.getTracks(),
        prepared.track.getCodec(),
        prepared.track.getSampleRate(),
        prepared.track.getNumberOfChannels(),
      ]),
    );
    if (tracks.length !== 1 || !tracks[0]?.isAudioTrack()) {
      throw mergeError(
        'OUTPUT_TRACK_MISMATCH',
        '原音轨必须是完整的单音轨文件，不能包含其他媒体轨。',
      );
    }
    let container: OriginalAudioTrackEvidence['container'];
    if (codec === 'aac' && format instanceof Mp4InputFormat) {
      const decoderConfig = await step(prepared.track.getDecoderConfig());
      if (!decoderConfig?.description?.byteLength)
        throw mergeError(
          'OUTPUT_TRACK_MISMATCH',
          'AAC 原音轨缺少 AudioSpecificConfig，无法确认完整音频结构。',
        );
      const header = new Uint8Array(await step(blob.slice(0, 8).arrayBuffer()));
      const timeline = await inspectIsoBmffTimeline(blob, options.signal, 'audio');
      if (
        String.fromCharCode(...header.subarray(4, 8)) !== 'ftyp' ||
        timeline?.tracks.length !== 1 ||
        timeline.tracks[0]?.kind !== 'audio'
      ) {
        throw mergeError(
          'OUTPUT_SIGNATURE_MISMATCH',
          'AAC 原音轨必须是包含初始化信息的完整 ISO-BMFF 单轨文件，不能将裸分片改为 M4A。',
        );
      }
      const drmSignals = await step(detectIsoBmffBlobDrm(blob));
      if (drmSignals.length)
        throw mergeError('DRM_PROTECTED', '检测到受保护的原音轨，未保存文件。', {
          drmSignals,
          canDownloadSeparately: false,
        });
      container = 'iso-bmff';
    } else if (codec === 'mp3' && format instanceof Mp3InputFormat) {
      container = 'mp3';
    } else {
      throw mergeError(
        'SOURCE_FORMAT_UNSUPPORTED',
        '当前来源不能作为受支持的原音轨保存；仅支持完整 AAC/M4A 或原生 MP3，不会自动转码或更改后缀。',
        { canDownloadSeparately: false },
      );
    }
    if (
      !Number.isSafeInteger(sampleRate) ||
      sampleRate <= 0 ||
      !Number.isSafeInteger(numberOfChannels) ||
      numberOfChannels <= 0
    ) {
      throw mergeError('OUTPUT_TRACK_MISMATCH', '原音轨的采样率或声道结构不完整。');
    }
    const chunkSha256: string[] = [];
    const hashNextChunk = async () => {
      checkMergeAborted(options.signal);
      const index = chunkSha256.length;
      const offset = index * ORIGINAL_TRACK_CHUNK_BYTES;
      const bytes = await step(blob.slice(offset, offset + ORIGINAL_TRACK_CHUNK_BYTES).arrayBuffer());
      if (bytes.byteLength !== Math.min(ORIGINAL_TRACK_CHUNK_BYTES, blob.size - offset)) {
        throw mergeError('OUTPUT_VERIFY_FAILED', '无法获取完整的原音轨字节以生成保真指纹。', {
          stage: 'verify-output',
        });
      }
      const digest = await step(digestOriginalTrackChunk(bytes));
      checkMergeAborted(options.signal);
      verifyChunk?.(index, digest);
      chunkSha256.push(digest);
    };
    let packetCount = 0;
    let packetBytes = 0;
    let lastTimestamp = Number.NEGATIVE_INFINITY;
    const packets = new EncodedPacketSink(prepared.track).packets()[Symbol.asyncIterator]();
    while (true) {
      checkMergeAborted(options.signal);
      const packet = await step(packets.next());
      if (packet.done) break;
      if (
        !packet.value.byteLength ||
        !Number.isFinite(packet.value.timestamp) ||
        !Number.isFinite(packet.value.duration) ||
        packet.value.duration < 0 ||
        packet.value.timestamp < lastTimestamp
      ) {
        throw mergeError(
          'OUTPUT_TIMELINE_MISMATCH',
          '原始音频数据缺失或无效，未生成可保存的文件。',
        );
      }
      lastTimestamp = packet.value.timestamp;
      packetCount++;
      // Pace readback during long packet walks. Packet lengths are not file
      // offsets or progress evidence. Always hash the next physical slice.
      if (verifyChunk) {
        packetBytes += packet.value.byteLength;
        if (packetBytes >= ORIGINAL_TRACK_CHUNK_BYTES &&
            (chunkSha256.length + 1) * ORIGINAL_TRACK_CHUNK_BYTES < blob.size) {
          await hashNextChunk();
          packetBytes -= ORIGINAL_TRACK_CHUNK_BYTES;
        }
      }
    }
    if (!packetCount) throw mergeError('OUTPUT_TRACK_MISMATCH', '原音轨没有完整可读取的音频包。');
    while (chunkSha256.length * ORIGINAL_TRACK_CHUNK_BYTES < blob.size) await hashNextChunk();
    return {
      container,
      codec,
      sampleRate,
      numberOfChannels,
      packetCount,
      durationSeconds: prepared.probe.durationSeconds,
      chunkSha256,
    };
  } finally {
    dispose();
  }
}

/** Byte-preserved AAC/M4A or native MP3. The caller owns deletion of failed temporary handles. */
export async function exportOriginalAudioTrack(
  blob: Blob,
  handle: FileSystemFileHandleLike,
  options: CapturedBlobProbeOptions & { onVerifiedOutput?: VerifiedSeparateFileSink },
  onProgress: (ratio: number, seconds: number) => void = () => undefined,
): Promise<CompletedStandardSeparateOutput> {
  options = { ...options };
  const sourceEvidence = await inspectOriginalAudioTrack(blob, options);
  let fileTarget: ReturnType<typeof createDeferredCommitFileTarget> | null = null;
  const native = <T>(operation: Promise<T>) =>
    ownedNativeAudioStep(
      operation,
      options.signal,
      (reason) => fileTarget?.abort(reason) ?? Promise.resolve(),
    );
  try {
    const writable = await openMergeWritable(handle, options.signal, 'storage');
    // The outer operation already owns this write's deadline and native stop.
    fileTarget = createDeferredCommitFileTarget(writable, undefined, { enforceWriteDeadline: false });
    checkMergeAborted(options.signal);
    const writer = fileTarget.stream.getWriter();
    try {
      for (let offset = 0; offset < blob.size; offset += ORIGINAL_TRACK_CHUNK_BYTES) {
        checkMergeAborted(options.signal);
        const data = new Uint8Array(
          await native(blob.slice(offset, offset + ORIGINAL_TRACK_CHUNK_BYTES).arrayBuffer()),
        );
        checkMergeAborted(options.signal);
        if (data.byteLength !== Math.min(ORIGINAL_TRACK_CHUNK_BYTES, blob.size - offset)) {
          throw mergeError('OUTPUT_WRITE_FAILED', '无法读取完整的原音轨字节以写入文件。', {
            stage: 'saving',
          });
        }
        await native(writer.write({ type: 'write', position: offset, data }));
        onProgress(Math.min(1, (offset + data.length) / blob.size), 0);
      }
      await native(writer.close());
    } catch (error) {
      await ownedNativeAudioStep(writer.abort(error)).catch(() => undefined);
      throw error;
    } finally {
      writer.releaseLock();
    }
    checkMergeAborted(options.signal);
    await native(fileTarget.commit());
    checkMergeAborted(options.signal);
    const file = await native(handle.getFile());
    checkMergeAborted(options.signal);
    if (file.size !== blob.size)
      throw mergeError(
        'OUTPUT_SIZE_MISMATCH',
        '写入后的音频大小与原始音频不一致，未生成可保存的文件。',
      );
    for (let offset = 0; offset < blob.size; offset += ORIGINAL_TRACK_CHUNK_BYTES) {
      checkMergeAborted(options.signal);
      const [sourceBytes, outputBytes] = await native(
        Promise.all([
          blob.slice(offset, offset + ORIGINAL_TRACK_CHUNK_BYTES).arrayBuffer(),
          file.slice(offset, offset + ORIGINAL_TRACK_CHUNK_BYTES).arrayBuffer(),
        ]),
      );
      if (
        sourceBytes.byteLength !== Math.min(ORIGINAL_TRACK_CHUNK_BYTES, blob.size - offset) ||
        !equalMergeBytes(new Uint8Array(sourceBytes), new Uint8Array(outputBytes))
      )
        throw mergeError(
          'OUTPUT_VERIFY_FAILED',
          '写入后的音频内容与原始音频不一致，未生成可保存的文件。',
          { stage: 'verify-output' },
        );
    }
    const outputEvidence = await inspectOriginalAudioTrack(file, options);
    if (JSON.stringify(sourceEvidence) !== JSON.stringify(outputEvidence))
      throw mergeError(
        'OUTPUT_VERIFY_FAILED',
        '写入后的音频结构或内容与原始音频不一致，未生成可保存的文件。',
      );
    checkMergeAborted(options.signal);
    options.onVerifiedOutput?.('audio', file);
    return {
      status: 'completed',
      kind: 'audio',
      extension: sourceEvidence.codec === 'aac' ? '.m4a' : '.mp3',
      mimeType: sourceEvidence.codec === 'aac' ? 'audio/mp4' : 'audio/mpeg',
      sourceCodec: sourceEvidence.codec,
      outputCodec: sourceEvidence.codec,
      outputMode: 'original-track',
      verification: {
        valid: true,
        sizeBytes: file.size,
        formatName:
          sourceEvidence.container === 'iso-bmff'
            ? 'ISO BMFF (byte-for-byte original audio)'
            : 'MP3 (byte-for-byte original audio)',
        codec: sourceEvidence.codec,
        durationSeconds: sourceEvidence.durationSeconds,
        sourceBytesPreserved: true,
        originalAudio: sourceEvidence,
      },
    };
  } catch (error) {
    if (fileTarget) await ownedNativeAudioStep(fileTarget.abort(error));
    throw normalizeMergeError(error);
  }
}
