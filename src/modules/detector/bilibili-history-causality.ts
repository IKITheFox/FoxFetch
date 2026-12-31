/** Observation only: neither a DOM event nor this record authorizes quieting.
 * Consumers still need fresh native MAIN/consumer and current-Worker proof. */
export const BILIBILI_HISTORY_CAUSE_EVENT = 'foxfetch:bilibili-history-cause';
export const BILIBILI_HISTORY_CAUSE_VERSION = 1 as const;

export interface BilibiliHistoryCause {
  version: 1;
  owner: string;
  sequence: number;
  eventId: string;
  method: 'pushState' | 'replaceState';
  beforeHref: string;
  afterHref: string;
}
export type BilibiliHistoryObservation =
  | { complete: false }
  | {
      complete: true;
      version: 1;
      owner: string;
      sequence: number;
      cause: BilibiliHistoryCause | null;
    };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$/iu;
const href = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16_384) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
};

export function readBilibiliHistoryCause(value: unknown): BilibiliHistoryCause | undefined {
  const keys = [
    'version',
    'owner',
    'sequence',
    'eventId',
    'method',
    'beforeHref',
    'afterHref',
  ] as const;
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.length !== keys.length ||
      ownKeys.some((key) => typeof key !== 'string' || !keys.includes(key as (typeof keys)[number]))
    )
      return undefined;
    const copy: Record<string, unknown> = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable)
        return undefined;
      copy[key] = descriptor.value;
    }
    if (
      copy.version !== 1 ||
      typeof copy.owner !== 'string' ||
      !UUID.test(copy.owner) ||
      typeof copy.eventId !== 'string' ||
      !UUID.test(copy.eventId) ||
      copy.owner === copy.eventId ||
      typeof copy.sequence !== 'number' ||
      !Number.isSafeInteger(copy.sequence) ||
      copy.sequence <= 0 ||
      (copy.method !== 'pushState' && copy.method !== 'replaceState') ||
      !href(copy.beforeHref) ||
      !href(copy.afterHref)
    )
      return undefined;
    if (
      Object.getPrototypeOf(value) !== prototype ||
      Reflect.ownKeys(value).some((key, index) => key !== ownKeys[index]) ||
      Reflect.ownKeys(value).length !== ownKeys.length
    )
      return undefined;
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (
        !descriptor ||
        !Object.hasOwn(descriptor, 'value') ||
        !descriptor.enumerable ||
        !Object.is(descriptor.value, copy[key])
      )
        return undefined;
    }
    return Object.freeze(copy as unknown as BilibiliHistoryCause);
  } catch {
    return undefined;
  }
}

/** One installation owns one latest record. No timer, URL normalization, hash,
 * history.state inspection, or unbounded log. Reentry is explicitly ambiguous. */
export function createBilibiliHistoryCausality(
  options: {
    randomUUID?: () => string;
    /** Module-only test boundary, not a serialized page request. */
    initialSequence?: number;
  } = {},
) {
  const randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  let owner: string | undefined;
  try {
    const value = randomUUID();
    if (typeof value === 'string' && UUID.test(value)) owner = value;
  } catch {
    /* Observation unavailable. */
  }
  let sequence = options.initialSequence ?? 0;
  let active =
    owner !== undefined &&
    Number.isSafeInteger(sequence) &&
    sequence >= 0 &&
    !Object.is(sequence, -0);
  let depth = 0,
    ambiguous = false,
    complete = active;
  let latest: BilibiliHistoryCause | undefined;
  let lastEventId: string | undefined;
  let windowIdentity: object = {};
  const retire = (): void => {
    windowIdentity = {};
    active = false;
    complete = false;
    latest = undefined;
  };
  return Object.freeze({
    version: BILIBILI_HISTORY_CAUSE_VERSION,
    begin(
      method: 'pushState' | 'replaceState',
      beforeHref: string,
      afterHref: string,
    ): BilibiliHistoryCause | undefined {
      if (
        !active ||
        !owner ||
        sequence >= Number.MAX_SAFE_INTEGER ||
        !href(beforeHref) ||
        !href(afterHref) ||
        (method !== 'pushState' && method !== 'replaceState')
      ) {
        retire();
        return undefined;
      }
      const previousSequence = sequence,
        previousDepth = depth;
      const nonceWindow = windowIdentity;
      let eventId: string;
      try {
        eventId = randomUUID();
      } catch {
        retire();
        return undefined;
      }
      if (
        !active ||
        windowIdentity !== nonceWindow ||
        sequence !== previousSequence ||
        depth !== previousDepth ||
        typeof eventId !== 'string' ||
        !UUID.test(eventId) ||
        eventId === owner ||
        eventId === lastEventId
      ) {
        retire();
        return undefined;
      }
      if (depth === 0) ambiguous = false;
      else ambiguous = true;
      depth++;
      complete = false;
      lastEventId = eventId;
      latest = Object.freeze({
        version: 1,
        owner,
        sequence: ++sequence,
        eventId,
        method,
        beforeHref,
        afterHref,
      });
      return latest;
    },
    finish(cause: BilibiliHistoryCause): boolean {
      if (!active || depth <= 0) return false;
      depth--;
      if (cause !== latest) ambiguous = true;
      complete = depth === 0 && !ambiguous && cause === latest;
      return complete;
    },
    read(): BilibiliHistoryObservation {
      if (!active || !complete || !owner || depth !== 0) return Object.freeze({ complete: false });
      return Object.freeze({
        complete: true,
        version: 1,
        owner,
        sequence,
        cause: latest ? Object.freeze({ ...latest }) : null,
      });
    },
    invalidate(): void {
      // A non-History edge cannot borrow the last completed cause. A later
      // successful top-level delegate may establish a new cause without
      // reinstalling wrappers or reusing the sequence/last nonce.
      windowIdentity = {};
      latest = undefined;
      complete = false;
      if (depth > 0) ambiguous = true;
    },
    retire,
  });
}
