import type { MediaRequestHeaders } from '../../shared/types';
import {
  isAllowedBilibiliMediaUrl,
  sniffIsoBmffTrackKind,
  type BilibiliTrackKind,
} from '../detector/bilibili-media';

const MAX_INIT_BYTES = 128 * 1024;
const PROBE_TIMEOUT_MS = 5_000;
const MAX_PROBE_CACHE_ENTRIES = 128;
const FAILED_PROBE_RETRY_MS = 5_000;

type FetchLike = typeof fetch;

interface ProbeCacheEntry {
  promise: Promise<BilibiliTrackKind | undefined>;
  requestHeaders: Pick<MediaRequestHeaders, 'accept' | 'authorization' | 'referer'>;
  failedAt?: number;
}
const probes = new Map<string, ProbeCacheEntry>();
// Result eviction and replacement must not remove the identity of live work.
// This is coalescing, not a concurrency/capacity bound.
const inFlight = new Map<string, Set<ProbeCacheEntry>>();
// Pending transports can outlive result-cache eviction. Keep their cancellation
// ownership separate; clearing 128 cached results must also stop older work.
const activeProbes = new Set<AbortController>();

// Optional source-local lifecycle accounting only. It neither admits ordinary
// probes nor proves complete Worker/cache/transport-physical ownership.
const probeLifecycleOwner = {};
let ownershipKnown = true,
  ownershipEpoch = 0,
  ownershipPending = 0;
let ownershipThen: typeof Promise.prototype.then | undefined;
try {
  ownershipThen = Promise.prototype.then;
  if (typeof ownershipThen !== 'function') ownershipKnown = false;
} catch {
  ownershipKnown = false;
}
function changeProbeOwnership(): void {
  if (ownershipEpoch >= 9007199254740991) ownershipKnown = false;
  else ownershipEpoch++;
}
function beginProbeOwnership(): (() => void) | undefined {
  if (!ownershipKnown) return undefined;
  try {
    if (ownershipPending >= 512) {
      ownershipKnown = false;
      return undefined;
    }
    ownershipPending++;
    changeProbeOwnership();
    let active = true;
    return () => {
      try {
        if (!active || ownershipPending <= 0) {
          ownershipKnown = false;
          return;
        }
        active = false;
        ownershipPending--;
        changeProbeOwnership();
      } catch {
        ownershipKnown = false;
      }
    };
  } catch {
    ownershipKnown = false;
    return undefined;
  }
}
function observeProbeCancellation<T>(operation: () => Promise<T>): Promise<T> {
  const finish = beginProbeOwnership();
  let actual: Promise<T>;
  try {
    actual = operation();
  } catch (error) {
    ownershipKnown = false;
    finish?.();
    throw error;
  }
  if (finish) {
    try {
      if (!ownershipThen) throw new Error('Unknown probe settlement');
      Reflect.apply(ownershipThen, actual, [
        finish,
        () => {
          ownershipKnown = false;
          finish();
        },
      ]);
    } catch {
      // An observer failure is not evidence that the native promise settled.
      ownershipKnown = false;
    }
  }
  return actual;
}

/** O(1), no IO/clock/native work and no raw URL/header references. Always a
 * source-local necessary witness, never quiet or complete Worker authority. */
export function readBilibiliTrackProbeHistoryObservation() {
  return {
    complete: false as const,
    scope: 'bilibili-track-probe-owned-lifecycle-v1' as const,
    local: {
      known: ownershipKnown,
      settled: ownershipKnown && ownershipPending === 0,
      epoch: ownershipEpoch,
      pending: ownershipPending,
    },
  };
}

/** Source-local stamp for the Worker read window. No cache or network reads. */
export function readBilibiliTrackProbeWorkerScope() {
  if (!ownershipKnown) return undefined;
  return { owner: probeLifecycleOwner, epoch: ownershipEpoch, settled: ownershipPending === 0 };
}

function sameProbeHeaders(
  a: ProbeCacheEntry['requestHeaders'],
  b: ProbeCacheEntry['requestHeaders'],
): boolean {
  return a.accept === b.accept && a.authorization === b.authorization && a.referer === b.referer;
}

function isBilibiliM4sUrl(value: string): boolean {
  if (!isAllowedBilibiliMediaUrl(value)) return false;
  try {
    return new URL(value).pathname.toLowerCase().endsWith('.m4s');
  } catch {
    return false;
  }
}

async function readPrefix(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array | undefined> {
  let prefix: Uint8Array | undefined;
  let length = 0;
  let emptyChunks = 0;
  let readsSinceYield = 0;
  let cancelled = false;
  const cancelReader = () => {
    if (cancelled) return;
    cancelled = true;
    try {
      // Cancellation settles native pending reads immediately. Its underlying
      // source's cleanup promise need not settle; observe but do not await it.
      void observeProbeCancellation(() => reader.cancel()).catch(() => undefined);
    } catch {
      // Still release this reader in finally if an injected source throws.
    }
  };
  signal.addEventListener('abort', cancelReader, { once: true });
  try {
    while (length < MAX_INIT_BYTES) {
      if (signal.aborted) return undefined;
      const next = await reader.read();
      if (signal.aborted) return undefined;
      if (next.done) break;
      if (next.value?.byteLength) {
        emptyChunks = 0;
        const count = Math.min(next.value.byteLength, MAX_INIT_BYTES - length);
        const needed = length + count;
        // Own bytes before the next read. Geometric growth bounds the retained
        // allocation even if every read returns the same one-byte scratch view.
        if (!prefix) prefix = new Uint8Array(count);
        else if (prefix.length < needed) {
          const larger = new Uint8Array(Math.min(MAX_INIT_BYTES, Math.max(needed, prefix.length * 2, 4096)));
          larger.set(prefix.subarray(0, length));
          prefix = larger;
        }
        const chunk = next.value.buffer.byteLength > count
          ? new Uint8Array(next.value.subarray(0, count))
          : next.value;
        prefix.set(chunk, length);
        length = needed;
      } else {
        emptyChunks++;
      }
      // Non-empty reads can also monopolize the microtask queue. Keep the
      // original empty-read deadline and allow lifecycle work between bursts.
      if (length < MAX_INIT_BYTES && (++readsSinceYield >= 256 || emptyChunks >= 64)) {
        readsSinceYield = emptyChunks = 0;
        await new Promise<void>((resolve) => {
          const resume = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', resume);
            resolve();
          };
          const timer = setTimeout(resume, 0);
          signal.addEventListener('abort', resume, { once: true });
          if (signal.aborted) resume();
        });
      }
    }
  } finally {
    signal.removeEventListener('abort', cancelReader);
    cancelReader();
    reader.releaseLock();
  }
  return prefix?.subarray(0, length);
}

function probeHeaders(requestHeaders?: MediaRequestHeaders): Headers {
  const headers = new Headers({ Range: `bytes=0-${MAX_INIT_BYTES - 1}` });
  if (requestHeaders?.accept) headers.set('Accept', requestHeaders.accept);
  if (requestHeaders?.authorization) headers.set('Authorization', requestHeaders.authorization);
  return headers;
}

async function executeProbe(
  url: string,
  requestHeaders: MediaRequestHeaders | undefined,
  fetchImpl: FetchLike,
): Promise<BilibiliTrackKind | undefined> {
  if (!isBilibiliM4sUrl(url)) return undefined;
  const controller = new AbortController();
  activeProbes.add(controller);
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  let body: ReadableStream<Uint8Array> | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: probeHeaders(requestHeaders),
      credentials: 'include',
      signal: controller.signal,
      ...(requestHeaders?.referer ? { referrer: requestHeaders.referer } : {}),
    });
    body = response.body;
    if (controller.signal.aborted || !response.ok) return undefined;
    const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mime?.startsWith('text/') || mime?.includes('json') || mime?.includes('xml')) {
      return undefined;
    }
    reader = body?.getReader();
    if (!reader) return undefined;
    const prefix = await readPrefix(reader, controller.signal);
    if (!prefix) return undefined;
    const kind = sniffIsoBmffTrackKind(prefix);
    return kind === 'muxed' ? 'video' : kind;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    controller.abort();
    activeProbes.delete(controller);
    if (body && !reader) {
      try {
        void observeProbeCancellation(() => body!.cancel()).catch(() => undefined);
      } catch {
        // A rejected/unread response still gets transport abort independently.
      }
    }
  }
}

/**
 * Probe only the initialization prefix of a validated Bilibili M4S resource.
 * Results and in-flight work are coalesced so repeated range observations do
 * not create repeated network traffic.
 */
export function sniffBilibiliNetworkTrack(
  url: string,
  requestHeaders?: MediaRequestHeaders,
  fetchImpl: FetchLike = fetch,
): Promise<BilibiliTrackKind | undefined> {
  // Snapshot only fields actually replayed by executeProbe. Compare exact values,
  // without hashing credentials or making a second composite URL/header string.
  const accept = requestHeaders?.accept;
  const authorization = requestHeaders?.authorization;
  const referer = requestHeaders?.referer;
  const snapshot = {
    ...(accept ? { accept } : {}),
    ...(authorization ? { authorization } : {}),
    ...(referer ? { referer } : {}),
  };
  const cached = probes.get(url);
  const live = inFlight.get(url);
  if (live) {
    for (const entry of live) {
      if (sameProbeHeaders(entry.requestHeaders, snapshot)) return entry.promise;
    }
  }
  if (
    cached &&
    sameProbeHeaders(cached.requestHeaders, snapshot) &&
    (cached.failedAt == null || performance.now() - cached.failedAt < FAILED_PROBE_RETRY_MS)
  ) {
    return cached.promise;
  }
  // Only later observations retry; no timer or background retry keeps work alive.
  // Mutate this entry, never a newer entry installed after clear/replacement.
  let resolve!: (kind: BilibiliTrackKind | undefined) => void;
  let reject!: (reason: unknown) => void;
  const entry: ProbeCacheEntry = {
    requestHeaders: snapshot,
    promise: new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    }),
  };
  const bucket = live ?? new Set<ProbeCacheEntry>();
  bucket.add(entry);
  inFlight.set(url, bucket);
  probes.set(url, entry);
  while (probes.size > MAX_PROBE_CACHE_ENTRIES) {
    const oldest = probes.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    probes.delete(oldest);
  }
  const releaseIdentity = () => {
    bucket.delete(entry);
    // A clear/replacement can install a new bucket while old fetches settle.
    if (bucket.size === 0 && inFlight.get(url) === bucket) inFlight.delete(url);
  };
  // Register before invoking fetch: synchronous lifecycle/reentrant callers
  // must see this work, and late settlement must never resurrect cleared work.
  const finishOwnership = beginProbeOwnership();
  void executeProbe(url, snapshot, fetchImpl).then(
    (result) => {
      try {
        if (result == null) entry.failedAt = performance.now();
        releaseIdentity();
        resolve(result);
      } catch (error) {
        ownershipKnown = false;
        throw error;
      } finally {
        finishOwnership?.();
      }
    },
    (error) => {
      try {
        releaseIdentity();
        reject(error);
      } catch (error) {
        ownershipKnown = false;
        throw error;
      } finally {
        finishOwnership?.();
      }
    },
  );
  return entry.promise;
}

export function isBilibiliTrackProbeCandidate(url: string): boolean {
  return isBilibiliM4sUrl(url);
}

/** Test and lifecycle helper; no media data is retained here. */
export function clearBilibiliTrackProbeCache(): void {
  changeProbeOwnership();
  probes.clear();
  inFlight.clear();
  for (const controller of [...activeProbes]) controller.abort();
}
