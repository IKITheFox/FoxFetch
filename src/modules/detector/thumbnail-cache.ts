/** Conservative UTF-16 string budget, not a measurement of Chrome heap or storage quota. */
export function createThumbnailCache(maxBytes = 8 * 1024 * 1024) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid thumbnail budget');
  const entries = new Map<string, string>();
  let bytes = 0;
  const remove = (key: string) => {
    const old = entries.get(key);
    if (old === undefined) return;
    bytes -= (key.length + old.length) * 2;
    entries.delete(key);
  };
  return {
    get(key: string) {
      const value = entries.get(key);
      if (value !== undefined) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key: string, value: string) {
      remove(key);
      const size = (key.length + value.length) * 2;
      if (size > maxBytes) return;
      while (bytes + size > maxBytes) remove(entries.keys().next().value!);
      entries.set(key, value);
      bytes += size;
    },
    remove,
    inspect: () => ({ entries: entries.size, bytes, maxBytes }),
  };
}
