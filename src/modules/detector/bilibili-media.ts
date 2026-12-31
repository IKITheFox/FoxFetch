import type {
  BilibiliAudioType,
  BilibiliDynamicRange,
  BilibiliDynamicRangeEvidence,
  BilibiliMediaRepresentation,
  BilibiliRepresentationCapabilities,
} from '../../shared/types';
import {
  classifyBilibiliDynamicRange,
  type BilibiliDynamicRangeClassification,
} from './bilibili-dynamic-range';

export type BilibiliTrackKind = 'video' | 'audio';

export interface BilibiliMediaCandidate {
  url: string;
  kind: BilibiliTrackKind;
  mime: string;
  width?: number;
  height?: number;
  duration?: number;
  size?: number;
  representation?: BilibiliMediaRepresentation;
}

export interface BilibiliManifestIdentity {
  bvid: string;
  cid?: string;
}

export interface ParsedBilibiliManifest {
  identity: BilibiliManifestIdentity;
  candidates: BilibiliMediaCandidate[];
  diagnostics: BilibiliManifestDiagnostics;
}

export interface BilibiliAdvertisedFormatDiagnostic {
  qn: number;
  description?: string;
  dynamicRange: BilibiliDynamicRange;
  dynamicRangeEvidence: BilibiliDynamicRangeEvidence[];
  capabilities: BilibiliRepresentationCapabilities;
}

export interface BilibiliManifestDiagnostics {
  advertisedFormats: BilibiliAdvertisedFormatDiagnostic[];
  advertisedFormatsTruncated?: true;
  deliveredRepresentationKeys: string[];
}

type JsonRecord = Record<string, unknown>;

const MAX_MEDIA_URL_LENGTH = 32_768;
const MAX_CANDIDATES = 256;
export const MAX_UNDELIVERED_FORMATS = 256;
const BILIBILI_MEDIA_EXTENSIONS = new Set(['flv', 'm4a', 'm4s', 'mp4']);

function asRecord(value: unknown): JsonRecord | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value == null ? [] : [value];
}

function firstRecord(...values: unknown[]): JsonRecord | undefined {
  for (const value of values) {
    const record = asRecord(value);
    if (record) return record;
  }
  return undefined;
}

function firstString(record: JsonRecord | undefined, ...keys: string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() && value.length <= MAX_MEDIA_URL_LENGTH) {
      return value.trim();
    }
  }
  return undefined;
}

function positiveNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = positiveNumber(value);
  return parsed != null && Number.isSafeInteger(parsed) ? parsed : undefined;
}

function shortString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized && normalized.length <= 256 && !/[\r\n]/u.test(normalized)
    ? normalized
    : undefined;
}

function frameRate(value: unknown): string | undefined {
  const normalized =
    typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : typeof value === 'string'
        ? value.trim()
        : '';
  if (
    !normalized ||
    normalized.length > 64 ||
    !/^\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?$/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized;
}

function normalizedFrameRate(value?: string): string {
  if (!value) return 'unknown';
  const [numeratorValue, denominatorValue] = value.split('/');
  const numerator = Number(numeratorValue);
  const denominator = denominatorValue == null ? 1 : Number(denominatorValue);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return value.toLowerCase();
  }
  return String(Math.round((numerator / denominator) * 1_000) / 1_000);
}

function dynamicRangeFor(
  representation: JsonRecord,
  qn: number | undefined,
  description: string | undefined,
  codecs: string | undefined,
): BilibiliDynamicRangeClassification {
  const raw = shortString(
    representation.dynamicRange ??
      representation.dynamic_range ??
      representation.hdrType ??
      representation.hdr_type,
  );
  return classifyBilibiliDynamicRange({
    ...(raw ? { explicit: raw } : {}),
    ...(qn == null ? {} : { qn }),
    ...(codecs ? { codecs } : {}),
    ...(description ? { description } : {}),
  });
}

function supportFormatMap(payload: JsonRecord, delivered: ReadonlySet<number>) {
  const formats = new Map<number, JsonRecord>();
  let extra = 0;
  let truncated = false;
  for (const value of asArray(payload.support_formats ?? payload.supportFormats)) {
    const record = asRecord(value);
    const qn = positiveInteger(record?.quality ?? record?.qn ?? record?.id);
    if (!record || qn == null) continue;
    if (!formats.has(qn) && !delivered.has(qn)) {
      if (extra >= MAX_UNDELIVERED_FORMATS) {
        truncated = true;
        continue;
      }
      extra++;
    }
    formats.set(qn, record);
  }
  return { formats, truncated };
}

function representationMetadata(
  representation: JsonRecord,
  kind: BilibiliTrackKind,
  support: JsonRecord | undefined,
  audioType?: BilibiliAudioType,
): BilibiliMediaRepresentation {
  const id = positiveInteger(representation.id);
  const explicitQuality = positiveInteger(representation.quality);
  const qn = explicitQuality ?? id;
  const codecid = positiveInteger(representation.codecid ?? representation.codec_id);
  const codecs = normalizedCodecList(representation.codecs);
  const rate = frameRate(representation.frameRate ?? representation.frame_rate);
  const bandwidth = positiveInteger(representation.bandwidth);
  const newDescription =
    shortString(representation.new_description ?? representation.newDescription) ??
    shortString(support?.new_description ?? support?.newDescription);
  const legacyDescription =
    shortString(representation.description) ?? shortString(support?.description);
  const description = newDescription ?? legacyDescription;
  const displayDescription =
    shortString(representation.display_desc ?? representation.displayDescription) ??
    shortString(support?.display_desc ?? support?.displayDescription);
  const superscript = shortString(representation.superscript) ?? shortString(support?.superscript);
  const dynamic = dynamicRangeFor(
    representation,
    qn,
    [description, displayDescription, superscript].filter(Boolean).join(' ') || undefined,
    codecs,
  );
  const dynamicRange = dynamic.dynamicRange;
  const identity = [
    kind,
    qn ?? id ?? 'unknown',
    codecid ?? codecs?.toLowerCase() ?? 'unknown',
    normalizedFrameRate(rate),
    dynamicRange.toLowerCase().replace(/\s+/gu, '-'),
    kind === 'audio' ? (audioType ?? 'unknown').toLowerCase() : '',
  ].join(':');
  return {
    provider: 'bilibili',
    key: `bilibili:${identity}`,
    delivery: 'dash',
    ...(id == null ? {} : { id }),
    ...(qn == null ? {} : { qn }),
    ...(explicitQuality == null ? {} : { quality: explicitQuality }),
    ...(codecid == null ? {} : { codecid }),
    ...(codecs ? { codecs } : {}),
    ...(dynamic.codecProfile ? { codecProfile: dynamic.codecProfile } : {}),
    ...(dynamic.dolbyVisionProfile == null
      ? {}
      : { dolbyVisionProfile: dynamic.dolbyVisionProfile }),
    ...(rate ? { frameRate: rate } : {}),
    ...(bandwidth == null ? {} : { bandwidth }),
    ...(description ? { description } : {}),
    ...(newDescription ? { newDescription } : {}),
    ...(displayDescription ? { displayDescription } : {}),
    ...(superscript ? { superscript } : {}),
    dynamicRange,
    dynamicRangeEvidence: dynamic.evidence,
    capabilities: {
      advertised: support != null,
      delivered: true,
      decodable: 'unknown',
      remuxable: dynamic.evidence.some((item) => item.source === 'conflict')
        ? 'unsupported'
        : 'unknown',
    },
    ...(kind === 'audio' ? { audioType: audioType ?? 'unknown' } : {}),
  };
}

export function normalizeBilibiliNumericId(value: unknown): string | undefined {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value <= 0))
    return undefined;
  const raw =
    typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/u.test(raw)) return undefined;
  const normalized = raw.replace(/^0+(?=\d)/u, '');
  return normalized !== '0' ? normalized : undefined;
}

export function normalizeBilibiliBvid(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toUpperCase();
  return /^BV[0-9A-Z]+$/u.test(normalized) ? normalized : undefined;
}

function hostnameMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** A matching host identifies possible Bilibili traffic, not a trusted URL. */
export function isBilibiliMediaHost(hostname: string): boolean {
  return hostnameMatches(hostname, 'bilivideo.com') ||
    hostnameMatches(hostname, 'bilivideo.cn') ||
    hostnameMatches(hostname, 'mountaintoys.cn') ||
    /^upos-[a-z0-9-]+\.akamaized\.net$/u.test(hostname);
}

/**
 * Bilibili currently serves UGC files from its own bilivideo domains, selected
 * mountaintoys mirrors, and narrowly named Akamai UPOS mirrors. A domain suffix
 * alone is insufficient for the third-party CDNs, so every accepted URL must
 * also use the immutable UGC media path and a known media extension.
 */
export function isAllowedBilibiliMediaUrl(value: string): boolean {
  if (!value || value.length > MAX_MEDIA_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const hostname = url.hostname.toLowerCase();
    if (!isBilibiliMediaHost(hostname)) return false;

    const pathname = url.pathname.toLowerCase();
    const extension = /\.([a-z0-9]{1,8})$/u.exec(pathname)?.[1];
    if (!extension || !BILIBILI_MEDIA_EXTENSIONS.has(extension)) return false;
    return /^\/(?:upgcxcode\/|ugc\/|v1\/resource\/)/u.test(pathname);
  } catch {
    return false;
  }
}

export function isBilibiliPlayurlApiUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      url.hostname.toLowerCase() === 'api.bilibili.com' &&
      /^\/x\/player\/(?:wbi\/)?playurl$/u.test(url.pathname) &&
      normalizeBilibiliBvid(url.searchParams.get('bvid')) != null &&
      normalizeBilibiliNumericId(url.searchParams.get('cid')) != null
    );
  } catch {
    return false;
  }
}

function normalizedCodecList(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  if (
    !normalized ||
    normalized.length > 192 ||
    !/^[A-Za-z0-9._-]+(?:\s*,\s*[A-Za-z0-9._-]+)*$/u.test(normalized)
  ) {
    return undefined;
  }
  return normalized.replace(/\s*,\s*/gu, ', ');
}

function mediaMimeForUrl(
  url: string,
  kind: BilibiliTrackKind,
  delivery: 'dash' | 'durl',
  declared?: string,
  codecs?: unknown,
): string {
  const normalized = declared?.trim();
  // A durl is a progressive A/V resource. The audio codec marker lets the
  // product layer distinguish it from a video-only DASH representation.
  const base =
    normalized?.toLowerCase().startsWith(`${kind}/`) && normalized.length <= 256
      ? normalized
      : kind === 'audio'
        ? 'audio/mp4'
        : delivery === 'dash'
          ? 'video/mp4'
          : /\.flv$/iu.test(new URL(url).pathname)
            ? 'video/x-flv; codecs="mp4a"'
            : 'video/mp4; codecs="mp4a"';
  if (/;\s*codecs\s*=/iu.test(base)) return base;
  const codecList = normalizedCodecList(codecs);
  return codecList ? `${base}; codecs="${codecList}"` : base;
}

// Preserve the original slot numbering, including missing and duplicate
// addresses. Avoid copying both mirror arrays before the first admission.
function* mediaSources(record: JsonRecord, dash: boolean): Generator<unknown> {
  if (dash) {
    yield record.baseUrl;
    yield record.base_url;
  } else {
    yield record.url;
  }
  yield* asList(record.backupUrl);
  yield* asList(record.backup_url);
}

interface PendingVideoSource {
  record: JsonRecord;
  candidate: BilibiliMediaCandidate;
  sourceIndex: number;
}

// Check again on resumption: the caller can spend the remaining slots on
// mirrors. A check inside its loop would already have fetched the next item.
function* reserveValues(values: Iterable<unknown>, budget: { remaining: number }) {
  if (budget.remaining <= 0) return;
  for (const value of values) {
    budget.remaining--;
    yield value;
    if (budget.remaining <= 0) return;
  }
}

function appendRepresentation(
  output: BilibiliMediaCandidate[],
  seen: Set<string>,
  value: unknown,
  kind: BilibiliTrackKind,
  duration?: number,
  pendingVideo?: PendingVideoSource[],
  audioType?: BilibiliAudioType,
  reserve?: { remaining: number },
): void {
  const representation = asRecord(value);
  if (!representation) return;
  const declaredMime = firstString(representation, 'mimeType', 'mime_type');
  const width = kind === 'video' ? positiveInteger(representation.width) : undefined;
  const height = kind === 'video' ? positiveInteger(representation.height) : undefined;
  const size = positiveInteger(representation.contentLength ?? representation.content_length);
  let metadata: BilibiliMediaRepresentation | undefined;
  let sourceIndex = -1;
  const sources = mediaSources(representation, true);
  for (const rawUrl of reserve ? reserveValues(sources, reserve) : sources) {
    sourceIndex++;
    if (typeof rawUrl !== 'string') continue;
    const url = rawUrl.trim();
    if (!url || url.length > MAX_MEDIA_URL_LENGTH) continue;
    const key = `${kind}\u0000${url}`;
    if (seen.has(key) || !isAllowedBilibiliMediaUrl(url)) continue;
    const mime = mediaMimeForUrl(url, kind, 'dash', declaredMime, representation.codecs);
    if (reserve && (mime.length > 256 || /[\r\n]/u.test(mime))) continue;
    seen.add(key);
    const candidate: BilibiliMediaCandidate = {
      url,
      kind,
      mime,
      ...(width == null ? {} : { width }),
      ...(height == null ? {} : { height }),
      ...(duration == null ? {} : { duration }),
      ...(size == null ? {} : { size }),
    };
    if (pendingVideo) {
      pendingVideo.push({ record: representation, candidate, sourceIndex });
    } else {
      metadata ??= representationMetadata(representation, kind, undefined, audioType);
      candidate.representation = { ...metadata, sourceIndex };
    }
    output.push(candidate);
    if (output.length >= MAX_CANDIDATES) return;
  }
}

function appendDurl(
  output: BilibiliMediaCandidate[],
  seen: Set<string>,
  value: unknown,
  fallbackDuration?: number,
): void {
  const entries = asArray(value);
  for (const [index, item] of entries.entries()) {
    const record = asRecord(item);
    if (!record) continue;
    const itemDurationMs = positiveNumber(record.length);
    const duration = itemDurationMs == null ? fallbackDuration : itemDurationMs / 1_000;
    const size = positiveInteger(record.size);
    const quality = positiveInteger(record.quality);
    const metadata: BilibiliMediaRepresentation = {
      provider: 'bilibili',
      key: `bilibili:durl:${quality ?? 'unknown'}:${index}`,
      delivery: 'durl',
      ...(quality == null ? {} : { qn: quality, quality }),
      audioType: 'AAC',
      dynamicRange: 'SDR',
      dynamicRangeEvidence: [{ source: 'default-sdr', range: 'SDR' }],
      capabilities: {
        advertised: false,
        delivered: true,
        decodable: 'unknown',
        remuxable: 'unknown',
      },
    };
    let sourceIndex = -1;
    for (const rawUrl of mediaSources(record, false)) {
      sourceIndex++;
      if (typeof rawUrl !== 'string') continue;
      const url = rawUrl.trim();
      if (!url || url.length > MAX_MEDIA_URL_LENGTH) continue;
      const key = `video\u0000${url}`;
      if (seen.has(key) || !isAllowedBilibiliMediaUrl(url)) continue;
      seen.add(key);
      output.push({
        url,
        kind: 'video',
        mime: mediaMimeForUrl(url, 'video', 'durl'),
        ...(duration == null ? {} : { duration }),
        ...(size == null ? {} : { size }),
        representation: { ...metadata, sourceIndex },
      });
      if (output.length >= MAX_CANDIDATES) return;
    }
  }
}

/** Parse and sanitize one Bilibili playurl-style response. */
export function parseBilibiliMediaManifest(
  value: unknown,
  expected: BilibiliManifestIdentity,
): ParsedBilibiliManifest | undefined {
  const envelope = asRecord(value);
  if (!envelope) return undefined;
  const payload = firstRecord(envelope.data, envelope.result, envelope) ?? envelope;
  const videoInfo = firstRecord(payload.video_info, payload.videoInfo);
  // A verified request may supply missing identity, but must not hide any
  // explicit malformed or conflicting response declaration.
  const claimedBvids = [envelope.bvid, payload.bvid, videoInfo?.bvid]
    .filter((bvid) => bvid != null)
    .map(normalizeBilibiliBvid);
  if (claimedBvids.some((bvid) => bvid == null) || new Set(claimedBvids).size > 1)
    return undefined;
  const explicitBvid = claimedBvids[0];
  if (explicitBvid && explicitBvid !== expected.bvid) return undefined;
  // Missing identity can be supplied by a verified request. An explicit
  // invalid/conflicting identity cannot be treated as missing after rounding.
  const claimedCids = [envelope.cid, payload.cid, videoInfo?.cid]
    .filter((cid) => cid != null)
    .map(normalizeBilibiliNumericId);
  if (claimedCids.some((cid) => cid == null) || new Set(claimedCids).size > 1)
    return undefined;
  const explicitCid = claimedCids[0];
  if (expected.cid && explicitCid && expected.cid !== explicitCid) return undefined;
  const cid = expected.cid ?? explicitCid;

  const durationMs = positiveNumber(
    payload.timelength ?? videoInfo?.timelength ?? envelope.timelength,
  );
  const dash = firstRecord(payload.dash, videoInfo?.dash);
  const pendingVideo: PendingVideoSource[] = [];
  const duration =
    durationMs != null ? durationMs / 1_000 : (positiveNumber(dash?.duration) ?? undefined);
  const candidates: BilibiliMediaCandidate[] = [];
  const seen = new Set<string>();
  if (dash) {
    for (const representation of asArray(dash.video)) {
      appendRepresentation(candidates, seen, representation, 'video', duration, pendingVideo);
      if (candidates.length >= MAX_CANDIDATES) break;
    }
    // Only a second address from the same physical representation can
    // yield its slot. Never sacrifice a distinct video to guess an audio URL.
    let mirror = -1;
    if (pendingVideo.length === MAX_CANDIDATES) {
      for (let i = pendingVideo.length - 1; i > 0; i--) {
        if (pendingVideo[i]!.record === pendingVideo[i - 1]!.record) {
          mirror = i;
          break;
        }
      }
    }
    const held = mirror >= 0 ? candidates.splice(mirror, 1)[0] : undefined;
    const reserve = held ? { remaining: MAX_CANDIDATES } : undefined;
    const audioField = (record: JsonRecord | undefined, name: string) =>
      held && record ? Object.getOwnPropertyDescriptor(record, name)?.value : record?.[name];
    try {
      for (const type of ['AAC', 'Dolby', 'FLAC'] as const) {
        if (candidates.length >= MAX_CANDIDATES || (reserve && reserve.remaining <= 0)) break;
        const tracks = type === 'AAC'
          ? asArray(audioField(dash, 'audio'))
          : asList(audioField(asRecord(audioField(dash, type === 'Dolby' ? 'dolby' : 'flac')), 'audio'));
        for (const representation of reserve ? reserveValues(tracks, reserve) : tracks) {
          if (reserve && reserve.remaining <= 0) break;
          appendRepresentation(candidates, seen, representation, 'audio', duration, undefined, type, reserve);
          if (candidates.length >= MAX_CANDIDATES) break;
        }
      }
    } catch (error) {
      if (!held) throw error;
    }
    if (held) {
      if (candidates.length === MAX_CANDIDATES) pendingVideo.splice(mirror, 1);
      else candidates.splice(mirror, 0, held);
    }
  }
  if (candidates.length < MAX_CANDIDATES) appendDurl(candidates, seen, payload.durl, duration);
  // Only admitted video sources need support metadata. Scan the entire list
  // for late matches and overrides without retaining every unrelated quality.
  const deliveredQns = new Set<number>();
  for (const { record } of pendingVideo) {
    const qn = positiveInteger(record.quality) ?? positiveInteger(record.id);
    if (qn != null) deliveredQns.add(qn);
  }
  for (const c of candidates) {
    if (c.kind === 'video' && c.representation?.qn != null) deliveredQns.add(c.representation.qn);
  }
  const { formats: supportFormats, truncated } = supportFormatMap(payload, deliveredQns);
  let previous: JsonRecord | undefined;
  let metadata: BilibiliMediaRepresentation | undefined;
  for (const { record, candidate, sourceIndex } of pendingVideo) {
    if (!metadata || previous !== record) {
      const qn = positiveInteger(record.quality) ?? positiveInteger(record.id);
      metadata = representationMetadata(record, 'video', qn == null ? undefined : supportFormats.get(qn));
      previous = record;
    }
    candidate.representation = { ...metadata, sourceIndex };
  }
  const identity = { bvid: expected.bvid, ...(cid ? { cid } : {}) };
  const deliveredKeys = new Set(
    candidates
      .filter((candidate) => candidate.kind === 'video')
      .map((candidate) => candidate.representation?.key)
      .filter((key): key is string => Boolean(key)),
  );
  const advertisedFormats = [...supportFormats.entries()].map(
    ([qn, support]): BilibiliAdvertisedFormatDiagnostic => {
      const description =
        shortString(support.new_description ?? support.newDescription) ??
        shortString(support.description) ??
        shortString(support.display_desc ?? support.displayDescription);
      const dynamic = classifyBilibiliDynamicRange({
        qn,
        ...(description ? { description } : {}),
      });
      return {
        qn,
        ...(description ? { description } : {}),
        dynamicRange: dynamic.dynamicRange,
        dynamicRangeEvidence: dynamic.evidence,
        capabilities: {
          advertised: true,
          delivered: deliveredQns.has(qn),
          decodable: 'unknown',
          remuxable:
            dynamic.evidence.some((item) => item.source === 'conflict') ||
            (dynamic.dynamicRange === 'Dolby Vision' && !deliveredQns.has(qn))
              ? 'unsupported'
              : 'unknown',
        },
      };
    },
  );
  return {
    identity,
    candidates: candidates.map((candidate) => ({
      ...candidate,
      ...(candidate.representation
        ? { representation: { ...candidate.representation, ...identity } }
        : {}),
    })),
    diagnostics: {
      advertisedFormats,
      ...(truncated ? { advertisedFormatsTruncated: true as const } : {}),
      deliveredRepresentationKeys: [...deliveredKeys],
    },
  };
}

function readUint32(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.byteLength) return undefined;
  return (
    bytes[offset]! * 0x1000000 +
    bytes[offset + 1]! * 0x10000 +
    bytes[offset + 2]! * 0x100 +
    bytes[offset + 3]!
  );
}

function boxType(bytes: Uint8Array, offset: number): string | undefined {
  if (offset < 0 || offset + 4 > bytes.byteLength) return undefined;
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  );
}

/**
 * Determine an ISO-BMFF track from its initialization bytes. This walks actual
 * box boundaries and reads the hdlr handler_type field; it never guesses from
 * Bilibili's numeric representation id or scans arbitrary media payload bytes.
 */
export function sniffIsoBmffTrackKind(
  input: ArrayBuffer | ArrayBufferView,
): BilibiliTrackKind | 'muxed' | undefined {
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  const handlers = new Set<BilibiliTrackKind>();
  const containers = new Set(['moov', 'trak', 'mdia']);

  const visit = (start: number, limit: number, depth: number): void => {
    if (depth > 8 || start < 0 || limit > bytes.byteLength) return;
    let offset = start;
    while (offset + 8 <= limit) {
      const size32 = readUint32(bytes, offset);
      const type = boxType(bytes, offset + 4);
      if (size32 == null || !type) return;
      let headerSize = 8;
      let size = size32;
      if (size32 === 1) {
        if (offset + 16 > limit) return;
        const high = readUint32(bytes, offset + 8);
        const low = readUint32(bytes, offset + 12);
        if (high == null || low == null || high > 0x1fffff) return;
        size = high * 0x100000000 + low;
        headerSize = 16;
      } else if (size32 === 0) {
        size = limit - offset;
      }
      if (size < headerSize || offset + size > limit) return;
      const payloadStart = offset + headerSize;
      if (type === 'hdlr' && payloadStart + 12 <= offset + size) {
        const handler = boxType(bytes, payloadStart + 8);
        if (handler === 'vide') handlers.add('video');
        else if (handler === 'soun') handlers.add('audio');
      } else if (containers.has(type)) {
        visit(payloadStart, offset + size, depth + 1);
      }
      offset += size;
    }
  };

  visit(0, bytes.byteLength, 0);
  if (handlers.size === 2) return 'muxed';
  return handlers.values().next().value as BilibiliTrackKind | undefined;
}
