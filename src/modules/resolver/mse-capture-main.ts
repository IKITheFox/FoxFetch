export interface MseCaptureHookInstallResult {
  version: 3;
  supported: boolean;
  protocolVersion: 3;
  buildId: 'foxfetch-mse-hook-v3';
  health: 'ready' | 'reload-required' | 'unsupported';
  installedNow: boolean;
}

/**
 * Additive v3 protocol metadata. All values deliberately survive structured
 * cloning and JSON serialization; Infinity is represented by the string
 * `infinity` rather than a non-JSON number.
 */
export interface MseTimelineState {
  readable: boolean;
  mode: 'segments' | 'sequence' | 'unknown';
  timestampOffset: number | null;
  appendWindowStart: number | null;
  appendWindowEnd: number | 'infinity' | null;
}

export type MseTimelineUnsafeReason =
  | 'source-buffer-state-unreadable'
  | 'source-buffer-observation-failed'
  | 'sequence-mode'
  | 'timestamp-offset'
  | 'append-window'
  | 'change-type'
  | 'remove'
  | 'abort'
  | 'end-of-stream-error'
  | 'timeline-event-overflow';

export interface MseTimelineEvent {
  eventSequence: number;
  kind: 'change-type' | 'remove' | 'abort' | 'end-of-stream';
  changeTypeGeneration: number;
  stateBefore?: MseTimelineState;
  stateAfter?: MseTimelineState;
  mime?: string;
  start?: number;
  end?: number;
  outcome?: 'completed' | 'aborted' | 'error';
  endOfStreamError?: 'network' | 'decode';
  unsafeTimelineReason?: MseTimelineUnsafeReason;
}

export interface MseAppendTimelineSidecar {
  schemaVersion: 1;
  appendOrdinal: number;
  changeTypeGeneration: number;
  stateBefore: MseTimelineState;
  stateAfter: MseTimelineState;
  eventsBeforeAppend: MseTimelineEvent[];
  unsafeTimelineReason?: MseTimelineUnsafeReason;
  unsafeTimelineReasons?: MseTimelineUnsafeReason[];
}

/** Optional fields carried by `chunk`, `track`, `timeline-event`, and `source-ended`. */
export interface MseCaptureTimelineEnvelope {
  timeline?: MseAppendTimelineSidecar;
  timelineEvent?: MseTimelineEvent;
  changeTypeGeneration?: number;
  unsafeTimelineReason?: MseTimelineUnsafeReason;
  unsafeTimelineReasons?: MseTimelineUnsafeReason[];
}

/**
 * Installed with chrome.scripting.executeScript({ world: 'MAIN' }). Keep this
 * function completely self-contained: Chrome serializes only its body.
 *
 * The hook never fetches or decrypts media. It forwards a copy only after the
 * page successfully appends that exact BufferSource to an MSE SourceBuffer.
 */
export function installMseCaptureMainWorld(): MseCaptureHookInstallResult {
  const channel = 'foxfetch:mse-cache:v1';
  type HookWindow = Window &
    typeof globalThis & {
      __foxfetchMseCaptureHookV1__?: Partial<MseCaptureHookInstallResult>;
    };
  const scope = window as HookWindow;
  const existing = scope.__foxfetchMseCaptureHookV1__;
  const protocolVersion = 3 as const;
  const buildId = 'foxfetch-mse-hook-v3' as const;
  if (existing) {
    if (
      existing.version === 3 &&
      existing.protocolVersion === protocolVersion &&
      existing.buildId === buildId &&
      existing.health === 'ready'
    ) {
      return {
        version: 3,
        supported: true,
        protocolVersion,
        buildId,
        health: 'ready',
        installedNow: false,
      };
    }
    if (
      existing.version === 3 &&
      existing.protocolVersion === protocolVersion &&
      existing.buildId === buildId &&
      existing.health === 'unsupported'
    ) {
      return {
        version: 3,
        supported: false,
        protocolVersion,
        buildId,
        health: 'unsupported',
        installedNow: false,
      };
    }
    // Prototype wrappers cannot be safely stacked or replaced in a live page.
    // A controlled reload lets document_start install this build before the
    // player creates its MediaSources.
    return {
      version: 3,
      supported: false,
      protocolVersion,
      buildId,
      health: 'reload-required',
      installedNow: false,
    };
  }

  const MediaSourceConstructor = scope.MediaSource;
  const SourceBufferConstructor = scope.SourceBuffer;
  const mediaSourcePrototype = MediaSourceConstructor?.prototype;
  const sourceBufferPrototype = SourceBufferConstructor?.prototype;
  if (
    !MediaSourceConstructor ||
    !SourceBufferConstructor ||
    !mediaSourcePrototype ||
    !sourceBufferPrototype ||
    typeof mediaSourcePrototype.addSourceBuffer !== 'function' ||
    typeof mediaSourcePrototype.endOfStream !== 'function' ||
    typeof sourceBufferPrototype.appendBuffer !== 'function' ||
    typeof sourceBufferPrototype.remove !== 'function' ||
    typeof sourceBufferPrototype.abort !== 'function'
  ) {
    // At Chromium document_start these constructors can be exposed a little
    // later than the first page-world script. Do not poison the page with a
    // permanent unsupported marker: the content script and the user-triggered
    // background injection must be able to retry once the Window is ready.
    return {
      version: 3,
      supported: false,
      protocolVersion,
      buildId,
      health: 'unsupported',
      installedNow: false,
    } as const;
  }

  let activeSessionId: string | undefined;
  let activeTargetSourceUrl: string | undefined;
  let activeBoundGroupId: string | undefined;
  let capturePaused = false;
  let beginningReplayPending = false;
  const endedWhilePaused = new Map<string, MseTimelineEvent>();
  // One bound source, with no strong reference to the native player.
  let deliveredLiveEnd: { groupId: string; eventSequence: number; reopening?: boolean } | undefined;
  // The page may call endOfStream from an earlier updateend listener.
  // Track only the current binding, never the source or its payloads.
  type PendingLiveAppends = {
    groupId: string;
    count: number;
    failed: boolean;
    end?: MseTimelineEvent;
  };
  let pendingLive: PendingLiveAppends | undefined;
  // A native append may begin before capture is bound. Its completion still
  // participates in the current source's end ordering. No media is held here.
  const inFlightBySource = new WeakMap<MediaSource, PendingLiveAppends>();
  // Keep this local to the injected function and aligned with MSE_CACHE_MAX_GROUPS.
  const maxPausedGroups = 64;
  let pausedEndOverflow = false;
  let sourceSequence = 0;
  let mediaSourceSequence = 0;
  let chunkSequence = 0;
  let timelineEventSequence = 0;
  let routeGeneration = 0;
  let archivedBeginningBytes = 0;
  let archivedBeginningChunks = 0;
  // Keep enough successful early appends to survive a late capture start or a
  // post-seek clear. The archive is page-local, bounded, and only retains the
  // continuous prefix that grows from time zero; watch-history ranges are not
  // eligible for replay.
  const maxArchivedBeginningBytes = 64 * 1024 * 1024;
  const maxArchivedBeginningBytesPerTrack = 48 * 1024 * 1024;
  // A replay can enqueue every record in one burst. Bound the sidecars as
  // well as payload bytes, with the same 3:4 per-track share as the byte cap.
  const maxArchivedChunks = 1024;
  const maxArchivedChunksPerTrack = 768;
  const maxArchivedBeginningSeconds = 30;
  const maxForwardedRanges = 64;
  const beginningGapToleranceSeconds = 1;
  const routeKeyFor = (rawUrl: string): string => {
    try {
      const url = new URL(rawUrl);
      const hostname = url.hostname.toLowerCase();
      const isYouTube =
        hostname === 'youtube.com' ||
        hostname.endsWith('.youtube.com') ||
        hostname === 'youtube-nocookie.com' ||
        hostname.endsWith('.youtube-nocookie.com');
      if (isYouTube) {
        const candidate =
          url.pathname === '/watch'
            ? url.searchParams.get('v')
            : /^\/(?:embed|live|shorts)\/([0-9A-Za-z_-]+)/u.exec(url.pathname)?.[1];
        if (candidate && /^[0-9A-Za-z_-]{6,32}$/u.test(candidate)) {
          return `youtube:${candidate}`;
        }
      }
      const isBilibili = hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com');
      if (isBilibili) {
        const bvid = /\/video\/(BV[0-9A-Za-z]+)/u.exec(url.pathname)?.[1]?.toUpperCase();
        if (bvid) {
          const numeric = (value: string | null): string =>
            value && /^\d+$/u.test(value) ? value.replace(/^0+(?=\d)/u, '') : '';
          return `bilibili:${bvid}:p=${numeric(url.searchParams.get('p')) || '1'}:cid=${numeric(url.searchParams.get('cid'))}`;
        }
      }
      return `${url.origin}${url.pathname}${url.search}${url.hash}`;
    } catch {
      return rawUrl;
    }
  };
  let activeRouteKey = routeKeyFor(scope.location.href);
  type BufferedRange = [number, number];
  // An empty array is a successful observation, never a read failure.
  type RangeObservation = BufferedRange[] | { overflowEnd: number } | undefined;
  type ArchivedBeginningChunk = {
    bytes: ArrayBuffer;
    coverageRanges: BufferedRange[];
    coverageOverflowEnd?: number;
    initialization: boolean;
    timeline: MseAppendTimelineSidecar;
  };
  type BufferMetadata = {
    removalStarted?: boolean;
    id: string;
    groupId: string;
    routeGeneration: number;
    mime: string;
    sourceRef?: WeakRef<MediaSource>;
    orphanBufferRef?: WeakRef<SourceBuffer>;
    announcedFor?: string;
    archivedBeginningChunks: ArchivedBeginningChunk[];
    archivedBeginningBytes: number;
    beginningCoverageEnd: number;
    sawMediaCoverage: boolean;
    unarchivedOverflowEnd?: number;
    forwardedFor?: string;
    forwardedRanges: BufferedRange[];
    appendOrdinal: number;
    changeTypeGeneration: number;
    pendingTimelineEvents: MseTimelineEvent[];
    unsafeTimelineReasons: Set<MseTimelineUnsafeReason>;
  };
  const metadata = new WeakMap<SourceBuffer, BufferMetadata>();
  // A live buffer owns its source identity; the replay index must not own the
  // native source/buffer graph after the player has released it.
  const bufferSources = new WeakMap<SourceBuffer, MediaSource>();
  const knownMetadata = new Set<BufferMetadata>();
  const mediaSourceGroups = new WeakMap<MediaSource, string>();
  const mediaSourceGenerations = new WeakMap<MediaSource, number>();
  const endedMediaSources = new WeakSet<MediaSource>();
  type ReplayTrack = { trackId: string; first: number; last: number; bytes: number };
  type ArchivedEnd = {
    groupId: string;
    generation: number;
    event: MseTimelineEvent;
    witnessed: boolean;
    replay?: {
      session: string;
      target: BlobMediaSourceRecord;
      tracks: ReplayTrack[];
      delivered: boolean;
    };
  };
  // A scalar receipt for the native operation. Neither the player nor its
  // buffers are owned by the archive. A route reset cannot promote this proof.
  const archivedEnds = new WeakMap<MediaSource, ArchivedEnd>();
  const submissions = new WeakMap<SourceBuffer, { generation: number; count: number }>();
  // A native MediaSource can be detached and attached again without changing
  // object or blob-URL identity. Its removed SourceBuffers belong to the old
  // attachment, not to the new player's audio/video pairing group.
  const attachmentStates = new WeakMap<MediaSource, { detached: boolean; observesEnd: boolean }>();
  type BlobMediaSourceRecord = {
    sourceRef: WeakRef<MediaSource>;
    groupId: string;
    routeGeneration: number;
    revoked: boolean;
  };
  const maxRememberedBlobUrls = 32;
  const mediaSourcesByBlobUrl = new Map<string, BlobMediaSourceRecord>();

  const send = (message: Record<string, unknown>, transfer: Transferable[] = []): boolean => {
    const payload = {
      channel,
      direction: 'main-to-agent',
      protocolVersion,
      hookBuildId: buildId,
      hookHealth: 'ready',
      ...message,
    };
    try {
      scope.postMessage(payload, '*', transfer);
      return true;
    } catch {
      // Some Chromium channels reject the legacy third-argument Transferable
      // overload across extension worlds even though ordinary postMessage
      // succeeds. Fall back to structured cloning so a valid append is not
      // silently lost; the downstream store still enforces chunk, quota, and
      // pending-write safety limits.
      if (transfer.length === 0) return false;
      try {
        scope.postMessage(payload, '*');
        return true;
      } catch {
        // Capture must never interfere with playback.
        return false;
      }
    }
  };

  const retireArchivedEnd = (
    source: MediaSource,
    change: 'mutation' | 'queued-open' | 'detach' | 'append' | 'open' | 'end' = 'mutation',
  ): void => {
    const keepPausedEnd = change === 'queued-open';
    if (!keepPausedEnd && pendingLive?.end && mediaSourceGroups.get(source) === pendingLive.groupId)
      delete pendingLive.end;
    if (!keepPausedEnd && deliveredLiveEnd && mediaSourceGroups.get(source) === deliveredLiveEnd.groupId) {
      const end = deliveredLiveEnd;
      // Withdraw the old proof before updateend. A fully observed append
      // may establish a new end. Detachment or skipped data cannot.
      const continuing = end.reopening && (change === 'open' || change === 'end');
      const reopening = change === 'append' && !capturePaused;
      if (!continuing && !(reopening && end.reopening) &&
          activeSessionId && activeBoundGroupId === end.groupId) {
        const sent = send({
          type: 'live-source-invalidated',
          sessionId: activeSessionId,
          routeKey: activeRouteKey,
          hookGeneration: routeGeneration,
          groupId: end.groupId,
          eventSequence: end.eventSequence,
          ...(reopening ? { reopening: true } : {}),
        });
        if (sent) deliveredLiveEnd = reopening ? { ...end, reopening: true } : undefined;
      }
    }
    // A live end waiting for resume also belongs to this exact source state.
    if (!keepPausedEnd && endedWhilePaused.size) {
      const groupId = mediaSourceGroups.get(source);
      if (groupId) endedWhilePaused.delete(groupId);
    }
    const end = archivedEnds.get(source);
    if (!end) return;
    archivedEnds.delete(source);
    if (
      end.replay?.delivered &&
      end.replay.session === activeSessionId &&
      end.groupId === activeBoundGroupId &&
      end.generation === routeGeneration
    ) {
      send({
        type: 'archived-source-invalidated',
        sessionId: activeSessionId,
        groupId: end.groupId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
        eventSequence: end.event.eventSequence,
      });
    }
  };

  const groupFor = (source: MediaSource): string => {
    let groupId = mediaSourceGroups.get(source);
    if (!groupId) {
      mediaSourceSequence += 1;
      groupId = `media-source-${mediaSourceSequence}`;
      mediaSourceGroups.set(source, groupId);
      mediaSourceGenerations.set(source, routeGeneration);
    }
    return groupId;
  };

  const attachmentStateFor = (source: MediaSource): { detached: boolean } => {
    const existing = attachmentStates.get(source);
    if (existing) return existing;
    const state = { detached: false, observesEnd: false };
    const closed = (event: Event): void => {
      if (!event.isTrusted) return;
      state.detached = true;
      endedMediaSources.delete(source);
      retireArchivedEnd(source, 'detach');
    };
    const opened = (event: Event): void => {
      // sourceopen also fires after ordinary endOfStream followed by append.
      // Only a preceding native detach establishes a new attachment identity.
      if (!event.isTrusted) return;
      // An earlier sourceopen may still be queued after a newer endOfStream.
      retireArchivedEnd(source, !state.detached && source.readyState === 'ended' ? 'queued-open' : 'open');
      if (state.detached) currentGroupFor(source);
    };
    const ended = (event: Event): void => {
      if (!event.isTrusted || event.currentTarget !== source || state.detached) return;
      const end = archivedEnds.get(source);
      if (!end || end.witnessed) return;
      end.witnessed = true;
      publishArchivedEnd(source, end);
    };
    try {
      if (typeof source.addEventListener !== 'function') return state;
      attachmentStates.set(source, state);
      source.addEventListener('sourceclose', closed);
      source.addEventListener('sourceopen', opened);
    } catch {
      // Optional observation must not turn a successful native operation into
      // a page error. Remove only our registrations if the host rejects setup.
      try {
        source.removeEventListener('sourceclose', closed);
      } catch {
        /* host rejected cleanup */
      }
      try {
        source.removeEventListener('sourceopen', opened);
      } catch {
        /* host rejected cleanup */
      }
      attachmentStates.delete(source);
      return state;
    }
    if (activeRouteKey.startsWith('bilibili:')) {
      try {
        source.addEventListener('sourceended', ended);
        state.observesEnd = true;
      } catch {
        // The optional end witness must not dismantle attachment tracking.
        try {
          source.removeEventListener('sourceended', ended);
        } catch {
          /* The unarmed listener cannot admit an archive. */
        }
      }
    }
    // Listeners are owned by this source, not a global strong registry. The
    // source/listener cycle remains collectible when the native player releases it.
    return state;
  };

  const currentGroupFor = (source: MediaSource): string => {
    const attachment = attachmentStateFor(source);
    const reattached = attachment.detached && source.readyState === 'open';
    if (reattached) attachment.detached = false;
    if (!reattached && mediaSourceGenerations.get(source) === routeGeneration)
      return groupFor(source);
    mediaSourceSequence += 1;
    const groupId = `media-source-${mediaSourceSequence}`;
    mediaSourceGroups.set(source, groupId);
    mediaSourceGenerations.set(source, routeGeneration);
    const targetRecord = activeTargetSourceUrl
      ? mediaSourcesByBlobUrl.get(activeTargetSourceUrl)
      : undefined;
    if (targetRecord?.sourceRef.deref() === source) {
      const previousBoundGroupId = activeBoundGroupId;
      if (previousBoundGroupId !== groupId) pendingLive = undefined;
      activeBoundGroupId = groupId;
      targetRecord.groupId = groupId;
      targetRecord.routeGeneration = routeGeneration;
      if (activeSessionId && previousBoundGroupId !== groupId) {
        send({
          type: 'binding',
          sessionId: activeSessionId,
          routeKey: activeRouteKey,
          hookGeneration: routeGeneration,
          boundGroupId: groupId,
          waiting: false,
        });
      }
    }
    return groupId;
  };

  const acceptsGroup = (groupId: string): boolean =>
    activeTargetSourceUrl == null || activeBoundGroupId === groupId;

  const bindTargetSource = (notify = false): void => {
    if (!activeTargetSourceUrl) {
      pendingLive = undefined;
      activeBoundGroupId = undefined;
      return;
    }
    const previousGroupId = activeBoundGroupId;
    const record = mediaSourcesByBlobUrl.get(activeTargetSourceUrl);
    const source = record?.sourceRef.deref();
    if (record && record.routeGeneration === routeGeneration) {
      // Touch the entry so insertion order also acts as a small route-local LRU.
      mediaSourcesByBlobUrl.delete(activeTargetSourceUrl);
      mediaSourcesByBlobUrl.set(activeTargetSourceUrl, record);
    }
    activeBoundGroupId =
      record && record.routeGeneration === routeGeneration
        ? source
          ? currentGroupFor(source)
          : record.groupId
        : undefined;
    if (previousGroupId !== activeBoundGroupId) pendingLive = undefined;
    if (notify && activeSessionId && previousGroupId !== activeBoundGroupId) {
      send({
        type: 'binding',
        sessionId: activeSessionId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
        ...(activeBoundGroupId ? { boundGroupId: activeBoundGroupId } : {}),
        waiting: activeBoundGroupId == null,
      });
      if (activeBoundGroupId && !capturePaused) replayBeginningArchive();
    }
  };

  const archiveTrackLimit = 64;
  let nextGrowthScan = archiveTrackLimit;
  const pruneCollectedEmptyMetadata = (): void => {
    for (const value of knownMetadata) {
      if (
        value.archivedBeginningChunks.length === 0 &&
        (value.sourceRef
          ? !value.sourceRef.deref()
          : value.orphanBufferRef && !value.orphanBufferRef.deref())
      ) {
        knownMetadata.delete(value);
      }
    }
    // An all-live burst must not rescan every preceding source on every add.
    // Admission and replay still force a full sweep regardless of this hint.
    nextGrowthScan = Math.max(archiveTrackLimit, Math.ceil(knownMetadata.size * 1.5));
  };

  const metadataFor = (
    buffer: SourceBuffer,
    mime = 'application/octet-stream',
    explicitGroupId?: string,
    explicitSource?: MediaSource,
  ): BufferMetadata => {
    if (explicitSource) bufferSources.set(buffer, explicitSource);
    let value = metadata.get(buffer);
    if (!value) {
      if (knownMetadata.size >= nextGrowthScan) pruneCollectedEmptyMetadata();
      sourceSequence += 1;
      value = {
        id: `source-${sourceSequence}`,
        groupId: explicitGroupId ?? `orphan-source-${sourceSequence}`,
        routeGeneration:
          (explicitSource && mediaSourceGenerations.get(explicitSource)) ?? routeGeneration,
        mime,
        archivedBeginningChunks: [],
        archivedBeginningBytes: 0,
        beginningCoverageEnd: 0,
        sawMediaCoverage: false,
        forwardedRanges: [],
        appendOrdinal: 0,
        changeTypeGeneration: 0,
        pendingTimelineEvents: [],
        unsafeTimelineReasons: new Set<MseTimelineUnsafeReason>(),
        // Buffers created before hook installation have no observed MediaSource.
        // Track their lifetime without treating them as a bound player.
        ...(explicitSource
          ? { sourceRef: new WeakRef(explicitSource) }
          : { orphanBufferRef: new WeakRef(buffer) }),
      };
      metadata.set(buffer, value);
      knownMetadata.add(value);
    } else if (mime !== 'application/octet-stream') {
      value.mime = mime;
    }
    if (explicitSource && value.sourceRef?.deref() !== explicitSource) {
      value.sourceRef = new WeakRef(explicitSource);
      delete value.orphanBufferRef;
    }
    return value;
  };

  const forkMetadataForCurrentRoute = (
    buffer: SourceBuffer,
    previous: BufferMetadata,
  ): BufferMetadata => {
    sourceSequence += 1;
    const source = bufferSources.get(buffer) ?? previous.sourceRef?.deref();
    const value: BufferMetadata = {
      id: `source-${sourceSequence}`,
      groupId: source ? currentGroupFor(source) : `orphan-source-${sourceSequence}`,
      routeGeneration,
      mime: previous.mime,
      ...(previous.sourceRef
        ? { sourceRef: previous.sourceRef }
        : { orphanBufferRef: previous.orphanBufferRef ?? new WeakRef(buffer) }),
      archivedBeginningChunks: [],
      archivedBeginningBytes: 0,
      beginningCoverageEnd: 0,
      sawMediaCoverage: false,
      forwardedRanges: [],
      appendOrdinal: 0,
      changeTypeGeneration: 0,
      pendingTimelineEvents: [],
      unsafeTimelineReasons: new Set(previous.unsafeTimelineReasons),
    };
    metadata.set(buffer, value);
    knownMetadata.add(value);
    return value;
  };

  const unreadableTimelineState = (): MseTimelineState => ({
    readable: false,
    mode: 'unknown',
    timestampOffset: null,
    appendWindowStart: null,
    appendWindowEnd: null,
  });

  const readTimelineState = (buffer: SourceBuffer): MseTimelineState => {
    try {
      const mode = buffer.mode;
      const timestampOffset = buffer.timestampOffset;
      const appendWindowStart = buffer.appendWindowStart;
      const appendWindowEnd = buffer.appendWindowEnd;
      if (
        (mode !== 'segments' && mode !== 'sequence') ||
        !Number.isFinite(timestampOffset) ||
        !Number.isFinite(appendWindowStart) ||
        (!Number.isFinite(appendWindowEnd) && appendWindowEnd !== Number.POSITIVE_INFINITY)
      ) {
        return unreadableTimelineState();
      }
      return {
        readable: true,
        mode,
        timestampOffset: Object.is(timestampOffset, -0) ? 0 : timestampOffset,
        appendWindowStart: Object.is(appendWindowStart, -0) ? 0 : appendWindowStart,
        appendWindowEnd:
          appendWindowEnd === Number.POSITIVE_INFINITY
            ? 'infinity'
            : Object.is(appendWindowEnd, -0)
              ? 0
              : appendWindowEnd,
      };
    } catch {
      return unreadableTimelineState();
    }
  };

  const timelineReasonsForState = (state: MseTimelineState): MseTimelineUnsafeReason[] => {
    if (!state.readable) return ['source-buffer-state-unreadable'];
    const reasons: MseTimelineUnsafeReason[] = [];
    if (state.mode === 'sequence') reasons.push('sequence-mode');
    if (state.timestampOffset !== 0) reasons.push('timestamp-offset');
    if (state.appendWindowStart !== 0 || state.appendWindowEnd !== 'infinity') {
      reasons.push('append-window');
    }
    return reasons;
  };

  const noteUnsafe = (
    value: BufferMetadata,
    ...reasons: Array<MseTimelineUnsafeReason | undefined>
  ): void => {
    for (const reason of reasons) {
      if (reason) value.unsafeTimelineReasons.add(reason);
    }
  };

  const unsafeEnvelopeFor = (
    value: BufferMetadata,
  ): Pick<MseCaptureTimelineEnvelope, 'unsafeTimelineReason' | 'unsafeTimelineReasons'> => {
    const unsafeTimelineReasons = [...value.unsafeTimelineReasons];
    return unsafeTimelineReasons.length > 0
      ? {
          unsafeTimelineReason: unsafeTimelineReasons[0]!,
          unsafeTimelineReasons,
        }
      : {};
  };

  const unsafeEnvelopeForGroup = (
    groupId: string,
    extra: readonly MseTimelineUnsafeReason[] = [],
  ): Pick<MseCaptureTimelineEnvelope, 'unsafeTimelineReason' | 'unsafeTimelineReasons'> &
    { emptySourceBuffer?: true } => {
    const reasons = new Set(extra);
    let emptySourceBuffer = false;
    // The receiver sees only announced tracks. A bound buffer with no
    // committed append cannot be inferred from the other tracks' durations.
    for (const value of knownMetadata) {
      if (value.routeGeneration !== routeGeneration || value.groupId !== groupId) continue;
      if (value.appendOrdinal === 0) emptySourceBuffer = true;
      for (const reason of value.unsafeTimelineReasons) reasons.add(reason);
    }
    const unsafeTimelineReasons = [...reasons];
    return {
      ...(emptySourceBuffer && groupId === activeBoundGroupId && activeRouteKey.startsWith('bilibili:')
        ? { emptySourceBuffer: true as const }
        : {}),
      ...(unsafeTimelineReasons.length
        ? { unsafeTimelineReason: unsafeTimelineReasons[0]!, unsafeTimelineReasons }
        : {}),
    };
  };

  const sendTimelineEvent = (value: BufferMetadata, event: MseTimelineEvent): void => {
    if (
      !activeSessionId ||
      capturePaused ||
      value.routeGeneration !== routeGeneration ||
      !acceptsGroup(value.groupId)
    ) {
      return;
    }
    announce(value);
    send({
      type: 'timeline-event',
      sessionId: activeSessionId,
      routeKey: activeRouteKey,
      hookGeneration: routeGeneration,
      trackId: value.id,
      groupId: value.groupId,
      mime: value.mime,
      changeTypeGeneration: value.changeTypeGeneration,
      timelineEvent: event,
      ...unsafeEnvelopeFor(value),
    });
  };

  const recordTimelineEvent = (
    value: BufferMetadata,
    event: Omit<MseTimelineEvent, 'eventSequence'>,
  ): MseTimelineEvent => {
    timelineEventSequence += 1;
    const recorded: MseTimelineEvent = { eventSequence: timelineEventSequence, ...event };
    noteUnsafe(value, recorded.unsafeTimelineReason);
    if (value.pendingTimelineEvents.length >= 32) {
      value.pendingTimelineEvents.shift();
      noteUnsafe(value, 'timeline-event-overflow');
    }
    value.pendingTimelineEvents.push(recorded);
    sendTimelineEvent(value, recorded);
    return recorded;
  };

  const appendTimelineFor = (
    value: BufferMetadata,
    stateBefore: MseTimelineState,
    stateAfter: MseTimelineState,
  ): MseAppendTimelineSidecar => {
    value.appendOrdinal += 1;
    noteUnsafe(
      value,
      ...timelineReasonsForState(stateBefore),
      ...timelineReasonsForState(stateAfter),
    );
    const eventsBeforeAppend = value.pendingTimelineEvents.splice(0);
    const unsafeTimelineReasons = [...value.unsafeTimelineReasons];
    return {
      schemaVersion: 1,
      appendOrdinal: value.appendOrdinal,
      changeTypeGeneration: value.changeTypeGeneration,
      stateBefore,
      stateAfter,
      eventsBeforeAppend,
      ...(unsafeTimelineReasons.length > 0
        ? {
            unsafeTimelineReason: unsafeTimelineReasons[0]!,
            unsafeTimelineReasons,
          }
        : {}),
    };
  };

  const announce = (value: BufferMetadata): void => {
    if (
      !activeSessionId ||
      value.routeGeneration !== routeGeneration ||
      !acceptsGroup(value.groupId) ||
      value.announcedFor === activeSessionId
    ) {
      return;
    }
    value.announcedFor = activeSessionId;
    send({
      type: 'track',
      sessionId: activeSessionId,
      routeKey: activeRouteKey,
      hookGeneration: routeGeneration,
      trackId: value.id,
      groupId: value.groupId,
      mime: value.mime,
      changeTypeGeneration: value.changeTypeGeneration,
      ...unsafeEnvelopeFor(value),
    });
  };

  // Called after both the ordinary replay and a trusted sourceended event.
  // Either may arrive first. A successful endOfStream call alone does not
  // establish that every append was observed, retained, and delivered.
  function publishArchivedEnd(source: MediaSource, end: ArchivedEnd): void {
    const replay = end.replay;
    if (!end.witnessed || !replay || replay.delivered || replay.tracks.length !== 2) return;
    try {
      const current = () =>
        archivedEnds.get(source) === end &&
        end.replay === replay &&
        activeSessionId === replay.session &&
        !capturePaused &&
        activeBoundGroupId === end.groupId &&
        routeGeneration === end.generation &&
        mediaSourceGenerations.get(source) === routeGeneration &&
        mediaSourceGroups.get(source) === end.groupId &&
        attachmentStates.get(source)?.detached === false &&
        activeTargetSourceUrl &&
        mediaSourcesByBlobUrl.get(activeTargetSourceUrl) === replay.target &&
        replay.target.sourceRef.deref() === source &&
        replay.target.groupId === end.groupId &&
        replay.target.routeGeneration === end.generation &&
        routeKeyFor(scope.location.href) === activeRouteKey &&
        source.readyState === 'ended' &&
        source.sourceBuffers.length === 2;
      if (!current()) return;
      let hevc = 0,
        audio = 0;
      for (let i = 0; i < 2; i++) {
        const buffer = source.sourceBuffers[i];
        if (!buffer || buffer.updating !== false) return;
        const value = metadata.get(buffer);
        const submitted = submissions.get(buffer);
        const track = value && replay.tracks.find((row) => row.trackId === value.id);
        if (
          !value ||
          !track ||
          value.groupId !== end.groupId ||
          value.sourceRef?.deref() !== source ||
          value.routeGeneration !== end.generation ||
          value.forwardedFor !== replay.session ||
          submitted?.generation !== routeGeneration ||
          submitted.count !== value.appendOrdinal ||
          value.archivedBeginningChunks.length !== value.appendOrdinal ||
          value.appendOrdinal < 2 ||
          track.last - track.first + 1 !== value.appendOrdinal ||
          value.archivedBeginningBytes !== track.bytes ||
          value.changeTypeGeneration !== 0 ||
          value.unsafeTimelineReasons.size !== 1 ||
          !value.unsafeTimelineReasons.has('append-window')
        )
          return;
        const ranges = buffer.buffered;
        const timing = readTimelineState(buffer);
        if (
          !timing.readable ||
          timing.mode !== 'segments' ||
          timing.timestampOffset !== 0 ||
          timing.appendWindowStart !== 0 ||
          typeof timing.appendWindowEnd !== 'number' ||
          timing.appendWindowEnd <= 0 ||
          timing.appendWindowEnd !== value.beginningCoverageEnd ||
          ranges.length !== 1 ||
          ranges.start(0) !== 0 ||
          ranges.end(0) !== timing.appendWindowEnd
        )
          return;
        if (/^video\/mp4\s*;\s*codecs="(?:hev1|hvc1)\.[0-9A-Za-z.]+"$/u.test(value.mime)) hevc++;
        if (/^audio\/mp4\s*;\s*codecs="mp4a\.40\.2"$/u.test(value.mime)) audio++;
      }
      if (hevc !== 1 || audio !== 1 || !current() || archivedEnds.get(source) !== end) return;
      replay.delivered = true;
      send({
        type: 'archived-source-ended',
        sessionId: replay.session,
        groupId: end.groupId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
        timelineEvent: end.event,
        archivedTracks: replay.tracks,
        ...unsafeEnvelopeForGroup(end.groupId),
      });
    } catch {
      // Partial native visibility cannot make an archive eligible for merge.
    }
  }

  const publishLiveEnd = (groupId: string, timelineEvent: MseTimelineEvent): void => {
    if (!activeSessionId || capturePaused || !acceptsGroup(groupId)) return;
    const delivered = send({
      type: 'source-ended',
      sessionId: activeSessionId,
      groupId,
      routeKey: activeRouteKey,
      hookGeneration: routeGeneration,
      timelineEvent,
      ...unsafeEnvelopeForGroup(groupId, timelineEvent.endOfStreamError != null ? ['end-of-stream-error'] : []),
    });
    if (delivered && activeBoundGroupId === groupId)
      deliveredLiveEnd = { groupId, eventSequence: timelineEvent.eventSequence };
  };

  const flushPausedEnds = (): void => {
    for (const [groupId, timelineEvent] of endedWhilePaused) {
      if (!acceptsGroup(groupId)) continue;
      const delivered = send({
        type: 'source-ended',
        sessionId: activeSessionId,
        groupId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
        timelineEvent,
        ...(timelineEvent.unsafeTimelineReason
          ? { unsafeTimelineReason: timelineEvent.unsafeTimelineReason }
          : {}),
        ...unsafeEnvelopeForGroup(groupId),
      });
      if (delivered && activeBoundGroupId === groupId)
        deliveredLiveEnd = { groupId, eventSequence: timelineEvent.eventSequence };
    }
    endedWhilePaused.clear();
  };

  const resumeArchivedEnd = (): void => {
    if (!activeTargetSourceUrl) return;
    const source = mediaSourcesByBlobUrl.get(activeTargetSourceUrl)?.sourceRef.deref();
    const end = source && archivedEnds.get(source);
    if (source && end) publishArchivedEnd(source, end);
  };

  const replayBeginningArchive = (): void => {
    if (!activeSessionId || capturePaused) return;
    const session = activeSessionId;
    const target = activeTargetSourceUrl
      ? mediaSourcesByBlobUrl.get(activeTargetSourceUrl)
      : undefined;
    const source = target?.sourceRef.deref();
    const end = source && archivedEnds.get(source);
    const tracks: ReplayTrack[] = [];
    let complete =
      !!end && activeBoundGroupId === end.groupId && end.generation === routeGeneration;
    // Keep archived bytes even if their native source has been collected.
    // Only proven-dead, empty entries are disposable; no timer or GC is required.
    pruneCollectedEmptyMetadata();
    for (const value of knownMetadata) {
      if (value.routeGeneration !== routeGeneration) continue;
      if (!acceptsGroup(value.groupId)) continue;
      if (complete && (!value.archivedBeginningChunks.length || tracks.length >= 2))
        complete = false;
      if (value.archivedBeginningChunks.length === 0) continue;
      const referencedSource = value.sourceRef?.deref();
      const replaySource =
        referencedSource && mediaSourceGroups.get(referencedSource) === value.groupId
          ? referencedSource
          : undefined;
      announce(value);
      value.forwardedFor = activeSessionId;
      value.forwardedRanges = [];
      const first = chunkSequence + 1;
      let bytes = 0;
      for (const archived of value.archivedBeginningChunks) {
        const replay = archived.bytes.slice(0);
        if (complete) {
          if (
            archived.initialization !== (chunkSequence + 1 === first) ||
            archived.timeline.appendOrdinal !== chunkSequence + 2 - first
          )
            complete = false;
          bytes += replay.byteLength;
        }
        const timeline = {
          ...archived.timeline,
          ...unsafeEnvelopeFor(value),
        } satisfies MseAppendTimelineSidecar;
        const forwarded = addForwardedCoverage(value, session, archived.coverageRanges);
        chunkSequence += 1;
        const posted = send(
          {
            type: 'chunk',
            sessionId: activeSessionId,
            routeKey: activeRouteKey,
            hookGeneration: routeGeneration,
            trackId: value.id,
            groupId: value.groupId,
            mime: value.mime,
            sequence: chunkSequence,
            bytes: replay,
            initialization: archived.initialization,
            bootstrap: true,
            beginningArchive: true,
            timeline,
            changeTypeGeneration: value.changeTypeGeneration,
            ...unsafeEnvelopeFor(value),
            ...timingForRanges(
              replaySource, forwarded, archived.coverageOverflowEnd, value.unarchivedOverflowEnd,
            ),
          },
          [replay],
        );
        if (!posted) complete = false;
      }
      if (complete) tracks.push({ trackId: value.id, first, last: chunkSequence, bytes });
    }
    if (
      complete &&
      target &&
      source &&
      end &&
      tracks.length === 2 &&
      archivedEnds.get(source) === end
    ) {
      end.replay = { session, target, tracks, delivered: false };
      publishArchivedEnd(source, end);
    }
  };

  const readBufferedRanges = (buffer: SourceBuffer): RangeObservation => {
    try {
      const buffered = buffer.buffered;
      const count = buffered.length;
      if (!Number.isSafeInteger(count) || count < 0 || count > 0xffffffff) return;
      if (count > maxForwardedRanges) {
        // Normalized TimeRanges are ordered. The last end is a lower bound
        // on required coverage, never proof of the omitted intervals.
        const start = buffered.start(count - 1);
        const end = buffered.end(count - 1);
        return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start
          ? { overflowEnd: end }
          : undefined;
      }
      const ranges: BufferedRange[] = [];
      let previousEnd = 0;
      for (let index = 0; index < count; index += 1) {
        const start = buffered.start(index);
        const end = buffered.end(index);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < previousEnd || end <= start)
          return;
        ranges.push([start, end]);
        previousEnd = end;
      }
      return ranges;
    } catch {
      return undefined;
    }
  };

  const subtractBufferedRanges = (
    after: readonly BufferedRange[],
    before: readonly BufferedRange[],
  ): BufferedRange[] => {
    const additions: BufferedRange[] = [];
    let index = 0;
    for (const [afterStart, afterEnd] of after) {
      // Both lists are sorted and non-overlapping. Retain a crossing
      // interval for the next range instead of rebuilding a list per pair.
      let cursor = afterStart;
      while (index < before.length) {
        const [start, end] = before[index]!;
        if (start >= afterEnd) break;
        if (start - cursor > 0.001) additions.push([cursor, start]);
        cursor = Math.max(cursor, end);
        if (end > afterEnd) break;
        index++;
      }
      if (afterEnd - cursor > 0.001) additions.push([cursor, afterEnd]);
    }
    return additions;
  };

  function mergeBufferedRanges(ranges: readonly BufferedRange[]): BufferedRange[] {
    const sorted = [...ranges].sort((left, right) => left[0] - right[0] || left[1] - right[1]);
    const merged: BufferedRange[] = [];
    for (const [start, end] of sorted) {
      const previous = merged[merged.length - 1];
      if (previous && start <= previous[1] + 0.001) {
        previous[1] = Math.max(previous[1], end);
      } else {
        merged.push([start, end]);
      }
    }
    return merged;
  }

  const addForwardedCoverage = (
    value: BufferMetadata,
    sessionId: string,
    additions: readonly BufferedRange[],
  ): BufferedRange[] => {
    if (value.forwardedFor !== sessionId) {
      value.forwardedFor = sessionId;
      value.forwardedRanges = [];
    }
    const merged = mergeBufferedRanges([...value.forwardedRanges, ...additions]);
    // Keep the previous proof intact on overflow. Never retain the growing
    // disjoint list or send its bounding interval as if it were continuous.
    if (merged.length <= maxForwardedRanges) value.forwardedRanges = merged;
    return merged;
  };

  const timingForRanges = (
    source: MediaSource | undefined,
    ranges: readonly BufferedRange[],
    archivedOverflowEnd?: number,
    unarchivedOverflowEnd?: number,
  ): Record<string, unknown> => {
    const duration = source?.duration;
    if (archivedOverflowEnd != null || ranges.length > maxForwardedRanges) {
      return {
        bufferedRanges: [],
        coverageOverflowEnd: Math.max(
          archivedOverflowEnd ?? 0, unarchivedOverflowEnd ?? 0, ranges.at(-1)?.[1] ?? 0,
        ),
        ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0
          ? { duration }
          : {}),
      };
    }
    return {
      ...(unarchivedOverflowEnd == null ? {} : { coverageOverflowEnd: unarchivedOverflowEnd }),
      ...(ranges.length > 0
        ? {
            bufferedStart: ranges[0]![0],
            bufferedEnd: ranges[ranges.length - 1]![1],
            bufferedRanges: ranges,
          }
        : {}),
      ...(typeof duration === 'number' && Number.isFinite(duration) && duration > 0
        ? { duration }
        : {}),
    };
  };

  const archiveBeginningChunk = (
    value: BufferMetadata,
    bytes: ArrayBuffer,
    additions: readonly BufferedRange[],
    timeline: MseAppendTimelineSidecar,
  ): void => {
    if (value.routeGeneration !== routeGeneration) return;
    const sortedAdditions = [...additions].sort((left, right) => left[0] - right[0]);
    const wasBeforeFirstMediaRange = !value.sawMediaCoverage;
    if (sortedAdditions.length > 0) value.sawMediaCoverage = true;

    const acceptedAdditions: BufferedRange[] = [];
    let candidateEnd = value.beginningCoverageEnd;
    let hasDisconnectedAddition = false;
    for (const [start, end] of sortedAdditions) {
      if (
        start < maxArchivedBeginningSeconds &&
        start <= candidateEnd + beginningGapToleranceSeconds
      ) {
        acceptedAdditions.push([start, end]);
        candidateEnd = Math.max(candidateEnd, end);
      } else {
        hasDisconnectedAddition = true;
      }
    }

    // Successful no-range appends before the first media range are MSE
    // initialization/configuration data. Once media coverage exists, a
    // no-range append is not guessed to be part of the beginning.
    const initializationChunk = wasBeforeFirstMediaRange && sortedAdditions.length === 0;
    if (!initializationChunk && acceptedAdditions.length === 0) return;
    // A single append that introduces both a beginning and a disconnected
    // watch-history range cannot be split safely, so do not archive it.
    if (hasDisconnectedAddition) return;
    if (
      bytes.byteLength === 0 ||
      archivedBeginningChunks >= maxArchivedChunks ||
      value.archivedBeginningChunks.length >= maxArchivedChunksPerTrack ||
      archivedBeginningBytes + bytes.byteLength > maxArchivedBeginningBytes ||
      value.archivedBeginningBytes + bytes.byteLength > maxArchivedBeginningBytesPerTrack
    ) {
      return;
    }

    const owned = bytes.slice(0);
    const coverage = mergeBufferedRanges(acceptedAdditions);
    if (acceptedAdditions.length > 0) value.beginningCoverageEnd = candidateEnd;
    value.archivedBeginningChunks.push({
      bytes: owned,
      ...(coverage.length > maxForwardedRanges
        ? { coverageRanges: [], coverageOverflowEnd: coverage[coverage.length - 1]![1] }
        : { coverageRanges: coverage }),
      initialization: initializationChunk,
      timeline,
    });
    value.archivedBeginningBytes += owned.byteLength;
    archivedBeginningBytes += owned.byteLength;
    archivedBeginningChunks++;
  };

  const resetRoute = (nextRouteKey: string, force = false, selectedSourceUrl?: string): boolean => {
    if (!nextRouteKey || (!force && nextRouteKey === activeRouteKey)) return false;
    const previousRouteKey = activeRouteKey;
    const previousSessionId = activeSessionId;
    const previousGeneration = routeGeneration;
    const selectedRecord =
      force && nextRouteKey === activeRouteKey && selectedSourceUrl
        ? mediaSourcesByBlobUrl.get(selectedSourceUrl)
        : undefined;
    const selectedSource =
      selectedRecord?.routeGeneration === previousGeneration
        ? selectedRecord.sourceRef.deref()
        : undefined;
    const selectedGroupId = selectedSource ? currentGroupFor(selectedSource) : undefined;
    const preservedMetadata = selectedSource
      ? [...knownMetadata].filter(
          (value) =>
            value.sourceRef?.deref() === selectedSource &&
            value.groupId === selectedGroupId &&
            value.routeGeneration === previousGeneration,
        )
      : [];
    activeRouteKey = nextRouteKey;
    pendingLive = undefined;
    deliveredLiveEnd = undefined;
    activeSessionId = undefined;
    pausedEndOverflow = false;
    activeTargetSourceUrl = undefined;
    activeBoundGroupId = undefined;
    capturePaused = false;
    beginningReplayPending = false;
    endedWhilePaused.clear();
    archivedBeginningBytes = 0;
    archivedBeginningChunks = 0;
    routeGeneration += 1;
    let promotedGroupId: string | undefined;
    if (selectedRecord && selectedSource) {
      // The isolated Agent can observe a new player only after the page has
      // already created and attached its MediaSource. Promote that exact,
      // explicitly selected source into the fresh generation rather than
      // stranding its blob mapping in the previous generation. A new group ID
      // still fences late append callbacks from the retired lifecycle.
      mediaSourceSequence += 1;
      promotedGroupId = `media-source-${mediaSourceSequence}`;
      mediaSourceGroups.set(selectedSource, promotedGroupId);
      mediaSourceGenerations.set(selectedSource, routeGeneration);
      selectedRecord.groupId = promotedGroupId;
      selectedRecord.routeGeneration = routeGeneration;
      mediaSourcesByBlobUrl.delete(selectedSourceUrl!);
      mediaSourcesByBlobUrl.set(selectedSourceUrl!, selectedRecord);
    }
    // Keep only weak, stale route records. They cannot bind this route unless
    // the page proves it deliberately reused the same MediaSource, at which
    // point currentGroupFor advances the record and announces a fresh binding.
    for (const [url, record] of mediaSourcesByBlobUrl) {
      if (!record.sourceRef.deref()) mediaSourcesByBlobUrl.delete(url);
    }
    const preservedSet = new Set(preservedMetadata);
    for (const value of knownMetadata) {
      if (promotedGroupId && preservedSet.has(value)) {
        value.groupId = promotedGroupId;
        value.routeGeneration = routeGeneration;
        value.forwardedRanges = [];
        delete value.announcedFor;
        delete value.forwardedFor;
        archivedBeginningBytes += value.archivedBeginningBytes;
        archivedBeginningChunks += value.archivedBeginningChunks.length;
        continue;
      }
      // Route ownership is immutable. Old SourceBuffers stay old and are
      // ignored unless a later append proves the site deliberately reused one
      // for a fresh timeline. No bytes (including init segments) cross a route
      // boundary; a reused buffer must rebuild its archive from new appends.
      if (value.routeGeneration !== routeGeneration) {
        value.archivedBeginningChunks = [];
        value.archivedBeginningBytes = 0;
        value.beginningCoverageEnd = 0;
        value.sawMediaCoverage = false;
        value.appendOrdinal = 0;
        value.changeTypeGeneration = 0;
        value.pendingTimelineEvents = [];
        value.unsafeTimelineReasons.clear();
      }
      value.forwardedRanges = [];
      delete value.announcedFor;
      delete value.forwardedFor;
    }
    // The WeakMap keeps SourceBuffer identity without preventing collection,
    // while this strong set exists only for the current route's replay scan.
    // Releasing it here prevents a long-lived SPA from permanently hitting the
    // 64-track archive guard after many consecutive videos. A deliberately
    // reused buffer is added back when its first fresh append forks metadata.
    knownMetadata.clear();
    nextGrowthScan = archiveTrackLimit;
    for (const value of preservedMetadata) knownMetadata.add(value);
    send({
      type: 'route-reset',
      ...(previousSessionId ? { sessionId: previousSessionId } : {}),
      previousRouteKey,
      routeKey: activeRouteKey,
      hookGeneration: routeGeneration,
    });
    return true;
  };

  const handleControl = (event: MessageEvent): void => {
    const message = event.data as Record<string, unknown> | null;
    if (
      !message ||
      message.channel !== channel ||
      message.direction !== 'agent-to-main' ||
      typeof message.command !== 'string'
    ) {
      return;
    }
    const controlMatchesActiveRoute = (): boolean => {
      if (typeof message.routeKey === 'string' && message.routeKey !== activeRouteKey) {
        return false;
      }
      if (
        typeof message.hookGeneration === 'number' &&
        message.hookGeneration !== routeGeneration
      ) {
        return false;
      }
      return true;
    };
    if (message.command === 'start' && typeof message.sessionId === 'string') {
      if (
        (message.protocolVersion != null && message.protocolVersion !== protocolVersion) ||
        (message.hookBuildId != null && message.hookBuildId !== buildId)
      ) {
        send({
          type: 'health',
          sessionId: message.sessionId,
          health: 'reload-required',
          routeKey: activeRouteKey,
          hookGeneration: routeGeneration,
        });
        return;
      }
      const requestedPageUrl =
        typeof message.pageUrl === 'string' ? message.pageUrl : scope.location.href;
      resetRoute(routeKeyFor(requestedPageUrl));
      if (pausedEndOverflow && activeSessionId === message.sessionId) return;
      activeTargetSourceUrl =
        typeof message.targetSourceUrl === 'string' && message.targetSourceUrl.length > 0
          ? message.targetSourceUrl
          : undefined;
      bindTargetSource();
      if (activeSessionId === message.sessionId) {
        capturePaused = false;
        send({
          type: 'started',
          sessionId: activeSessionId,
          resumed: true,
          routeKey: activeRouteKey,
          hookGeneration: routeGeneration,
          ...(activeBoundGroupId ? { boundGroupId: activeBoundGroupId } : {}),
          waiting: activeTargetSourceUrl != null && activeBoundGroupId == null,
        });
        if (beginningReplayPending) {
          beginningReplayPending = false;
          replayBeginningArchive();
        } else resumeArchivedEnd();
        flushPausedEnds();
        return;
      }
      activeSessionId = message.sessionId;
      pendingLive = undefined;
      deliveredLiveEnd = undefined;
      pausedEndOverflow = false;
      capturePaused = false;
      beginningReplayPending = false;
      endedWhilePaused.clear();
      chunkSequence = 0;
      for (const value of knownMetadata) {
        value.forwardedFor = activeSessionId;
        value.forwardedRanges = [];
      }
      send({
        type: 'started',
        sessionId: activeSessionId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
        ...(activeBoundGroupId ? { boundGroupId: activeBoundGroupId } : {}),
        waiting: activeTargetSourceUrl != null && activeBoundGroupId == null,
      });
      replayBeginningArchive();
      return;
    }
    if (message.command === 'pause') {
      if (
        controlMatchesActiveRoute() &&
        (message.sessionId == null || message.sessionId === activeSessionId)
      ) {
        pendingLive = undefined;
        capturePaused = true;
      }
      return;
    }
    if (message.command === 'resume') {
      if (pausedEndOverflow) return;
      if (
        controlMatchesActiveRoute() &&
        typeof message.sessionId === 'string' &&
        message.sessionId === activeSessionId
      ) {
        capturePaused = false;
        send({
          type: 'resumed',
          sessionId: activeSessionId,
          routeKey: activeRouteKey,
          hookGeneration: routeGeneration,
          ...(activeBoundGroupId ? { boundGroupId: activeBoundGroupId } : {}),
          waiting: activeTargetSourceUrl != null && activeBoundGroupId == null,
        });
        if (beginningReplayPending) {
          beginningReplayPending = false;
          replayBeginningArchive();
        } else resumeArchivedEnd();
        flushPausedEnds();
      }
      return;
    }
    if (message.command === 'stop') {
      if (
        controlMatchesActiveRoute() &&
        (message.sessionId == null || message.sessionId === activeSessionId)
      ) {
        activeSessionId = undefined;
        pendingLive = undefined;
        deliveredLiveEnd = undefined;
        pausedEndOverflow = false;
        activeTargetSourceUrl = undefined;
        activeBoundGroupId = undefined;
        capturePaused = false;
        beginningReplayPending = false;
        endedWhilePaused.clear();
      }
      return;
    }
    if (message.command === 'reset-route') {
      const pageUrl = typeof message.pageUrl === 'string' ? message.pageUrl : scope.location.href;
      const mediaIdentity =
        message.mediaIdentity != null && typeof message.mediaIdentity === 'object'
          ? (message.mediaIdentity as Record<string, unknown>)
          : undefined;
      const selectedSourceUrl =
        typeof mediaIdentity?.sourceUrl === 'string' && mediaIdentity.sourceUrl.length > 0
          ? mediaIdentity.sourceUrl
          : undefined;
      resetRoute(routeKeyFor(pageUrl), message.force === true, selectedSourceUrl);
      return;
    }
    if (message.command === 'clear' && activeSessionId && message.sessionId === activeSessionId &&
        controlMatchesActiveRoute()) {
      pendingLive = undefined;
      deliveredLiveEnd = undefined;
      send({
        type: 'cleared',
        sessionId: activeSessionId,
        routeKey: activeRouteKey,
        hookGeneration: routeGeneration,
      });
      for (const value of knownMetadata) {
        delete value.announcedFor;
        value.forwardedFor = activeSessionId;
        value.forwardedRanges = [];
      }
      if (capturePaused) beginningReplayPending = true;
      else replayBeginningArchive();
    }
  };
  let routeCheckTimer: number | undefined;
  const handlePageRouteSignal = (): void => {
    resetRoute(routeKeyFor(scope.location.href));
    // Some site lifecycle events fire just before History is committed.
    // Keep immediate invalidation, but only one latest-URL check per task burst.
    if (routeCheckTimer == null) {
      routeCheckTimer = scope.setTimeout(() => {
        routeCheckTimer = undefined;
        resetRoute(routeKeyFor(scope.location.href));
      }, 0);
    }
  };

  // Observation starts only after the native operation succeeds. Page-defined
  // EventTarget overrides must not turn that success into a playback error.
  const removeBufferObserver = (
    buffer: SourceBuffer,
    type: string,
    listener: EventListener,
  ): void => {
    try {
      buffer.removeEventListener(type, listener);
    } catch {
      // A refused removal leaves only an inert callback. Other registrations
      // and the pending byte owner must still be released independently.
    }
  };
  const observeBufferOperation = (
    buffer: SourceBuffer,
    onSettled: (outcome: 'completed' | 'aborted' | 'error' | undefined) => void,
  ): void => {
    let active = true;
    const completed = (): void => finish('completed');
    const failed = (): void => finish('error');
    const aborted = (): void => finish('aborted');
    function finish(outcome: 'completed' | 'aborted' | 'error' | undefined): void {
      if (!active) return;
      active = false;
      removeBufferObserver(buffer, 'updateend', completed);
      removeBufferObserver(buffer, 'error', failed);
      removeBufferObserver(buffer, 'abort', aborted);
      try {
        onSettled(outcome);
      } catch {
        // Optional capture bookkeeping must never escape into native playback.
      }
    }
    try {
      buffer.addEventListener('updateend', completed);
      if (active) buffer.addEventListener('error', failed);
      if (active) buffer.addEventListener('abort', aborted);
    } catch {
      // Includes a host override that registers and then throws.
      finish(undefined);
    }
  };

  // Installation is a transaction. A locked late prototype must not leave
  // earlier wrappers retaining a half-installed hook for the document lifetime.
  const installRollbacks: Array<() => void> = [];
  let rollbackFailed = false;
  const rollbackTo = (checkpoint: number): void => {
    while (installRollbacks.length > checkpoint) {
      try {
        installRollbacks.pop()!();
      } catch {
        rollbackFailed = true;
      }
    }
  };
  const replaceOwned = <T extends object, K extends keyof T>(
    target: T,
    key: K,
    replacement: T[K],
  ): void => {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    const previousValue = target[key];
    // Register first: a page-defined setter may assign and then throw.
    installRollbacks.push(() => {
      // Never overwrite a method another script installed in the meantime.
      if (target[key] !== replacement) return;
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else if (!Reflect.deleteProperty(target, key)) throw new Error('MSE hook rollback failed');
      // Restoring an accessor descriptor cannot undo arbitrary setter state.
      // If our function remains installed, require reload rather than retrying.
      if (target[key] !== previousValue) throw new Error('MSE hook rollback was incomplete');
    });
    // The serialized MAIN-world function may execute without strict mode.
    // Check the result explicitly instead of relying on assignment throwing.
    if (!Reflect.set(target, key, replacement) || target[key] !== replacement) {
      throw new Error('MSE hook method installation failed');
    }
  };
  const listenOwned = (target: EventTarget, type: string, listener: EventListener): void => {
    installRollbacks.push(() => target.removeEventListener(type, listener));
    target.addEventListener(type, listener);
  };

  try {
    installRollbacks.push(() => {
      if (routeCheckTimer != null) scope.clearTimeout(routeCheckTimer);
      routeCheckTimer = undefined;
    });
    listenOwned(scope, 'message', handleControl as EventListener);
    listenOwned(scope, 'popstate', handlePageRouteSignal);
    listenOwned(scope, 'hashchange', handlePageRouteSignal);
    for (const eventName of [
      'yt-navigate-finish',
      'yt-page-data-updated',
      'bili-page-change',
      'bili-video-switched',
    ]) {
      listenOwned(scope.document, eventName, handlePageRouteSignal);
    }
    let historyCheckpoint = installRollbacks.length;
    try {
      const historyTarget = scope.history;
      const originalPushState = historyTarget.pushState;
      replaceOwned(
        historyTarget,
        'pushState',
        function (data: unknown, unused: string, url?: string | URL | null): void {
          originalPushState.call(historyTarget, data, unused, url);
          handlePageRouteSignal();
        },
      );
      // Optional methods are independently useful; preserve a working pushState
      // observer if replaceState is locked. The outer transaction still owns it.
      historyCheckpoint = installRollbacks.length;
      const originalReplaceState = historyTarget.replaceState;
      replaceOwned(
        historyTarget,
        'replaceState',
        function (data: unknown, unused: string, url?: string | URL | null): void {
          originalReplaceState.call(historyTarget, data, unused, url);
          handlePageRouteSignal();
        },
      );
    } catch {
      rollbackTo(historyCheckpoint);
      if (rollbackFailed) throw new Error('History hook rollback failed');
      // URL polling and the isolated Agent remain available if History is locked.
    }

    const originalAddSourceBuffer = mediaSourcePrototype.addSourceBuffer;
    const originalAppendBuffer = sourceBufferPrototype.appendBuffer;
    const originalEndOfStream = mediaSourcePrototype.endOfStream;
    const originalChangeType = sourceBufferPrototype.changeType;
    const originalRemove = sourceBufferPrototype.remove;
    const originalAbort = sourceBufferPrototype.abort;

    // A player element exposes only its blob URL. Preserve the native URL API
    // while retaining a page-local association to the MediaSource group so a
    // capture session can bind to exactly the selected player on multi-player
    // pages. Revocation keeps a bounded route-local lookup because an already
    // attached media element may continue playing that URL.
    let urlCheckpoint = installRollbacks.length;
    try {
      const urlConstructor = scope.URL;
      const originalCreateObjectUrl = urlConstructor.createObjectURL;
      const originalRevokeObjectUrl = urlConstructor.revokeObjectURL;
      if (typeof originalCreateObjectUrl === 'function') {
        replaceOwned(
          urlConstructor,
          'createObjectURL',
          function (object: Blob | MediaSource): string {
            const url = Reflect.apply(originalCreateObjectUrl, urlConstructor, [object]) as string;
            if (object instanceof MediaSourceConstructor) {
              const record: BlobMediaSourceRecord = {
                sourceRef: new WeakRef(object),
                groupId: currentGroupFor(object),
                routeGeneration,
                revoked: false,
              };
              mediaSourcesByBlobUrl.delete(url);
              mediaSourcesByBlobUrl.set(url, record);
              while (mediaSourcesByBlobUrl.size > maxRememberedBlobUrls) {
                const oldest = mediaSourcesByBlobUrl.keys().next().value as string | undefined;
                if (!oldest) break;
                if (oldest === activeTargetSourceUrl && mediaSourcesByBlobUrl.size > 1) {
                  const active = mediaSourcesByBlobUrl.get(oldest);
                  mediaSourcesByBlobUrl.delete(oldest);
                  if (active) mediaSourcesByBlobUrl.set(oldest, active);
                  continue;
                }
                mediaSourcesByBlobUrl.delete(oldest);
              }
              if (url === activeTargetSourceUrl) bindTargetSource(true);
            }
            return url;
          },
        );
      }
      if (typeof originalRevokeObjectUrl === 'function') {
        // A locked revoke method must not disable working player/blob binding.
        urlCheckpoint = installRollbacks.length;
        replaceOwned(urlConstructor, 'revokeObjectURL', function (url: string): void {
          const normalizedUrl = String(url);
          const record = mediaSourcesByBlobUrl.get(normalizedUrl);
          if (record && record.routeGeneration === routeGeneration) {
            // Revoking an object URL prevents future consumers, but an already
            // attached media element can keep playing it. Retain the association
            // until the route changes so a user can begin capture afterwards.
            record.revoked = true;
            mediaSourcesByBlobUrl.delete(normalizedUrl);
            mediaSourcesByBlobUrl.set(normalizedUrl, record);
          }
          Reflect.apply(originalRevokeObjectUrl, urlConstructor, [url]);
        });
      }
    } catch {
      rollbackTo(urlCheckpoint);
      if (rollbackFailed) throw new Error('URL hook rollback failed');
      // Some pages lock URL statics. Capture-all remains available in that case.
    }

    replaceOwned(
      mediaSourcePrototype,
      'addSourceBuffer',
      function (this: MediaSource, mime: string): SourceBuffer {
        const buffer = Reflect.apply(originalAddSourceBuffer, this, [mime]) as SourceBuffer;
        retireArchivedEnd(this);
        metadataFor(buffer, mime, currentGroupFor(this), this);
        return buffer;
      },
    );

    let removalObserved = false;
    const removalCheckpoint = installRollbacks.length;
    try {
      const remove = mediaSourcePrototype.removeSourceBuffer;
      const hostname = new URL(scope.location.href).hostname;
      if (
        typeof remove === 'function' &&
        (hostname === 'bilibili.com' || hostname.endsWith('.bilibili.com'))
      ) {
        replaceOwned(
          mediaSourcePrototype,
          'removeSourceBuffer',
          function (this: MediaSource, buffer: SourceBuffer): void {
            Reflect.apply(remove, this, [buffer]);
            retireArchivedEnd(this, 'detach');
            // An unused buffer can disappear while its MediaSource stays
            // alive. Never release a submitted, announced or unsafe track.
            const value = metadata.get(buffer);
            if (
              value && bufferSources.get(buffer) === this && !submissions.has(buffer) &&
              !value.removalStarted && !value.announcedFor && !value.appendOrdinal &&
              !value.changeTypeGeneration && !value.archivedBeginningChunks.length &&
              !value.pendingTimelineEvents.length && !value.unsafeTimelineReasons.size
            ) knownMetadata.delete(value);
          },
        );
        removalObserved = true;
      }
    } catch {
      rollbackTo(removalCheckpoint);
      if (rollbackFailed) throw new Error('SourceBuffer removal hook rollback failed');
    }

    replaceOwned(
      sourceBufferPrototype,
      'appendBuffer',
      function (this: SourceBuffer, source: BufferSource): void {
        const appendRouteGeneration = routeGeneration;
        // Active capture already copies appends irrespective of archive admission.
        // Do not scan all source records on that hot path just to reopen a guard
        // which cannot block the current append.
        if ((!activeSessionId || capturePaused) && knownMetadata.size >= archiveTrackLimit) {
          pruneCollectedEmptyMetadata();
        }
        const canArchiveBeginning =
          archivedBeginningBytes < maxArchivedBeginningBytes &&
          archivedBeginningChunks < maxArchivedChunks && knownMetadata.size < archiveTrackLimit;
        let copy: ArrayBuffer | undefined;
        let beforeRanges: RangeObservation;
        let stateBefore = unreadableTimelineState();
        if ((activeSessionId && !capturePaused) || canArchiveBeginning) {
          try {
            beforeRanges = readBufferedRanges(this);
            stateBefore = readTimelineState(this);
            const sourceView = ArrayBuffer.isView(source)
              ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
              : new Uint8Array(source);
            const owned = new Uint8Array(sourceView.byteLength);
            owned.set(sourceView);
            copy = owned.buffer;
          } catch {
            copy = undefined;
          }
        }

        Reflect.apply(originalAppendBuffer, this, [source]);
        let batch: PendingLiveAppends | undefined;
        // Count native success independently of copying, archive admission and
        // updateend ordering. A failed or omitted copy leaves a permanent gap.
        if (activeRouteKey.startsWith('bilibili:')) {
          const submitted = submissions.get(this);
          if (submitted?.generation === appendRouteGeneration) submitted.count++;
          else submissions.set(this, { generation: appendRouteGeneration, count: 1 });
          const owner = bufferSources.get(this);
          if (owner) {
            retireArchivedEnd(owner, copy?.byteLength ? 'append' : 'mutation');
            const groupId = mediaSourceGroups.get(owner);
            if (groupId && copy?.byteLength && mediaSourceGenerations.get(owner) === appendRouteGeneration) {
              batch = inFlightBySource.get(owner);
              if (!batch || batch.groupId !== groupId) {
                batch = { groupId, count: 0, failed: false };
                inFlightBySource.set(owner, batch);
              } else if (!batch.count) {
                batch.failed = false;
                delete batch.end;
              }
              batch.count++;
            }
          }
        }
        if (!copy?.byteLength) return;
        let forwarded = false;
        const commit = (): void => {
          if (!copy) return;
          let value = metadataFor(this);
          if (appendRouteGeneration !== routeGeneration) {
            copy = undefined;
            return;
          }
          const afterRanges = readBufferedRanges(this);
          const additions = Array.isArray(afterRanges) && Array.isArray(beforeRanges)
            ? subtractBufferedRanges(afterRanges, beforeRanges)
            : undefined;
          if (value.routeGeneration !== routeGeneration) {
            if (!additions || !Array.isArray(beforeRanges)) return;
            const startsFreshTimeline =
              beforeRanges.length === 0 &&
              (additions.length === 0 ||
                additions.some(([start]) => start <= beginningGapToleranceSeconds));
            // A page listener registered before this wrapper may call
            // endOfStream() from the same updateend event before our commit
            // listener runs. The append still belongs to this generation; the
            // immutable appendRouteGeneration check above is the stale in-flight
            // guard, while a fresh timeline proves intentional SourceBuffer reuse.
            if (!startsFreshTimeline) {
              copy = undefined;
              return;
            }
            value = forkMetadataForCurrentRoute(this, value);
          }
          let overflowEnd: number | undefined;
          if (!additions) {
            // Bytes still belong to the active capture. They cannot prove a
            // fresh timeline or be safely replayed as an initialization chunk.
            value.sawMediaCoverage = true;
            if (beforeRanges == null || afterRanges == null) {
              noteUnsafe(value, 'source-buffer-observation-failed');
            } else {
              overflowEnd = Math.max(
                Array.isArray(beforeRanges) ? beforeRanges.at(-1)?.[1] ?? 0 : beforeRanges.overflowEnd,
                Array.isArray(afterRanges) ? afterRanges.at(-1)?.[1] ?? 0 : afterRanges.overflowEnd,
              );
              value.unarchivedOverflowEnd = Math.max(value.unarchivedOverflowEnd ?? 0, overflowEnd);
            }
          }
          const initialization = !value.sawMediaCoverage && additions?.length === 0;
          const timeline = appendTimelineFor(value, stateBefore, readTimelineState(this));
          if (additions) archiveBeginningChunk(value, copy, additions, timeline);
          const sessionId = activeSessionId;
          if (sessionId && !capturePaused && acceptsGroup(value.groupId)) {
            const forwardedRanges = additions ? addForwardedCoverage(value, sessionId, additions) : [];
            announce(value);
            chunkSequence += 1;
            forwarded = send(
              {
                type: 'chunk',
                sessionId,
                routeKey: activeRouteKey,
                hookGeneration: routeGeneration,
                trackId: value.id,
                groupId: value.groupId,
                mime: value.mime,
                sequence: chunkSequence,
                bytes: copy,
                initialization,
                timeline,
                changeTypeGeneration: value.changeTypeGeneration,
                ...unsafeEnvelopeFor(value),
                ...timingForRanges(
                  value.sourceRef?.deref(), forwardedRanges, overflowEnd, value.unarchivedOverflowEnd,
                ),
                ...(!additions ? { bufferedRanges: [] } : {}),
              },
              [copy],
            );
          }
          copy = undefined;
        };
        observeBufferOperation(this, (outcome) => {
          const markObservationFailure = (): void => {
            const value = metadataFor(this);
            if (
              appendRouteGeneration !== routeGeneration ||
              value.routeGeneration !== routeGeneration
            )
              return;
            noteUnsafe(value, 'source-buffer-observation-failed');
            delete value.announcedFor;
            announce(value);
          };
          try {
            if (outcome === 'completed') {
              commit();
              if (
                !forwarded && batch && activeSessionId && !capturePaused &&
                activeBoundGroupId === batch.groupId
              ) markObservationFailure();
            }
            else if (outcome == null) markObservationFailure();
          } catch {
            markObservationFailure();
          } finally {
            copy = undefined;
            if (batch) {
              if (!forwarded) batch.failed = true;
              if (--batch.count === 0 && batch === pendingLive) {
                pendingLive = undefined;
                if (!batch.failed && batch.end && activeBoundGroupId === batch.groupId)
                  publishLiveEnd(batch.groupId, batch.end);
              }
            }
          }
        });
      },
    );

    if (typeof originalRemove === 'function') {
      replaceOwned(
        sourceBufferPrototype,
        'remove',
        function (this: SourceBuffer, start: number, end: number): void {
          const operationRouteGeneration = routeGeneration;
          const value = metadataFor(this);
          const stateBefore = readTimelineState(this);
          Reflect.apply(originalRemove, this, [start, end]);
          value.removalStarted = true;
          const owner = bufferSources.get(this);
          if (owner) retireArchivedEnd(owner);
          observeBufferOperation(this, (outcome) => {
            if (
              operationRouteGeneration !== routeGeneration ||
              value.routeGeneration !== routeGeneration
            ) {
              return;
            }
            if (outcome == null) {
              noteUnsafe(value, 'source-buffer-observation-failed', 'remove');
              delete value.announcedFor;
              announce(value);
              return;
            }
            recordTimelineEvent(value, {
              kind: 'remove',
              changeTypeGeneration: value.changeTypeGeneration,
              stateBefore,
              stateAfter: readTimelineState(this),
              start,
              end,
              outcome,
              unsafeTimelineReason: 'remove',
            });
          });
        },
      );
    }

    if (typeof originalAbort === 'function') {
      replaceOwned(sourceBufferPrototype, 'abort', function (this: SourceBuffer): void {
        const operationRouteGeneration = routeGeneration;
        const value = metadataFor(this);
        const stateBefore = readTimelineState(this);
        Reflect.apply(originalAbort, this, []);
        const owner = bufferSources.get(this);
        if (owner) retireArchivedEnd(owner);
        if (
          operationRouteGeneration !== routeGeneration ||
          value.routeGeneration !== routeGeneration
        ) {
          return;
        }
        recordTimelineEvent(value, {
          kind: 'abort',
          changeTypeGeneration: value.changeTypeGeneration,
          stateBefore,
          stateAfter: readTimelineState(this),
          outcome: 'completed',
          unsafeTimelineReason: 'abort',
        });
      });
    }

    if (typeof originalChangeType === 'function') {
      replaceOwned(
        sourceBufferPrototype,
        'changeType',
        function (this: SourceBuffer, mime: string): void {
          const stateBefore = readTimelineState(this);
          Reflect.apply(originalChangeType, this, [mime]);
          const owner = bufferSources.get(this);
          if (owner) retireArchivedEnd(owner);
          let previous = metadataFor(this);
          const source = bufferSources.get(this) ?? previous.sourceRef?.deref();
          if (
            previous.routeGeneration !== routeGeneration &&
            !(source && endedMediaSources.has(source))
          ) {
            previous = forkMetadataForCurrentRoute(this, previous);
          }
          sourceSequence += 1;
          const value: BufferMetadata = {
            id: `source-${sourceSequence}`,
            groupId: previous.groupId,
            routeGeneration,
            mime,
            ...(previous.sourceRef
              ? { sourceRef: previous.sourceRef }
              : { orphanBufferRef: previous.orphanBufferRef ?? new WeakRef(this) }),
            archivedBeginningChunks: [],
            archivedBeginningBytes: 0,
            beginningCoverageEnd: 0,
            sawMediaCoverage: false,
            forwardedRanges: [],
            appendOrdinal: 0,
            changeTypeGeneration: previous.changeTypeGeneration + 1,
            pendingTimelineEvents: [],
            unsafeTimelineReasons: new Set(previous.unsafeTimelineReasons),
          };
          metadata.set(this, value);
          // Successful changeType cannot overlap an append. Empty superseded
          // generations have nothing to replay; safety flags were copied above.
          if (previous.archivedBeginningChunks.length === 0) knownMetadata.delete(previous);
          knownMetadata.add(value);
          recordTimelineEvent(value, {
            kind: 'change-type',
            changeTypeGeneration: value.changeTypeGeneration,
            stateBefore,
            stateAfter: readTimelineState(this),
            mime,
            outcome: 'completed',
            unsafeTimelineReason: 'change-type',
          });
        },
      );
    }

    replaceOwned(
      mediaSourcePrototype,
      'endOfStream',
      function (this: MediaSource, error?: EndOfStreamError): void {
        Reflect.apply(originalEndOfStream, this, error == null ? [] : [error]);
        retireArchivedEnd(this, 'end');
        endedMediaSources.add(this);
        if (mediaSourceGenerations.get(this) !== routeGeneration) return;
        const groupId = groupFor(this);
        const values = [...knownMetadata].filter(
          (value) => value.routeGeneration === routeGeneration && value.groupId === groupId,
        );
        if (error != null) {
          for (const value of values) noteUnsafe(value, 'end-of-stream-error');
        }
        timelineEventSequence += 1;
        const timelineEvent: MseTimelineEvent = {
          eventSequence: timelineEventSequence,
          kind: 'end-of-stream',
          changeTypeGeneration: Math.max(0, ...values.map((value) => value.changeTypeGeneration)),
          outcome: 'completed',
          ...(error != null
            ? {
                endOfStreamError: error,
                unsafeTimelineReason: 'end-of-stream-error' as const,
              }
            : {}),
        };
        if (
          removalObserved &&
          error == null &&
          (!activeSessionId || !acceptsGroup(groupId)) &&
          activeRouteKey.startsWith('bilibili:') &&
          values.length === 2 &&
          attachmentStates.get(this)?.observesEnd &&
          !attachmentStates.get(this)?.detached &&
          timelineEvent.changeTypeGeneration === 0
        ) {
          archivedEnds.set(this, {
            groupId,
            generation: routeGeneration,
            event: timelineEvent,
            witnessed: false,
          });
        }
        if (!acceptsGroup(groupId)) return;
        if (activeSessionId && !capturePaused) {
          const batch = inFlightBySource.get(this);
          if (error == null && activeBoundGroupId === groupId && batch?.groupId === groupId && batch.count) {
            batch.end = timelineEvent;
            pendingLive = batch;
          } else publishLiveEnd(groupId, timelineEvent);
        } else if (activeSessionId && capturePaused && !pausedEndOverflow) {
          // Never replay a truncated set of end markers as a complete timeline.
          if (endedWhilePaused.size >= maxPausedGroups && !endedWhilePaused.has(groupId)) {
            pausedEndOverflow = true;
            endedWhilePaused.clear();
            send({
              type: 'paused-end-overflow',
              sessionId: activeSessionId,
              routeKey: activeRouteKey,
              hookGeneration: routeGeneration,
            });
            return;
          }
          endedWhilePaused.set(groupId, timelineEvent);
        }
      },
    );

    const installed = {
      version: 3,
      supported: true,
      protocolVersion,
      buildId,
      health: 'ready',
      installedNow: true,
    } as const;
    replaceOwned(scope, '__foxfetchMseCaptureHookV1__', installed);
    // No teardown API is exposed to the page. Successful hooks are document-owned;
    // discard setup-only rollback closures rather than retaining them indefinitely.
    installRollbacks.length = 0;
    return installed;
  } catch {
    rollbackTo(0);
    const unsupported = {
      version: 3,
      supported: false,
      protocolVersion,
      buildId,
      health: rollbackFailed ? 'reload-required' : 'unsupported',
      installedNow: true,
    } as const;
    // A completely rolled-back failure can be retried by the bounded bootstrap.
    // If cleanup itself fails, prevent stacking wrappers and require a fresh page.
    if (rollbackFailed) {
      try {
        Reflect.set(scope, '__foxfetchMseCaptureHookV1__', unsupported);
      } catch {
        // A hostile/non-writable page marker cannot be repaired here.
      }
    }
    return unsupported;
  }
}
