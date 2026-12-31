/** Private segment files are owned by the parent staging directory and never published. */
export function createSabrSegmentStores(directory: FileSystemDirectoryHandle, signal: AbortSignal) {
  const active = new Set<{ dispose(): Promise<void> }>();
  let closed = false;
  let disposing: Promise<void> | undefined;
  return {
    async create() {
      signal.throwIfAborted();
      if (closed) throw new Error('SEGMENT_CLOSED');
      const name = `segment-${crypto.randomUUID()}`;
      let handle: FileSystemFileHandle | undefined;
      let writable: FileSystemWritableFileStream | undefined;
      let sealed = false;
      let closing = false;
      let removed = false;
      let disposal: Promise<void> | undefined;
      let tail = Promise.resolve();
      const ready = (async () => {
        handle = await directory.getFileHandle(name, { create: true });
        writable = await handle.createWritable();
      })();
      const check = () => {
        signal.throwIfAborted();
        if (closed || closing || removed) throw new Error('SEGMENT_CLOSED');
      };
      const enqueue = (operation: () => Promise<void>) => {
        const result = tail.then(operation);
        // Keep cleanup joinable even after an admitted operation fails.
        tail = result.catch(() => undefined);
        return result;
      };
      const remove = async () => {
        if (removed) return;
        if (writable) {
          await writable.abort();
          writable = undefined;
        }
        if (handle) await directory.removeEntry(name);
        removed = true;
        active.delete(store);
      };
      const store = {
        async write(chunk: Uint8Array) {
          check();
          if (sealed) throw new Error('SEGMENT_CLOSED');
          // Copy just the current view, not the whole retained network backing buffer.
          const snapshot = new Uint8Array(chunk);
          return enqueue(async () => {
            check();
            if (!writable) throw new Error('SEGMENT_MISSING');
            try {
              await writable.write(snapshot);
            } catch (error) {
              // No source URLs or browser error messages enter user diagnostics.
              if (error instanceof DOMException && error.name === 'QuotaExceededError') {
                // eslint-disable-next-line preserve-caught-error
                throw new Error('SABR_STORAGE_FULL');
              }
              throw error;
            }
            check();
          });
        },
        async drain(emit: (chunk: Uint8Array) => Promise<void>) {
          check();
          if (sealed) throw new Error('SEGMENT_CLOSED');
          sealed = true;
          return enqueue(async () => {
            check();
            await writable!.close();
            writable = undefined;
            check();
            const file = await handle!.getFile();
            for (let offset = 0; offset < file.size; offset += 256 * 1024) {
              check();
              const bytes = new Uint8Array(
                await file.slice(offset, offset + 256 * 1024).arrayBuffer(),
              );
              check();
              await emit(bytes);
            }
            check();
            await remove();
          });
        },
        dispose(): Promise<void> {
          closing = true;
          if (disposal) return disposal;
          disposal = (async () => {
            // Creation, native I/O and the consumer's emit must finish before removal.
            await ready.catch(() => undefined);
            await tail;
            await remove();
          })().catch((error: unknown) => {
            disposal = undefined; // Explicit owner retry; never an automatic retry loop.
            throw error;
          });
          return disposal;
        },
      };
      // Own the file before either asynchronous creation step can complete.
      active.add(store);
      try {
        await ready;
        check();
        return store;
      } catch (error) {
        try {
          await store.dispose();
        } catch {
          // Keep failed cleanup in active for the owner's final disposal/retry.
        }
        throw error;
      }
    },
    dispose(): Promise<void> {
      closed = true;
      if (disposing) return disposing;
      disposing = (async () => {
        const results = await Promise.allSettled([...active].map((store) => store.dispose()));
        const failure = results.find((result) => result.status === 'rejected');
        if (failure?.status === 'rejected') throw failure.reason;
      })().catch((error: unknown) => {
        disposing = undefined;
        throw error;
      });
      return disposing;
    },
  };
}
