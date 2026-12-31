import { isMergeProgressOperationId } from './offscreen-protocol';
import { isMergeJobRevision } from '../../shared/merge-job-revision';
import { BROWSER_DOWNLOAD_FAILURE_REASONS } from './browser-download-failure';

/** Only called after the complete native graph passed the descriptor/data
 * encoder. No coercion, migration, filtering, hydration, expiry or writes. */
type Rule = (value: unknown) => boolean;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text: Rule = (v) => typeof v === 'string';
const finite: Rule = (v) => typeof v === 'number' && Number.isFinite(v);
const integer: Rule = (v) => Number.isSafeInteger(v) && Number(v) >= 0;
const flag: Rule = (v) => typeof v === 'boolean';
function choice(...values: readonly unknown[]): Rule {
  return (v) => values.includes(v);
}
function nullable(rule: Rule): Rule {
  return (v) => v === null || rule(v);
}
function array(rule: Rule, limit = 512): Rule {
  return (v) => Array.isArray(v) && v.length <= limit && v.every(rule);
}
function shape(
  value: unknown,
  fields: Record<string, Rule>,
  required: readonly string[] = [],
): boolean {
  return (
    record(value) &&
    Reflect.ownKeys(value).every(
      (key) =>
        typeof key === 'string' &&
        Object.getOwnPropertyDescriptor(value, key)?.enumerable === true &&
        Object.hasOwn(fields, key) &&
        (value[key] === undefined ? !required.includes(key) : fields[key]!(value[key])),
    ) &&
    required.every((key) => Object.hasOwn(value, key) && value[key] !== undefined)
  );
}
function network(v: unknown): boolean {
  return shape(
    v,
    {
      readMode: choice('range', 'sequential', 'local'),
      fallback: choice('range-unavailable'),
      responseStatus: integer,
      requestStart: finite,
      responseStart: finite,
      responseEnd: finite,
      totalBytes: integer,
    },
    ['readMode'],
  );
}
function nativeHelper(v: unknown): boolean {
  return shape(
    v,
    {
      protocolVersion: choice(1),
      available: flag,
      implementation: choice('optional-native-ffmpeg-helper'),
      ffmpegVersion: text,
      unavailableReason: choice(
        'not-configured',
        'host-not-found',
        'protocol-mismatch',
        'capability-missing',
      ),
      operations: (v) =>
        shape(
          v,
          {
            hdrStreamCopy: flag,
            dolbyVisionStreamCopy: flag,
            verifiesIsoBmffMetadata: flag,
            verifiesPacketContent: flag,
          },
          [
            'hdrStreamCopy',
            'dolbyVisionStreamCopy',
            'verifiesIsoBmffMetadata',
            'verifiesPacketContent',
          ],
        ),
    },
    ['protocolVersion', 'available', 'implementation', 'operations'],
  );
}
function plan(v: unknown): boolean {
  const probe = (v: unknown) =>
    shape(
      v,
      {
        url: text,
        kind: choice('video', 'audio'),
        formatName: text,
        mimeType: text,
        codec: text,
        codecParameterString: nullable(text),
        internalCodecId: nullable((v) => text(v) || finite(v)),
        durationSeconds: nullable(finite),
        firstTimestampSeconds: finite,
        sizeBytes: nullable(integer),
        live: flag,
      },
      [
        'url',
        'kind',
        'formatName',
        'mimeType',
        'codec',
        'codecParameterString',
        'internalCodecId',
        'durationSeconds',
        'firstTimestampSeconds',
        'sizeBytes',
        'live',
      ],
    );
  return shape(
    v,
    {
      mode: choice('packet-copy'),
      container: choice('mp4', 'webm', 'mkv'),
      extension: choice('.mp4', '.webm', '.mkv'),
      mimeType: choice('video/mp4', 'video/webm', 'video/x-matroska'),
      video: probe,
      audio: probe,
      estimatedInputBytes: nullable(integer),
      estimatedDurationSeconds: nullable(finite),
      warnings: array(text),
      dynamicRangeVerification: (v) =>
        shape(
          v,
          {
            range: choice('HDR', 'Dolby Vision'),
            strategy: choice('browser-verified-packet-copy'),
            verifyAfterTemporaryWrite: choice(true),
            originalVideoTrackFallback: choice(true),
            nativeHelper,
          },
          [
            'range',
            'strategy',
            'verifyAfterTemporaryWrite',
            'originalVideoTrackFallback',
            'nativeHelper',
          ],
        ),
    },
    [
      'mode',
      'container',
      'extension',
      'mimeType',
      'video',
      'audio',
      'estimatedInputBytes',
      'estimatedDurationSeconds',
      'warnings',
    ],
  );
}
function failure(v: unknown): boolean {
  const configuration = (v: unknown) =>
    shape(v, {
      sampleEntryType: choice('dvh1', 'dvhe', 'hvc1', 'hev1', 'avc1', 'avc3'),
      profile: finite,
      level: finite,
      rpuPresent: flag,
      baseLayerPresent: flag,
      enhancementLayerPresent: flag,
      bitDepthLuma: finite,
      bitDepthChroma: finite,
      chromaFormatIdc: finite,
      parameterSetsComplete: flag,
      parameterSetsConflict: flag,
      colourSource: choice('colr', 'sps-vui', 'colr+sps-vui'),
      colourConflict: flag,
      colourPrimaries: finite,
      transferCharacteristics: finite,
      matrixCoefficients: finite,
      fullRange: flag,
    });
  return shape(
    v,
    {
      code: choice(
        'INVALID_URL',
        'UNSUPPORTED_PROTOCOL',
        'HOST_PERMISSION_REQUIRED',
        'SOURCE_UNREADABLE',
        'SOURCE_FORMAT_UNSUPPORTED',
        'VIDEO_TRACK_MISSING',
        'AUDIO_TRACK_MISSING',
        'LIVE_STREAM_UNSUPPORTED',
        'DRM_PROTECTED',
        'CODEC_UNKNOWN',
        'CONTAINER_INCOMPATIBLE',
        'TIMELINE_MISMATCH',
        'RANGE_RESPONSE_INVALID',
        'TRANSCODE_REQUIRED',
        'DYNAMIC_RANGE_UNVERIFIED',
        'NETWORK_FAILED',
        'OUTPUT_WRITE_FAILED',
        'OUTPUT_PARSE_FAILED',
        'OUTPUT_TRACK_MISMATCH',
        'OUTPUT_TIMELINE_MISMATCH',
        'OUTPUT_AV_OFFSET_MISMATCH',
        'OUTPUT_DURATION_MISMATCH',
        'OUTPUT_METADATA_MISMATCH',
        'OUTPUT_SIZE_MISMATCH',
        'OUTPUT_SIGNATURE_MISMATCH',
        'OUTPUT_VERIFY_FAILED',
        'CANCELLED',
        'INTERNAL_ERROR',
      ),
      message: text,
      retryable: flag,
      canDownloadSeparately: flag,
      savedSeparateTrack: choice('video', 'audio'),
      reason: choice(
        'NETWORK_TIMEOUT',
        'BODY_STALLED',
        'PARSER_TIMEOUT',
        'WORKER_START_TIMEOUT',
        'WORKER_UNRESPONSIVE',
        'STORAGE_QUOTA',
        ...BROWSER_DOWNLOAD_FAILURE_REASONS,
        'STAGING_DESCRIPTOR_CHANGED',
        'RANGE_INVALID',
        'RANGE_UNSUPPORTED',
        'SOURCE_EDIT_LIST_UNSUPPORTED',
        'SOURCE_IDENTITY_MISMATCH',
        'DYNAMIC_RANGE_CONFLICT',
        'DV_CONFIG_MISSING',
        'DV_SOURCE_INCOMPLETE',
        'DV_SAMPLE_ENTRY_UNSUPPORTED',
        'DV_PROFILE_UNSUPPORTED',
        'DV_LAYERS_UNSUPPORTED',
        'DV_BIT_DEPTH_UNSUPPORTED',
        'DV_STRUCTURE_AMBIGUOUS',
        'HEVC_CONFIG_MISSING',
        'HDR_CONFIG_INCOMPLETE',
        'DV_COMPATIBILITY_VIEW_FAILED',
        'DV_RESTORE_FAILED',
        'VIDEO_PACKET_MISMATCH',
        'AUDIO_PACKET_MISMATCH',
        'PACKET_TIMELINE_MISMATCH',
        'DV_METADATA_MISMATCH',
        'HDR_METADATA_MISMATCH',
        'OUTPUT_READBACK_FAILED',
        'VERIFICATION_INCOMPLETE',
      ),
      stage: choice(
        'storage',
        'source-selection',
        'source-headers',
        'source-body',
        'media-metadata',
        'decoder-config',
        'staging',
        'local-media-preparation',
        'muxing',
        'dv-restore',
        'verify-video',
        'verify-audio',
        'verify-output',
        'saving',
      ),
      network,
      timeline: (v) =>
        shape(
          v,
          {
            track: choice('video', 'audio'),
            packetIndex: integer,
            mismatch: choice('timestamp', 'duration', 'non-finite', 'timebase'),
            sourceTimestampSeconds: finite,
            normalizedSourceTimestampSeconds: finite,
            outputTimestampSeconds: finite,
            sourceDurationSeconds: finite,
            outputDurationSeconds: finite,
            originSeconds: finite,
            sourceTimescale: finite,
            outputTimescale: finite,
            timestampDeltaSeconds: finite,
            durationDeltaSeconds: finite,
            timestampToleranceSeconds: finite,
            durationToleranceSeconds: finite,
          },
          ['track', 'packetIndex', 'mismatch'],
        ),
      sourceTimeline: (v) =>
        shape(
          v,
          {
            issue: choice(
              'invalid-box',
              'metadata-limit',
              'unsupported-version',
              'invalid-timebase',
              'duplicate-metadata',
              'invalid-track',
              'malformed-edit-list',
              'edit-rate',
              'negative-media-time',
              'open-ended-offset',
              'multiple-edits',
              'empty-edit-list',
            ),
            box: choice('moov', 'mvhd', 'trak', 'tkhd', 'mdhd', 'hdlr', 'elst', 'structure'),
            sourceKind: choice('video', 'audio'),
            version: choice(0, 1),
            entryCount: integer,
            entryIndex: integer,
            movieTimescale: finite,
            mediaTimescale: finite,
            duration: finite,
            mediaTime: finite,
            rate: finite,
          },
          ['issue', 'box'],
        ),
      configuration: (v) => shape(v, { source: configuration, output: configuration }),
      drmSignals: array(
        choice(
          'declared-encrypted',
          'eme',
          'encrypted-event',
          'waiting-for-key',
          'dash-content-protection',
          'dash-default-kid',
          'dash-pssh',
          'hls-key',
          'hls-keyformat',
          'hls-sample-aes',
          'mp4-pssh',
          'mp4-encrypted-video-entry',
          'mp4-encrypted-audio-entry',
          'mp4-sinf',
          'mp4-tenc',
        ),
      ),
      httpStatus: integer,
      dynamicRangeCapability: (v) =>
        shape(
          v,
          {
            range: choice('HDR', 'Dolby Vision', 'unknown'),
            browserVerifiedMerge: flag,
            originalVideoTrackFallback: flag,
            nativeHelper,
          },
          ['range', 'browserVerifiedMerge', 'originalVideoTrackFallback', 'nativeHelper'],
        ),
    },
    ['code', 'message', 'retryable', 'canDownloadSeparately'],
  );
}
export function strictMergeHistoryJobShape(value: unknown, historicalOriginal = false): boolean {
  const extended = record(value) && value.schemaVersion === 2;
  if (extended && (typeof value.revision !== 'string' || !isMergeJobRevision(value.revision)))
    return false;
  const publication = (v: unknown) =>
    shape(
      v,
      {
        downloadId: integer,
        kind: choice('merge', 'video', 'audio'),
        outputSizeBytes: integer,
        recordId: text,
        progressOperationId: isMergeProgressOperationId,
      },
      ['downloadId', 'kind', 'outputSizeBytes', 'recordId'],
    );
  const attempt = (v: unknown) =>
    shape(
      v,
      {
        downloadId: integer,
        kind: choice('merge', 'video', 'audio'),
        outputSizeBytes: integer,
        recordId: text,
        attemptId: text,
        progressOperationId: isMergeProgressOperationId,
        state: choice('prepared', 'accepted'),
      },
      ['kind', 'outputSizeBytes', 'recordId', 'attemptId', 'state'],
    );
  const identity = (v: unknown) =>
    shape(
      v,
      {
        version: choice(2),
        documentId: text,
        sourcesSha256: text,
        owner: (v) =>
          shape(
            v,
            {
              id: text,
              createdAt: integer,
              tabId: integer,
              pageUrl: text,
              mediaEpoch: integer,
              videoTrackId: text,
              audioTrackId: text,
            },
            ['id', 'createdAt', 'tabId', 'pageUrl', 'mediaEpoch', 'videoTrackId', 'audioTrackId'],
          ),
        video: sourceIdentity,
        audio: sourceIdentity,
      },
      ['version', 'documentId', 'sourcesSha256', 'owner', 'video', 'audio'],
    );
  return shape(
    value,
    {
      schemaVersion: choice(1, 2),
      id: text,
      videoUrl: text,
      audioUrl: text,
      createdAt: integer,
      updatedAt: integer,
      bilibiliIdentity: identity,
      repeatSelection: (v) =>
        shape(v, { videoTrackId: text, audioTrackId: text }, ['videoTrackId', 'audioTrackId']),
      videoStreamIdentity: text,
      audioStreamIdentity: text,
      videoMimeType: text,
      audioMimeType: text,
      videoDynamicRange: choice('SDR', 'HDR', 'Dolby Vision', 'unknown'),
      videoDynamicRangeRemuxable: choice('supported', 'unsupported', 'unknown'),
      title: text,
      ownerTabId: integer,
      ownerPageUrl: text,
      ownerMediaEpoch: integer,
      viewKey: text,
      revision: extended ? isMergeJobRevision : integer,
      progressOperationId: isMergeProgressOperationId,
      sourceRecoveryRequired: choice('unverified'),
      storageRecoveryRequired: choice(true),
      publicationPending: flag,
      cancellationRequestedAt: integer,
      cancellationFailure: choice('STOP_TIMEOUT', 'CLEANUP_FAILED'),
      publicationCommitted: flag,
      publicationDownloads: array(publication, 2),
      publicationAttempts: array(attempt, 2),
      state: choice(
        'queued',
        'resolving',
        'permission_required',
        'ready',
        'fetching',
        'muxing',
        'saving',
        'verifying',
        'paused',
        'completed',
        'failed',
        'cancelled',
        'blocked_drm',
      ),
      preferredContainer: choice('auto', 'mp4', 'webm', 'mkv'),
      fileName: text,
      progress: (v) =>
        shape(
          v,
          {
            phase: choice('idle', 'probing', 'fetching', 'muxing', 'saving', 'verifying'),
            ratio: nullable(finite),
            readBytes: integer,
            totalBytes: nullable(integer),
            message: text,
            stage: text,
            lastProgressAt: finite,
            network,
          },
          ['phase', 'ratio', 'readBytes', 'totalBytes', 'message'],
        ),
      plan,
      failure,
      outputSizeBytes: integer,
      resumeState: choice('fetching', 'muxing'),
      pageAssistedAttempted: flag,
      savePathPolicy: (v) =>
        shape(
          v,
          {
            mode: choice('automatic', 'ask', 'custom'),
            directory: (v) =>
              shape(v, { handleId: text, name: text, selectedAt: finite }, [
                'handleId',
                'name',
                'selectedAt',
              ]),
          },
          ['mode'],
        ),
      repeatAction: choice('merge', 'separate'),
      repeatedByJobId: text,
      sourceBinding: (v) =>
        shape(v, { version: choice(2, 3), generation: nullable(text) }, ['version', 'generation']),
      ...(historicalOriginal
        ? {
            videoSources: array(
              (v) => shape(v, { url: text, declaredMimeType: text }, ['url']),
              16,
            ),
            audioSources: array(
              (v) => shape(v, { url: text, declaredMimeType: text }, ['url']),
              16,
            ),
            videoContext: (v: unknown) =>
              shape(
                v,
                {
                  pageUrl: text,
                  requestHeaders: (h) =>
                    shape(h, { referer: text, origin: text, authorization: text, accept: text }),
                },
                ['pageUrl'],
              ),
            audioContext: (v: unknown) =>
              shape(
                v,
                {
                  pageUrl: text,
                  requestHeaders: (h) =>
                    shape(h, { referer: text, origin: text, authorization: text, accept: text }),
                },
                ['pageUrl'],
              ),
            coverUrl: text,
            requestRuleIds: array(
              (v) =>
                integer(v) ||
                shape(
                  v,
                  {
                    version: choice(2),
                    id: integer,
                    scope: choice('download', 'merge'),
                    ownerId: text,
                    generation: text,
                  },
                  ['version', 'id', 'scope', 'ownerId', 'generation'],
                ),
            ),
          }
        : {}),
    },
    historicalOriginal && record(value) && !Object.hasOwn(value, 'schemaVersion')
      ? ['id', 'videoUrl', 'audioUrl', 'createdAt']
      : [
          'schemaVersion',
          'id',
          'videoUrl',
          'audioUrl',
          'createdAt',
          'updatedAt',
          'state',
          'preferredContainer',
          'fileName',
          'progress',
          ...(historicalOriginal ? [] : ['viewKey', 'revision', 'sourceBinding']),
        ],
  );
}
function sourceIdentity(v: unknown): boolean {
  return shape(
    v,
    {
      version: choice(2),
      basis: choice('provider', 'path'),
      kind: choice('video', 'audio'),
      streamIdentity: text,
      representationIdentity: text,
    },
    ['version', 'basis', 'kind', 'streamIdentity', 'representationIdentity'],
  );
}
export function strictMergeHistoryContextShape(v: unknown): boolean {
  const headers = (v: unknown) =>
    shape(v, { referer: text, origin: text, authorization: text, accept: text });
  const context = (v: unknown) => shape(v, { pageUrl: text, requestHeaders: headers }, ['pageUrl']);
  const location = (v: unknown) => shape(v, { url: text, declaredMimeType: text }, ['url']);
  const rule = (v: unknown) =>
    integer(v) ||
    shape(
      v,
      {
        version: choice(2),
        id: integer,
        scope: choice('download', 'merge'),
        ownerId: text,
        generation: text,
      },
      ['version', 'id', 'scope', 'ownerId', 'generation'],
    );
  const ownerFields: Record<string, Rule> = {
    id: text,
    createdAt: integer,
    viewKey: text,
    ownerTabId: integer,
    ownerPageUrl: text,
    ownerMediaEpoch: integer,
    title: text,
    videoStreamIdentity: text,
    audioStreamIdentity: text,
    repeatSelection: (v) =>
      shape(v, { videoTrackId: text, audioTrackId: text }, ['videoTrackId', 'audioTrackId']),
    videoMimeType: text,
    audioMimeType: text,
    videoDynamicRange: choice('SDR', 'HDR', 'Dolby Vision', 'unknown'),
    videoDynamicRangeRemuxable: choice('supported', 'unsupported', 'unknown'),
    bilibiliIdentity: (v) => record(v),
  };
  return shape(
    v,
    {
      version: choice(2, 3),
      generation: text,
      owner: (v) => shape(v, ownerFields, ['id', 'createdAt']),
      sources: (v) =>
        shape(
          v,
          {
            videoUrl: text,
            audioUrl: text,
            videoSources: array(location, 16),
            audioSources: array(location, 16),
            videoContext: context,
            audioContext: context,
            coverUrl: text,
            requestRuleIds: array(rule),
            sourceExpiresAt: integer,
          },
          ['videoUrl', 'audioUrl', 'sourceExpiresAt'],
        ),
      // Retained historical metadata only, not a second source authority.
      migrationOriginal: (v) =>
        shape(
          v,
          {
            public: (v) => strictMergeHistoryJobShape(v, true),
            context: (v) =>
              shape(
                v,
                {
                  version: choice(2, 3),
                  generation: nullable(text),
                  owner: (v) => shape(v, ownerFields, ['id', 'createdAt']),
                },
                ['version', 'generation', 'owner'],
              ),
          },
          ['public'],
        ),
    },
    ['version', 'generation', 'owner', 'sources'],
  );
}
