import type { BilibiliDynamicRange, BilibiliDynamicRangeEvidence } from '../../shared/types';

export interface BilibiliDynamicRangeClassification {
  dynamicRange: BilibiliDynamicRange;
  evidence: BilibiliDynamicRangeEvidence[];
  codecProfile?: string;
  dolbyVisionProfile?: number;
}

export interface BilibiliDynamicRangeInput {
  explicit?: string;
  qn?: number;
  codecs?: string;
  description?: string;
  initialization?: BilibiliIsoBmffDynamicRange;
}

export interface BilibiliIsoBmffDynamicRange {
  dynamicRange: 'HDR' | 'Dolby Vision';
  evidence: BilibiliDynamicRangeEvidence;
  dolbyVisionProfile?: number;
}

function boundedDetail(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\s+/gu, ' ');
  return normalized && normalized.length <= 128 ? normalized : normalized?.slice(0, 128);
}

function rangeFromText(value: string | undefined): BilibiliDynamicRange | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (/dolby[\s_-]*vision|\bdovi\b|杜比视界/u.test(normalized)) return 'Dolby Vision';
  if (/(?:^|\W)hdr(?:10(?:\+)?|vivid)?(?:\W|$)|(?:^|\W)(?:pq|hlg)(?:\W|$)|真彩/u.test(normalized)) {
    return 'HDR';
  }
  if (/(?:^|\W)sdr(?:\W|$)/u.test(normalized)) return 'SDR';
  if (/unknown|未知/u.test(normalized)) return 'unknown';
  return undefined;
}

export function primaryBilibiliCodecProfile(codecs?: string): string | undefined {
  const primary = codecs
    ?.split(',')
    .map((codec) => codec.trim())
    .find(Boolean);
  return boundedDetail(primary);
}

export function dolbyVisionProfileFromCodec(codecs?: string): number | undefined {
  for (const codec of codecs?.split(',') ?? []) {
    const match = /^(?:dvh1|dvhe)\.(\d{1,2})(?:\.|$)/iu.exec(codec.trim());
    if (!match?.[1]) continue;
    const profile = Number(match[1]);
    if (Number.isInteger(profile) && profile >= 0 && profile <= 127) return profile;
  }
  return undefined;
}

function codecDynamicRange(codecs?: string): BilibiliDynamicRange | undefined {
  return (codecs?.split(',') ?? []).some((codec) => /^(?:dvh1|dvhe)(?:\.|$)/iu.test(codec.trim()))
    ? 'Dolby Vision'
    : undefined;
}

function evidence(
  source: BilibiliDynamicRangeEvidence['source'],
  range: BilibiliDynamicRange | undefined,
  detail?: string,
): BilibiliDynamicRangeEvidence | undefined {
  const normalizedDetail = boundedDetail(detail);
  return range
    ? { source, range, ...(normalizedDetail ? { detail: normalizedDetail } : {}) }
    : undefined;
}

/**
 * Classify a delivered representation from independent evidence in descending
 * trust order. Contradictory evidence is never silently resolved to a premium
 * format: it becomes `unknown`, so product and remux policy can fail closed.
 */
export function classifyBilibiliDynamicRange(
  input: BilibiliDynamicRangeInput,
): BilibiliDynamicRangeClassification {
  const codecProfile = primaryBilibiliCodecProfile(input.codecs);
  const codecRange = codecDynamicRange(input.codecs);
  const collected = [
    evidence('explicit-field', rangeFromText(input.explicit), input.explicit),
    evidence(
      'quality-number',
      input.qn === 126 ? 'Dolby Vision' : input.qn === 125 ? 'HDR' : undefined,
      input.qn == null ? undefined : `qn=${input.qn}`,
    ),
    evidence('codec', codecRange, codecProfile),
    input.initialization?.evidence,
    evidence('official-description', rangeFromText(input.description), input.description),
  ].filter((item): item is BilibiliDynamicRangeEvidence => item != null);

  const decisiveRanges = new Set(
    collected.map((item) => item.range).filter((range) => range !== 'unknown'),
  );
  if (decisiveRanges.size > 1) {
    const dolbyVisionProfile =
      dolbyVisionProfileFromCodec(input.codecs) ?? input.initialization?.dolbyVisionProfile;
    return {
      dynamicRange: 'unknown',
      evidence: [
        ...collected,
        {
          source: 'conflict',
          range: 'unknown',
          detail: [...decisiveRanges].join(' / '),
        },
      ],
      ...(codecProfile ? { codecProfile } : {}),
      ...(dolbyVisionProfile == null ? {} : { dolbyVisionProfile }),
    };
  }

  const dynamicRange =
    collected.find((item) => item.range !== 'unknown')?.range ??
    (collected.some((item) => item.range === 'unknown') ? 'unknown' : 'SDR');
  const finalEvidence =
    collected.length > 0
      ? collected
      : ([{ source: 'default-sdr', range: 'SDR' }] satisfies BilibiliDynamicRangeEvidence[]);
  const dolbyVisionProfile =
    dolbyVisionProfileFromCodec(input.codecs) ?? input.initialization?.dolbyVisionProfile;
  return {
    dynamicRange,
    evidence: finalEvidence,
    ...(codecProfile ? { codecProfile } : {}),
    ...(dolbyVisionProfile == null ? {} : { dolbyVisionProfile }),
  };
}

// Big-endian FourCCs for the bounded initialization hint scan.
const DVCC = 0x64766343;
const DVVC = 0x64767643;
const DVWC = 0x64767743;
const COLR = 0x636f6c72;
const NCLX = 0x6e636c78;
const NCLC = 0x6e636c63;

/**
 * Inspect an ISO-BMFF initialization segment for Dolby Vision configuration or
 * BT.2020 + PQ/HLG `colr` metadata. This is diagnostic evidence only; it never
 * manufactures a representation URL or claims the output muxer preserves it.
 */
export function sniffBilibiliIsoBmffDynamicRange(
  input: ArrayBuffer | ArrayBufferView,
): BilibiliIsoBmffDynamicRange | undefined {
  const view = ArrayBuffer.isView(input)
    ? new DataView(input.buffer, input.byteOffset, input.byteLength)
    : new DataView(input);
  let hdr: BilibiliIsoBmffDynamicRange | undefined;
  // Nested boxes can start at any alignment. Keep the first HDR hint while
  // looking for a higher-priority Dolby marker, without retaining a box list.
  for (let offset = 0; offset + 8 <= view.byteLength; offset++) {
    const type = view.getUint32(offset + 4);
    if (type !== DVCC && type !== DVVC && type !== DVWC && (type !== COLR || hdr)) continue;
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > view.byteLength) continue;
    const payload = offset + 8;
    if (type !== COLR) {
      // Even a short marker warrants caution. Never infer its profile from
      // the next box or treat this hint as proof of a usable configuration.
      return {
        dynamicRange: 'Dolby Vision',
        evidence: {
          source: 'initialization-segment',
          range: 'Dolby Vision',
          detail: type === DVCC ? 'dvcC' : type === DVVC ? 'dvvC' : 'dvwC',
        },
        ...(size >= 11 ? { dolbyVisionProfile: view.getUint8(payload + 2) >> 1 } : {}),
      };
    }
    // Both carry a four-byte type and three 16-bit values. nclx also
    // requires the full-range byte within this box's declared boundary.
    if (size < 18) continue;
    const colourType = view.getUint32(payload);
    if (colourType !== NCLC && !(colourType === NCLX && size >= 19)) continue;
    const colourPrimaries = view.getUint16(payload + 4);
    const transferCharacteristics = view.getUint16(payload + 6);
    if (
      colourPrimaries === 9 &&
      (transferCharacteristics === 16 || transferCharacteristics === 18)
    ) {
      hdr = {
        dynamicRange: 'HDR',
        evidence: {
          source: 'initialization-segment',
          range: 'HDR',
          detail: `colr:bt2020:${transferCharacteristics === 16 ? 'pq' : 'hlg'}`,
        },
      };
    }
  }
  return hdr;
}
