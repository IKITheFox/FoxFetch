import type { MediaAsset } from '../../shared/types';
import { budgetedSessionStorage, estimateSessionBytes } from '../storage/session-budget';
import {
  REQUEST_RULE_V2_LIMIT,
  REQUEST_RULE_V2_START,
  isRequestRuleLease,
  sameRequestRuleReference,
  assertRequestRuleOwner,
  type RequestRuleLease,
  type RequestRuleReference,
} from '../../shared/request-rule-lease';

const DOWNLOAD_RULE_ID_START = 1_900_000_000;
const MERGE_RULE_ID_START = DOWNLOAD_RULE_ID_START + 10_000;
const RULE_ID_LIMIT = MERGE_RULE_ID_START + 10_000;
const MAX_REGEX_LENGTH = 2_000;

const REGISTRY_KEY = 'foxfetch:request-rule-leases:v2';
interface RuleReservation {
  lease: RequestRuleLease;
  fingerprint: string;
}
interface RuleRegistry {
  version: 2;
  entries: RuleReservation[];
  // Absent on legacy v2 records, null if observation history cannot advance.
  observationRevision?: number | null;
}

const MAX_PENDING_RULE_MUTATIONS = 128;
const MAX_PENDING_RULE_WORK = 96;
let pendingRuleMutations = 0;
let pendingRuleWork = 0;

const requestContextHistory = (() => {
  try {
    return { owner: {}, epoch: 0 };
  } catch {
    return undefined;
  }
})();
let requestContextHistoryUncertain = false;

function changeRequestContextHistoryEpoch(): void {
  if (requestContextHistoryUncertain) return;
  try {
    if (!requestContextHistory || requestContextHistory.epoch >= 9007199254740991) {
      requestContextHistoryUncertain = true;
      return;
    }
    requestContextHistory.epoch++;
  } catch {
    // Optional observation must not change an ordinary operation or its error.
    requestContextHistoryUncertain = true;
  }
}

/** Actual admission counters only: not native rule/download retirement or a
 * complete Worker proof. Public abandonment cannot retire the awaited work. */
export function readMediaRequestContextHistoryObservation() {
  try {
    const state = requestContextHistory;
    const epoch = state?.epoch ?? -1;
    const pending = pendingRuleMutations;
    const pendingWork = pendingRuleWork;
    if (
      state &&
      Number.isSafeInteger(epoch) &&
      epoch >= 0 &&
      Number.isSafeInteger(pending) &&
      pending >= 0 &&
      pending <= MAX_PENDING_RULE_MUTATIONS &&
      Number.isSafeInteger(pendingWork) &&
      pendingWork >= 0 &&
      pendingWork <= MAX_PENDING_RULE_WORK &&
      pendingWork <= pending &&
      state.epoch === epoch &&
      pendingRuleMutations === pending &&
      pendingRuleWork === pendingWork &&
      !requestContextHistoryUncertain
    )
      return {
        complete: false as const,
        scope: 'media-request-context-admission-local-v1' as const,
        owner: state.owner,
        local: {
          known: true,
          settled: pending === 0 && pendingWork === 0,
          epoch,
          pending,
          pendingWork,
        },
      };
    requestContextHistoryUncertain = true;
  } catch {
    requestContextHistoryUncertain = true;
  }
  return {
    complete: false as const,
    scope: 'media-request-context-admission-local-v1' as const,
    owner: undefined,
    local: {
      known: false,
      settled: false,
      epoch: requestContextHistory?.epoch ?? 0,
      pending: pendingRuleMutations,
      pendingWork: pendingRuleWork,
    },
  };
}

async function serializeRuleMutation<T>(operation: () => Promise<T>): Promise<T> {
  // The worker, extension pages and reloaded modules share one origin-wide lock.
  // A local promise tail cannot protect against cross-context ID reuse.
  if (!globalThis.navigator?.locks || !chrome.storage?.session)
    throw new Error('媒体请求规则协调不可用，请重试。');
  return navigator.locks.request(REGISTRY_KEY, operation);
}

async function admitRuleOperation<T>(operation: () => Promise<T>, cleanup = false): Promise<T> {
  // Admit before snapshots and permission waits, retaining the slot until done.
  // The Web Lock still provides origin-wide ordering, not global queue admission.
  if (
    pendingRuleMutations >= MAX_PENDING_RULE_MUTATIONS ||
    (!cleanup && pendingRuleWork >= MAX_PENDING_RULE_WORK)
  )
    throw new Error('媒体请求规则操作繁忙，请稍后重试。');
  pendingRuleMutations++;
  if (!cleanup) pendingRuleWork++;
  changeRequestContextHistoryEpoch();
  try {
    return await operation();
  } finally {
    pendingRuleMutations--;
    if (!cleanup) pendingRuleWork--;
    changeRequestContextHistoryEpoch();
  }
}

async function readRegistry(): Promise<RuleRegistry> {
  return parseRegistry((await chrome.storage.session.get(REGISTRY_KEY))[REGISTRY_KEY]);
}

function parseRegistry(raw: unknown): RuleRegistry {
  const value = raw as RuleRegistry | undefined;
  if (value === undefined) return { version: 2, entries: [] };
  if (
    !value ||
    value.version !== 2 ||
    !Array.isArray(value.entries) ||
    value.entries.length > 20_000 ||
    value.entries.some(
      (entry) =>
        !entry ||
        !isRequestRuleLease(entry.lease) ||
        typeof entry.fingerprint !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(entry.fingerprint),
    ) ||
    new Set(value.entries.map((entry) => entry.lease.id)).size !== value.entries.length
  )
    throw new Error('媒体请求规则记录无法验证，请停止任务后重新加载扩展。');
  return value;
}

async function writeRegistry(value: RuleRegistry): Promise<void> {
  // Lock order: registry ownership -> global admission -> session mutation. Reclamation never calls
  // rule APIs, and this critical key is never reclaimed or reduced. Keep the
  // durable reservation before DNR installation, including on bounded retry.
  // This private registry source remains exclusively held under the registry
  // lock until settlement. Produce its persistence wrapper/copy only after
  // admission; the earlier registry read/validation is not a physical heap cap.
  // Update the witness in the same write as the reservation. The last cleanup
  // leaves an empty registry with its revision, so add/remove in another realm
  // between two fresh reads cannot look like continued inactivity.
  const revision = value.observationRevision === undefined ? 0 : value.observationRevision;
  value.observationRevision =
    observationRevisionValid(revision) && revision < Number.MAX_SAFE_INTEGER ? revision + 1 : null;
  await budgetedSessionStorage.setPrepared(
    { writeClass: 'critical', maxBytes: estimateSessionBytes({ [REGISTRY_KEY]: value }) },
    () => ({ [REGISTRY_KEY]: value }),
  );
}

function canonical(value: unknown): string {
  // Chrome may reorder dictionary keys and set-like rule arrays on readback.
  // Generated rules have at most one modification per header.
  if (Array.isArray(value)) return `[${value.map(canonical).sort().join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

async function observationDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonical(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (value) =>
    value.toString(16).padStart(2, '0'),
  ).join('');
}

function fingerprint(rule: chrome.declarativeNetRequest.Rule): Promise<string> {
  return observationDigest(rule);
}

function observationRevisionValid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

const MAX_OBSERVED_RULES = 64;
type RuleObservationPlatform = {
  locks: LockManager;
  session: typeof chrome.storage.session;
  native: typeof chrome.declarativeNetRequest;
};
type RuleRegistryEvents = typeof chrome.storage.onChanged;
type RuleRegistryListener = Parameters<RuleRegistryEvents['addListener']>[0];
type RuleRegistryEventBinding = {
  session: RuleObservationPlatform['session'];
  readSession: RuleObservationPlatform['session']['get'];
  events: RuleRegistryEvents;
  addListener: RuleRegistryEvents['addListener'];
  hasListener: RuleRegistryEvents['hasListener'];
  removeListener: RuleRegistryEvents['removeListener'];
  listener: RuleRegistryListener;
  epoch: object;
  active: boolean;
};
type RuleRegistryFence = {
  binding: RuleRegistryEventBinding;
  epoch: object;
  readNative: RuleObservationPlatform['native']['getSessionRules'];
  requestLock: LockManager['request'];
  queryLocks: LockManager['query'];
};
export type MediaRequestRuleObservation = Readonly<{ state: 'idle' | 'active' }>;
type ObservedRuleState = {
  platform: RuleObservationPlatform;
  epoch: number;
  revision: number | 'absent' | 'legacy-v2';
  digest: string;
  count: number;
  registryFence?: RuleRegistryFence;
};
const observedRuleStates = new WeakMap<MediaRequestRuleObservation, ObservedRuleState>();
let observingRuleState = false;
let ruleRegistryEvents: RuleRegistryEventBinding | undefined;

function ruleRegistryEventsCurrent(binding: RuleRegistryEventBinding): boolean {
  if (!binding.active) return false;
  try {
    if (
      chrome.storage?.session === binding.session &&
      binding.session.get === binding.readSession &&
      chrome.storage.onChanged === binding.events &&
      binding.events.addListener === binding.addListener &&
      binding.events.hasListener === binding.hasListener &&
      binding.events.removeListener === binding.removeListener &&
      binding.hasListener.call(binding.events, binding.listener)
    )
      return true;
  } catch {
    // A replaced or unavailable event source cannot renew old observations.
  }
  binding.active = false;
  return false;
}

function retireRuleRegistryEvents(binding: RuleRegistryEventBinding): void {
  binding.active = false;
  try {
    if (binding.events.removeListener === binding.removeListener)
      binding.removeListener.call(binding.events, binding.listener);
  } catch {
    // An old callback cannot publish new evidence after its binding retires.
  }
}

function bindRuleRegistryEvents(
  session: RuleObservationPlatform['session'],
): RuleRegistryEventBinding | undefined {
  const events = chrome.storage?.onChanged;
  if (ruleRegistryEvents?.events === events)
    return ruleRegistryEvents && ruleRegistryEventsCurrent(ruleRegistryEvents)
      ? ruleRegistryEvents
      : undefined;
  if (!events) return;
  if (ruleRegistryEvents) retireRuleRegistryEvents(ruleRegistryEvents);
  const binding: RuleRegistryEventBinding = {
    session,
    readSession: session.get,
    events,
    addListener: events.addListener,
    hasListener: events.hasListener,
    removeListener: events.removeListener,
    epoch: {},
    active: true,
    listener: (changes, area) => {
      if (binding.active && area === 'session' && Object.hasOwn(changes, REGISTRY_KEY))
        binding.epoch = {};
    },
  };
  ruleRegistryEvents = binding;
  try {
    binding.addListener.call(events, binding.listener);
    if (ruleRegistryEventsCurrent(binding)) return binding;
  } catch {
    // The strict observation remains unavailable until a new platform owner binds.
  }
  retireRuleRegistryEvents(binding);
}

function ruleRegistryFenceCurrent(
  fence: RuleRegistryFence,
  platform: RuleObservationPlatform,
): boolean {
  return (
    ruleRegistryEvents === fence.binding &&
    ruleRegistryEventsCurrent(fence.binding) &&
    fence.binding.epoch === fence.epoch &&
    platform.native.getSessionRules === fence.readNative &&
    platform.locks.request === fence.requestLock &&
    platform.locks.query === fence.queryLocks
  );
}

function localRuleStateCurrent(platform: RuleObservationPlatform, epoch: number): boolean {
  return (
    platform.locks === globalThis.navigator?.locks &&
    platform.session === chrome.storage?.session &&
    platform.native === chrome.declarativeNetRequest &&
    !requestContextHistoryUncertain &&
    requestContextHistory?.epoch === epoch &&
    pendingRuleMutations === 0 &&
    pendingRuleWork === 0
  );
}

/** Read both native rules and their persisted owners under the source's own
 * origin lock. Keep the entire Promise inside the caller's deadline fence:
 * abandoning its view must not release the lock on an unsettled native read. */
export async function readMediaRequestRuleObservation(
  live: () => boolean,
  options?: Readonly<{ requireRegistryEvents: true }>,
): Promise<MediaRequestRuleObservation | undefined> {
  if (observingRuleState) return;
  observingRuleState = true;
  try {
    const platform = {
      locks: navigator.locks,
      session: chrome.storage.session,
      native: chrome.declarativeNetRequest,
    };
    const epoch = requestContextHistory?.epoch;
    if (epoch === undefined || !platform.locks || !platform.session || !platform.native) return;
    const localCurrent = () => live() && localRuleStateCurrent(platform, epoch);
    let registryFence: RuleRegistryFence | undefined;
    if (options?.requireRegistryEvents) {
      if (!localCurrent()) return;
      const binding = bindRuleRegistryEvents(platform.session);
      if (!binding) return;
      registryFence = {
        binding,
        epoch: binding.epoch,
        readNative: platform.native.getSessionRules,
        requestLock: platform.locks.request,
        queryLocks: platform.locks.query,
      };
    }
    const current = () =>
      localCurrent() && (!registryFence || ruleRegistryFenceCurrent(registryFence, platform));
    if (!current()) return;
    const read = await platform.locks.request(
      REGISTRY_KEY,
      { mode: 'shared', ifAvailable: true },
      async (lock) => {
        if (!lock || lock.name !== REGISTRY_KEY || lock.mode !== 'shared' || !current()) return;
        const raw = (await platform.session.get(REGISTRY_KEY))[REGISTRY_KEY];
        if (!current()) return;
        const registry = parseRegistry(raw);
        const revision = registry.observationRevision;
        if (
          (revision !== undefined && !observationRevisionValid(revision)) ||
          registry.entries.length > MAX_OBSERVED_RULES
        )
          return;
        const rules = await platform.native.getSessionRules();
        if (!current() || !Array.isArray(rules) || rules.length !== registry.entries.length) return;

        const byId = new Map(registry.entries.map((entry) => [entry.lease.id, entry]));
        for (const rule of rules) {
          const entry = byId.get(rule.id);
          if (!entry || !current() || (await fingerprint(rule)) !== entry.fingerprint) return;
          byId.delete(rule.id);
        }
        if (!current()) return;
        const digest = await observationDigest(
          registry.entries.map(({ lease, fingerprint }) => ({
            lease: {
              id: lease.id,
              scope: lease.scope,
              ownerId: lease.ownerId,
              generation: lease.generation,
            },
            fingerprint,
          })),
        );
        if (!current()) return;
        const { pending } = await platform.locks.query();
        if (
          !current() ||
          !Array.isArray(pending) ||
          pending.some(({ name }) => name === REGISTRY_KEY)
        )
          return;
        return {
          platform,
          epoch,
          revision: revision ?? (raw === undefined ? 'absent' : 'legacy-v2'),
          digest,
          count: rules.length,
          ...(registryFence ? { registryFence } : {}),
        } satisfies ObservedRuleState;
      },
    );
    if (!read || !current()) return;
    const handle: MediaRequestRuleObservation = Object.freeze({
      state: read.count ? 'active' : 'idle',
    });
    observedRuleStates.set(handle, read);
    return handle;
  } catch {
    return undefined;
  } finally {
    observingRuleState = false;
  }
}

/** The synchronous check covers local admission and delivered registry events
 * for strict handles. Unseen writes require a new lock-coupled observation. */
export function isMediaRequestRuleObservationCurrent(handle: MediaRequestRuleObservation): boolean {
  try {
    const read = observedRuleStates.get(handle);
    return (
      !!read &&
      !observingRuleState &&
      localRuleStateCurrent(read.platform, read.epoch) &&
      (!read.registryFence || ruleRegistryFenceCurrent(read.registryFence, read.platform))
    );
  } catch {
    return false;
  }
}

export function sameMediaRequestRuleObservations(
  previous: MediaRequestRuleObservation,
  fresh: MediaRequestRuleObservation,
): boolean {
  const before = observedRuleStates.get(previous);
  const after = observedRuleStates.get(fresh);
  return (
    !!before &&
    !!after &&
    previous !== fresh &&
    isMediaRequestRuleObservationCurrent(previous) &&
    isMediaRequestRuleObservationCurrent(fresh) &&
    before.registryFence?.binding === after.registryFence?.binding &&
    before.registryFence?.epoch === after.registryFence?.epoch &&
    before.revision === after.revision &&
    before.digest === after.digest
  );
}

export function releaseMediaRequestRuleObservation(handle: MediaRequestRuleObservation): void {
  observedRuleStates.delete(handle);
}

function parseHttpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reproduce the useful part of the browser's strict-origin-when-cross-origin
 * referrer policy without leaking a page path or query to a third-party CDN.
 */
export function mediaRequestReferrer(mediaUrl: string, pageUrl: string): string | undefined {
  const media = parseHttpUrl(mediaUrl);
  const page = parseHttpUrl(pageUrl);
  if (!media || !page) return undefined;
  if (page.protocol === 'https:' && media.protocol === 'http:') return undefined;

  page.username = '';
  page.password = '';
  page.hash = '';
  return page.origin === media.origin ? page.href : `${page.origin}/`;
}

function capturedRequestReferrer(value?: string): string | undefined {
  const referrer = parseHttpUrl(value ?? '');
  if (!referrer) return undefined;
  referrer.username = '';
  referrer.password = '';
  referrer.hash = '';
  return referrer.href;
}

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function mediaRequestRegexFilter(media: URL, exactOnly = false): string | undefined {
  const exactFilter = `^${escapeRegexLiteral(media.href)}$`;
  if (exactFilter.length <= MAX_REGEX_LENGTH) return exactFilter;
  // A path shared by two queries is not an authorization boundary.
  if (exactOnly) return undefined;

  // Signed CDN URLs can exceed Chrome's regex limit because of their query.
  // Keep the fallback constrained to the exact scheme, host (and port), and
  // path. Only the query string may vary; this must never become a host-wide
  // rule.
  const exactOriginAndPath = `${media.protocol}//${media.host}${media.pathname}`;
  const pathFilter = `^${escapeRegexLiteral(exactOriginAndPath)}(\\?.*)?$`;
  return pathFilter.length <= MAX_REGEX_LENGTH ? pathFilter : undefined;
}

export function createMediaRequestRule(
  asset: Pick<MediaAsset, 'url' | 'pageUrl' | 'requestHeaders'>,
  id: number,
): chrome.declarativeNetRequest.Rule | undefined {
  const media = parseHttpUrl(asset.url);
  const fallbackReferrer = mediaRequestReferrer(asset.url, asset.pageUrl);
  const captured = asset.requestHeaders;
  const capturedReferrer = capturedRequestReferrer(captured?.referer);
  const referrer = capturedReferrer ?? fallbackReferrer;
  if (!media) return undefined;

  const authorization = captured?.authorization;
  const regexFilter = mediaRequestRegexFilter(media, !!authorization);
  if (!regexFilter) return undefined;

  const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
  if (referrer) requestHeaders.push({ header: 'Referer', operation: 'set', value: referrer });
  const origin = parseHttpUrl(captured?.origin ?? '')?.origin;
  if (origin) requestHeaders.push({ header: 'Origin', operation: 'set', value: origin });
  if (
    authorization &&
    authorization.length <= 16_384 &&
    !/[\r\n]/u.test(authorization)
  ) {
    requestHeaders.push({
      header: 'Authorization',
      operation: 'set',
      value: authorization,
    });
  }
  if (captured?.accept && captured.accept.length <= 16_384 && !/[\r\n]/u.test(captured.accept)) {
    requestHeaders.push({ header: 'Accept', operation: 'set', value: captured.accept });
  }
  if (requestHeaders.length === 0) return undefined;

  return {
    id,
    priority: 10_000,
    action: {
      type: 'modifyHeaders',
      requestHeaders,
    },
    condition: {
      regexFilter,
      isUrlFilterCaseSensitive: true,
      resourceTypes: ['other', 'media', 'xmlhttprequest'],
    },
  };
}

export function mediaRequestContextRequired(
  asset: Pick<MediaAsset, 'url' | 'pageUrl' | 'requestHeaders'>,
): boolean {
  // Failure to represent the exact rule must not turn a protected download
  // into one that starts without its required context.
  return !!asset.requestHeaders?.authorization || createMediaRequestRule(asset, DOWNLOAD_RULE_ID_START) != null;
}

export type MediaRequestContextSource = Pick<MediaAsset, 'url' | 'pageUrl' | 'requestHeaders'>;
export type MediaRequestContextScope = 'download' | 'merge';

function hostPermissionPattern(url: string): string | undefined {
  const parsed = parseHttpUrl(url);
  return parsed ? `${parsed.protocol}//${parsed.hostname}/*` : undefined;
}

function nextAvailableRuleId(
  rules: readonly chrome.declarativeNetRequest.Rule[],
  scope: MediaRequestContextScope,
  registry: RuleRegistry,
): number | undefined {
  const used = new Set(registry.entries.map(({ lease }) => lease.id));
  for (const { id } of rules) {
    if (id >= REQUEST_RULE_V2_START && id < REQUEST_RULE_V2_LIMIT && !used.has(id))
      throw new Error('媒体请求规则与归属记录不一致，无法安装新规则。');
    used.add(id);
  }
  // Disjoint from pre-v2 readers, which only know the old numeric range.
  const start = REQUEST_RULE_V2_START + (scope === 'merge' ? 10_000 : 0);
  const limit = start + 10_000;
  for (let id = start; id < limit; id += 1) {
    if (!used.has(id)) return id;
  }
  return undefined;
}

/**
 * Install an exact, session-scoped Referer rule for downloads protected against
 * hotlinking. Cookies remain browser-managed by chrome.downloads and are never
 * copied into extension storage.
 */
export async function installMediaRequestContext(
  asset: MediaRequestContextSource,
  scope: MediaRequestContextScope,
  ownerId: string,
  onReserved?: (lease: RequestRuleLease) => void,
): Promise<RequestRuleLease | undefined> {
  return admitRuleOperation(() => installAdmittedMediaRequestContext(asset, scope, ownerId, onReserved));
}

async function installAdmittedMediaRequestContext(
  asset: MediaRequestContextSource,
  scope: MediaRequestContextScope,
  ownerId: string,
  onReserved?: (lease: RequestRuleLease) => void,
): Promise<RequestRuleLease | undefined> {
  if (typeof ownerId !== 'string' || !/^[\w-]{1,128}$/u.test(ownerId) || (scope !== 'download' && scope !== 'merge'))
    throw new Error('媒体请求规则缺少有效任务归属。');
  // Host authorization and the installed rule must refer to one snapshot,
  // even if a caller reuses its asset while the permission check is pending.
  const headers = asset.requestHeaders;
  const replayHeaders: NonNullable<MediaRequestContextSource['requestHeaders']> = {};
  if (headers) {
    for (const key of ['referer', 'origin', 'authorization', 'accept'] as const) {
      const value = headers[key];
      if (value !== undefined) replayHeaders[key] = value;
    }
  }
  const source: MediaRequestContextSource = {
    url: asset.url,
    pageUrl: asset.pageUrl,
    ...(headers ? { requestHeaders: replayHeaders } : {}),
  };
  if (replayHeaders.authorization) {
    const media = parseHttpUrl(source.url);
    if (!media || !mediaRequestRegexFilter(media, true))
      throw new Error('无法精确匹配需要授权的媒体地址，未安装请求规则。');
  }
  const origin = hostPermissionPattern(source.url);
  if (!origin || !chrome.declarativeNetRequest) return undefined;

  const hasHostAccess = await chrome.permissions.contains({ origins: [origin] }).catch(() => false);
  if (!hasHostAccess) return undefined;

  return serializeRuleMutation(async () => {
    // Both reads are covered by the same mutation lock. Keep the lock until
    // both finish, including when one fails, before returning or writing.
    const [stored, native] = await Promise.allSettled([
      readRegistry(),
      Promise.resolve().then(() => chrome.declarativeNetRequest.getSessionRules()),
    ]);
    if (stored.status === 'rejected') throw stored.reason;
    if (native.status === 'rejected') throw native.reason;
    const registry = stored.value;
    const rules = native.value;
    const id = nextAvailableRuleId(rules, scope, registry);
    if (id == null) return undefined;
    const rule = createMediaRequestRule(source, id);
    if (!rule) return undefined;
    const lease: RequestRuleLease = {
      version: 2,
      id,
      scope,
      ownerId,
      generation: crypto.randomUUID(),
    };
    const digest = await fingerprint(rule);
    registry.entries.push({ lease, fingerprint: digest });
    // Reserve first. Worker loss after native install but before task persistence
    // still leaves owner-bound cleanup evidence, without storing headers/URLs twice.
    await writeRegistry(registry);
    // Notify without waiting for history. History cleanup acquires the rule
    // lock from its own queue, so waiting here would reverse the lock order.
    onReserved?.(structuredClone(lease));
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule] });
    } catch (error) {
      const actual = (await chrome.declarativeNetRequest.getSessionRules()).find(
        (item) => item.id === id,
      );
      if (!actual) {
        registry.entries = registry.entries.filter((entry) => entry.lease.id !== id);
        await writeRegistry(registry);
        throw error;
      }
      if ((await fingerprint(actual)) !== digest) throw error;
      // A lost acknowledgement is reconciled only against this exact reservation.
    }
    return structuredClone(lease);
  });
}

export async function releaseMediaRequestContext(
  ref?: RequestRuleReference,
  ownerId?: string,
): Promise<void> {
  if (ref == null) return;
  await releaseMediaRequestContexts([ref], ownerId);
}

export async function releaseMediaRequestContexts(
  refs: readonly RequestRuleReference[],
  ownerId?: string,
): Promise<void> {
  return admitRuleOperation(() => releaseAdmittedMediaRequestContexts(refs, ownerId), true);
}

async function releaseAdmittedMediaRequestContexts(
  refs: readonly RequestRuleReference[],
  ownerId?: string,
): Promise<void> {
  const snapshot = structuredClone(refs);
  if (!snapshot.length) return;
  if (ownerId != null) snapshot.forEach((ref) => assertRequestRuleOwner(ref, ownerId));
  if (!chrome.declarativeNetRequest) throw new Error('媒体请求规则清理不可用。');
  await serializeRuleMutation(async () => {
    const registry = await readRegistry();
    const rules = new Map(
      (await chrome.declarativeNetRequest.getSessionRules()).map((rule) => [rule.id, rule]),
    );
    const removable = new Set<number>();
    const released = new Set<number>();
    for (const ref of snapshot) {
      if (typeof ref === 'number') {
        if (ref >= DOWNLOAD_RULE_ID_START && ref < RULE_ID_LIMIT && !rules.has(ref)) continue;
        throw new Error('旧媒体请求规则归属无法验证，请停止任务后重新加载扩展并重新选择媒体。');
      }
      if (!isRequestRuleLease(ref)) throw new Error('媒体请求规则版本或归属无效。');
      const reservation = registry.entries.find((entry) => entry.lease.id === ref.id);
      if (reservation && !sameRequestRuleReference(reservation.lease, ref)) continue; // stale generation
      const actual = rules.get(ref.id);
      if (actual && (!reservation || (await fingerprint(actual)) !== reservation.fingerprint))
        throw new Error('媒体请求规则与归属记录不一致，清理已停止。');
      if (actual) removable.add(ref.id);
      if (reservation) released.add(ref.id);
    }
    if (removable.size)
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [...removable] });
    // Keep reservations if native removal or this write fails. Repeated cleanup is safe.
    if (released.size) {
      registry.entries = registry.entries.filter(({ lease }) => !released.has(lease.id));
      await writeRegistry(registry);
    }
  });
}

/** Recovery of reservations whose install acknowledgement/task save was interrupted. */
export async function ownedMediaRequestContexts(
  ownerId: string,
  scope: MediaRequestContextScope,
): Promise<RequestRuleLease[]> {
  return admitRuleOperation(() =>
    serializeRuleMutation(async () =>
      structuredClone(
        (await readRegistry()).entries
          .filter(({ lease }) => lease.ownerId === ownerId && lease.scope === scope)
          .map(({ lease }) => lease),
      ),
    ),
  );
}

/** A numeric legacy record is not proof of permission to resume unfinished work. */
export async function verifyMediaRequestContexts(
  refs: readonly RequestRuleReference[],
  ownerId: string,
  scope: MediaRequestContextScope,
): Promise<void> {
  return admitRuleOperation(() => verifyAdmittedMediaRequestContexts(refs, ownerId, scope));
}

async function verifyAdmittedMediaRequestContexts(
  refs: readonly RequestRuleReference[],
  ownerId: string,
  scope: MediaRequestContextScope,
): Promise<void> {
  const snapshot = structuredClone(refs);
  if (!snapshot.length) return;
  await serializeRuleMutation(async () => {
    const registry = await readRegistry();
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    for (const ref of snapshot) {
      const entry = registry.entries.find(({ lease }) => sameRequestRuleReference(lease, ref));
      const rule = isRequestRuleLease(ref) && rules.find((item) => item.id === ref.id);
      if (
        !isRequestRuleLease(ref) ||
        ref.ownerId !== ownerId ||
        ref.scope !== scope ||
        !entry ||
        !rule ||
        (await fingerprint(rule)) !== entry.fingerprint
      )
        throw new Error('媒体请求规则归属无法验证，请从当前页面重新选择媒体后重试。');
    }
  });
}
