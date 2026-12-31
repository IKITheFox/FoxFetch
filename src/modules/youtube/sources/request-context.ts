import { StreamerContext, VideoPlaybackAbrRequest } from 'googlevideo/protos';
import type { YouTubePageSession } from './page-session';
import { awaitYouTubeIdentityCheck } from './identity-check';

const base64 = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
const equal = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

export type RequestContextFailure =
  | 'SESSION_REQUEST_BODY_UNAVAILABLE'
  | 'SESSION_SOURCE_MISMATCH'
  | 'SESSION_CONFIG_MISMATCH'
  | 'SESSION_FORMAT_MISMATCH'
  | 'SESSION_CLIENT_MISMATCH'
  | 'SESSION_REQUEST_DECODE_FAILED';

/** Private normal-player request only. No token generation, persistent storage,
 * page mutation or copying another video's source configuration.
 */
export function bindYouTubeRequestContext(
  session: YouTubePageSession,
  bytes: Uint8Array,
  observedUrl?: string,
  rejected?: (reason: RequestContextFailure) => void,
): YouTubePageSession | undefined {
  const reject = (reason: RequestContextFailure) => {
    rejected?.(reason);
    return undefined;
  };
  if (!bytes.length || bytes.length > 100_000) return reject('SESSION_REQUEST_BODY_UNAVAILABLE');
  try {
    let currentUrl = session.serverAbrStreamingUrl;
    if (observedUrl !== undefined) {
      const source = new URL(session.serverAbrStreamingUrl);
      const observed = new URL(observedUrl);
      const identity = source.searchParams.get('id');
      if (
        !identity ||
        observed.searchParams.get('id') !== identity ||
        observed.protocol !== 'https:' ||
        !observed.hostname.endsWith('.googlevideo.com') ||
        observed.pathname !== '/videoplayback' ||
        observed.username ||
        observed.password ||
        observed.port
      )
        return reject('SESSION_SOURCE_MISMATCH');
      currentUrl = observed.href;
    }
    const request = VideoPlaybackAbrRequest.decode(bytes);
    const expected = Uint8Array.from(
      atob(session.videoPlaybackUstreamerConfig.replace(/-/gu, '+').replace(/_/gu, '/')),
      (c) => c.charCodeAt(0),
    );
    if (
      !request.videoPlaybackUstreamerConfig ||
      !equal(request.videoPlaybackUstreamerConfig, expected)
    )
      return reject('SESSION_CONFIG_MISMATCH');
    const ids = [
      ...request.selectedFormatIds,
      ...request.preferredVideoFormatIds,
      ...request.preferredAudioFormatIds,
    ];
    if (!ids.length || ids.length > 200) return reject('SESSION_FORMAT_MISMATCH');
    let video = false;
    let audio = false;
    for (const id of ids) {
      const matches = session.formats.filter(
        (f) =>
          f.itag === id.itag &&
          f.lastModified === id.lastModified &&
          (f.xtags ?? '') === (id.xtags ?? ''),
      );
      if (matches.length !== 1) return reject('SESSION_FORMAT_MISMATCH');
      video ||= matches[0]!.mimeType?.startsWith('video/') === true;
      audio ||= matches[0]!.mimeType?.startsWith('audio/') === true;
    }
    const context = request.streamerContext;
    const client = context?.clientInfo;
    if (
      !video ||
      !audio ||
      !context ||
      !client ||
      client.clientName !== session.clientInfo.clientName ||
      client.clientVersion !== session.clientInfo.clientVersion
    )
      return reject('SESSION_CLIENT_MISMATCH');
    // The new acquisition owns its own playback position/cookie. Preserve only
    // context fields already understood by the transport, without replaying it.
    const { playbackCookie: _cookie, ...initial } = context;
    void _cookie;
    return {
      ...session,
      serverAbrStreamingUrl: currentUrl,
      clientInfo: {
        ...client,
        clientName: session.clientInfo.clientName,
        clientVersion: session.clientInfo.clientVersion,
      },
      initialStreamerContext: base64(StreamerContext.encode(initial).finish()),
      ...(context.poToken?.length ? { poToken: base64(context.poToken) } : {}),
    };
  } catch {
    return reject('SESSION_REQUEST_DECODE_FAILED');
  }
}

export type PlayerRequestObservation = Pick<
  chrome.webRequest.OnBeforeRequestDetails,
  'tabId' | 'frameId' | 'url' | 'method' | 'requestBody'
> & { documentId?: string; initiator?: string };

const setupObservationOwner = {};
let setupObservationEpoch = {};
let setupObservers = 0;
let setupDeliveries = 0;
let setupObservationKnown = true;

/** Only the lifetime of native setup observers and their synchronous delivery. */
export function readYouTubeSetupHistoryObservation() {
  return {
    owner: setupObservationOwner,
    epoch: setupObservationEpoch,
    settled: setupObservationKnown && setupObservers === 0 && setupDeliveries === 0,
  };
}

/** Capture only during explicit download setup; never persist request secrets. */
export function observeYouTubeSetupRequests(owner: { tabId: number; documentId: string }) {
  // The listener and expiry owner must not follow mutable caller state.
  const { tabId, documentId } = owner;
  const pending: PlayerRequestObservation[] = [];
  let consumer: ((event: PlayerRequestObservation) => void) | undefined;
  let closed = false;
  const erase = (event: PlayerRequestObservation) => {
    for (const chunk of event.requestBody?.raw ?? [])
      if (chunk.bytes) new Uint8Array(chunk.bytes).fill(0);
  };
  const receive = (event: chrome.webRequest.OnBeforeRequestDetails): undefined => {
    if (
      closed ||
      event.tabId !== tabId ||
      event.documentId !== documentId ||
      event.frameId !== 0 ||
      event.method !== 'POST'
    )
      return;
    if (consumer) {
      setupDeliveries++;
      try {
        consumer(event);
      } catch (error) {
        try {
          close();
        } catch {
          // close has already disabled delivery and erased owned data. Preserve
          // the consumer's primary failure if native listener removal also fails.
        }
        throw error;
      } finally {
        setupDeliveries--;
      }
      return;
    }
    const raw = event.requestBody?.raw;
    if (
      raw &&
      (raw.length > 16 || raw.reduce((n, c) => n + (c.bytes?.byteLength ?? 0), 0) > 100_000)
    )
      return;
    // Own copies so cleanup never changes the browser's request buffers.
    pending.push({
      tabId: event.tabId,
      ...(event.documentId ? { documentId: event.documentId } : {}),
      frameId: event.frameId,
      method: event.method,
      url: event.url,
      ...(event.initiator ? { initiator: event.initiator } : {}),
      requestBody: {
        ...(event.requestBody?.error ? { error: event.requestBody.error } : {}),
        ...(raw
          ? { raw: raw.map((c) => ({ ...c, ...(c.bytes ? { bytes: c.bytes.slice(0) } : {}) })) }
          : {}),
      },
    });
    if (pending.length > 8) erase(pending.shift()!);
  };
  setupObservers++;
  setupObservationEpoch = {};
  try {
    chrome.webRequest.onBeforeRequest.addListener(
      receive,
      { urls: ['https://*.googlevideo.com/videoplayback*'] },
      ['requestBody'],
    );
  } catch (error) {
    setupObservers--;
    // A failing adapter cannot establish whether a native listener remains.
    setupObservationKnown = false;
    throw error;
  }
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      try {
        chrome.webRequest.onBeforeRequest.removeListener(receive);
      } finally {
        pending.splice(0).forEach(erase);
        consumer = undefined;
      }
    } catch (error) {
      setupObservationKnown = false;
      throw error;
    } finally {
      setupObservers--;
      setupObservationEpoch = {};
    }
  };
  return {
    close,
    listen(callback: (event: PlayerRequestObservation) => void) {
      if (closed) throw new Error('SESSION_OBSERVATION_UNAVAILABLE');
      consumer = callback;
      const replay = pending.splice(0);
      let next = 0;
      setupDeliveries++;
      try {
        while (next < replay.length && !closed && consumer === callback) {
          const event = replay[next++]!;
          try {
            callback(event);
          } finally {
            erase(event);
          }
        }
      } catch (error) {
        try {
          close();
        } catch {
          // Preserve the primary callback failure; replay cleanup still runs.
        }
        throw error;
      } finally {
        // close/replace/throw may stop replay before the remaining entries run.
        try {
          while (next < replay.length) erase(replay[next++]!);
        } finally {
          setupDeliveries--;
        }
      }
      return close;
    },
  };
}

/** A short-lived listener only exists during the user's explicit download start.
 * The caller supplies the navigation check again after this read completes.
 */
export async function waitForYouTubeRequestContext(
  session: YouTubePageSession,
  owner: { tabId: number; documentId: string },
  options: {
    signal: AbortSignal;
    assertCurrent: () => Promise<void>;
    listen?: (listener: (event: PlayerRequestObservation) => void) => () => void;
  },
): Promise<YouTubePageSession> {
  const { signal, assertCurrent, listen } = options;
  const { tabId, documentId } = owner;
  signal.throwIfAborted();
  // The private, serialized metadata and callbacks belong to this one wait.
  // No request body or source URL is written into a public or persistent store.
  // The extractor's session and SabrFormat contract contain only scalar fields
  // apart from clientInfo and the flat format array. Own those containers without
  // a general-purpose deep clone on every wait.
  const expectedSession: YouTubePageSession = {
    ...session,
    clientInfo: { ...session.clientInfo },
    formats: session.formats.map((format) => ({ ...format })),
  };
  await awaitYouTubeIdentityCheck(signal, assertCurrent);
  signal.throwIfAborted();
  const result = await new Promise<YouTubePageSession>((resolve, reject) => {
    let remove: (() => void) | undefined;
    let registrationComplete = false;
    let finalized = false;
    type Outcome = { value: YouTubePageSession } | { error: string };
    let outcome: Outcome | undefined;
    let lastFailure: RequestContextFailure | undefined;
    const hardDeadline = performance.now() + 180_000;
    let timer: ReturnType<typeof setTimeout>;
    const expired = () => performance.now() >= hardDeadline;
    const schedule = (milliseconds: number) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => fail(lastFailure ?? 'SESSION_CONTEXT_UNAVAILABLE'),
        Math.max(0, Math.min(milliseconds, hardDeadline - performance.now())),
      );
    };
    const finalize = () => {
      if (!registrationComplete || finalized || !outcome) return;
      finalized = true;
      clearTimeout(timer);
      let cleanupFailed = false;
      try {
        signal.removeEventListener('abort', abort);
      } catch {
        cleanupFailed = true;
      }
      const cleanup = remove;
      remove = undefined;
      try {
        cleanup?.();
      } catch {
        cleanupFailed = true;
      }
      // A cleanup error must not leave a canceled/timed-out task pending, leak
      // private exception text, or publish success before registration completes.
      if ('error' in outcome) reject(new Error(outcome.error));
      else if (cleanupFailed) reject(new Error('SESSION_OBSERVATION_UNAVAILABLE'));
      else resolve(outcome.value);
    };
    const fail = (code: string) => {
      if (outcome || finalized) return;
      outcome = { error: code };
      finalize();
    };
    const registrationFailed = () => {
      // A synchronously replayed candidate is not yet a published success.
      // Preserve an earlier cancellation/failure rather than replace its reason.
      if (!outcome || !('error' in outcome)) outcome = { error: 'SESSION_OBSERVATION_UNAVAILABLE' };
    };
    const abort = () => fail('DOWNLOAD_CANCELED');
    // Give buffered/paused players time to issue another request. Relevant
    // traffic extends the observation window, never the absolute deadline.
    schedule(60_000);
    signal.addEventListener('abort', abort, { once: true });
    const listener = (event: PlayerRequestObservation) => {
      if (!outcome && !finalized && expired()) {
        fail(lastFailure ?? 'SESSION_CONTEXT_UNAVAILABLE');
        return;
      }
      if (
        outcome ||
        finalized ||
        signal.aborted ||
        event.tabId !== tabId ||
        event.documentId !== documentId ||
        event.frameId !== 0 ||
        event.method !== 'POST'
      )
        return;
      try {
        const url = new URL(event.url);
        const initiator = new URL(event.initiator ?? '');
        if (
          url.protocol !== 'https:' ||
          !url.hostname.endsWith('.googlevideo.com') ||
          url.pathname !== '/videoplayback' ||
          url.port ||
          url.username ||
          url.password ||
          initiator.protocol !== 'https:' ||
          !['www.youtube.com', 'youtube.com', 'm.youtube.com'].includes(initiator.hostname)
        )
          return;
        schedule(60_000);
        const chunks = event.requestBody?.raw;
        if (
          event.requestBody?.error ||
          !chunks?.length ||
          chunks.length > 16 ||
          chunks.some((chunk) => !chunk.bytes || chunk.file)
        ) {
          lastFailure = 'SESSION_REQUEST_BODY_UNAVAILABLE';
          return;
        }
        const size = chunks.reduce((sum, chunk) => sum + chunk.bytes!.byteLength, 0);
        if (size < 1 || size > 100_000) {
          lastFailure = 'SESSION_REQUEST_BODY_UNAVAILABLE';
          return;
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(new Uint8Array(chunk.bytes!), offset);
          offset += chunk.bytes!.byteLength;
        }
        let bound: YouTubePageSession | undefined;
        try {
          bound = bindYouTubeRequestContext(expectedSession, bytes, event.url, (reason) => {
            lastFailure = reason;
          });
        } finally {
          bytes.fill(0);
        }
        if (!bound) return;
        if (expired()) {
          fail(lastFailure ?? 'SESSION_CONTEXT_UNAVAILABLE');
          return;
        }
        outcome = { value: bound };
        finalize();
      } catch {
        /* Irrelevant or malformed page traffic is not an execution error. */
      }
    };
    try {
      remove = (
        listen ??
        ((callback) => {
          const receive = (event: chrome.webRequest.OnBeforeRequestDetails) => {
            callback(event);
            return undefined;
          };
          chrome.webRequest.onBeforeRequest.addListener(
            receive,
            { urls: ['https://*.googlevideo.com/videoplayback*'] },
            ['requestBody'],
          );
          return () => chrome.webRequest.onBeforeRequest.removeListener(receive);
        })
      )(listener);
    } catch {
      registrationFailed();
    } finally {
      registrationComplete = true;
      finalize();
    }
  });
  signal.throwIfAborted();
  await awaitYouTubeIdentityCheck(signal, assertCurrent);
  signal.throwIfAborted();
  return result;
}
