export const OFFSCREEN_ACTIVITY_READ = 'FOXFETCH_OFFSCREEN_ACTIVITY_READ';
export const OFFSCREEN_ACTIVITY_ATTEST = 'FOXFETCH_OFFSCREEN_ACTIVITY_ATTEST';

type ActivityCounts = { merge: number; youtube: number };

export interface OffscreenActivitySnapshot {
  complete: false;
  known: true;
  settled: boolean;
  revision: number;
  pending: ActivityCounts;
  owned: ActivityCounts;
}

export interface OffscreenActivityAttestation {
  type: typeof OFFSCREEN_ACTIVITY_ATTEST;
  nonce: string;
  incarnation: string;
  activity: OffscreenActivitySnapshot;
}

export function isOffscreenActivityNonce(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value)
  );
}

/** Read small structured-clone envelopes without invoking input accessors. */
function record(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object') return;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    if (Reflect.ownKeys(value).length !== keys.length) return;
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return;
      result[key] = descriptor.value;
    }
    return result;
  } catch {
    return;
  }
}

function isCount(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
  );
}

function readCounts(value: unknown): ActivityCounts | undefined {
  const counts = record(value, ['merge', 'youtube']);
  if (counts && isCount(counts.merge) && isCount(counts.youtube))
    return { merge: counts.merge, youtube: counts.youtube };
}

export function readOffscreenActivitySnapshot(
  value: unknown,
): OffscreenActivitySnapshot | undefined {
  const activity = record(value, ['complete', 'known', 'settled', 'revision', 'pending', 'owned']);
  if (
    !activity ||
    activity.complete !== false ||
    activity.known !== true ||
    !isCount(activity.revision)
  )
    return;
  const pending = readCounts(activity.pending);
  const owned = readCounts(activity.owned);
  if (!pending || !owned || pending.merge + pending.youtube > 512) return;
  const settled =
    pending.merge === 0 && pending.youtube === 0 && owned.merge === 0 && owned.youtube === 0;
  if (activity.settled !== settled) return;
  return { complete: false, known: true, settled, revision: activity.revision, pending, owned };
}

export function readOffscreenActivityRequest(value: unknown): { nonce: string } | undefined {
  const request = record(value, ['type', 'nonce']);
  if (request?.type === OFFSCREEN_ACTIVITY_READ && isOffscreenActivityNonce(request.nonce))
    return { nonce: request.nonce };
}

export function readOffscreenActivityAttestation(
  value: unknown,
): OffscreenActivityAttestation | undefined {
  const message = record(value, ['type', 'nonce', 'incarnation', 'activity']);
  if (
    message?.type !== OFFSCREEN_ACTIVITY_ATTEST ||
    !isOffscreenActivityNonce(message.nonce) ||
    !isOffscreenActivityNonce(message.incarnation)
  )
    return;
  const activity = readOffscreenActivitySnapshot(message.activity);
  if (activity)
    return {
      type: OFFSCREEN_ACTIVITY_ATTEST,
      nonce: message.nonce,
      incarnation: message.incarnation,
      activity,
    };
}
