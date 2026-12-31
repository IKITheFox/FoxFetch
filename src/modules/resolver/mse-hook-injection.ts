import { installMseCaptureMainWorld, type MseCaptureHookInstallResult } from './mse-capture-main';

/** Serialized alone into MAIN; deliberately has no runtime module dependencies. */
export function probeMseCaptureMainWorld(): MseCaptureHookInstallResult['health'] | null {
  const existing = (window as unknown as {
    __foxfetchMseCaptureHookV1__?: Partial<MseCaptureHookInstallResult>;
  }).__foxfetchMseCaptureHookV1__;
  if (!existing) return null;
  if (existing.version === 3 && existing.protocolVersion === 3 &&
      existing.buildId === 'foxfetch-mse-hook-v3') {
    if (existing.health === 'ready' || existing.health === 'unsupported') return existing.health;
  }
  return 'reload-required';
}

export async function ensureMseCaptureHook(
  tabId: number,
  frameId?: number,
  scripting: Pick<typeof chrome.scripting, 'executeScript'> = chrome.scripting,
  ownsWork?: () => boolean,
  expectedDocumentId?: string,
): Promise<MseCaptureHookInstallResult['health']> {
  if (ownsWork?.() === false) return 'unsupported';
  const target = expectedDocumentId !== undefined
    ? { tabId, documentIds: [expectedDocumentId] }
    : frameId == null ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] };
  const probes = await scripting.executeScript({
    target,
    world: 'MAIN',
    func: probeMseCaptureMainWorld,
  }).catch(() => []);
  if (ownsWork?.() === false || !Array.isArray(probes) || !probes.length) return 'unsupported';
  if (expectedDocumentId !== undefined &&
      (probes.length !== 1 || probes[0]?.documentId !== expectedDocumentId)) return 'unsupported';
  const documents = new Set<string>(), frames = new Set<number>();
  const missing: { documentId: string; frameId: number }[] = [];
  let health: MseCaptureHookInstallResult['health'] = 'unsupported';
  for (const probe of probes) {
    if (typeof probe?.documentId !== 'string' || !probe.documentId ||
        !Number.isSafeInteger(probe.frameId) || probe.frameId < 0 ||
        documents.has(probe.documentId) || frames.has(probe.frameId) ||
        (frameId != null && (probes.length !== 1 || probe.frameId !== frameId)) ||
        (probe.result !== null && probe.result !== 'ready' && probe.result !== 'unsupported' && probe.result !== 'reload-required'))
      return 'unsupported';
    documents.add(probe.documentId); frames.add(probe.frameId);
    if (probe.result === null) missing.push({ documentId: probe.documentId, frameId: probe.frameId });
    else if (probe.result === 'ready' || health === 'unsupported') health = probe.result;
  }
  // Pin installation to the documents actually probed, never a replacement
  // document that happens to occupy the same frame after navigation.
  // A single vanished document rejects Chrome's entire multi-document call.
  // Isolate failures and keep only one installation in flight at a time.
  for (const probe of missing) {
    const installed = await scripting.executeScript({
      target: { tabId, documentIds: [probe.documentId] },
      world: 'MAIN',
      func: installMseCaptureMainWorld,
    }).catch(() => []);
    if (ownsWork?.() === false) return 'unsupported';
    // A reply may only attest to the document targeted by this call.
    if (!Array.isArray(installed) || installed.length !== 1) continue;
    const row = installed[0];
    if (row?.documentId !== probe.documentId || row.frameId !== probe.frameId) continue;
    const status = row.result?.health;
    if (status === 'ready' || (status === 'reload-required' && health === 'unsupported'))
      health = status;
  }
  return health;
}
