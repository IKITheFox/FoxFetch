import type { DetectionSource, MediaAsset, MediaKind } from '../../shared/types';

export interface MediaCandidate {
  url: string;
  source: DetectionSource;
  kind?: MediaKind;
  mime?: string;
  width?: number;
  height?: number;
  duration?: number;
  size?: number;
  poster?: string;
}

export type DiscoveryCategory = 'image' | 'media' | 'source' | 'background' | 'link' | 'meta';
interface Entry {
  candidates: MediaCandidate[];
  assets: (MediaAsset | undefined)[];
  weight: number;
  seen: number;
}

const MAX_ENTRIES = 2048;
const MAX_WEIGHT = 1024 * 1024;
const MAX_ENTRY_WEIGHT = 64 * 1024;
const MAX_GROUP = 32;

function sameCandidates(left: readonly MediaCandidate[], right: readonly MediaCandidate[]) {
  return (
    left.length === right.length &&
    left.every((a, i) => {
      const b = right[i]!;
      return (
        a.url === b.url &&
        a.source === b.source &&
        a.kind === b.kind &&
        a.mime === b.mime &&
        a.width === b.width &&
        a.height === b.height &&
        a.duration === b.duration &&
        a.size === b.size &&
        a.poster === b.poster
      );
    })
  );
}

/** A conservative retained-string estimate, NOT a browser heap measurement. */
function weightOf(values: readonly object[]): number {
  let weight = 128;
  for (const value of values) {
    weight += 128;
    for (const item of Object.values(value)) {
      if (typeof item !== 'string') continue;
      // Body data must stay with its existing document-owned inline-image path.
      if (/^\s*data:/i.test(item)) return Infinity;
      weight += item.length * 2;
      if (weight > MAX_ENTRY_WEIGHT) return Infinity;
    }
  }
  return weight;
}

function* normalizeUncached(
  candidates: readonly MediaCandidate[],
  normalize: (candidate: MediaCandidate) => MediaAsset | undefined,
  now: () => number,
  stampEveryCandidate: boolean,
): Generator<MediaAsset | undefined> {
  for (const candidate of candidates) {
    const timestamp = stampEveryCandidate ? now() : undefined;
    const asset = normalize(candidate);
    yield asset ? { ...asset, discoveredAt: timestamp ?? now() } : undefined;
  }
}

/**
 * Document-owned candidate index. DOM membership/order and computed style remain
 * live; mutation owners only invalidate their own static discovery entries.
 * Capacity exhaustion causes recomputation, never omission/truncation of URLs.
 */
export class DomDiscoveryIndex {
  private readonly entries = new Map<Element, Map<DiscoveryCategory, Entry>>();
  private count = 0;
  private weight = 0;
  private epoch = 0;
  private context = '';

  /** Complete local retained-input observation; no normalization or cache
   * mutation. Live DOM candidates are independently read by the Detector. */
  appendReadonlyObservation(builder: {
    value(label: string, value: unknown): void;
    node(label: string, object: object): void;
    fail(): void;
  }): void {
    try {
      if (
        Object.getPrototypeOf(this.entries) !== Map.prototype ||
        Reflect.ownKeys(this.entries).length !== 0 ||
        this.entries.size > MAX_ENTRIES ||
        !Number.isSafeInteger(this.count) ||
        this.count < 0 ||
        this.count > MAX_ENTRIES ||
        !Number.isFinite(this.weight) ||
        this.weight < 0 ||
        this.weight > MAX_WEIGHT ||
        !Number.isSafeInteger(this.epoch) ||
        this.epoch < 0 ||
        typeof this.context !== 'string'
      ) {
        builder.fail();
        return;
      }
      builder.node('discovery-index-owner', this);
      builder.value('discovery-index-state', {
        count: this.count,
        weight: this.weight,
        epoch: this.epoch,
        context: this.context,
        owners: this.entries.size,
      });
      let groupsRead = 0,
        ownersRead = 0;
      for (const [element, groups] of this.entries) {
        if (
          ++ownersRead > MAX_ENTRIES ||
          Object.getPrototypeOf(groups) !== Map.prototype ||
          Reflect.ownKeys(groups).length !== 0 ||
          groups.size > 6
        ) {
          builder.fail();
          return;
        }
        builder.node('discovery-index-element', element);
        builder.value('discovery-index-categories', groups.size);
        for (const [category, entry] of groups) {
          if (
            ++groupsRead > MAX_ENTRIES ||
            !['image', 'media', 'source', 'background', 'link', 'meta'].includes(category) ||
            Reflect.ownKeys(entry).length !== 4 ||
            !['candidates', 'assets', 'weight', 'seen'].every((key) => Object.hasOwn(entry, key))
          ) {
            builder.fail();
            return;
          }
          const descriptors = Object.getOwnPropertyDescriptors(entry);
          const entryWeight = descriptors.weight!.value,
            seen = descriptors.seen!.value;
          if (
            Object.values(descriptors).some((descriptor) => !Object.hasOwn(descriptor, 'value')) ||
            !Array.isArray(descriptors.candidates!.value) ||
            !Array.isArray(descriptors.assets!.value) ||
            descriptors.candidates!.value.length > MAX_GROUP ||
            descriptors.assets!.value.length !== descriptors.candidates!.value.length ||
            typeof entryWeight !== 'number' ||
            !Number.isFinite(entryWeight) ||
            entryWeight < 0 ||
            entryWeight > MAX_ENTRY_WEIGHT ||
            typeof seen !== 'number' ||
            !Number.isSafeInteger(seen) ||
            seen < 0
          ) {
            builder.fail();
            return;
          }
          builder.value('discovery-index-category', category);
          builder.value('discovery-index-entry', entry);
        }
      }
      if (groupsRead !== this.count) builder.fail();
    } catch {
      builder.fail();
    }
  }

  clear(): void {
    this.entries.clear();
    this.count = 0;
    this.weight = 0;
    this.context = '';
    // Even an empty-context clear retires readers whose category did not yet
    // exist. Reuse the scan epoch; a context string alone cannot fence them.
    this.epoch++;
  }

  begin(context: string, authoritative: boolean): void {
    if (authoritative || context !== this.context) this.clear();
    this.context = context;
    this.epoch++;
  }

  matchesContext(context: string): boolean {
    return context === this.context;
  }

  invalidate(element: Element): void {
    const groups = this.entries.get(element);
    if (!groups) return;
    for (const entry of groups.values()) {
      this.count--;
      this.weight -= entry.weight;
    }
    this.entries.delete(element);
  }

  /** Live categories are re-read and compared on every indexed scan. Preserve
   * their normalization only; this never authorizes skipping a style/DOM read.
   * Static source/link/meta entries still require attribute invalidation. */
  invalidateForAttribute(element: Element): void {
    const groups = this.entries.get(element);
    if (!groups) return;
    for (const [category, entry] of groups) {
      if (category === 'image' || category === 'media' || category === 'background') continue;
      groups.delete(category);
      this.count--;
      this.weight -= entry.weight;
    }
    if (!groups.size) this.entries.delete(element);
  }

  invalidateSubtree(root: Node): void {
    for (const element of this.entries.keys()) {
      if (root === element || root.contains(element)) this.invalidate(element);
    }
  }

  finish(): void {
    for (const [element, groups] of this.entries) {
      for (const [category, entry] of groups) {
        if (entry.seen === this.epoch) continue;
        this.weight -= entry.weight;
        this.count--;
        groups.delete(category);
      }
      if (!groups.size) this.entries.delete(element);
    }
  }

  *read(
    element: Element,
    category: DiscoveryCategory,
    read: () => MediaCandidate[],
    normalize: (candidate: MediaCandidate) => MediaAsset | undefined,
    now: () => number,
    dynamic: boolean,
    stampEveryCandidate = false,
  ): Generator<MediaAsset | undefined> {
    const epoch = this.epoch;
    const context = this.context;
    let groups = this.entries.get(element);
    let entry = groups?.get(category);
    let candidates: MediaCandidate[] | undefined;
    let timestamps: number[] | undefined;
    if (!entry || dynamic) {
      candidates = read();
      if (
        this.epoch !== epoch ||
        this.context !== context ||
        this.entries.get(element) !== groups ||
        groups?.get(category) !== entry
      ) {
        // A live read can synchronously stop/reenter its owner. Its values are
        // still discovered, but it must not reuse or mutate retired cache state.
        yield* normalizeUncached(candidates, normalize, now, stampEveryCandidate);
        return;
      }
    }
    if (entry && candidates && !sameCandidates(entry.candidates, candidates)) {
      const currentGroups = this.entries.get(element);
      if (
        !currentGroups ||
        this.epoch !== epoch ||
        this.context !== context ||
        currentGroups !== groups ||
        currentGroups.get(category) !== entry
      ) {
        yield* normalizeUncached(candidates, normalize, now, stampEveryCandidate);
        return;
      }
      currentGroups.delete(category);
      this.count--;
      this.weight -= entry.weight;
      if (!currentGroups.size) this.entries.delete(element);
      groups = this.entries.get(element);
      entry = undefined;
    }
    if (!entry) {
      candidates ??= read();
      // A group rejected by count/context cannot enter the cache regardless of
      // its payload weight. Keep discovery lazy instead of inspecting every
      // candidate just to discard that estimate immediately afterwards.
      const rawWeight =
        candidates.length > 0 &&
        candidates.length <= MAX_GROUP &&
        this.context.length <= MAX_ENTRY_WEIGHT / 2
          ? weightOf(candidates)
          : Infinity;
      if (
        !candidates.length ||
        candidates.length > MAX_GROUP ||
        !Number.isFinite(rawWeight) ||
        this.context.length > MAX_ENTRY_WEIGHT / 2
      ) {
        yield* normalizeUncached(candidates, normalize, now, stampEveryCandidate);
        return;
      }
      if (stampEveryCandidate) timestamps = [];
      const assets = stampEveryCandidate
        ? candidates.map((candidate) => {
            timestamps!.push(now());
            return normalize(candidate);
          })
        : candidates.map(normalize);
      // Normalization is a public callback too. Do not overwrite or charge a
      // category installed by reentrant work while this local group was built.
      const currentOwner =
        this.epoch === epoch &&
        this.context === context &&
        this.entries.get(element) === groups &&
        groups?.get(category) === undefined;
      const weight = currentOwner
        ? rawWeight + weightOf(assets.filter((asset) => asset != null))
        : Infinity;
      entry = { candidates, assets, weight, seen: this.epoch };
      if (Number.isFinite(weight) && weight <= MAX_ENTRY_WEIGHT) {
        // FIFO by owner, deliberately not refreshed on every read. At most 2048
        // groups / 1 MiB estimated payload, independently of page DOM size.
        while (this.count >= MAX_ENTRIES || this.weight + weight > MAX_WEIGHT) {
          const oldest = this.entries.keys().next().value;
          if (!oldest) break;
          this.invalidate(oldest);
        }
        let groups = this.entries.get(element);
        if (!groups) {
          groups = new Map();
          this.entries.set(element, groups);
        }
        groups.set(category, entry);
        this.count++;
        this.weight += weight;
      }
    }
    entry.seen = this.epoch;
    for (let position = 0; position < entry.assets.length; position++) {
      const asset = entry.assets[position];
      // Neither the registry nor onChange consumers may mutate retained state.
      const timestamp = timestamps?.[position] ?? (stampEveryCandidate ? now() : undefined);
      yield asset
        ? { ...asset, detectedBy: [...asset.detectedBy], discoveredAt: timestamp ?? now() }
        : undefined;
    }
  }
}
