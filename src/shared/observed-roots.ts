/** Exact ordered identity match only; duplicates/reordering take the full path. */
export function observedRootsMatch<T>(observed: ReadonlyMap<T, unknown>, roots: readonly T[]): boolean {
  if (observed.size !== roots.length) return false;
  if (roots.length === 0) return true;
  // Ordinary pages have one Document: no iterator or temporary Set needed.
  if (roots.length === 1) return observed.has(roots[0]!);
  let index = 0;
  for (const root of observed.keys()) {
    if (root !== roots[index++]) return false;
  }
  return true;
}
