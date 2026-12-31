/** Bounded scratch buffers, cleared before caching; never a source-body cache. */
export function createDigestBufferPool(maxBytes = 8 * 1024 * 1024, maxBuffers = 4) {
  if ([maxBytes, maxBuffers].some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new Error('Invalid digest buffer budget');
  const available: Uint8Array<ArrayBuffer>[] = [];
  const leased = new WeakSet<Uint8Array<ArrayBuffer>>();
  let cachedBytes = 0;
  return {
    take(minimum: number, maximum: number): Uint8Array<ArrayBuffer> {
      if (
        !Number.isSafeInteger(minimum) ||
        minimum < 1 ||
        !Number.isSafeInteger(maximum) ||
        maximum < minimum
      )
        throw new Error('Invalid digest buffer size');
      // Never borrow above the caller's reservation, even when a large buffer is free.
      const index = available.findIndex(
        (buffer) => buffer.length >= minimum && buffer.length <= maximum,
      );
      const buffer = index < 0 ? new Uint8Array(minimum) : available.splice(index, 1)[0]!;
      if (index >= 0) cachedBytes -= buffer.byteLength;
      leased.add(buffer);
      return buffer;
    },
    release(buffer: Uint8Array<ArrayBuffer>) {
      // Reject double/foreign returns so two future jobs can never share a scratch buffer.
      if (!leased.delete(buffer) || buffer.byteLength > maxBytes) return;
      buffer.fill(0);
      while (
        available.length &&
        (cachedBytes + buffer.byteLength > maxBytes || available.length >= maxBuffers)
      )
        cachedBytes -= available.shift()!.byteLength;
      available.push(buffer);
      available.sort((a, b) => a.byteLength - b.byteLength);
      cachedBytes += buffer.byteLength;
    },
    inspect: () => ({ cachedBytes, buffers: available.length }),
  };
}
