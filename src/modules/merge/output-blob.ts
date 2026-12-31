import { mergeError } from './errors';
import type { CompletedRemux, MergeContainer } from './types';

/** Exact equality for packet payloads and saved-file readback, without copying. */
export function equalMergeBytes(left: Uint8Array, right: Uint8Array): boolean {
  const length = left.byteLength;
  if (length !== right.byteLength) return false;
  let offset = 0;
  if (length >= 256) {
    const a = new DataView(left.buffer, left.byteOffset, length);
    const b = new DataView(right.buffer, right.byteOffset, length);
    const limit = length - length % 4;
    for (; offset < limit; offset += 4) {
      if (a.getUint32(offset, true) !== b.getUint32(offset, true)) return false;
    }
  }
  for (; offset < length; offset++) {
    if (left[offset] !== right[offset]) return false;
  }
  return true;
}

const CONTAINER_METADATA = {
  mp4: { extension: '.mp4', mimeType: 'video/mp4' },
  webm: { extension: '.webm', mimeType: 'video/webm' },
  mkv: { extension: '.mkv', mimeType: 'video/x-matroska' },
} as const satisfies Record<
  MergeContainer,
  { extension: CompletedRemux['plan']['extension']; mimeType: CompletedRemux['plan']['mimeType'] }
>;

function hasMp4Signature(header: Uint8Array): boolean {
  return (
    header.byteLength >= 8 &&
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70
  );
}

function hasEbmlSignature(header: Uint8Array): boolean {
  return (
    header.byteLength >= 4 &&
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  );
}

/**
 * Re-establish the verified container MIME at the native-download boundary.
 *
 * OPFS derives a File's type from its private temporary filename. The merge
 * host intentionally uses a `.partial` name, which Chromium can expose as
 * `text/plain`; passing that File directly to createObjectURL makes Chrome
 * replace a requested `.mp4` filename with `.txt`. Blob.slice changes only
 * metadata and keeps the OPFS-backed bytes without rebuilding the media in
 * memory.
 */
export async function prepareVerifiedMergeDownloadBlob(
  file: Blob,
  result: CompletedRemux,
): Promise<Blob> {
  const requireVerified = () => {
    if (result?.status !== 'completed' || result.verification?.valid !== true ||
        result.plan?.mode !== 'packet-copy') {
      throw mergeError('OUTPUT_VERIFY_FAILED', '未收到已验证的合并文件。', {
        reason: 'OUTPUT_READBACK_FAILED',
        stage: 'verify-output',
        canDownloadSeparately: true,
      });
    }
  };
  requireVerified();
  const { container, extension, mimeType } = result.plan;
  const sizeBytes = result.verification.sizeBytes;
  const metadata = CONTAINER_METADATA[container];
  if (
    !Object.hasOwn(CONTAINER_METADATA, container) || !metadata ||
    extension !== metadata.extension ||
    mimeType !== metadata.mimeType
  ) {
    throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '合并结果的容器、扩展名与 MIME 类型不一致。');
  }

  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0 ||
    file.size !== sizeBytes
  ) {
    throw mergeError('OUTPUT_SIZE_MISMATCH', '合并输出大小与验证结果不一致。');
  }

  const header = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  // Do not combine an earlier MIME decision with a later container/size
  // revision while the private header read is pending. Reject the changed
  // verification rather than publishing a Blob with mixed-version metadata.
  requireVerified();
  if (header.byteLength !== Math.min(sizeBytes, 16) ||
      file.size !== sizeBytes || result.verification.sizeBytes !== sizeBytes)
    throw mergeError('OUTPUT_SIZE_MISMATCH', '读取期间合并输出的验证大小发生变化。');
  if (
    result.plan.container !== container ||
    result.plan.extension !== extension ||
    result.plan.mimeType !== mimeType
  ) {
    throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '读取期间合并输出的容器信息发生变化。');
  }
  const validSignature =
    container === 'mp4' ? hasMp4Signature(header) : hasEbmlSignature(header);
  if (!validSignature) {
    throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '合并输出的文件头与目标容器不一致。');
  }

  const typed = file.slice(0, sizeBytes, metadata.mimeType);
  if (typed.size !== sizeBytes || typed.type !== metadata.mimeType) {
    throw mergeError('OUTPUT_SIGNATURE_MISMATCH', '无法为已验证媒体建立正确的下载 MIME 类型。');
  }
  return typed;
}
