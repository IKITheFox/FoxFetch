/** Local-only observations. Explicit identities may be DOM nodes/functions and
 * MUST NOT enter extension messages, storage, diagnostics or JSON logs. */
export type ConsumerObservation =
  | { readonly complete: false }
  | {
      readonly complete: true;
      readonly values: readonly unknown[];
      readonly identities: readonly object[];
    };

type CompleteConsumerObservation = Extract<ConsumerObservation, { complete: true }>;

let INCOMPLETE: ConsumerObservation = { complete: false };
let owned: WeakSet<object> | undefined;
let observerReady = false;
const LIMIT_VALUES = {
  textBytes: 1024 * 1024,
  identities: 8192,
  values: 65536,
  dataNodes: 16384,
  depth: 16,
  recordKeys: 256,
};
export const CONSUMER_OBSERVATION_LIMITS = (() => {
  try {
    const incomplete: ConsumerObservation = Object.freeze({ complete: false });
    const owners = new WeakSet<object>();
    const limits = Object.freeze(LIMIT_VALUES);
    // Publish a usable brand only after ALL optional initialization succeeds.
    INCOMPLETE = incomplete;
    owned = owners;
    observerReady = true;
    return limits;
  } catch {
    // Observation failure must not prevent ordinary importing modules from
    // running. This module stays disabled; no delayed repair/retry or brand.
    return LIMIT_VALUES;
  }
})();

const hasCompleteObservation = (() => {
  try {
    return owned?.has.bind(owned);
  } catch {
    return undefined;
  }
})();

/** Only the codec can brand a complete, immutable local observation. */
export function isCompleteConsumerObservation(
  value: unknown,
): value is Extract<ConsumerObservation, { complete: true }> {
  try {
    return typeof value === 'object' && value !== null && hasCompleteObservation?.(value) === true;
  } catch {
    return false;
  }
}

const findNonAscii = (() => {
  try {
    // Use the captured matcher so later changes to RegExp.prototype.exec do
    // not change text admission. An unavailable matcher uses the byte loop.
    return RegExp.prototype.exec.bind(/\P{ASCII}/u);
  } catch {
    return undefined;
  }
})();

interface ObservedData {
  source: object;
  prototype: object | null;
  keys: PropertyKey[];
  descriptors: PropertyDescriptor[];
}

function incompleteBuilder() {
  return {
    value(_label: string, _data: unknown): void {},
    primitiveList(_label: string, ..._cells: unknown[]): void {},
    primitiveRows(_label: string, _width: number, ..._cells: unknown[]): void {},
    node(_label: string, _data: object): void {},
    fail(): void {},
    checkData(): boolean {
      return false;
    },
    finish(): ConsumerObservation {
      // Never expose a mutable shared unknown sentinel after freeze failed.
      return { complete: false };
    },
    matches(): boolean {
      return false;
    },
  };
}

/** Encodes all admitted own data, including missing-vs-undefined, -0 and
 * nonfinite raw values. It does NOT decide whether a required consumer field
 * is known/eligible. That decision belongs to the actual reader. Budgets bound
 * encoded/traversal work, not native ownKeys allocation or physical JS heap. */
function createConsumerObservationWriter(reference?: CompleteConsumerObservation) {
  if (!observerReady) return incompleteBuilder();
  let ancestors: WeakSet<object>;
  try {
    ancestors = new WeakSet<object>();
  } catch {
    return incompleteBuilder();
  }
  let values: unknown[] = [],
    identities: object[] = [];
  const matching = reference !== undefined;
  let valueIndex = 0,
    identityIndex = 0;
  const observations: ObservedData[] = [];
  let textBytes = 0,
    dataNodes = 0,
    failed = false,
    reading = false,
    finished = false,
    finishing = false;
  let result: ConsumerObservation | undefined;
  const fail = (): void => {
    failed = true;
    result = INCOMPLETE;
  };
  const text = (value: string): void => {
    const remaining = CONSUMER_OBSERVATION_LIMITS.textBytes - textBytes;
    if (value.length > remaining) throw new Error('text budget');
    if (findNonAscii && findNonAscii(value) === null) {
      textBytes += value.length;
      return;
    }
    let bytes = 0;
    for (let index = 0; index < value.length; index++) {
      const unit = value.charCodeAt(index);
      if (unit <= 0x7f) bytes++;
      else if (unit <= 0x7ff) bytes += 2;
      else if (
        unit >= 0xd800 &&
        unit <= 0xdbff &&
        index + 1 < value.length &&
        value.charCodeAt(index + 1) >= 0xdc00 &&
        value.charCodeAt(index + 1) <= 0xdfff
      ) {
        bytes += 4;
        index++;
      } else bytes += 3;
      if (bytes > remaining) throw new Error('text budget');
    }
    textBytes += bytes;
  };
  const put = matching
    ? (...items: unknown[]): void => {
        // Equal tokens consume exactly the already admitted text and value budgets.
        if (failed || !reference || items.length > reference.values.length - valueIndex)
          throw new Error('value mismatch');
        for (const item of items) {
          if (!Object.is(item, reference.values[valueIndex++])) throw new Error('value mismatch');
        }
      }
    : (...items: unknown[]): void => {
        if (failed || items.length > CONSUMER_OBSERVATION_LIMITS.values - values.length)
          throw new Error('value budget');
        for (const item of items) if (typeof item === 'string') text(item);
        values.push(...items);
      };
  const spendData = (depth: number): void => {
    if (
      failed ||
      ++dataNodes > CONSUMER_OBSERVATION_LIMITS.dataNodes ||
      depth > CONSUMER_OBSERVATION_LIMITS.depth
    )
      throw new Error('data budget');
  };
  const putPrimitive = (value: unknown): boolean => {
    if (value === undefined) {
      put('undefined');
      return true;
    }
    if (value === null) {
      put('null');
      return true;
    }
    if (typeof value === 'string') {
      put('string', value);
      return true;
    }
    if (typeof value === 'boolean') {
      put('boolean', value);
      return true;
    }
    if (typeof value === 'number') {
      if (Number.isNaN(value)) put('NaN');
      else if (value === Infinity) put('+Infinity');
      else if (value === -Infinity) put('-Infinity');
      else if (Object.is(value, -0)) put('-0');
      else put('number', value);
      return true;
    }
    return false;
  };
  const visit = (value: unknown, depth: number): void => {
    spendData(depth);
    if (putPrimitive(value)) return;
    if (value === null || typeof value !== 'object' || ancestors.has(value))
      throw new Error('unsupported data');
    const array = Array.isArray(value),
      prototype = Object.getPrototypeOf(value);
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      throw new Error('unsupported prototype');
    if (array) {
      const length = Object.getOwnPropertyDescriptor(value, 'length');
      if (
        !length ||
        !Object.hasOwn(length, 'value') ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0 ||
        length.value > CONSUMER_OBSERVATION_LIMITS.dataNodes - dataNodes
      )
        throw new Error('array budget');
    }
    const keys = Reflect.ownKeys(value);
    if (
      keys.some((key) => typeof key !== 'string') ||
      (!array && keys.length > CONSUMER_OBSERVATION_LIMITS.recordKeys)
    )
      throw new Error('key budget');
    const descriptors: PropertyDescriptor[] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('accessor data');
      descriptors.push(descriptor);
    }
    if (array) {
      const lengthIndex = keys.indexOf('length'),
        length = descriptors[lengthIndex]?.value as number;
      if (
        lengthIndex < 0 ||
        keys.length !== length + 1 ||
        keys.some(
          (key) =>
            key !== 'length' && (!/^(?:0|[1-9]\d*)$/u.test(key as string) || Number(key) >= length),
        )
      )
        throw new Error('sparse or extended array');
    }
    observations.push({ source: value, prototype, keys, descriptors });
    ancestors.add(value);
    try {
      put(array ? 'array' : prototype === null ? 'null-record' : 'record', keys.length);
      for (let index = 0; index < keys.length; index++) {
        const descriptor = descriptors[index]!;
        put(
          keys[index],
          descriptor.enumerable === true,
          descriptor.writable === true,
          descriptor.configurable === true,
        );
        visit(descriptor.value, depth + 1);
      }
    } finally {
      ancestors.delete(value);
    }
  };
  const begin = (): boolean => {
    if (failed || finished || reading) {
      fail();
      return false;
    }
    reading = true;
    return true;
  };
  const openPrivateArray = (length: number, depth: number): void => {
    spendData(depth);
    if (length > CONSUMER_OBSERVATION_LIMITS.dataNodes - dataNodes) throw new Error('array budget');
    put('array', length + 1);
  };
  const closePrivateArray = (length: number, depth: number): void => {
    put('length', false, true, false);
    spendData(depth + 1);
    put('number', length);
  };
  const putPrivatePrimitives = (
    cells: readonly unknown[],
    offset: number,
    length: number,
    depth: number,
  ): void => {
    openPrivateArray(length, depth);
    for (let index = 0; index < length; index++) {
      put(`${index}`, true, true, true);
      spendData(depth + 1);
      if (!putPrimitive(cells[offset + index])) throw new Error('nonprimitive cell');
    }
    closePrivateArray(length, depth);
  };
  const assertObservedDataCurrent = (): void => {
    for (const observation of observations) {
      const { source, prototype, keys, descriptors } = observation;
      const latest = Reflect.ownKeys(source);
      if (
        Object.getPrototypeOf(source) !== prototype ||
        latest.length !== keys.length ||
        latest.some((key, index) => key !== keys[index])
      )
        throw new Error('changed data');
      for (let index = 0; index < keys.length; index++) {
        const current = Object.getOwnPropertyDescriptor(source, keys[index]!),
          before = descriptors[index]!;
        if (
          !current ||
          !Object.hasOwn(current, 'value') ||
          !Object.is(current.value, before.value) ||
          current.enumerable !== before.enumerable ||
          current.writable !== before.writable ||
          current.configurable !== before.configurable
        )
          throw new Error('changed descriptor');
      }
    }
  };
  return {
    value(label: string, value: unknown): void {
      if (!begin()) return;
      try {
        if (typeof label !== 'string') throw new Error('invalid label');
        put('field', label);
        visit(value, 0);
      } catch {
        fail();
      } finally {
        reading = false;
      }
    },
    /** The rest array contains a fresh set of scalar readings owned by this call. */
    primitiveList(label: string, ...cells: unknown[]): void {
      if (!begin()) return;
      try {
        if (typeof label !== 'string') throw new Error('invalid label');
        put('field', label);
        putPrivatePrimitives(cells, 0, cells.length, 0);
      } catch {
        fail();
      } finally {
        reading = false;
      }
    },
    /** Encode fresh rows of primitive readings. The rest parameters are owned
     * by this call, so there is no retained input graph to recheck. Keep the
     * ordinary dense-array encoding and budgets for equality with value(). */
    primitiveRows(label: string, width: number, ...cells: unknown[]): void {
      if (!begin()) return;
      try {
        if (
          typeof label !== 'string' ||
          !Number.isSafeInteger(width) ||
          width <= 0 ||
          cells.length % width !== 0
        )
          throw new Error('invalid primitive rows');
        put('field', label);
        const rowCount = cells.length / width;
        openPrivateArray(rowCount, 0);
        for (let row = 0; row < rowCount; row++) {
          put(`${row}`, true, true, true);
          putPrivatePrimitives(cells, row * width, width, 1);
        }
        closePrivateArray(rowCount, 0);
      } catch {
        fail();
      } finally {
        reading = false;
      }
    },
    node(label: string, value: object): void {
      if (!begin()) return;
      try {
        if (
          typeof label !== 'string' ||
          value === null ||
          (typeof value !== 'object' && typeof value !== 'function') ||
          identityIndex >= CONSUMER_OBSERVATION_LIMITS.identities
        )
          throw new Error('identity budget');
        put('identity', label, identityIndex);
        if (matching) {
          if (reference?.identities[identityIndex] !== value) throw new Error('identity mismatch');
        } else {
          identities.push(value);
        }
        identityIndex++;
      } catch {
        fail();
      } finally {
        reading = false;
      }
    },
    fail,
    /** Recheck the accumulated data before further reads, keeping the same
     * graph under observation until finish. Success does not publish proof. */
    checkData(): boolean {
      if (!begin()) return false;
      try {
        assertObservedDataCurrent();
        return !failed;
      } catch {
        fail();
        return false;
      } finally {
        reading = false;
      }
    },
    finish(): ConsumerObservation {
      if (matching) {
        fail();
        return INCOMPLETE;
      }
      if (reading || finishing) {
        fail();
        return INCOMPLETE;
      }
      if (finished) return result ?? INCOMPLETE;
      finished = true;
      finishing = true;
      try {
        if (failed) return INCOMPLETE;
        assertObservedDataCurrent();
        if (failed) return INCOMPLETE;
        const observation = Object.freeze({
          complete: true as const,
          values: Object.freeze(values),
          identities: Object.freeze(identities),
        });
        if (failed) return INCOMPLETE;
        owned!.add(observation);
        if (failed) {
          owned!.delete(observation);
          return INCOMPLETE;
        }
        result = observation;
        return result;
      } catch {
        fail();
        return INCOMPLETE;
      } finally {
        // Transfer the frozen private arrays on success and release the
        // original metadata graph on every path.
        observations.length = 0;
        values = [];
        identities = [];
        finishing = false;
      }
    },
    matches(): boolean {
      if (!matching || finished || reading || finishing) {
        fail();
        return false;
      }
      finished = true;
      finishing = true;
      try {
        if (
          failed ||
          !reference ||
          valueIndex !== reference.values.length ||
          identityIndex !== reference.identities.length
        )
          return false;
        assertObservedDataCurrent();
        return !failed;
      } catch {
        fail();
        return false;
      } finally {
        observations.length = 0;
        reference = undefined;
        finishing = false;
      }
    },
  };
}

export type ConsumerObservationInput = Omit<
  ReturnType<typeof createConsumerObservationWriter>,
  'finish' | 'matches'
>;

export function createConsumerObservationBuilder(): ConsumerObservationInput & {
  finish(): ConsumerObservation;
} {
  return createConsumerObservationWriter();
}

/** Compare a synchronous fresh capture without materializing or branding it. */
export function matchesConsumerObservation(
  expected: ConsumerObservation,
  read: (writer: ConsumerObservationInput) => void,
): boolean {
  if (!isCompleteConsumerObservation(expected)) return false;
  try {
    if (
      !Object.isFrozen(expected) ||
      !Object.isFrozen(expected.values) ||
      !Object.isFrozen(expected.identities)
    )
      return false;
    const writer = createConsumerObservationWriter(expected);
    const { value, primitiveList, primitiveRows, node, checkData, fail } = writer;
    try {
      if (read({ value, primitiveList, primitiveRows, node, checkData, fail }) !== undefined) fail();
    } catch {
      fail();
    }
    return writer.matches();
  } catch {
    return false;
  }
}

/** Exact local comparison, never a hash/revision shortcut or a wire validator. */
export function equalConsumerObservations(a: ConsumerObservation, b: ConsumerObservation): boolean {
  try {
    if (!observerReady || !owned) return false;
    return (
      owned.has(a) &&
      owned.has(b) &&
      a.complete &&
      b.complete &&
      a.values.length === b.values.length &&
      a.identities.length === b.identities.length &&
      a.values.every((value, index) => Object.is(value, b.values[index])) &&
      a.identities.every((value, index) => value === b.identities[index])
    );
  } catch {
    return false;
  }
}
