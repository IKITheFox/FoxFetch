/** Conservative equality for plain JSON snapshots only. Never normalizes identities or numbers. */
export function sameSessionSnapshot(
  left: unknown,
  right: unknown,
  options: { ignoreObjectKeyOrder?: boolean; allowUndefined?: boolean } = {},
): boolean {
  let visited = 0;
  const compare = (a: unknown, b: unknown, depth: number): boolean => {
    if (++visited > 100_000 || depth > 64 || typeof a !== typeof b) return false;
    if (a === undefined && b === undefined) return options.allowUndefined === true;
    if (a === null || b === null) return a === b;
    if (typeof a === 'string' || typeof a === 'boolean') return a === b;
    if (typeof a === 'number') return Number.isFinite(a) && Object.is(a, b);
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
      if (
        a.length !== (b as unknown[]).length ||
        // Every dense element costs at least one further visit. Sparse arrays
        // already fail conservatively; neither can fit beyond this boundary.
        // Reject before allocating complete key lists for an oversized array.
        a.length > 100_000 - visited ||
        Object.keys(a).length !== a.length ||
        Object.keys(b).length !== a.length
      )
        return false;
    } else {
      const plain = (v: object) =>
        Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
      if (!plain(a) || !plain(b)) return false;
    }
    const keys = Object.keys(a);
    const otherKeys = Object.keys(b);
    if (
      keys.length !== otherKeys.length ||
      Object.getOwnPropertySymbols(a).length ||
      Object.getOwnPropertySymbols(b).length
    )
      return false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (Array.isArray(a) && key !== String(i)) return false;
      // Pending writes preserve key order by default. Chrome may reorder object
      // keys on read: a caller comparing stored dictionaries can opt out, never arrays.
      if ((!options.ignoreObjectKeyOrder || Array.isArray(a)) && otherKeys[i] !== key) return false;
      const first = Object.getOwnPropertyDescriptor(a, key)!;
      const second = Object.getOwnPropertyDescriptor(b, key);
      if (
        !second ||
        !('value' in first) ||
        !('value' in second) ||
        !compare(first.value, second.value, depth + 1)
      )
        return false;
    }
    return true;
  };
  return compare(left, right, 0);
}
