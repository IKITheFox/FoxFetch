import type {
  AgentMainCertificateObservation,
  AgentMainCertificateReply,
  AgentMainCertificateRequest,
} from '../../shared/agent-main-certificate';
import type { AgentFrameTreeObservation, MediaAsset } from '../../shared/types';
import { readAgentCommitOwner, type AgentCommitOwner } from './agent-commit-receipts';
import { readAgentStateCommitCheck, validAgentCommitNonce } from './agent-state-commit-protocol';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import { mainWorldProviderIdentity, validateMainWorldMediaManifest } from './main-world-media';

export type AgentMainCertificateDeadlineRead = <T>(
  operation: () => Promise<T>,
) => Promise<T | undefined>;
export type AgentMainCertificateProbe = (
  owner: AgentCommitOwner,
  request: AgentMainCertificateRequest,
  read: AgentMainCertificateDeadlineRead,
  live: () => boolean,
) => Promise<AgentMainCertificateObservation | undefined>;
export type AgentMainCertificateExecute = (
  injection: chrome.scripting.ScriptInjection<[], unknown>,
) => Promise<chrome.scripting.InjectionResult<unknown>[]>;
export type AgentActiveTopDocumentProbe = (
  owner: AgentCommitOwner,
  read: AgentMainCertificateDeadlineRead,
  live: () => boolean,
) => Promise<number | undefined>;

// Encoding/traversal bounds, not a physical heap cap. Native API serialization
// and own-key enumeration already allocate before this admission boundary.
const MAX_BYTES = 1024 * 1024;
const MAX_NODES = 50_000;
const MAX_ARRAY = 16_384;
const MAX_DEPTH = 16;
const MAX_STRING = 32_768;
const REQUEST_KEYS = [
  'type',
  'version',
  'requestId',
  'publication',
  'receipt',
  'pageUrl',
  'mediaEpoch',
  'expectedTimeOrigin',
];
const CONSUMED_REQUEST_KEYS = [...REQUEST_KEYS, 'requireConsumedMain'];
const DOCUMENT_KEYS = ['schema', 'version', 'complete', 'pageUrl', 'timeOrigin', 'certificate'];
const OPERATION_LIMITS = {
  descriptors: 16_384,
  directReads: 8192,
  prototypeChecks: 8192,
  inheritedChecks: 8192,
  graphEdges: 4096,
  ttlChecks: 4096,
};
const counter = (value: unknown, maximum = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= maximum &&
  !Object.is(value, -0);
const origin = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value: unknown, expected: readonly string[]): value is Record<string, unknown> =>
  record(value) &&
  Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));
function pageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 16_384) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 32 || code === 127) return false;
  }
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      (url.hostname === 'bilibili.com' || url.hostname.endsWith('.bilibili.com'))
    );
  } catch {
    return false;
  }
}

/** Copy only bounded own plain data. No JSON normalization, original deep
 * clone, accessor invocation or universal transparent-Proxy claim. */
function snapshot(value: unknown): unknown {
  let nodes = 0,
    bytes = 0;
  const active = new WeakSet<object>();
  const observations: Array<{
    source: object;
    prototype: object | null;
    names: string[];
    descriptors: PropertyDescriptor[];
  }> = [];
  const spend = (amount: number): void => {
    bytes += amount;
    if (bytes > MAX_BYTES) throw new Error('Certificate encoding budget');
  };
  const stringBytes = (text: string): number => {
    if (text.length > MAX_STRING) throw new Error('Certificate string budget');
    return 5 + text.length * 2;
  };
  const visit = (current: unknown, depth: number): unknown => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) throw new Error('Certificate traversal budget');
    if (current === null || current === undefined || typeof current === 'boolean') {
      spend(1);
      return current;
    }
    if (typeof current === 'string') {
      spend(stringBytes(current));
      return current;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) throw new Error('Invalid scalar');
      spend(9);
      return current;
    }
    if (typeof current !== 'object' || active.has(current))
      throw new Error('Invalid certificate tree');
    const array = Array.isArray(current),
      prototype = Object.getPrototypeOf(current) as object | null;
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    )
      throw new Error('Exotic certificate tree');
    const length = array ? Object.getOwnPropertyDescriptor(current, 'length') : undefined;
    if (array && (!length || !('value' in length) || !counter(length.value, MAX_ARRAY)))
      throw new Error('Invalid array');
    const names = Reflect.ownKeys(current);
    if (
      names.length > MAX_NODES - nodes + (array ? 1 : 0) ||
      (array && names.length !== length!.value + 1)
    )
      throw new Error('Invalid key budget');
    const descriptors: PropertyDescriptor[] = [];
    const observed = { source: current, prototype, names: [] as string[], descriptors };
    observations.push(observed);
    active.add(current);
    spend(5);
    const output: object = array ? [] : {};
    for (let index = 0; index < names.length; index++) {
      const name = names[index];
      if (typeof name !== 'string') throw new Error('Symbol data');
      const descriptor = Object.getOwnPropertyDescriptor(current, name);
      if (!descriptor || !('value' in descriptor)) throw new Error('Accessor data');
      observed.names.push(name);
      descriptors.push(descriptor);
      if (array && name === 'length') {
        if (
          index !== names.length - 1 ||
          descriptor.enumerable ||
          descriptor.value !== length!.value
        )
          throw new Error('Changed array');
        continue;
      }
      if (!descriptor.enumerable || (array && name !== String(index)))
        throw new Error('Noncanonical data');
      if (!array) spend(stringBytes(name));
      Object.defineProperty(output, name, {
        value: visit(descriptor.value, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    active.delete(current);
    return output;
  };
  const result = visit(value, 0);
  for (const observed of observations) {
    if (Object.getPrototypeOf(observed.source) !== observed.prototype)
      throw new Error('Changed prototype');
    const names = Reflect.ownKeys(observed.source);
    if (names.length !== observed.names.length) throw new Error('Changed keys');
    for (let index = 0; index < names.length; index++) {
      const before = observed.descriptors[index]!,
        after = Object.getOwnPropertyDescriptor(observed.source, names[index]!);
      if (
        names[index] !== observed.names[index] ||
        !after ||
        !('value' in after) ||
        !Object.is(before.value, after.value) ||
        before.enumerable !== after.enumerable ||
        before.configurable !== after.configurable ||
        before.writable !== after.writable
      )
        throw new Error('Changed descriptor');
    }
  }
  return result;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function readAgentMainCertificateRequest(
  value: unknown,
): AgentMainCertificateRequest | undefined {
  try {
    const captured = snapshot(value);
    const consumed = record(captured) && captured.requireConsumedMain === true;
    if (
      !keys(captured, consumed ? CONSUMED_REQUEST_KEYS : REQUEST_KEYS) ||
      captured.type !== 'AGENT_MAIN_CERTIFICATE_READ' ||
      captured.version !== 1 ||
      !validAgentCommitNonce(captured.requestId) ||
      !pageUrl(captured.pageUrl) ||
      !counter(captured.mediaEpoch) ||
      !origin(captured.expectedTimeOrigin)
    )
      return undefined;
    const admitted = readAgentStateCommitCheck({
      type: 'AGENT_STATE_COMMIT_CHECK',
      version: 1,
      queryId: captured.requestId,
      publication: captured.publication,
      receipt: captured.receipt,
    });
    if (
      !admitted ||
      admitted.receipt.pageUrl !== captured.pageUrl ||
      admitted.receipt.mediaEpoch !== captured.mediaEpoch
    )
      return undefined;
    return freeze({
      type: 'AGENT_MAIN_CERTIFICATE_READ',
      version: 1,
      requestId: captured.requestId,
      publication: admitted.publication,
      receipt: admitted.receipt,
      pageUrl: captured.pageUrl,
      mediaEpoch: captured.mediaEpoch,
      expectedTimeOrigin: captured.expectedTimeOrigin,
      ...(consumed ? { requireConsumedMain: true as const } : {}),
    });
  } catch {
    return undefined;
  }
}

function completeMain(
  value: unknown,
  request: Pick<AgentMainCertificateRequest, 'pageUrl' | 'expectedTimeOrigin'>,
): value is AgentMainCertificateObservation['main'] {
  if (
    !keys(value, DOCUMENT_KEYS) ||
    value.schema !== 'foxfetch-bilibili-main-document-certificate' ||
    value.version !== 1 ||
    value.complete !== true ||
    value.pageUrl !== request.pageUrl ||
    !origin(value.timeOrigin) ||
    !Object.is(value.timeOrigin, request.expectedTimeOrigin)
  )
    return false;
  const certificate = value.certificate;
  if (
    !keys(certificate, ['complete', 'values', 'reads', 'utf8Bytes', 'operations']) ||
    certificate.complete !== true ||
    !counter(certificate.reads, 4096) ||
    !counter(certificate.utf8Bytes, 256 * 1024) ||
    !Array.isArray(certificate.values) ||
    certificate.values.length > MAX_ARRAY ||
    !keys(certificate.operations, Object.keys(OPERATION_LIMITS))
  )
    return false;
  for (const [key, maximum] of Object.entries(OPERATION_LIMITS))
    if (!counter(certificate.operations[key], maximum)) return false;
  const values = certificate.values;
  if (
    values.length !== 3 * (certificate.reads + (certificate.operations.ttlChecks as number) + 1) ||
    values[0] !== 'pageUrl' ||
    values[1] !== 'string' ||
    values[2] !== request.pageUrl
  )
    return false;
  for (let index = 0; index < values.length; index += 3) {
    const key = values[index],
      kind = values[index + 1],
      token = values[index + 2];
    if (typeof key !== 'string' || !key) return false;
    if (kind === 'undefined' || kind === 'null' || kind === 'record' || kind === 'array') {
      if (token !== null) return false;
    } else if (kind === 'string') {
      if (typeof token !== 'string') return false;
    } else if (kind === 'boolean') {
      if (typeof token !== 'boolean') return false;
    } else if (kind === 'number') {
      if (typeof token !== 'number' || !Number.isFinite(token) || Object.is(token, -0))
        return false;
    } else if (kind === 'negative-zero') {
      if (!Object.is(token, -0)) return false;
    } else return false;
  }
  return true;
}

function completeNative(
  value: unknown,
  documentId: string,
): value is AgentMainCertificateObservation['native'] {
  return (
    keys(value, ['frameId', 'documentId']) &&
    value.frameId === 0 &&
    !Object.is(value.frameId, -0) &&
    value.documentId === documentId
  );
}

/** Accept only the current-read response to the exact retained receipt. */
export function readAgentMainCertificateReply(
  value: unknown,
  request: AgentMainCertificateRequest,
): AgentMainCertificateObservation | undefined {
  try {
    const captured = snapshot(value);
    if (!keys(captured, ['ok', 'data']) || captured.ok !== true) return;
    const data = captured.data;
    if (
      !keys(data, ['schema', 'version', 'status', 'requestId', 'receipt', 'native', 'main']) ||
      data.schema !== 'foxfetch-agent-main-certificate-reply' ||
      data.version !== 1 ||
      data.status !== 'observed' ||
      data.requestId !== request.requestId ||
      !sameSessionSnapshot(data.receipt, request.receipt, { ignoreObjectKeyOrder: true }) ||
      !completeNative(data.native, request.receipt.documentId) ||
      !completeMain(data.main, request)
    )
      return;
    return freeze({ native: data.native, main: data.main });
  } catch {
    return undefined;
  }
}

export function readAgentMainCertificateObservation(
  value: unknown,
  owner: AgentCommitOwner,
  request: AgentMainCertificateRequest,
): AgentMainCertificateObservation | undefined {
  try {
    const captured = snapshot(value);
    if (
      !keys(captured, ['native', 'main']) ||
      !completeNative(captured.native, owner.documentId) ||
      !completeMain(captured.main, request)
    )
      return undefined;
    return freeze(captured as unknown as AgentMainCertificateObservation);
  } catch {
    return undefined;
  }
}

export function agentMainCertificateResync(requestId?: unknown): AgentMainCertificateReply {
  return {
    schema: 'foxfetch-agent-main-certificate-reply',
    version: 1,
    status: 'resync-required',
    ...(validAgentCommitNonce(requestId) ? { requestId } : {}),
  };
}

/** The caller supplies the Worker's native runtime id, never a page field. */
export function agentMainCertificateSenderMatches(
  sender: chrome.runtime.MessageSender,
  request: AgentMainCertificateRequest,
  runtimeId: unknown,
): boolean {
  const data = (value: unknown, key: string): unknown => {
    if (!value || typeof value !== 'object') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  };
  try {
    const tab = data(sender, 'tab');
    return (
      typeof runtimeId === 'string' &&
      runtimeId.length > 0 &&
      data(sender, 'id') === runtimeId &&
      data(sender, 'frameId') === 0 &&
      !Object.is(data(sender, 'frameId'), -0) &&
      data(sender, 'documentLifecycle') === 'active' &&
      data(sender, 'documentId') === request.receipt.documentId &&
      data(sender, 'url') === request.pageUrl &&
      data(tab, 'id') === request.receipt.tabId &&
      !Object.is(data(tab, 'id'), -0) &&
      data(tab, 'url') === request.pageUrl
    );
  } catch {
    return false;
  }
}

/** Serialized alone in ISOLATED: deliberately no imported/runtime closure data. */
export function readAgentIsolatedDocumentIdentity():
  { complete: false } | { complete: true; pageUrl: string; timeOrigin: number } {
  try {
    const doc = window.document,
      location = window.location,
      clock = window.performance;
    const pageUrl = location.href,
      timeOrigin = clock.timeOrigin;
    if (
      typeof pageUrl !== 'string' ||
      !Number.isFinite(timeOrigin) ||
      timeOrigin < 0 ||
      Object.is(timeOrigin, -0) ||
      doc.defaultView !== window ||
      doc.URL !== pageUrl
    )
      return { complete: false };
    if (
      window.document !== doc ||
      window.location !== location ||
      window.performance !== clock ||
      location.href !== pageUrl ||
      doc.URL !== pageUrl ||
      !Object.is(clock.timeOrigin, timeOrigin)
    )
      return { complete: false };
    return { complete: true, pageUrl, timeOrigin };
  } catch {
    return { complete: false };
  }
}

export type AgentFrameTimingObservation = { complete: false } |
  { complete: true; pageUrl: string; timeOrigin: number; timing?: string;
    scanInputs?: { id: string; current: boolean; playbackCurrent?: boolean }; frameTree?: AgentFrameTreeObservation };

/** Serialized alone in ISOLATED. No raw resource entries leave the frame. */
export async function readAgentFrameTimingObservation(
  consumedEntries?: readonly unknown[] | null,
  agentKey?: string,
  buildId?: string,
): Promise<AgentFrameTimingObservation> {
  try {
    const doc = window.document, location = window.location, timing = window.performance;
    const pageUrl = location.href, timeOrigin = timing.timeOrigin;
    const current = () => window.document === doc && window.location === location && window.performance === timing &&
      doc.defaultView === window && doc.URL === pageUrl && location.href === pageUrl &&
      Number.isFinite(timeOrigin) && timeOrigin > 0 && Object.is(timing.timeOrigin, timeOrigin);
    if (!current()) return { complete: false };
    const identity = { complete: true as const, pageUrl, timeOrigin };
    const readFrameTree = (): AgentFrameTreeObservation | undefined => {
      try {
        const top = window.top;
        const childCount = window.length;
        const validCount = (count: number) => Number.isSafeInteger(count) && count >= 0 &&
          count <= 63 && !Object.is(count, -0);
        if (!top || !validCount(childCount) || doc.querySelector('fencedframe, portal, object, embed'))
          return;
        const path: number[] = [];
        let node: Window = window;
        while (node !== top) {
          const parent = node.parent;
          if (path.length >= 63 || !parent || parent === node) return;
          const count = parent.length;
          if (!validCount(count)) return;
          let slot = -1;
          // Indexed WindowProxy slots are exposed even when the parent
          // document is cross-origin. Never inspect that document.
          for (let index = 0; index < count; index++) {
            if (parent[index] !== node) continue;
            if (slot !== -1) return;
            slot = index;
          }
          if (slot === -1 || node.parent !== parent || parent.length !== count || parent[slot] !== node)
            return;
          path.unshift(slot);
          node = parent;
        }
        if (window.top === top && window.length === childCount)
          return { path, childCount };
      } catch {
        // Frame evidence remains optional when native slot access fails.
      }
    };
    const readFrameOwners = (childCount: number): boolean | undefined => {
      try {
        const dom = globalThis.chrome?.dom;
        const readShadow = dom?.openOrClosedShadowRoot;
        if (typeof readShadow !== 'function') return;
        const slots = Array.from({ length: childCount }, (_, index) => window[index]);
        const remaining = new Set(slots);
        if (remaining.size !== childCount || slots.some((child) => !child)) return;
        const roots: Array<Document | ShadowRoot> = [doc];
        let visited = 0;
        for (const root of roots) {
          const walk = doc.createTreeWalker(root, 1); // NodeFilter.SHOW_ELEMENT
          for (let node = walk.nextNode(); node; node = walk.nextNode()) {
            if (++visited > 2048) return;
            const element = node as Element;
            const tag = element.localName;
            if (tag === 'fencedframe' || tag === 'portal' || tag === 'object' || tag === 'embed')
              return false;
            if (tag === 'iframe' || tag === 'frame') {
              // Shadow browsing contexts may have no indexed WindowProxy slot.
              if (root !== doc) return false;
              const frame = tag === 'iframe' ? window.HTMLIFrameElement : window.HTMLFrameElement;
              const getter = Object.getOwnPropertyDescriptor(frame.prototype, 'contentWindow')?.get;
              if (!getter) return;
              const child: Window | null = Reflect.apply(getter, element, []);
              if (!child || !remaining.delete(child)) return false;
            }
            if (!(element instanceof window.HTMLElement)) continue;
            const shadow = Reflect.apply(readShadow, dom, [element]) as ShadowRoot | null;
            if (shadow === null) continue;
            if (!shadow || shadow.host !== element || shadow.ownerDocument !== doc || roots.length >= 128)
              return;
            roots.push(shadow);
          }
        }
        if (window.length !== childCount || slots.some((child, index) => window[index] !== child))
          return;
        return remaining.size === 0;
      } catch {
        // Leave ownership unknown when the native DOM cannot be inspected.
      }
    };
    const initialTree = readFrameTree();
    const initialOwners = initialTree && readFrameOwners(initialTree.childCount);
    const read = (consumed?: readonly unknown[] | null) => {
      const entries = (consumed ?? timing.getEntriesByType('resource')) as readonly PerformanceResourceTiming[];
      if (!Array.isArray(entries) || entries.length > 512) return;
      const values = [];
      let characters = 0;
      for (const entry of entries) {
        const { name, entryType, startTime, duration, initiatorType, encodedBodySize } = entry;
        if (typeof name !== 'string' || entryType !== 'resource' || typeof initiatorType !== 'string' ||
            [startTime, duration, encodedBodySize].some(value => !Number.isFinite(value) || value < 0 || Object.is(value, -0))) return;
        characters += name.length + initiatorType.length;
        if (characters > 96 * 1024) return;
        values.push([name, entryType, startTime, duration, initiatorType, encodedBodySize]);
      }
      const serialized = JSON.stringify(values);
      return serialized.length <= 128 * 1024 ? serialized : undefined;
    };
    try {
      const previous = read(consumedEntries);
      if (previous === undefined) return current() ? identity : { complete: false };
      const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(previous));
      if (!current()) return { complete: false };
      let scanInputs: { id: string; current: boolean; playbackCurrent?: boolean } | undefined;
      if (agentKey && buildId) {
        try {
          const agent = Object.getOwnPropertyDescriptor(globalThis, agentKey)?.value;
          if (agent?.version === 6 && agent.buildId === buildId &&
              typeof agent.readObservedFrameScanInputs === 'function') {
            const proof = agent.readObservedFrameScanInputs();
            const playbackCurrent = proof?.playbackCurrent;
            if (proof && typeof proof.id === 'string' &&
                /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(proof.id) &&
                typeof proof.current === 'boolean' &&
                Object.getOwnPropertyDescriptor(globalThis, agentKey)?.value === agent)
              scanInputs = { id: proof.id, current: proof.current,
                ...(typeof playbackCurrent === 'boolean' && { playbackCurrent }) };
          }
        } catch {
          // Missing Agent evidence does not replace the independent timing digest.
        }
      }
      // The Agent proof runs after hashing. A resource added during that
      // read must retire the digest before the final frame ownership check.
      const fresh = read(consumedEntries);
      if (!current()) return { complete: false };
      if (fresh !== previous) return identity;
      const latestTree = initialTree && readFrameTree();
      const frameTree = initialTree && latestTree && initialTree.childCount === latestTree.childCount &&
        initialTree.path.length === latestTree.path.length &&
        initialTree.path.every((slot, index) => slot === latestTree.path[index]) ? latestTree : undefined;
      if (frameTree) {
        const finalOwners = readFrameOwners(frameTree.childCount);
        if (initialOwners === false || finalOwners === false) frameTree.ownerCoverage = false;
        else if (initialOwners === true && finalOwners === true) frameTree.ownerCoverage = true;
      }
      if (!current()) return { complete: false };
      return { ...identity, timing: Array.from(new Uint8Array(bytes),
        (byte) => byte.toString(16).padStart(2, '0')).join(''), ...(scanInputs ? { scanInputs } : {}),
        ...(frameTree ? { frameTree } : {}) };
    } catch {
      return current() ? identity : { complete: false };
    }
  } catch {
    return { complete: false };
  }
}

function nativeValue(value: unknown, documentId: string): unknown {
  const captured = snapshot(value);
  if (
    !Array.isArray(captured) ||
    captured.length !== 1 ||
    !keys(captured[0], ['frameId', 'documentId', 'result']) ||
    captured[0].frameId !== 0 ||
    Object.is(captured[0].frameId, -0) ||
    captured[0].documentId !== documentId
  )
    throw new Error('Native document mismatch');
  return captured[0].result;
}

function exactEmptyManifest(manifest: unknown): boolean {
  return (
    record(manifest) &&
    manifest.exactEmpty === true &&
    Array.isArray(manifest.candidates) &&
    manifest.candidates.length === 0
  );
}

/** Keep the complete read paired with the manifest from that same native injection. */
export function readBilibiliMainEvidenceForScan(
  results: unknown,
  documentId: string,
  pageUrl: string,
):
  | { certificate: AgentMainCertificateObservation['main']; manifest: unknown; exactEmpty?: true }
  | undefined {
  try {
    const pair = nativeValue(results, documentId);
    if (!keys(pair, ['document', 'manifest']) || !record(pair.document)) return;
    const timeOrigin = pair.document.timeOrigin;
    if (
      !origin(timeOrigin) ||
      !completeMain(pair.document, { pageUrl, expectedTimeOrigin: timeOrigin })
    )
      return;
    return {
      certificate: pair.document,
      manifest: pair.manifest,
      ...(exactEmptyManifest(pair.manifest) && { exactEmpty: true as const }),
    };
  } catch {
    return;
  }
}

const executeDocumentProbe: AgentMainCertificateExecute = (injection) =>
  chrome.scripting.executeScript(injection);

/** Select the browser's active top frame and verify the ID returned by native injection. */
export function createAgentActiveTopDocumentProbe(
  execute: AgentMainCertificateExecute = executeDocumentProbe,
): AgentActiveTopDocumentProbe {
  return async (ownerValue, read, live) => {
    let accepting = true,
      invoked = false,
      repeated = false;
    let actual: Awaited<ReturnType<AgentMainCertificateExecute>> | undefined;
    try {
      const owner = readAgentCommitOwner(ownerValue);
      if (!owner || !live()) return;
      const { protocol } = new URL(owner.pageUrl);
      if (protocol !== 'http:' && protocol !== 'https:') return;
      const observed = await read(async () => {
        if (!accepting) return;
        if (invoked) {
          repeated = true;
          return;
        }
        invoked = true;
        if (!live()) return;
        actual = await execute({
          target: { tabId: owner.tabId, frameIds: [0] },
          world: 'ISOLATED',
          func: readAgentIsolatedDocumentIdentity,
        });
        return actual;
      });
      if (repeated || observed === undefined || observed !== actual || !live()) return;
      const value = nativeValue(observed, owner.documentId);
      if (
        keys(value, ['complete', 'pageUrl', 'timeOrigin']) &&
        value.complete === true &&
        value.pageUrl === owner.pageUrl &&
        origin(value.timeOrigin) &&
        value.timeOrigin <= Number.MAX_SAFE_INTEGER &&
        live()
      )
        return value.timeOrigin;
    } catch {
      return undefined;
    } finally {
      accepting = false;
    }
  };
}

interface ConsumedMainSources {
  providerIdentity: string;
  revision: string;
  assets: readonly MediaAsset[];
  certificate?: AgentMainCertificateObservation['main'];
}

export function matchesConsumedMainSources(
  source: ConsumedMainSources,
  manifest: unknown,
  pageUrl: string,
): boolean {
  const first = source.assets[0];
  if (!first && !exactEmptyManifest(manifest)) return false;
  const current = validateMainWorldMediaManifest(manifest, {
    pageUrl,
    ...(first && { pageTitle: first.pageTitle }),
    frameId: 0,
    discoveredAt: 0,
  });
  if (
    !current ||
    current.provider !== 'bilibili' ||
    !current.identity.cid ||
    mainWorldProviderIdentity(current) !== source.providerIdentity
  )
    return false;
  // Discovery timestamps describe the scan invocation, not the media source.
  return sameSessionSnapshot(
    source.assets.map((asset) => ({ ...asset, discoveredAt: 0 })),
    current.assets,
    { ignoreObjectKeyOrder: true },
  );
}

/** Each result belongs only to the read() invocation made by this Worker.
 * requestId is never transported through a page global or files+args. The MAIN
 * file must exist and its actual bundled completion value must be verified by
 * the build/native integration owner; a modeled payload is not native proof. */
export function createAgentMainCertificateProbe(
  options: {
    execute?: AgentMainCertificateExecute;
    readConsumedMain?: (owner: AgentCommitOwner) => Promise<ConsumedMainSources | undefined>;
  } = {},
): AgentMainCertificateProbe {
  const execute = options.execute ?? executeDocumentProbe;
  const readActiveTopDocument = createAgentActiveTopDocumentProbe(execute);
  const readConsumedMain = options.readConsumedMain;
  return async (ownerValue, requestValue, read, live) => {
    try {
      const owner = readAgentCommitOwner(ownerValue),
        request = readAgentMainCertificateRequest(requestValue);
      if (
        !owner ||
        !request ||
        !live() ||
        owner.tabId !== request.receipt.tabId ||
        owner.documentId !== request.receipt.documentId ||
        owner.pageUrl !== request.pageUrl ||
        owner.mediaEpoch !== request.mediaEpoch ||
        owner.agentOwner !== request.publication.agentOwner ||
        owner.publicationId !== request.publication.publicationId ||
        owner.sourceGeneration !== request.receipt.sourceGeneration
      )
        return undefined;
      const readConsumed = request.requireConsumedMain ? readConsumedMain : undefined;
      const consumed = readConsumed ? await read(() => readConsumed(owner)) : undefined;
      const prior = consumed?.certificate;
      if (!live() || (request.requireConsumedMain && !completeMain(prior, request)))
        return undefined;
      const before = await readActiveTopDocument(owner, read, live);
      if (!Object.is(before, request.expectedTimeOrigin) || !live()) return undefined;
      const raw = await read(() =>
        execute({
          target: { tabId: owner.tabId, documentIds: [owner.documentId] },
          world: 'MAIN',
          files: [consumed ? 'bilibili-main-consumed-proof.js' : 'bilibili-main-proof.js'],
        }),
      );
      if (!live() || raw === undefined) return undefined;
      const result = nativeValue(raw, owner.documentId);
      const pair = consumed && keys(result, ['document', 'manifest']) ? result : undefined;
      if (consumed && !pair) return undefined;
      const main = pair ? pair.document : result;
      if (!completeMain(main, request)) return undefined;
      const after = await readActiveTopDocument(owner, read, live);
      if (!Object.is(before, after) || !live()) return undefined;
      if (consumed && readConsumed && pair) {
        const latest = await read(() => readConsumed(owner));
        if (
          !latest ||
          !prior ||
          !live() ||
          !sameSessionSnapshot(latest, consumed, { ignoreObjectKeyOrder: true }) ||
          !matchesConsumedMainSources(consumed, pair.manifest, owner.pageUrl) ||
          !sameSessionSnapshot(prior.certificate.values, main.certificate.values) ||
          !live()
        )
          return undefined;
      }
      return readAgentMainCertificateObservation(
        { native: { frameId: 0, documentId: owner.documentId }, main },
        owner,
        request,
      );
    } catch {
      return undefined;
    }
  };
}
