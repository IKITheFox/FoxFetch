import {
  readMainWorldMediaManifestWithReader,
  type MainWorldMediaManifestSnapshot,
  type MainWorldMediaReadBoundary,
} from './main-world-media';

export interface BilibiliMainWorldCertificateRequest {
  pageUrl: string;
  globals: object;
  /** Explicit module-only fixture/owner clock; never a serialized SDK argument. */
  now?: () => number;
  urlConstructor?: typeof URL;
}

/**
 * Bounded current-read evidence under the callable's current intrinsics. This
 * is neither a future mutation fence nor a pristine-intrinsic/Proxy proof.
 */
export type BilibiliMainWorldCertificate =
  | {
      complete: true;
      values: readonly (string | number | boolean | null)[];
      reads: number;
      utf8Bytes: number;
      operations: Readonly<{
        descriptors: number;
        directReads: number;
        prototypeChecks: number;
        inheritedChecks: number;
        graphEdges: number;
        ttlChecks: number;
      }>;
    }
  | { complete: false; reason: string };

type BilibiliMainWorldEvidence =
  | Extract<BilibiliMainWorldCertificate, { complete: false }>
  | {
      complete: true;
      certificate: Extract<BilibiliMainWorldCertificate, { complete: true }>;
      manifest: MainWorldMediaManifestSnapshot;
    };

/** Module-only bounded observation. It does not activate History quieting. */
export function readBilibiliMainWorldCertificate(
  request: BilibiliMainWorldCertificateRequest,
): BilibiliMainWorldCertificate {
  return observeBilibiliMainWorld(request, false);
}

/** The manifest is the output of the same traversal verified by the certificate. */
export function readBilibiliMainWorldEvidence(
  request: BilibiliMainWorldCertificateRequest,
): BilibiliMainWorldEvidence {
  return observeBilibiliMainWorld(request, true);
}

function observeBilibiliMainWorld(
  request: BilibiliMainWorldCertificateRequest,
  includeManifest: false,
): BilibiliMainWorldCertificate;
function observeBilibiliMainWorld(
  request: BilibiliMainWorldCertificateRequest,
  includeManifest: true,
): BilibiliMainWorldEvidence;
function observeBilibiliMainWorld(
  request: BilibiliMainWorldCertificateRequest,
  includeManifest: boolean,
): BilibiliMainWorldCertificate | BilibiliMainWorldEvidence {
  type JsonRecord = Record<string, unknown>;
  const proof = true;
  const pageUrl = proof ? request.pageUrl : String(window.location?.href ?? '');
  const globals = (proof ? request.globals : window) as unknown as JsonRecord;
  // The ordinary executeScript probe does not allocate certificate storage.
  const proofValues: (string | number | boolean | null)[] | undefined = proof ? [] : undefined;
  const proofReads:
    | Array<{
        record: JsonRecord;
        key: string;
        value: unknown;
        direct: boolean;
        present: boolean;
      }>
    | undefined = proof ? [] : undefined;
  const proofTtlChecks: Array<{ capturedAt: number; eligible: boolean }> | undefined = proof
    ? []
    : undefined;
  const proofArrayChecks: object[] | undefined = proof ? [] : undefined;
  const proofArrayMethods:
    Array<{ record: JsonRecord; key: PropertyKey; value: unknown }> | undefined = proof
    ? []
    : undefined;
  const proofContainerPrototypes = proof ? new WeakMap<object, object | null>() : undefined;
  const proofPaths = proof
    ? new WeakMap<object, { depth: number; ancestors: readonly object[] }>()
    : undefined;
  const proofContainers = proof ? new WeakSet<object>() : undefined;
  const proofEdges = proof ? new Map<object, Set<object>>() : undefined;
  let proofFailure: string | undefined;
  let proofUtf8Bytes = 0;
  let proofReadCount = 0;
  let proofContainerCount = 0;
  let proofMediaSlots = 0;
  let proofDescriptorCount = 0;
  let proofDirectCount = 0;
  let proofPrototypeCount = 0;
  let proofInheritedCount = 0;
  let proofGraphEdges = 0;
  let proofCapturedNow: number | undefined;
  if (proof) proofPaths!.set(globals, { depth: 0, ancestors: [globals] });
  const incomplete = (reason: string): void => {
    if (proof && !proofFailure) proofFailure = reason;
  };
  const descriptorFor = (record: object, key: PropertyKey): PropertyDescriptor | undefined => {
    if (proof && ++proofDescriptorCount > 16_384) {
      incomplete('descriptor-budget');
      return undefined;
    }
    return Object.getOwnPropertyDescriptor(record, key);
  };
  const directValue = (record: JsonRecord, key: PropertyKey): unknown => {
    if (proof && ++proofDirectCount > 8192) {
      incomplete('direct-read-budget');
      return undefined;
    }
    return Reflect.get(record, key);
  };
  const inherited = (record: JsonRecord, key: string): boolean => {
    if (proof && ++proofInheritedCount > 8192) {
      incomplete('inherited-check-budget');
      return true;
    }
    return key in record;
  };
  const admitString = (value: string): boolean => {
    if (!proof) return true;
    if (proofFailure) return false;
    const remaining = 256 * 1024 - proofUtf8Bytes;
    if (value.length > 32_768 || value.length > remaining) {
      incomplete('string-budget');
      return false;
    }
    let bytes = 0;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code <= 0x7f) bytes++;
      else if (code <= 0x7ff) bytes += 2;
      else if (
        code >= 0xd800 &&
        code <= 0xdbff &&
        index + 1 < value.length &&
        value.charCodeAt(index + 1) >= 0xdc00 &&
        value.charCodeAt(index + 1) <= 0xdfff
      ) {
        bytes += 4;
        index++;
      } else bytes += 3;
      if (bytes > remaining) {
        incomplete('string-budget');
        return false;
      }
    }
    proofUtf8Bytes += bytes;
    return true;
  };
  const admitContainer = (value: object, global = false): boolean => {
    if (!proof) return true;
    if (proofFailure) return false;
    if (proofContainers!.has(value)) return true;
    if (++proofContainerCount > 4096) {
      incomplete('container-budget');
      return false;
    }
    try {
      proofPrototypeCount++;
      const prototype = Object.getPrototypeOf(value);
      if (
        !global &&
        (Array.isArray(value)
          ? prototype !== Array.prototype
          : prototype !== Object.prototype && prototype !== null)
      ) {
        incomplete('exotic-container');
        return false;
      }
      proofContainers!.add(value);
      proofContainerPrototypes!.set(value, prototype);
      return true;
    } catch {
      incomplete('container-descriptor');
      return false;
    }
  };
  const read = (record: JsonRecord | undefined, key: string, direct = true): unknown => {
    if (!proof) {
      if (direct) return record?.[key];
      if (!record) return undefined;
      try {
        const descriptor = descriptorFor(record, key);
        return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      } catch {
        return undefined;
      }
    }
    if (proofFailure) return undefined;
    if (++proofReadCount > 4096) {
      incomplete('read-budget');
      return undefined;
    }
    let value: unknown;
    if (record) {
      if (!admitContainer(record, record === globals)) return undefined;
      try {
        const descriptor = descriptorFor(record, key);
        if (descriptor && !Object.hasOwn(descriptor, 'value')) {
          incomplete('accessor');
          return undefined;
        }
        if (!descriptor && direct && inherited(record, key)) {
          incomplete('inherited-field');
          return undefined;
        }
        value = descriptor?.value;
        if (typeof value === 'string' && !admitString(value)) return undefined;
        if (direct && !Object.is(value, directValue(record, key))) {
          incomplete('descriptor-read-mismatch');
          return undefined;
        }
        if (proofFailure) return undefined;
        proofReads!.push({ record, key, value, direct, present: descriptor != null });
        if (value != null && typeof value === 'object') {
          const path = proofPaths!.get(record) ?? { depth: 0, ancestors: [record] };
          if (path.ancestors.includes(value)) {
            incomplete('cycle');
            return undefined;
          }
          if (path.depth >= 12) {
            incomplete('depth-budget');
            return undefined;
          }
          if (!admitContainer(value)) return undefined;
          if (!proofPaths!.has(value))
            proofPaths!.set(value, {
              depth: path.depth + 1,
              ancestors: [...path.ancestors, value],
            });
          const children = proofEdges!.get(record) ?? new Set<object>();
          children.add(value);
          proofEdges!.set(record, children);
        }
      } catch {
        incomplete('field-descriptor');
        return undefined;
      }
    }
    let type: string;
    let token: string | number | boolean | null;
    if (value === undefined) {
      type = 'undefined';
      token = null;
    } else if (value === null) {
      type = 'null';
      token = null;
    } else if (typeof value === 'string' || typeof value === 'boolean') {
      type = typeof value;
      token = value;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      type = Object.is(value, -0) ? 'negative-zero' : 'number';
      token = value;
    } else if (typeof value === 'object') {
      type = Array.isArray(value) ? 'array' : 'record';
      token = null;
    } else {
      incomplete('invalid-field-type');
      return undefined;
    }
    proofValues!.push(key, type, token);
    return value;
  };
  const chargeMediaSlots = (count: number): boolean => {
    if (!proof) return true;
    if (proofFailure) return false;
    if (count > 256 - proofMediaSlots) {
      incomplete('media-slot-budget');
      return false;
    }
    proofMediaSlots += count;
    return true;
  };
  const finish = (snapshot: MainWorldMediaManifestSnapshot): BilibiliMainWorldCertificate => {
    if (snapshot.provider !== 'bilibili') incomplete('unsupported-provider');
    if (!proofFailure) {
      // First-path ancestry checks bound admission work; verify the entire
      // observed edge graph too, since an object can occur along several paths.
      const active = new Set<object>();
      const heights = new Map<object, number>();
      const height = (record: object, depth: number): number => {
        if (proofFailure) return 0;
        if (active.has(record)) {
          incomplete('cycle');
          return 0;
        }
        if (depth > 12) {
          incomplete('depth-budget');
          return 0;
        }
        const known = heights.get(record);
        if (known != null) {
          if (depth + known > 12) incomplete('depth-budget');
          return known;
        }
        active.add(record);
        let maximum = 0;
        for (const child of proofEdges!.get(record) ?? []) {
          proofGraphEdges++;
          maximum = Math.max(maximum, 1 + height(child, depth + 1));
          if (proofFailure) break;
        }
        active.delete(record);
        heights.set(record, maximum);
        return maximum;
      };
      height(globals, 0);
    }
    if (!proofFailure) {
      // Recheck every observed field before releasing page references. This is
      // evidence for this synchronous observation only, not future immutability.
      const rechecked = new WeakSet<object>();
      for (const { record, key, value, direct, present } of proofReads!) {
        try {
          if (!rechecked.has(record)) {
            proofPrototypeCount++;
            if (Object.getPrototypeOf(record) !== proofContainerPrototypes!.get(record)) {
              incomplete('changed-during-observation');
              break;
            }
            rechecked.add(record);
          }
          const descriptor = descriptorFor(record, key);
          if (
            (descriptor != null) !== present ||
            (descriptor && !Object.hasOwn(descriptor, 'value')) ||
            !Object.is(descriptor?.value, value) ||
            (!descriptor && direct && inherited(record, key)) ||
            (direct && !Object.is(directValue(record, key), value))
          ) {
            incomplete('changed-during-observation');
            break;
          }
          if (proofFailure) break;
        } catch {
          incomplete('changed-during-observation');
          break;
        }
      }
      if (!proofFailure)
        for (const { record, key, value } of proofArrayMethods!) {
          try {
            if (!Object.is(directValue(record, key), value))
              incomplete('changed-during-observation');
          } catch {
            incomplete('changed-during-observation');
          }
          if (proofFailure) break;
        }
    }
    if (!proofFailure)
      for (const array of proofArrayChecks!) {
        for (const key of ['map', 'filter', 'sort', 'find', 'entries', Symbol.iterator]) {
          try {
            if (descriptorFor(array, key)) incomplete('changed-during-observation');
          } catch {
            incomplete('changed-during-observation');
          }
          if (proofFailure) break;
        }
        if (proofFailure) break;
      }
    if (!proofFailure && proofCapturedNow != null) {
      const finishedNow = request.now ? request.now() : Date.now();
      if (!Number.isFinite(finishedNow) || finishedNow < proofCapturedNow)
        incomplete('clock-changed-during-observation');
      else
        for (const { capturedAt, eligible } of proofTtlChecks!)
          if (finishedNow - capturedAt <= 10 * 60_000 !== eligible) {
            incomplete('ttl-changed-during-observation');
            break;
          }
    }
    proofReads!.length = 0;
    return proofFailure
      ? Object.freeze({ complete: false, reason: proofFailure })
      : Object.freeze({
          complete: true,
          values: Object.freeze(proofValues!),
          reads: proofReadCount,
          utf8Bytes: proofUtf8Bytes,
          operations: Object.freeze({
            descriptors: proofDescriptorCount,
            directReads: proofDirectCount,
            prototypeChecks: proofPrototypeCount,
            inheritedChecks: proofInheritedCount,
            graphEdges: proofGraphEdges,
            ttlChecks: proofTtlChecks!.length,
          }),
        });
  };
  if (proof && (typeof pageUrl !== 'string' || !admitString(pageUrl)))
    return Object.freeze({ complete: false, reason: proofFailure ?? 'invalid-route' });
  if (proof) proofValues!.push('pageUrl', 'string', pageUrl);

  const asArray = (value: unknown, maximum = 256, mediaSlots = true): unknown[] => {
    if (!proof) return Array.isArray(value) ? value : [];
    if (proofFailure || value == null) return [];
    if (!Array.isArray(value)) {
      incomplete('invalid-array');
      return [];
    }
    if (!admitContainer(value)) return [];
    const record = value as unknown as JsonRecord;
    const length = read(record, 'length');
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > maximum
    ) {
      incomplete('array-budget');
      return [];
    }
    // Custom methods/iterators can consume different input than indexed reads.
    // Reject them before the copy, while the ordinary path keeps its semantics.
    for (const key of ['map', 'filter', 'sort', 'find', 'entries', Symbol.iterator]) {
      try {
        if (descriptorFor(value, key)) {
          incomplete('custom-array-operation');
          return [];
        }
        const method = directValue(record, key);
        const expected = Reflect.get(Array.prototype, key);
        if (
          method !== expected ||
          typeof method !== 'function' ||
          !/\{\s*\[native code\]\s*\}/u.test(Function.prototype.toString.call(method))
        ) {
          incomplete('custom-array-operation');
          return [];
        }
        proofArrayMethods!.push({ record, key, value: method });
      } catch {
        incomplete('array-descriptor');
        return [];
      }
      if (proofFailure) return [];
    }
    proofArrayChecks!.push(value);
    if (mediaSlots && !chargeMediaSlots(length)) return [];
    if (length > 4096 - proofReadCount) {
      incomplete('read-budget');
      return [];
    }
    const output: unknown[] = [];
    for (let index = 0; index < length; index++) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = descriptorFor(value, String(index));
      } catch {
        incomplete('array-descriptor');
        return [];
      }
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
        incomplete('sparse-or-accessor-array');
        return [];
      }
      output.push(read(record, String(index)));
      if (proofFailure) return [];
    }
    return output;
  };
  const reader: MainWorldMediaReadBoundary = {
    read,
    invalid: incomplete,
    record(value) {
      if (typeof value === 'string') {
        incomplete('string-envelope');
        return false;
      }
      return (
        value == null || typeof value !== 'object' || Array.isArray(value) || admitContainer(value)
      );
    },
    array: asArray,
    mediaSlots: chargeMediaSlots,
    capturedNow(now) {
      proofCapturedNow = now;
      if (!Number.isFinite(now)) incomplete('invalid-clock');
    },
    ttl(capturedAt, eligible) {
      if (!proofFailure) {
        proofTtlChecks!.push({ capturedAt, eligible });
        proofValues!.push('ttl-eligible', 'boolean', eligible);
      }
    },
    candidateMetadata(metadata) {
      if (
        (metadata.width != null && metadata.width > 32_768) ||
        (metadata.height != null && metadata.height > 32_768) ||
        (metadata.duration != null && metadata.duration > 14 * 24 * 60 * 60)
      ) {
        incomplete('invalid-candidate-metadata');
        return false;
      }

      return true;
    },
    cachedKey(key) {
      if (!/^bilibili:[a-z0-9:._+-]+$/iu.test(key)) incomplete('invalid-cached-representation');
    },
    cachedString(field, value) {
      if (
        value != null &&
        ((field === 'dynamicRange' &&
          value !== 'SDR' &&
          value !== 'HDR' &&
          value !== 'Dolby Vision' &&
          value !== 'unknown') ||
          (field === 'audioType' &&
            value !== 'AAC' &&
            value !== 'Dolby' &&
            value !== 'FLAC' &&
            value !== 'unknown') ||
          (field === 'frameRate' && !/^\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?$/u.test(value)))
      )
        incomplete('invalid-cached-string');
    },
    cachedNumber(field, value) {
      if (
        value != null &&
        (typeof value !== 'number' ||
          !Number.isSafeInteger(value) ||
          (field === 'sourceIndex'
            ? value < 0 || value > 256
            : field === 'dolbyVisionProfile'
              ? value <= 0 || value > 127
              : value <= 0 ||
                value > (field === 'bandwidth' ? Number.MAX_SAFE_INTEGER : 1_000_000)))
      )
        incomplete('invalid-cached-number');
    },
    representationNumbers(id, explicitQuality, codecid) {
      if ([id, explicitQuality, codecid].some((value) => value != null && value > 1_000_000))
        incomplete('invalid-representation-number');
    },
  };
  let exactEmpty = false;
  const manifest = readMainWorldMediaManifestWithReader({
    pageUrl,
    globals,
    reader,
    ...(includeManifest && {
      observeEmptySource: () => {
        exactEmpty = proofMediaSlots === 0;
      },
    }),
    ...(request.now ? { now: request.now } : {}),
    ...(request.urlConstructor ? { urlConstructor: request.urlConstructor } : {}),
  });
  const certificate = finish(manifest);
  return includeManifest && certificate.complete
    ? Object.freeze({
        complete: true,
        certificate,
        manifest: exactEmpty ? { ...manifest, exactEmpty: true as const } : manifest,
      })
    : certificate;
}
