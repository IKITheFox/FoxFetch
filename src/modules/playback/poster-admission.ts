// One controller and media generation. Charge requests before assigning src,
// including requests whose elements are replaced before load/error fires.
const MAX_URLS = 32;
const MAX_BYTES = 64 * 1024;
const MAX_ATTEMPTS = 8;
const WINDOW_MS = 10_000;
const FAILURE_MS = 30_000;

export class PosterAdmission {
  readonly #expires = new Map<string, number>();
  readonly #attempts = new Map<object, number>();
  #bytes = 0;
  #pausedUntil = 0;
  #lastTime = 0;

  constructor(private readonly failed: Set<string>) {}

  clear(): void {
    this.failed.clear();
    this.#expires.clear();
    this.#attempts.clear();
    this.#bytes = this.#pausedUntil = this.#lastTime = 0;
  }

  // A suppressed preview may be eligible on the next ordinary refresh.
  // Never skip that refresh on the strength of an otherwise identical snapshot.
  static idle(value: unknown): boolean {
    return value instanceof PosterAdmission && value.#attempts.size === 0 &&
      value.#expires.size === 0 && value.#pausedUntil === 0;
  }

  private evict(url: string): void {
    this.#expires.delete(url);
    this.failed.delete(url);
    this.#bytes -= 2 * url.length;
  }

  private now(): number | undefined {
    const now = performance.now();
    if (!Number.isFinite(now) || now < this.#lastTime) return;
    this.#lastTime = now;
    for (const [url, end] of this.#expires) {
      if (now < end) break;
      this.evict(url);
    }
    for (const [ticket, end] of this.#attempts) {
      if (now < end) break;
      this.#attempts.delete(ticket);
    }
    if (now >= this.#pausedUntil) this.#pausedUntil = 0;
    return now;
  }

  has(url: string): boolean {
    return this.now() === undefined || this.failed.has(url);
  }

  begin(url: string): object | undefined {
    const now = this.now();
    if (now === undefined || now < this.#pausedUntil || this.failed.has(url) ||
        this.#attempts.size >= MAX_ATTEMPTS) return;
    const ticket = {};
    this.#attempts.set(ticket, now + WINDOW_MS);
    return ticket;
  }

  loaded(ticket: object): void {
    this.#attempts.delete(ticket);
  }

  failedLoad(url: string): void {
    const now = this.now();
    if (now === undefined) return;
    const bytes = 2 * url.length;
    if (bytes > MAX_BYTES) {
      this.#pausedUntil = now + WINDOW_MS;
      return;
    }
    if (this.failed.has(url)) return;
    for (const previous of this.#expires.keys()) {
      if (this.#expires.size < MAX_URLS && this.#bytes + bytes <= MAX_BYTES) break;
      this.evict(previous);
    }
    this.#bytes += bytes;
    this.failed.add(url);
    this.#expires.set(url, now + FAILURE_MS);
  }
}
