/** Diagnostic only: no serialization, payload retention, hash or write suppression. */
export function classifyStateExceptScanTime(
  previous: unknown,
  next: unknown,
  maxEntries = 20_000,
): 'equivalent' | 'changed' | 'unclassified' {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100_000)
    return 'unclassified';
  const pending: Array<{ a: unknown; b: unknown; root: boolean }> = [
    { a: previous, b: next, root: true },
  ];
  const seenA = new WeakSet<object>();
  const seenB = new WeakSet<object>();
  let admitted = 1;
  while (pending.length) {
    const { a, b, root } = pending.pop()!;
    if (Object.is(a, b)) continue;
    if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object')
      return 'changed';
    if (seenA.has(a) || seenB.has(b)) return 'unclassified';
    seenA.add(a);
    seenB.add(b);
    const array = Array.isArray(a);
    if (array !== Array.isArray(b)) return 'changed';
    const validPrototype = (value: object) => {
      const prototype = Object.getPrototypeOf(value);
      return array
        ? prototype === Array.prototype
        : prototype === Object.prototype || prototype === null;
    };
    if (!validPrototype(a) || !validPrototype(b)) return 'unclassified';
    const keysA = Reflect.ownKeys(a).filter((key) => !(root && key === 'scannedAt'));
    const keysB = Reflect.ownKeys(b).filter((key) => !(root && key === 'scannedAt'));
    if (
      keysA.some((key) => typeof key !== 'string') ||
      keysB.some((key) => typeof key !== 'string')
    )
      return 'unclassified';
    if (keysA.length !== keysB.length) return 'changed';
    if (admitted + keysA.length > maxEntries) return 'unclassified';
    admitted += keysA.length;
    for (const key of keysA) {
      const da = Object.getOwnPropertyDescriptor(a, key);
      const db = Object.getOwnPropertyDescriptor(b, key);
      if (!db) return 'changed';
      if (!da || !('value' in da) || !('value' in db)) return 'unclassified';
      pending.push({ a: da.value, b: db.value, root: false });
    }
  }
  return 'equivalent';
}
