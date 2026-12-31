import type { FileSystemFileHandleLike } from './types';

const owners = new WeakMap<Blob, BlobReadScope>();

/**
 * Owns physical Blob reads, including demuxer stream prefetch. This is a
 * lifetime boundary, NOT a byte budget. Native Blob backing is retained (not
 * read/copied into JS); slices and explicit derived views inherit ownership.
 * Do not structured-clone these wrappers: clone loses the JS lifetime owner.
 */
export class BlobReadScope {
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly streams = new Set<() => Promise<void>>();
  private closing: Promise<void> | undefined;

  constructor(private readonly assertReadable?: () => void) {}

  private check() {
    if (this.closed) throw new DOMException('Media read scope is closed.', 'AbortError');
    this.assertReadable?.();
    if (this.closed) throw new DOMException('Media read scope is closed.', 'AbortError');
  }

  private observe<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation);
    void operation.then(
      () => this.pending.delete(operation),
      () => this.pending.delete(operation),
    );
    return operation;
  }

  async read(blob: Blob): Promise<ArrayBuffer> {
    this.check();
    const bytes = await this.observe(blob.arrayBuffer());
    this.check();
    return bytes;
  }

  stream(blob: Blob): ReadableStream<Uint8Array<ArrayBuffer>> {
    this.check();
    const reader = blob.stream().getReader();
    let cancellation: Promise<void> | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.streams.delete(cancel);
      reader.releaseLock();
    };
    const cancel = () => {
      if (released) return Promise.resolve();
      if (!cancellation) {
        // Observe cancellation AND any already-issued read independently.
        // Some readers acknowledge cancel before a pending read settles.
        cancellation = this.observe(Promise.resolve().then(() => reader.cancel())).finally(release);
        void cancellation.catch(() => undefined);
      }
      return cancellation;
    };
    this.streams.add(cancel);
    // A custom stream factory can synchronously start close() before this
    // reader is registered. Its cancellation must join the pending drain.
    if (this.closed) void cancel().catch(() => undefined);
    return new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        pull: async (controller) => {
          try {
            this.check();
            const result = await this.observe(reader.read());
            this.check();
            if (result.done) {
              controller.close();
              release();
            } else {
              controller.enqueue(result.value);
            }
          } catch (error) {
            controller.error(error);
            void cancel().catch(() => undefined);
          }
        },
        cancel,
      },
      // Keep Mediabunny's existing prefetch policy; add no wrapper prefetch.
      { highWaterMark: 0 },
    );
  }

  own(blob: Blob): Blob {
    this.check();
    if (owners.get(blob) === this) return blob;
    const owned = new ScopedBlob(blob, this);
    owners.set(owned, this);
    return owned;
  }

  handle(handle: FileSystemFileHandleLike): FileSystemFileHandleLike {
    const name = handle.name;
    return {
      ...(name === undefined ? {} : { name }),
      createWritable: () => handle.createWritable(),
      getFile: async () => {
        this.check();
        const file = await this.observe(handle.getFile());
        this.check();
        const owned = new ScopedFile(file, this);
        owners.set(owned, this);
        return owned;
      },
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = (async () => {
      await Promise.allSettled([...this.streams].map((cancel) => cancel()));
      // Cancellation callbacks can themselves register native operations.
      while (this.pending.size) await Promise.allSettled([...this.pending]);
    })();
    return this.closing;
  }
}

class ScopedBlob extends Blob {
  constructor(
    private readonly original: Blob,
    private readonly owner: BlobReadScope,
  ) {
    super([original], { type: original.type });
  }
  override slice(start?: number, end?: number, type?: string): Blob {
    return this.owner.own(this.original.slice(start, end, type));
  }
  override arrayBuffer(): Promise<ArrayBuffer> {
    return this.owner.read(this.original);
  }
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return this.owner.stream(this.original);
  }
  override async text(): Promise<string> {
    return new TextDecoder().decode(await this.arrayBuffer());
  }
  override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.arrayBuffer());
  }
}

class ScopedFile extends File {
  constructor(
    private readonly original: File,
    private readonly owner: BlobReadScope,
  ) {
    super([original], original.name, { type: original.type, lastModified: original.lastModified });
  }
  override slice(start?: number, end?: number, type?: string): Blob {
    return this.owner.own(this.original.slice(start, end, type));
  }
  override arrayBuffer(): Promise<ArrayBuffer> {
    return this.owner.read(this.original);
  }
  override stream(): ReadableStream<Uint8Array<ArrayBuffer>> {
    return this.owner.stream(this.original);
  }
  override async text(): Promise<string> {
    return new TextDecoder().decode(await this.arrayBuffer());
  }
  override async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await this.arrayBuffer());
  }
}

/** Native new Blob(parts) preserves bytes but not subclass methods. */
export function inheritBlobReadScope(blob: Blob, source: Blob): Blob {
  return owners.get(source)?.own(blob) ?? blob;
}

export async function withBlobReadScope<T>(
  work: (scope: BlobReadScope) => Promise<T>,
  assertReadable?: () => void,
): Promise<T> {
  const scope = new BlobReadScope(assertReadable);
  try {
    return await work(scope);
  } finally {
    // Keep original success/error and existing commit/cancellation semantics.
    // Never release caller-owned files or task slots before this settles.
    await scope.close();
  }
}
