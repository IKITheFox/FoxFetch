import { AGENT_BUILD_ID, AGENT_GLOBAL_KEY } from '../../shared/agent-identity';
import { AGENT_SCRIPT_PATH } from '../../shared/constants';
import type { AgentSnapshot, ObservedHistoryManifestScan, ScanStateHandoff } from '../../shared/types';
import { AgentAdmission } from './agent-admission';

/** Serialized into the isolated world: no module references in this function. */
export function reactivateMatchingAgent(
  key: string,
  buildId: string,
  expectedPageUrl?: string | null,
  observeTiming?: boolean,
  scanStateHandoff?: ScanStateHandoff,
): AgentSnapshot | Promise<AgentSnapshot> | null | false {
  if (expectedPageUrl != null && location.href !== expectedPageUrl) return false;
  const agent = (globalThis as unknown as Record<string, unknown>)[key] as
    | { version?: unknown; buildId?: unknown; reactivate?: (timing?: undefined, handoff?: ScanStateHandoff) => AgentSnapshot;
        reactivateWithFrameTiming?: (handoff?: ScanStateHandoff) => Promise<AgentSnapshot> }
    | undefined;
  if (agent?.version !== 6 || agent.buildId !== buildId || typeof agent.reactivate !== 'function')
    return null;
  if (observeTiming && typeof agent.reactivateWithFrameTiming === 'function')
    return scanStateHandoff ? agent.reactivateWithFrameTiming(scanStateHandoff) : agent.reactivateWithFrameTiming();
  return scanStateHandoff ? agent.reactivate(undefined, scanStateHandoff) : agent.reactivate();
}

// Serialize, rather than coalesce: each caller probes its currently live frame,
// including navigation that happened while a previous request was in flight.
const admission = new AgentAdmission();
export async function ensureDocumentMediaAgent(tabId: number, frameId: number): Promise<void> {
  await scanDocumentMediaAgents(tabId, {frameIds: [frameId]});
}

function invalidAgentResult(): Error {
  return new Error('媒体代理文档检查失败，请重试。');
}

/** Decode only the bounded primitive tuple produced by the exact mount probe.
 * Malformed optional evidence cannot change an otherwise confirmed mount. */
function readReadmittedScanHandoff(value: unknown, expectedPageUrl: string): ScanStateHandoff | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertyDescriptor(value, 'length')?.value !== 8 || Reflect.ownKeys(value).length !== 9) return;
    const cells: unknown[] = [];
    for (let index = 0; index < 8; index++) {
      const field = Object.getOwnPropertyDescriptor(value, String(index));
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) return;
      cells.push(field.value);
    }
    const [tag, documentKey, pageUrl, mediaEpoch, navigationEpoch, edgeSequence, elementId, lifecycleGeneration] = cells;
    const generation = (input: unknown): input is number => typeof input === 'number' &&
      Number.isSafeInteger(input) && input >= 0 && !Object.is(input, -0);
    if (tag !== 'readmitted-scan-handoff-v1' ||
        typeof documentKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(documentKey) ||
        typeof pageUrl !== 'string' || pageUrl.length === 0 || pageUrl.length > 16_384 || pageUrl !== expectedPageUrl ||
        !generation(mediaEpoch) || !generation(navigationEpoch) || !generation(lifecycleGeneration) ||
        !generation(edgeSequence) || edgeSequence === 0 ||
        typeof elementId !== 'string' || elementId.length === 0 || elementId.length > 256) return;
    const parsed = new URL(pageUrl);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.href !== pageUrl) return;
    return { documentKey, pageUrl, mediaEpoch,
      readmitted: { navigationEpoch, edgeSequence, elementId, lifecycleGeneration } };
  } catch {
    return undefined;
  }
}

async function loadDocumentMediaAgent(
  tabId: number,
  frameId: number,
  documentId: string,
  checkDeadline: () => void,
): Promise<chrome.scripting.InjectionResult<AgentSnapshot>> {
  // Never apply an earlier missing-agent result to a newly navigated frame.
  checkDeadline();
  const loaded = await chrome.scripting.executeScript<[], AgentSnapshot>({
    target: { tabId, documentIds: [documentId] },
    world: 'ISOLATED',
    files: [AGENT_SCRIPT_PATH],
  });
  checkDeadline();
  const item = loaded[0];
  if (
    loaded.length !== 1 ||
    item?.documentId !== documentId ||
    item.frameId !== frameId ||
    !item.result ||
    typeof item.result.pageUrl !== 'string'
  ) {
    throw invalidAgentResult();
  }
  return item;
}

export async function ensureDocumentMediaAgentMounted(
  tabId: number,
  frameId: number,
  expectedPageUrl: string,
  observePendingManifest = false,
  expectedMountedDocumentId?: string,
  observeReadmittedHandoff = false,
): Promise<{ documentId: string; installed: boolean; pendingHistoryManifest?: ObservedHistoryManifestScan;
    readmittedScanHandoff?: ScanStateHandoff } | undefined> {
  return admission.run(tabId, async (checkDeadline) => {
    checkDeadline();
    // The original pending observation keeps its route and argument contract.
    const readReadmitted = observeReadmittedHandoff && !observePendingManifest && frameId === 0 &&
      expectedMountedDocumentId !== undefined;
    const results = await chrome.scripting.executeScript({
      // A same-address reload can replace the frame before Chrome runs this
      // callback. An exact check must never observe the replacement Agent.
      target: expectedMountedDocumentId === undefined
        ? { tabId, frameIds: [frameId] }
        : { tabId, documentIds: [expectedMountedDocumentId] },
      world: 'ISOLATED',
      func: (key: string, buildId: string, pageUrl: string, observePending?: true | null, observeReadmitted?: true) => {
        if (location.href !== pageUrl) return false;
        const agent = (globalThis as unknown as Record<string, unknown>)[key] as
          | {
              version?: unknown;
              buildId?: unknown;
              reactivate?: unknown;
              observePendingHistoryManifestScan?: () => ObservedHistoryManifestScan | undefined;
              readPausedScanStateHandoff?: () => unknown;
            }
          | undefined;
        if (agent?.version !== 6 || agent.buildId !== buildId || typeof agent.reactivate !== 'function')
          return null;
        if (observeReadmitted) {
          try {
            const own = (value: unknown, names: readonly string[]): Record<string, unknown> | undefined => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) return;
              const prototype = Object.getPrototypeOf(value);
              if ((prototype !== Object.prototype && prototype !== null) ||
                  Reflect.ownKeys(value).length !== names.length) return;
              const result: Record<string, unknown> = Object.create(null);
              for (const name of names) {
                const field = Object.getOwnPropertyDescriptor(value, name);
                if (!field?.enumerable || !Object.hasOwn(field, 'value')) return;
                result[name] = field.value;
              }
              return result;
            };
            const value = own(agent.readPausedScanStateHandoff?.(),
              ['documentKey', 'pageUrl', 'mediaEpoch', 'readmitted']);
            if (location.href !== pageUrl) return false;
            if (!value || (globalThis as unknown as Record<string, unknown>)[key] !== agent) return true;
            const scope = own(value.readmitted,
              ['navigationEpoch', 'edgeSequence', 'elementId', 'lifecycleGeneration']);
            const generation = (input: unknown): input is number => typeof input === 'number' &&
              Number.isSafeInteger(input) && input >= 0 && !Object.is(input, -0);
            if (!scope || typeof value.documentKey !== 'string' ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value.documentKey) ||
                typeof value.pageUrl !== 'string' || value.pageUrl.length === 0 || value.pageUrl.length > 16_384 || value.pageUrl !== pageUrl ||
                !generation(value.mediaEpoch) || !generation(scope.navigationEpoch) ||
                !generation(scope.lifecycleGeneration) || !generation(scope.edgeSequence) || scope.edgeSequence === 0 ||
                typeof scope.elementId !== 'string' || scope.elementId.length === 0 || scope.elementId.length > 256) return true;
            const parsed = new URL(value.pageUrl);
            if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.href !== value.pageUrl) return true;
            if (location.href !== pageUrl) return false;
            return ['readmitted-scan-handoff-v1', value.documentKey, value.pageUrl, value.mediaEpoch,
              scope.navigationEpoch, scope.edgeSequence, scope.elementId, scope.lifecycleGeneration];
          } catch {
            return location.href === pageUrl;
          }
        }
        if (!observePending) return true;
        try {
          const marker = agent.observePendingHistoryManifestScan?.();
          if (location.href !== pageUrl) return false;
          return marker ? [marker.sequence, marker.edgeSequence, marker.timeOrigin, marker.mediaEpoch, marker.nonce] : true;
        } catch {
          return location.href === pageUrl;
        }
      },
      args: readReadmitted
        ? [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl, null, true]
        : observePendingManifest && frameId === 0
        ? [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl, true]
        : [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl],
    });
    checkDeadline();
    const item = results[0];
    if (results.length !== 1 || item?.frameId !== frameId || !item.documentId)
      throw invalidAgentResult();
    const { documentId, result } = item;
    if (expectedMountedDocumentId !== undefined && documentId !== expectedMountedDocumentId)
      return undefined;
    if (result === false) return undefined;
    if (result === true) return { documentId, installed: false };
    if (readReadmitted && Array.isArray(result)) {
      const handoff = readReadmittedScanHandoff(result, expectedPageUrl);
      return { documentId, installed: false, ...(handoff && { readmittedScanHandoff: handoff }) };
    }
    if (observePendingManifest && frameId === 0 && Array.isArray(result)) {
      const [sequence, edgeSequence, timeOrigin, mediaEpoch, nonce] = result;
      if (
        result.length === 5 &&
        typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence > 0 &&
        typeof edgeSequence === 'number' && Number.isSafeInteger(edgeSequence) && edgeSequence > 0 &&
        typeof timeOrigin === 'number' && Number.isFinite(timeOrigin) && timeOrigin > 0 &&
        typeof mediaEpoch === 'number' && Number.isSafeInteger(mediaEpoch) && mediaEpoch >= 0 && !Object.is(mediaEpoch, -0) &&
        typeof nonce === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(nonce)
      ) return { documentId, installed: false, pendingHistoryManifest: { sequence, edgeSequence, timeOrigin, mediaEpoch, nonce } };
      return { documentId, installed: false };
    }
    if (result !== null) throw invalidAgentResult();
    if (expectedMountedDocumentId !== undefined) return undefined;

    const loaded = await loadDocumentMediaAgent(tabId, frameId, documentId, checkDeadline);
    return loaded.result?.pageUrl === expectedPageUrl ? { documentId, installed: true } : undefined;
  });
}

type AgentTarget = {frameIds: [number]} | {documentIds: [string]} | {allFrames: true};
export async function scanDocumentMediaAgents(
  tabId: number, target: AgentTarget, expectedPageUrl?: string, observeTiming?: true,
  scanStateHandoff?: ScanStateHandoff,
  prepareScanStateHandoff?: () => Promise<(() => ScanStateHandoff | undefined) | undefined>,
  assertDispatchCurrent?: () => void,
): Promise<chrome.scripting.InjectionResult<AgentSnapshot>[]> {
  return admission.run(tabId, async (checkDeadline) => {
    checkDeadline();
    let handoff = scanStateHandoff;
    if (handoff === undefined && prepareScanStateHandoff !== undefined) {
      assertDispatchCurrent?.();
      // Admission and its original deadline own this actual prepare await too.
      // Owned/native failures propagate; undefined keeps the ordinary scan.
      const validate = await prepareScanStateHandoff();
      checkDeadline();
      handoff = validate?.();
      checkDeadline();
    }
    assertDispatchCurrent?.();
    const results = await chrome.scripting.executeScript({
      target: { tabId, ...target },
      world: 'ISOLATED',
      func: reactivateMatchingAgent,
      args: handoff
        ? [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl ?? null, observeTiming === true, handoff]
        : observeTiming ? [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl ?? null, true]
        : expectedPageUrl === undefined
        ? [AGENT_GLOBAL_KEY, AGENT_BUILD_ID]
        : [AGENT_GLOBAL_KEY, AGENT_BUILD_ID, expectedPageUrl],
    });
    checkDeadline();
    if (!results.length) throw invalidAgentResult();
    if ('frameIds' in target && (results.length !== 1 || results[0]?.frameId !== target.frameIds[0])) throw invalidAgentResult();
    if ('documentIds' in target && (results.length !== 1 || results[0]?.documentId !== target.documentIds[0])) throw invalidAgentResult();
    const docs = new Set<string>(), frames = new Set<number>();
    for (const result of results) {
      if (!result.documentId || docs.has(result.documentId) || frames.has(result.frameId)) throw invalidAgentResult();
      if (
        result.result !== null &&
        (!result.result ||
          typeof result.result.pageUrl !== 'string' ||
          (expectedPageUrl !== undefined && result.result.pageUrl !== expectedPageUrl))
      ) {
        throw invalidAgentResult();
      }
      docs.add(result.documentId); frames.add(result.frameId);
    }
    const output: chrome.scripting.InjectionResult<AgentSnapshot>[] = [];
    for (const result of results) {
      if (result.result) {
        output.push({ ...result, result: result.result });
        continue;
      }
      assertDispatchCurrent?.();
      const loaded = await loadDocumentMediaAgent(
        tabId,
        result.frameId,
        result.documentId!,
        checkDeadline,
      );
      if (expectedPageUrl !== undefined && loaded.result?.pageUrl !== expectedPageUrl)
        throw invalidAgentResult();
      output.push(loaded);
    }
    return output;
  });
}
