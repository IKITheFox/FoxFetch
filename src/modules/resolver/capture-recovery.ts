import type { BlobCaptureBinding, BlobCaptureSession } from './capture-session';

export const CAPTURE_RECOVERY_KEY = 'foxfetch:capture-recovery-v2';
export const CAPTURE_RECOVERY_MESSAGE =
  'The capture has no complete recovery proof. Start a new capture. / 捕获缺少完整恢复证明，请重新捕获。';
export const CAPTURE_RECOVERY_CAPACITY_MESSAGE =
  'Preserved capture records have reached the limit. Review them before starting another capture. / 保留的捕获记录已达上限，请确认整理后再重新捕获。';
export const MAX_CAPTURE_RECOVERY_BYTES = 16 * 1024;
export const MAX_CAPTURE_RECOVERY_MARKERS = 16;

export interface CaptureSafety {
  version: 2;
  runId: string;
  revisionId: string;
  workerId: string;
  started: boolean;
  closed?: { revisionId: string; state: 'resolved' | 'failed' | 'cancelled' };
}
export interface CaptureOpenProof {
  captureId: string;
  runId: string;
  workerId: string;
  binding: BlobCaptureBinding;
  documentId?: string;
  documentEpoch: number;
}
export interface CaptureRecoveryEnvelope {
  version: 2;
  entries: CaptureOpenProof[];
}

let incarnation: string | undefined;
export function captureWorkerId(): string {
  return (incarnation ??= crypto.randomUUID());
}
const uuid = (value: unknown): value is string =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value);
const object = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);
export function captureSafety(value: unknown): CaptureSafety | undefined {
  if (
    !object(value) ||
    Object.keys(value).some(
      (key) => !['version', 'runId', 'revisionId', 'workerId', 'started', 'closed'].includes(key),
    ) ||
    value.version !== 2 ||
    !uuid(value.runId) ||
    !uuid(value.revisionId) ||
    !uuid(value.workerId) ||
    typeof value.started !== 'boolean'
  )
    return undefined;
  if (
    value.closed !== undefined &&
    (!object(value.closed) ||
      Object.keys(value.closed).some((key) => !['revisionId', 'state'].includes(key)) ||
      !uuid(value.closed.revisionId) ||
      typeof value.closed.state !== 'string' ||
      !['resolved', 'failed', 'cancelled'].includes(value.closed.state) ||
      value.closed.revisionId !== value.revisionId)
  )
    return undefined;
  const closed = value.closed as CaptureSafety['closed'];
  return {
    version: 2,
    runId: value.runId,
    revisionId: value.revisionId,
    workerId: value.workerId,
    started: value.started,
    ...(closed ? { closed: { revisionId: closed.revisionId, state: closed.state } } : {}),
  };
}
export function newCaptureSafety(started: boolean): CaptureSafety {
  return {
    version: 2,
    runId: crypto.randomUUID(),
    revisionId: crypto.randomUUID(),
    workerId: captureWorkerId(),
    started,
  };
}
export function advanceCaptureSafety(
  previous: CaptureSafety,
  state: BlobCaptureSession['state'],
): CaptureSafety {
  const revisionId = crypto.randomUUID();
  const started =
    previous.started ||
    state === 'waiting_for_playback' ||
    state === 'capturing' ||
    state === 'analyzing' ||
    state === 'resolved';
  return {
    version: 2,
    runId: previous.runId,
    revisionId,
    workerId: captureWorkerId(),
    started,
    ...(['resolved', 'failed', 'cancelled'].includes(state)
      ? { closed: { revisionId, state: state as 'resolved' | 'failed' | 'cancelled' } }
      : {}),
  };
}
export function sameCaptureBinding(left: BlobCaptureBinding, right: BlobCaptureBinding): boolean {
  return (
    left.tabId === right.tabId &&
    left.frameId === right.frameId &&
    left.blobAssetId === right.blobAssetId &&
    left.elementId === right.elementId
  );
}
export function captureClosedProof(session: BlobCaptureSession): boolean {
  const safety = captureSafety(session.captureSafety);
  return Boolean(
    safety &&
    safety.closed?.state === session.state &&
    safety.closed.revisionId === safety.revisionId,
  );
}
export function recoveryEnvelope(value: unknown): CaptureRecoveryEnvelope | undefined {
  if (
    !object(value) ||
    Object.keys(value).some((key) => !['version', 'entries'].includes(key)) ||
    value.version !== 2 ||
    !Array.isArray(value.entries) ||
    value.entries.length > MAX_CAPTURE_RECOVERY_MARKERS
  )
    return undefined;
  const ids = new Set<string>();
  const entries: CaptureOpenProof[] = [];
  const text = (input: unknown): input is string =>
    typeof input === 'string' && input.trim().length > 0 && input.length <= 256;
  for (const entry of value.entries) {
    if (
      !object(entry) ||
      Object.keys(entry).some(
        (key) =>
          !['captureId', 'runId', 'workerId', 'binding', 'documentId', 'documentEpoch'].includes(
            key,
          ),
      ) ||
      !text(entry.captureId) ||
      ids.has(entry.captureId) ||
      !uuid(entry.runId) ||
      !uuid(entry.workerId) ||
      !object(entry.binding)
    )
      return undefined;
    const binding = entry.binding;
    if (
      Object.keys(binding).some(
        (key) => !['tabId', 'frameId', 'blobAssetId', 'elementId'].includes(key),
      ) ||
      !Number.isInteger(binding.tabId) ||
      (binding.tabId as number) < 0 ||
      !Number.isInteger(binding.frameId) ||
      (binding.frameId as number) < 0 ||
      !text(binding.blobAssetId) ||
      (binding.elementId !== undefined && !text(binding.elementId)) ||
      !Number.isInteger(entry.documentEpoch) ||
      (entry.documentEpoch as number) < 0 ||
      (entry.documentId === undefined
        ? entry.documentEpoch !== 0
        : !text(entry.documentId) || (entry.documentEpoch as number) < 1)
    )
      return undefined;
    ids.add(entry.captureId);
    entries.push({
      captureId: entry.captureId,
      runId: entry.runId,
      workerId: entry.workerId,
      documentEpoch: entry.documentEpoch as number,
      ...(entry.documentId === undefined ? {} : { documentId: entry.documentId as string }),
      binding: {
        tabId: binding.tabId as number,
        frameId: binding.frameId as number,
        blobAssetId: binding.blobAssetId,
        ...(binding.elementId === undefined ? {} : { elementId: binding.elementId as string }),
      },
    });
  }
  const projected = { version: 2 as const, entries };
  return JSON.stringify(projected).length * 2 <= MAX_CAPTURE_RECOVERY_BYTES ? projected : undefined;
}
export class CaptureRecoveryRequiredError extends Error {
  constructor() {
    super(CAPTURE_RECOVERY_MESSAGE);
    this.name = 'CaptureRecoveryRequiredError';
  }
}

export function captureOpenProof(session: BlobCaptureSession): CaptureOpenProof | undefined {
  const safety = captureSafety(session.captureSafety);
  if (!safety) return undefined;
  return recoveryEnvelope({
    version: 2,
    entries: [
      {
        captureId: session.id,
        runId: safety.runId,
        workerId: safety.workerId,
        binding: session.binding,
        documentId: session.documentId,
        documentEpoch: session.documentEpoch,
      },
    ],
  })?.entries[0];
}

export function matchesCaptureProof(
  session: BlobCaptureSession,
  proof: CaptureOpenProof | undefined,
): boolean {
  const actual = captureOpenProof(session);
  return Boolean(
    actual &&
    proof &&
    proof.captureId === actual.captureId &&
    proof.runId === actual.runId &&
    proof.workerId === actual.workerId &&
    sameCaptureBinding(proof.binding, actual.binding) &&
    proof.documentId === actual.documentId &&
    proof.documentEpoch === actual.documentEpoch,
  );
}

/** Unknown/open records never authorize expiry reclamation. Callers must supply
 * the independently acknowledged marker, not infer it from a body UUID. */
export function captureCanExpire(value: unknown, markerValue?: unknown): boolean {
  if (
    !object(value) ||
    typeof value.state !== 'string' ||
    !['resolved', 'failed', 'cancelled'].includes(value.state)
  )
    return false;
  if (value.captureSafety === undefined) return true; // Established legacy terminal metadata policy.
  const envelope = recoveryEnvelope(markerValue);
  if (!envelope) return false;
  const session = value as unknown as BlobCaptureSession;
  return (
    captureClosedProof(session) &&
    matchesCaptureProof(
      session,
      envelope.entries.find((entry) => entry.captureId === session.id),
    )
  );
}
