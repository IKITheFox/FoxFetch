import type { DownloadActivityOwner } from '../../shared/types';
import { DOWNLOADS_KEY } from '../../shared/constants';
import {
  createConsumerObservationBuilder,
  equalConsumerObservations,
  type ConsumerObservation,
} from '../detector/consumer-observation';
import { DOWNLOAD_ACTIVITY_TERMINAL_MS } from './activity';
import { isRequestRuleReference } from '../../shared/request-rule-lease';
import { inspectExactNativeDownload } from './native-download-identity';

export type DownloadHistoryDeadlineRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;
export interface DownloadHistoryDomainObservation {
  readonly __historyDomain?: never;
}
interface DownloadHistoryNativeStamp {
  owner: object;
  epoch: object;
  settled: boolean;
  extensionId: string;
  downloads: { search(query: { id: number }): Promise<unknown> };
}
export type DownloadHistoryNativeSource = () => DownloadHistoryNativeStamp | undefined;
type NativeBinding = {
  read: DownloadHistoryNativeSource;
  stamp: DownloadHistoryNativeStamp;
  search: DownloadHistoryNativeStamp['downloads']['search'];
};
type NativeTarget = {
  id: number;
  url: string;
  state: 'complete' | 'interrupted';
  error: string | undefined;
};
type Dependencies = {
  raw(): Promise<Record<string, unknown>>;
  customAdmission(): { pending: number; bytes: number };
};
type Owner = Readonly<DownloadActivityOwner>;
type Proof = {
  owner: Owner;
  generation: number;
  data: ConsumerObservation;
  times: readonly number[];
  regions: readonly number[];
  native?: { binding: NativeBinding; data: ConsumerObservation };
};
const MAX_NATIVE_TARGETS = 16;
const counter = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
function own(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') throw new Error('Unknown history data');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('Accessor history data');
  return descriptor.value;
}
function optional(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor && !Object.hasOwn(descriptor, 'value')) throw new Error('Accessor history data');
  return descriptor?.value;
}
function ownerCopy(value: unknown): Owner {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Error('Unknown history owner');
  const keys = Reflect.ownKeys(value);
  if (
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        !['tabId', 'pageIdentity', 'mediaEpoch', 'documentId'].includes(key),
    )
  )
    throw new Error('Unknown owner fields');
  const tabId = own(value, 'tabId'),
    pageIdentity = own(value, 'pageIdentity'),
    mediaEpoch = own(value, 'mediaEpoch'),
    documentId = optional(value, 'documentId');
  if (
    !counter(tabId) ||
    !counter(mediaEpoch) ||
    typeof pageIdentity !== 'string' ||
    !pageIdentity ||
    pageIdentity.length > 16384 ||
    (documentId !== undefined &&
      (typeof documentId !== 'string' || !documentId || documentId.length > 512))
  )
    throw new Error('Unknown history owner');
  const result: DownloadActivityOwner = { tabId, pageIdentity, mediaEpoch };
  if (Object.hasOwn(value, 'documentId'))
    Object.defineProperty(result, 'documentId', {
      value: documentId,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  return result;
}
const sameOwner = (a: Owner, b: Owner) =>
  a.tabId === b.tabId &&
  a.pageIdentity === b.pageIdentity &&
  a.mediaEpoch === b.mediaEpoch &&
  a.documentId === b.documentId &&
  Object.hasOwn(a, 'documentId') === Object.hasOwn(b, 'documentId');

function nativeBindingCurrent(binding: NativeBinding): boolean {
  const fresh = binding.read();
  return (
    !!fresh &&
    fresh.settled === true &&
    fresh.owner === binding.stamp.owner &&
    fresh.epoch === binding.stamp.epoch &&
    fresh.extensionId === binding.stamp.extensionId &&
    fresh.downloads === binding.stamp.downloads &&
    fresh.downloads.search === binding.search
  );
}

/** No new native allocation on import or construction. All proof collections
 * are optional, lazy and guarded. Work counters never reject ordinary work. */
export function createDownloadHistoryObserver(dependencies: Dependencies) {
  let known = true,
    generation = 0,
    active = 0,
    nativePending = 0,
    lastClock: number | undefined;
  let proofs: Map<DownloadHistoryDomainObservation, Proof> | undefined;
  const advance = () => {
    if (generation === Number.MAX_SAFE_INTEGER) known = false;
    else generation++;
  };
  const begin = (): number | undefined => {
    if (!known) return undefined;
    if (active >= 128) {
      known = false;
      return undefined;
    }
    active++;
    advance();
    return generation;
  };
  const end = (ticket: number | undefined): void => {
    if (ticket === undefined) return;
    if (active <= 0) {
      known = false;
      return;
    }
    active--;
    advance();
  };
  const idle = (): boolean => {
    try {
      const admission = dependencies.customAdmission();
      return (
        known &&
        active === 0 &&
        counter(admission.pending) &&
        counter(admission.bytes) &&
        admission.pending === 0 &&
        admission.bytes === 0
      );
    } catch {
      return false;
    }
  };
  const clock = (): number | undefined => {
    try {
      const now = Date.now();
      if (!Number.isFinite(now) || now < 0 || (lastClock !== undefined && now < lastClock)) {
        known = false;
        return undefined;
      }
      lastClock = now;
      return now;
    } catch {
      known = false;
      return undefined;
    }
  };
  const regions = (times: readonly number[], now: number) =>
    times.map((time) => (now < time ? -1 : now - time < DOWNLOAD_ACTIVITY_TERMINAL_MS ? 1 : 0));
  const current = (handle: DownloadHistoryDomainObservation): boolean => {
    try {
      const proof = proofs?.get(handle),
        now = clock();
      return (
        !!proof &&
        now !== undefined &&
        idle() &&
        nativePending === 0 &&
        proof.generation === generation &&
        (!proof.native || nativeBindingCurrent(proof.native.binding)) &&
        regions(proof.times, now).every((region, index) => region === proof.regions[index])
      );
    } catch {
      return false;
    }
  };
  const native = async <T>(
    operation: () => Promise<T>,
    read: DownloadHistoryDeadlineRead,
    live: () => boolean,
  ) => {
    let accepting = true,
      invoked = false,
      invalid = false,
      started = false,
      fulfilled = false;
    let actualValue: T | undefined;
    try {
      const value = await read(() => {
        if (!accepting || invoked) {
          invalid = true;
          return Promise.resolve(undefined);
        }
        invoked = true;
        if (!live() || nativePending >= 16) return Promise.resolve(undefined);
        started = true;
        nativePending++;
        let original: Promise<T>;
        try {
          original = operation();
        } catch (error) {
          nativePending--;
          throw error;
        }
        const tracked = Promise.resolve(original).then(
          (result) => {
            nativePending--;
            actualValue = result;
            fulfilled = true;
            return result;
          },
          (error) => {
            nativePending--;
            throw error;
          },
        );
        // A deadline adapter may stop awaiting this view before the actual
        // native promise rejects. Observe it without changing awaited errors.
        void tracked.catch(() => undefined);
        return tracked;
      });
      return started && fulfilled && !invalid && Object.is(value, actualValue) ? value : undefined;
    } finally {
      // Closing this read admission does not cancel or refund an already
      // started native operation. Saved/duplicate callbacks cannot start more.
      accepting = false;
    }
  };
  const capture = (
    raw: unknown,
    owner: Owner,
    now: number,
    requireNative: boolean,
  ):
    | { data: ConsumerObservation; times: number[]; regions: number[]; targets: NativeTarget[] }
    | undefined => {
    const builder = createConsumerObservationBuilder();
    builder.value('scope', 'worker-download-history-persisted-v1');
    builder.value('owner', owner);
    builder.value('raw', raw);
    if (!builder.finish().complete) return undefined;
    if (
      !raw ||
      typeof raw !== 'object' ||
      Object.getPrototypeOf(raw) !== Object.prototype ||
      Reflect.ownKeys(raw).some((key) => key !== DOWNLOADS_KEY)
    )
      return undefined;
    const stored = optional(raw, DOWNLOADS_KEY),
      times: number[] = [];
    const targets: NativeTarget[] = [];
    if (stored !== undefined) {
      if (!Array.isArray(stored) || Object.getPrototypeOf(stored) !== Array.prototype)
        return undefined;
      const length = own(stored, 'length');
      if (!counter(length) || length > 4096 || Reflect.ownKeys(stored).length !== length + 1)
        return undefined;
      const ids = new Set<string>();
      const chromeIds = new Set<number>();
      for (let index = 0; index < length; index++) {
        const row = own(stored, String(index));
        if (!row || typeof row !== 'object' || Object.getPrototypeOf(row) !== Object.prototype)
          return undefined;
        if (
          Reflect.ownKeys(row).some(
            (key) =>
              typeof key !== 'string' ||
              ![
                'id',
                'assetId',
                'filename',
                'url',
                'kind',
                'state',
                'chromeDownloadId',
                'requestRuleId',
                'error',
                'createdAt',
                'updatedAt',
                'owner',
              ].includes(key),
          )
        )
          return undefined;
        const id = own(row, 'id'),
          assetId = own(row, 'assetId'),
          filename = own(row, 'filename'),
          url = own(row, 'url'),
          kind = own(row, 'kind'),
          state = own(row, 'state'),
          createdAt = own(row, 'createdAt'),
          updatedAt = own(row, 'updatedAt');
        if (
          typeof id !== 'string' ||
          !id ||
          id.length > 512 ||
          ids.has(id) ||
          typeof assetId !== 'string' ||
          assetId.length > 512 ||
          typeof filename !== 'string' ||
          filename.length > 16384 ||
          typeof url !== 'string' ||
          url.length > 32768 ||
          !['image', 'video', 'audio', 'playlist'].includes(kind as string) ||
          !['queued', 'downloading', 'complete', 'interrupted'].includes(state as string) ||
          typeof createdAt !== 'number' ||
          !Number.isFinite(createdAt) ||
          createdAt < 0 ||
          typeof updatedAt !== 'number' ||
          !Number.isFinite(updatedAt) ||
          updatedAt < createdAt
        )
          return undefined;
        ids.add(id);
        const chromeId = optional(row, 'chromeDownloadId'),
          rule = optional(row, 'requestRuleId'),
          error = optional(row, 'error');
        if (chromeId !== undefined) {
          if (!counter(chromeId) || chromeIds.has(chromeId)) return undefined;
          chromeIds.add(chromeId);
        }
        if (
          (rule !== undefined && !isRequestRuleReference(rule)) ||
          (error !== undefined && (typeof error !== 'string' || error.length > 32768))
        )
          return undefined;
        if (rule !== undefined && typeof rule === 'object') {
          if (
            !rule ||
            Object.getPrototypeOf(rule) !== Object.prototype ||
            Reflect.ownKeys(rule).length !== 5 ||
            Reflect.ownKeys(rule).some(
              (key) =>
                typeof key !== 'string' ||
                !['version', 'id', 'scope', 'ownerId', 'generation'].includes(key),
            ) ||
            own(rule, 'scope') !== 'download' ||
            own(rule, 'ownerId') !== id
          )
            return undefined;
        }
        const rowOwner = optional(row, 'owner');
        if (rowOwner === undefined) {
          if (state === 'queued' || state === 'downloading') return undefined;
        } else if (sameOwner(ownerCopy(rowOwner), owner)) {
          times.push(updatedAt);
          if (requireNative) {
            if (state !== 'complete' && state !== 'interrupted') return undefined;
            if (chromeId !== undefined) {
              if (!url || targets.length >= MAX_NATIVE_TARGETS) return undefined;
              targets.push({ id: chromeId, url, state, error });
            }
          }
        }
      }
    }
    const encoded = createConsumerObservationBuilder();
    encoded.value('scope', 'worker-download-history-persisted-v1');
    encoded.value('owner', owner);
    encoded.value('raw', raw);
    encoded.value('terminal-time-regions', regions(times, now));
    const data = encoded.finish();
    return data.complete ? { data, times, regions: regions(times, now), targets } : undefined;
  };
  const inspectTargets = async (
    binding: NativeBinding,
    targets: readonly NativeTarget[],
    read: DownloadHistoryDeadlineRead,
    stable: () => boolean,
  ): Promise<ConsumerObservation | undefined> => {
    const evidence = createConsumerObservationBuilder();
    for (const target of targets) {
      const rows = await native(
        () => binding.search.call(binding.stamp.downloads, { id: target.id }),
        read,
        stable,
      );
      if (!stable()) return;
      const item = inspectExactNativeDownload(rows, {
        id: target.id,
        url: target.url,
        extensionId: binding.stamp.extensionId,
      });
      if (
        !item ||
        item === 'absent' ||
        item.state !== target.state ||
        item.paused ||
        (target.error !== undefined && item.error !== target.error)
      )
        return;
      evidence.value(String(target.id), item);
    }
    const data = evidence.finish();
    return data.complete ? data : undefined;
  };
  return {
    begin,
    end,
    capture<T>(operation: () => T): T {
      const ticket = begin();
      try {
        return operation();
      } finally {
        end(ticket);
      }
    },
    async observe(
      ownerValue: DownloadActivityOwner,
      read: DownloadHistoryDeadlineRead,
      live: () => boolean = () => true,
      nativeSource?: DownloadHistoryNativeSource,
    ): Promise<DownloadHistoryDomainObservation | undefined> {
      let reserved: DownloadHistoryDomainObservation | undefined;
      try {
        if (!idle() || !live() || typeof read !== 'function' || nativePending >= 16)
          return undefined;
        let binding: NativeBinding | undefined;
        if (nativeSource) {
          const stamp = nativeSource();
          if (
            !stamp ||
            stamp.settled !== true ||
            !stamp.extensionId ||
            typeof stamp.downloads.search !== 'function'
          )
            return;
          binding = { read: nativeSource, stamp: { ...stamp }, search: stamp.downloads.search };
        }
        const owner = ownerCopy(ownerValue),
          beforeGeneration = generation;
        proofs ??= new Map();
        if (proofs.size >= 16) return undefined;
        const handle = Object.freeze(Object.create(null)) as DownloadHistoryDomainObservation;
        // Reserve proof capacity BEFORE awaiting native reads. An incomplete
        // placeholder never passes current() and is removed on every refusal.
        proofs.set(handle, {
          owner,
          generation: -1,
          data: { complete: false },
          times: [],
          regions: [],
        });
        reserved = handle;
        const stable = () =>
          idle() &&
          live() &&
          generation === beforeGeneration &&
          (!binding || nativeBindingCurrent(binding)) &&
          sameOwner(ownerCopy(ownerValue), owner);
        const firstRaw = await native(dependencies.raw, read, stable);
        const firstNow = clock();
        if (firstRaw === undefined || firstNow === undefined || !stable()) return undefined;
        const first = capture(firstRaw, owner, firstNow, !!binding);
        if (!first?.data.complete || !stable()) return undefined;
        let nativeProof: Proof['native'];
        if (binding) {
          const before = await inspectTargets(binding, first.targets, read, stable);
          if (!before || !stable()) return;
          const after = await inspectTargets(binding, first.targets, read, stable);
          if (!after || !equalConsumerObservations(before, after) || !stable()) return;
          nativeProof = { binding, data: after };
        }
        const secondRaw = await native(dependencies.raw, read, stable);
        const secondNow = clock();
        if (secondRaw === undefined || secondNow === undefined || !stable()) return undefined;
        const second = capture(secondRaw, owner, secondNow, !!binding);
        if (
          !second?.data.complete ||
          !equalConsumerObservations(first.data, second.data) ||
          !stable()
        )
          return undefined;
        proofs.set(handle, {
          owner,
          generation: beforeGeneration,
          data: second.data,
          times: second.times,
          regions: second.regions,
          ...(nativeProof ? { native: nativeProof } : {}),
        });
        if (!current(handle) || !stable()) return undefined;
        reserved = undefined;
        return handle;
      } catch {
        return undefined;
      } finally {
        if (reserved) proofs?.delete(reserved);
      }
    },
    current,
    same(left: DownloadHistoryDomainObservation, right: DownloadHistoryDomainObservation): boolean {
      try {
        const a = proofs?.get(left),
          b = proofs?.get(right);
        return (
          !!a &&
          !!b &&
          current(left) &&
          current(right) &&
          sameOwner(a.owner, b.owner) &&
          a.generation === b.generation &&
          equalConsumerObservations(a.data, b.data) &&
          (a.native
            ? !!b.native &&
              a.native.binding.read === b.native.binding.read &&
              equalConsumerObservations(a.native.data, b.native.data)
            : !b.native)
        );
      } catch {
        return false;
      }
    },
    release(handle: DownloadHistoryDomainObservation): void {
      try {
        proofs?.delete(handle);
      } catch {
        /* No business operation is owned by a proof handle. */
      }
    },
  };
}
