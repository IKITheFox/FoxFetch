import { withBlobReadScope } from '../merge/blob-read-scope';
import { mergeError } from '../merge/errors';
import { withMergeDeadline } from '../merge/runtime-control';
import { digestOriginalTrackChunk, ORIGINAL_TRACK_CHUNK_BYTES } from './original-track-digest';
import type { CompletedStandardSeparateOutput } from './types';

function hasMp4Signature(header: Uint8Array): boolean {
  return (
    header.byteLength >= 8 &&
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70
  );
}

function hasMp3Signature(header: Uint8Array): boolean {
  if (header.byteLength >= 3 && header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) {
    return true;
  }
  for (let index = 0; index + 1 < header.byteLength; index += 1) {
    if (header[index] === 0xff && (header[index + 1]! & 0xe0) === 0xe0) return true;
  }
  return false;
}

/** Re-establishes verified MIME metadata at the native download boundary. */
export async function prepareVerifiedStandardSeparateBlob(
  file: Blob,
  result: CompletedStandardSeparateOutput,
  assertCurrent?: () => void,
  onVerifiedChunk?: () => void,
): Promise<Blob> {
  // Bind the verification mode and proof before even the header read. The
  // caller may still hold the result object while the file is being checked.
  const admitted = structuredClone(result);
  if (admitted?.status !== 'completed' || admitted.verification?.valid !== true ||
      (admitted.kind !== 'audio' && admitted.kind !== 'video')) {
    throw mergeError('OUTPUT_VERIFY_FAILED', '分轨文件缺少有效的完成证明。', {
      stage: 'verify-output',
    });
  }
  const { sizeBytes } = admitted.verification;
  const reportVerifiedChunk = onVerifiedChunk && (() => {
    assertCurrent?.();
    onVerifiedChunk();
  });
  const mimeType = await withBlobReadScope(
    (scope) => verifySeparateOutputMime(scope.own(file), admitted, reportVerifiedChunk),
    assertCurrent,
  );
  assertCurrent?.();
  if (JSON.stringify(result) !== JSON.stringify(admitted)) {
    throw mergeError('OUTPUT_VERIFY_FAILED', '保存前分轨文件的验证信息已变化。', {
      stage: 'verify-output',
    });
  }
  if (file.size !== sizeBytes) {
    throw mergeError('OUTPUT_SIZE_MISMATCH', '分轨文件在验证期间大小发生变化。');
  }
  const output = file.slice(0, sizeBytes, mimeType);
  if (output.size !== sizeBytes) {
    throw mergeError('OUTPUT_SIZE_MISMATCH', '分轨文件切片长度与验证结果不一致。');
  }
  return output;
}

async function verifySeparateOutputMime(
  file: Blob,
  result: CompletedStandardSeparateOutput,
  reportVerifiedChunk?: () => void,
): Promise<CompletedStandardSeparateOutput['mimeType']> {
  if (
    result.verification.sizeBytes <= 0 ||
    !Number.isSafeInteger(result.verification.sizeBytes) ||
    file.size !== result.verification.sizeBytes
  ) {
    throw mergeError('OUTPUT_SIZE_MISMATCH', '标准分轨大小与验证结果不一致。');
  }
  // Only matched digests from the admitted Worker proof count as progress.
  const audioProof = result.kind === 'audio' && result.outputMode === 'original-track'
    ? result.verification.originalAudio : undefined;
  const expectedDigests = audioProof && Array.isArray(audioProof.chunkSha256) &&
    audioProof.chunkSha256.length === Math.ceil(file.size / ORIGINAL_TRACK_CHUNK_BYTES)
    ? audioProof.chunkSha256 : undefined;
  const header = new Uint8Array(await withMergeDeadline(file.slice(0, 4_096).arrayBuffer(), {
    stage: 'verify-output',
  }));
  if (header.byteLength !== Math.min(4_096, result.verification.sizeBytes)) {
    throw mergeError('OUTPUT_SIZE_MISMATCH', '分轨文件头读取不完整。');
  }
  const isOriginalAac =
    result.kind === 'audio' &&
    result.outputMode === 'original-track' &&
    result.outputCodec === 'aac';
  const valid =
    result.kind === 'video' || isOriginalAac ? hasMp4Signature(header) : hasMp3Signature(header);
  if (!valid) {
    throw mergeError(
      'OUTPUT_SIGNATURE_MISMATCH',
      result.kind === 'video'
        ? '视频输出不是有效 MP4 文件头。'
        : isOriginalAac
          ? '原音轨输出不是有效 M4A 文件头。'
          : '音频输出不是有效 MP3 文件头。',
    );
  }
  const expected =
    result.kind === 'video'
      ? { extension: '.mp4', mimeType: 'video/mp4' }
      : isOriginalAac
        ? { extension: '.m4a', mimeType: 'audio/mp4' }
        : { extension: '.mp3', mimeType: 'audio/mpeg' };
  if (result.extension !== expected.extension || result.mimeType !== expected.mimeType) {
    throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '标准分轨扩展名与 MIME 类型不一致。');
  }
  if (result.outputMode === 'original-track' && result.kind === 'audio') {
    if (
      result.verification.sourceBytesPreserved !== true ||
      !result.verification.originalAudio ||
      !expectedDigests ||
      result.sourceCodec !== result.outputCodec
    ) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '原音轨缺少逐字节保真证明。');
    }
    // Only a requested original-track save needs the deep parser. Keep all
    // checks before/after loading; a failed import must fail publication.
    const { inspectOriginalAudioTrack } = await import('./original-audio');
    const evidence = await inspectOriginalAudioTrack(file, {}, reportVerifiedChunk && ((index, digest) => {
      if (digest !== expectedDigests[index]) {
        throw mergeError('OUTPUT_VERIFY_FAILED', '保存前的音频字节与原始音轨不一致。', {
          stage: 'verify-output',
        });
      }
      reportVerifiedChunk();
    }));
    if (
      evidence.codec !== result.outputCodec ||
      JSON.stringify(evidence) !== JSON.stringify(audioProof)
    ) {
      throw mergeError(
        'OUTPUT_VERIFY_FAILED',
        '保存前再次检查时发现音频结构或内容与原始音频不一致。',
      );
    }
  } else if (result.outputMode === 'original-track') {
    const { sourceBytesPreserved, dynamicRange, originalVideoChunkSha256 } = result.verification;
    if (
      sourceBytesPreserved !== true ||
      !dynamicRange ||
      !Array.isArray(originalVideoChunkSha256) ||
      originalVideoChunkSha256.length !== Math.ceil(file.size / ORIGINAL_TRACK_CHUNK_BYTES)
    ) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '原始视频轨缺少逐字节保真证明。');
    }
    const digests = originalVideoChunkSha256;
    if (digests.some((digest) => typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest))) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '原始视频轨的分块指纹无效。');
    }
    const { extractIsoBmffDynamicRangeEvidence } = await import('../merge/isobmff-dynamic-range');
    const evidence = await extractIsoBmffDynamicRangeEvidence(file);
    if (JSON.stringify(evidence) !== JSON.stringify(dynamicRange)) {
      throw mergeError('OUTPUT_VERIFY_FAILED', '保存前再次检查时发现视频结构与原始视频不一致。');
    }
    let offset = 0;
    for (const digest of digests) {
      const end = Math.min(file.size, offset + ORIGINAL_TRACK_CHUNK_BYTES);
      const bytes = await withMergeDeadline(file.slice(offset, end).arrayBuffer(), {
        stage: 'verify-output',
      });
      if (
        bytes.byteLength !== end - offset ||
        (await withMergeDeadline(digestOriginalTrackChunk(bytes), { stage: 'verify-output' })) !== digest
      ) {
        throw mergeError('OUTPUT_VERIFY_FAILED', '保存前的视频字节与原始视频不一致。', {
          stage: 'verify-output',
        });
      }
      offset = end;
      reportVerifiedChunk?.();
    }
  }
  return expected.mimeType;
}
