import type { MergeJobSeed } from '../../shared/types';
import type { MediaProduct, MediaProductTrack } from '../media-products/media-products';
import {
  readBilibiliSourceIdentity,
  type BilibiliSourceIdentity,
} from '../media-products/bilibili-source-identity';

export interface BilibiliJobOwner {
  id: string;
  createdAt: number;
  tabId: number;
  pageUrl: string;
  mediaEpoch: number;
  videoTrackId: string;
  audioTrackId: string;
}

export interface BilibiliJobIdentity {
  version: 2;
  documentId: string;
  /** Remains checkable after terminal records have released private URLs. */
  owner: BilibiliJobOwner;
  video: BilibiliSourceIdentity;
  audio: BilibiliSourceIdentity;
  /** SHA-256 of exact sources, request contexts, selected representations and owner. */
  sourcesSha256: string;
}

export const BILIBILI_SOURCE_RESELECT_MESSAGE =
  '此任务的媒体来源无法验证，请从当前视频重新选择画质和音轨。历史记录和已保存文件未删除。';

function record(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function isBilibiliMergeJob(job: Partial<MergeJobSeed>): boolean {
  if (
    job.bilibiliIdentity !== undefined ||
    job.videoStreamIdentity?.startsWith('bilibili:') ||
    job.audioStreamIdentity?.startsWith('bilibili:')
  )
    return true;
  return [job.ownerPageUrl, job.videoContext?.pageUrl, job.audioContext?.pageUrl].some((raw) => {
    if (!raw) return false;
    try {
      const host = new URL(raw).hostname;
      return host === 'bilibili.com' || host.endsWith('.bilibili.com');
    } catch {
      return false;
    }
  });
}

/** Reconstruct only the canonical versioned proof. Extra fields, malformed
 * tuples and old basename identities are not silently upgraded. */
function canonicalProof(value: unknown): BilibiliSourceIdentity | undefined {
  if (
    !record(value) ||
    value.version !== 2 ||
    (value.kind !== 'video' && value.kind !== 'audio') ||
    typeof value.representationIdentity !== 'string' ||
    value.representationIdentity.length > 66_000 ||
    typeof value.streamIdentity !== 'string' ||
    value.streamIdentity.length > 33_000 ||
    Object.keys(value).sort().join(',') !==
      'basis,kind,representationIdentity,streamIdentity,version'
  )
    return undefined;
  try {
    const tuple: unknown = JSON.parse(value.representationIdentity);
    if (
      !Array.isArray(tuple) ||
      tuple[0] !== 'bilibili' ||
      tuple[1] !== 2 ||
      tuple[3] !== value.kind
    )
      return undefined;
    let derived: BilibiliSourceIdentity | undefined;
    if (
      tuple[2] === 'path' &&
      tuple.length === 5 &&
      typeof tuple[4] === 'string' &&
      tuple[4].startsWith('/')
    ) {
      derived = readBilibiliSourceIdentity({
        kind: value.kind,
        url: `https://bilivideo.com${tuple[4]}`,
      });
    } else if (
      tuple[2] === 'provider' &&
      tuple.length === 8 &&
      typeof tuple[4] === 'string' &&
      typeof tuple[5] === 'string' &&
      (tuple[6] === 'dash' || tuple[6] === 'durl') &&
      typeof tuple[7] === 'string'
    ) {
      derived = readBilibiliSourceIdentity({
        kind: value.kind,
        url: 'https://bilivideo.com/identity-1.m4s',
        representation: {
          provider: 'bilibili',
          bvid: tuple[4],
          cid: tuple[5],
          delivery: tuple[6],
          key: tuple[7],
        },
      });
    }
    return derived &&
      derived.basis === value.basis &&
      derived.streamIdentity === value.streamIdentity &&
      derived.representationIdentity === value.representationIdentity
      ? derived
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseBilibiliJobIdentity(value: unknown): BilibiliJobIdentity | undefined {
  if (
    !record(value) ||
    value.version !== 2 ||
    typeof value.documentId !== 'string' ||
    !/^[\w-]{1,256}$/u.test(value.documentId) ||
    typeof value.sourcesSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(value.sourcesSha256) ||
    Object.keys(value).sort().join(',') !== 'audio,documentId,owner,sourcesSha256,version,video'
  )
    return undefined;
  const video = canonicalProof(value.video),
    audio = canonicalProof(value.audio);
  const owner = parseOwner(value.owner);
  if (
    !owner ||
    !video ||
    !audio ||
    video.kind !== 'video' ||
    audio.kind !== 'audio' ||
    video.streamIdentity !== audio.streamIdentity
  )
    return undefined;
  return {
    version: 2,
    documentId: value.documentId,
    owner,
    video,
    audio,
    sourcesSha256: value.sourcesSha256,
  };
}

function sameProof(a: BilibiliSourceIdentity | undefined, b: BilibiliSourceIdentity): boolean {
  return (
    a?.version === 2 &&
    a.kind === b.kind &&
    a.basis === b.basis &&
    a.streamIdentity === b.streamIdentity &&
    a.representationIdentity === b.representationIdentity
  );
}

function locations(job: MergeJobSeed, kind: 'video' | 'audio') {
  const url = kind === 'video' ? job.videoUrl : job.audioUrl;
  const declaredMimeType = kind === 'video' ? job.videoMimeType : job.audioMimeType;
  return [
    { url, ...(declaredMimeType ? { declaredMimeType } : {}) },
    ...(kind === 'video' ? (job.videoSources ?? []) : (job.audioSources ?? [])),
  ];
}

function ownsSources(
  job: MergeJobSeed,
  track: MediaProductTrack,
  proof: BilibiliSourceIdentity,
): boolean {
  const candidates = locations(job, proof.kind);
  if (
    candidates.length > 16 ||
    new Set(candidates.map((item) => item.url)).size !== candidates.length ||
    track.kind !== proof.kind ||
    !sameProof(track.bilibiliIdentity, proof)
  )
    return false;
  return candidates.every((candidate) => {
    const sources = track.sources.filter((source) => source.url === candidate.url);
    return (
      sources.length > 0 &&
      sources.every(
        (source) =>
          source.downloadable &&
          sameProof(readBilibiliSourceIdentity(source), proof) &&
          (candidate.declaredMimeType === undefined || candidate.declaredMimeType === source.mime),
      )
    );
  });
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!record(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .filter((key) => item[key] !== undefined)
        .map((key) => [key, item[key]]),
    );
  });
}

async function sourceHash(
  job: MergeJobSeed,
  identity: Omit<BilibiliJobIdentity, 'sourcesSha256'>,
): Promise<string> {
  const snapshot = canonicalJson({
    identity,
    id: job.id,
    createdAt: job.createdAt,
    ownerTabId: job.ownerTabId,
    ownerPageUrl: job.ownerPageUrl,
    ownerMediaEpoch: job.ownerMediaEpoch,
    videoStreamIdentity: job.videoStreamIdentity,
    audioStreamIdentity: job.audioStreamIdentity,
    repeatSelection: job.repeatSelection,
    video: locations(job, 'video'),
    audio: locations(job, 'audio'),
    videoContext: job.videoContext,
    audioContext: job.audioContext,
    videoDynamicRange: job.videoDynamicRange,
    videoDynamicRangeRemuxable: job.videoDynamicRangeRemuxable,
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function boundedId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    Array.from(value).every((character) => {
      const code = character.charCodeAt(0);
      return code > 31 && code !== 127;
    })
  );
}

function validOwnerPage(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 32_768) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      !url.username &&
      !url.password &&
      (url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com'))
    );
  } catch {
    return false;
  }
}

function validOwner(job: MergeJobSeed): boolean {
  return (
    Number.isSafeInteger(job.ownerTabId) &&
    Number(job.ownerTabId) > 0 &&
    Number.isSafeInteger(job.ownerMediaEpoch) &&
    Number(job.ownerMediaEpoch) >= 0 &&
    validOwnerPage(job.ownerPageUrl) &&
    boundedId(job.id) &&
    Number.isFinite(job.createdAt) &&
    job.createdAt >= 0
  );
}

function parseOwner(value: unknown): BilibiliJobOwner | undefined {
  if (
    !record(value) ||
    Object.keys(value).sort().join(',') !==
      'audioTrackId,createdAt,id,mediaEpoch,pageUrl,tabId,videoTrackId' ||
    !boundedId(value.id) ||
    !boundedId(value.videoTrackId) ||
    !boundedId(value.audioTrackId) ||
    typeof value.createdAt !== 'number' ||
    !Number.isFinite(value.createdAt) ||
    value.createdAt < 0 ||
    typeof value.tabId !== 'number' ||
    !Number.isSafeInteger(value.tabId) ||
    value.tabId <= 0 ||
    typeof value.mediaEpoch !== 'number' ||
    !Number.isSafeInteger(value.mediaEpoch) ||
    value.mediaEpoch < 0 ||
    !validOwnerPage(value.pageUrl)
  )
    return undefined;
  return {
    id: value.id,
    createdAt: value.createdAt,
    tabId: value.tabId,
    pageUrl: value.pageUrl,
    mediaEpoch: value.mediaEpoch,
    videoTrackId: value.videoTrackId,
    audioTrackId: value.audioTrackId,
  };
}

function ownerOf(job: MergeJobSeed): BilibiliJobOwner | undefined {
  return parseOwner({
    id: job.id,
    createdAt: job.createdAt,
    tabId: job.ownerTabId,
    pageUrl: job.ownerPageUrl,
    mediaEpoch: job.ownerMediaEpoch,
    videoTrackId: job.repeatSelection?.videoTrackId,
    audioTrackId: job.repeatSelection?.audioTrackId,
  });
}

function identityMatchesJob(job: MergeJobSeed, proof: BilibiliJobIdentity): boolean {
  const owner = ownerOf(job);
  return (
    !!owner &&
    canonicalJson(owner) === canonicalJson(proof.owner) &&
    job.videoStreamIdentity === proof.video.streamIdentity &&
    job.audioStreamIdentity === proof.audio.streamIdentity
  );
}

export function bilibiliIdentityMatchesJob(job: MergeJobSeed): boolean {
  const proof = parseBilibiliJobIdentity(job.bilibiliIdentity);
  return !!proof && identityMatchesJob(job, proof);
}

export async function createBilibiliJobIdentity(
  input: MergeJobSeed,
  tracks: { videoTrack: MediaProductTrack; audioTrack: MediaProductTrack },
  documentId: string,
): Promise<BilibiliJobIdentity> {
  // Own arguments before the digest's first asynchronous boundary.
  const job = structuredClone(input);
  const video = canonicalProof(tracks.videoTrack.bilibiliIdentity);
  const audio = canonicalProof(tracks.audioTrack.bilibiliIdentity);
  const owner = ownerOf(job);
  if (
    !owner ||
    !validOwner(job) ||
    !/^[\w-]{1,256}$/u.test(documentId) ||
    !video ||
    !audio ||
    video.streamIdentity !== audio.streamIdentity ||
    job.videoStreamIdentity !== video.streamIdentity ||
    job.audioStreamIdentity !== audio.streamIdentity ||
    job.repeatSelection?.videoTrackId !== tracks.videoTrack.id ||
    job.repeatSelection?.audioTrackId !== tracks.audioTrack.id ||
    !ownsSources(job, tracks.videoTrack, video) ||
    !ownsSources(job, tracks.audioTrack, audio)
  )
    throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  const identity = { version: 2 as const, documentId, owner, video, audio };
  return { ...identity, sourcesSha256: await sourceHash(job, identity) };
}

export async function verifyBilibiliJobSources(input: MergeJobSeed): Promise<boolean> {
  const job = structuredClone(input);
  const identity = parseBilibiliJobIdentity(job.bilibiliIdentity);
  if (!identity || !identityMatchesJob(job, identity)) return false;
  const { sourcesSha256, ...proof } = identity;
  return sourcesSha256 === (await sourceHash(job, proof));
}

/** Terminal records have no retained URLs. Match full versioned representations,
 * never only the short UI track IDs, before a fresh signed URL can be selected. */
export function selectBilibiliOriginalTracks(job: MergeJobSeed, products: readonly MediaProduct[]) {
  const proof = parseBilibiliJobIdentity(job.bilibiliIdentity);
  if (!proof || !identityMatchesJob(job, proof)) throw new Error(BILIBILI_SOURCE_RESELECT_MESSAGE);
  const matches = [];
  for (const product of products) {
    const videos = product.videoTracks.filter(
      (track) =>
        track.id === job.repeatSelection?.videoTrackId &&
        sameProof(track.bilibiliIdentity, proof.video),
    );
    const audios = product.audioTracks.filter(
      (track) =>
        track.id === job.repeatSelection?.audioTrackId &&
        sameProof(track.bilibiliIdentity, proof.audio),
    );
    if (videos.length === 1 && audios.length === 1)
      matches.push({ product, videoTrack: videos[0]!, audioTrack: audios[0]! });
  }
  if (matches.length !== 1) throw new Error('原来选择的画质或音轨暂不可用，请重新选择下载内容');
  return matches[0]!;
}

export function bilibiliSourcesStillObserved(
  job: MergeJobSeed,
  products: readonly MediaProduct[],
): boolean {
  try {
    const { videoTrack, audioTrack } = selectBilibiliOriginalTracks(job, products);
    return (
      ownsSources(job, videoTrack, videoTrack.bilibiliIdentity!) &&
      ownsSources(job, audioTrack, audioTrack.bilibiliIdentity!)
    );
  } catch {
    return false;
  }
}

/** Legacy upgrade uses exact retained source URLs in a current provider snapshot,
 * not legacy IDs or a basename. Caller verifies page/document/media generation. */
export async function bindLegacyBilibiliSources(
  input: MergeJobSeed,
  products: readonly MediaProduct[],
  documentId: string,
  providerIdentity: string,
): Promise<MergeJobSeed | undefined> {
  const job = structuredClone(input);
  if (!validOwner(job) || !providerIdentity.startsWith('bilibili:')) return undefined;
  const matches = [];
  for (const product of products) {
    const find = (kind: 'video' | 'audio') =>
      (kind === 'video' ? product.videoTracks : product.audioTracks).filter((track) => {
        const proof = track.bilibiliIdentity;
        return (
          proof?.basis === 'provider' &&
          proof.streamIdentity === providerIdentity &&
          ownsSources(job, track, proof)
        );
      });
    const videos = find('video'),
      audios = find('audio');
    if (videos.length === 1 && audios.length === 1)
      matches.push({ videoTrack: videos[0]!, audioTrack: audios[0]! });
  }
  if (matches.length !== 1) return undefined;
  const tracks = matches[0]!;
  const upgraded: MergeJobSeed = {
    ...job,
    videoStreamIdentity: tracks.videoTrack.streamIdentity!,
    audioStreamIdentity: tracks.audioTrack.streamIdentity!,
    repeatSelection: { videoTrackId: tracks.videoTrack.id, audioTrackId: tracks.audioTrack.id },
  };
  upgraded.bilibiliIdentity = await createBilibiliJobIdentity(upgraded, tracks, documentId);
  return upgraded;
}
