import {
  isOffscreenActivityNonce,
  OFFSCREEN_ACTIVITY_READ,
  readOffscreenActivityAttestation,
  type OffscreenActivityAttestation,
} from '../../shared/offscreen-activity-observation';
import {
  MERGE_OFFSCREEN_DOCUMENT_PATH,
  type MergeOffscreenStatusResponse,
} from './offscreen-protocol';
import {
  OFFSCREEN_MERGE_STATUS_READ,
  readOffscreenMergeStatusReply,
} from './offscreen-merge-status';

type OffscreenContextRuntime = Pick<typeof chrome.runtime, 'getContexts' | 'getURL'>;
const OFFSCREEN_READ_DEADLINE_MS = 250;
interface OffscreenWindowClient {
  id: string;
  url: string;
  postMessage(message: unknown, transfer: Transferable[]): void;
}
interface OffscreenClients {
  matchAll(options: {
    type: 'window';
    includeUncontrolled: true;
  }): Promise<OffscreenWindowClient[]>;
}

interface NativeOffscreenIdentity {
  contextId: string;
  documentId: string;
  frameId: number;
  incognito: boolean;
}

export class MergeOffscreenStatusUnavailableError extends Error {
  constructor(
    message = '合并宿主的运行状态无法核实，已保留任务供后续恢复。',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'MergeOffscreenStatusUnavailableError';
  }
}

function isNativeDocumentId(value: unknown): value is string {
  // Chrome 156 reports an uppercase, unhyphenated document ID even though
  // getContexts documents the value as a UUID. Keep the native spelling verbatim.
  return (
    typeof value === 'string' && (/^[0-9a-f]{32}$/iu.test(value) || isOffscreenActivityNonce(value))
  );
}

/** A failed or ambiguous native read is different from an empty native result. */
export async function readNativeOffscreenIdentity(
  runtime: OffscreenContextRuntime,
): Promise<NativeOffscreenIdentity | null> {
  const documentUrl = runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH);
  let contexts: chrome.runtime.ExtensionContext[];
  try {
    contexts = await runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [documentUrl],
    });
  } catch (cause) {
    throw new MergeOffscreenStatusUnavailableError(
      cause instanceof Error ? cause.message : undefined,
      {
        cause,
      },
    );
  }
  if (Array.isArray(contexts) && contexts.length === 0) return null;
  const context = contexts?.[0];
  if (
    !Array.isArray(contexts) ||
    contexts.length !== 1 ||
    context?.contextType !== 'OFFSCREEN_DOCUMENT' ||
    context.documentUrl !== documentUrl ||
    context.documentOrigin !== runtime.getURL('').replace(/\/$/u, '') ||
    context.tabId !== -1 ||
    context.windowId !== -1 ||
    !Number.isSafeInteger(context.frameId) ||
    context.frameId < -1 ||
    typeof context.incognito !== 'boolean' ||
    !isOffscreenActivityNonce(context.contextId) ||
    !isNativeDocumentId(context.documentId)
  )
    throw new MergeOffscreenStatusUnavailableError('无法核实后台合并文档的浏览器身份。');
  return {
    contextId: context.contextId,
    documentId: context.documentId,
    frameId: context.frameId,
    incognito: context.incognito,
  };
}

function sameDocument(a: NativeOffscreenIdentity, b: NativeOffscreenIdentity | null): boolean {
  return (
    b !== null &&
    b.contextId === a.contextId &&
    b.documentId === a.documentId &&
    b.frameId === a.frameId &&
    b.incognito === a.incognito
  );
}

function startOffscreenRead(): (() => number) | undefined {
  let last = performance.now();
  const deadline = last + OFFSCREEN_READ_DEADLINE_MS;
  if (!Number.isFinite(last) || last < 0 || deadline <= last) return;
  return () => {
    const now = performance.now();
    if (!Number.isFinite(now) || now < last || now >= deadline) {
      last = Infinity;
      return 0;
    }
    last = now;
    return deadline - now;
  };
}

export async function readMergeOffscreenStatus(
  runtime: OffscreenContextRuntime,
  jobId: string,
  clients: OffscreenClients | undefined = (globalThis as { clients?: OffscreenClients }).clients,
): Promise<MergeOffscreenStatusResponse> {
  const timeLeft = startOffscreenRead();
  if (!timeLeft) throw new MergeOffscreenStatusUnavailableError();
  const host = await readNativeOffscreenIdentity(runtime);
  if (!timeLeft()) throw new MergeOffscreenStatusUnavailableError();
  if (!host) return { ok: true, state: 'idle' };
  const url = runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH);
  if (clients) {
    const client = await exactOffscreenClient(clients, url);
    if (client) {
      const extensionRoot = runtime.getURL('');
      const status = await readClientReply(
        client,
        (nonce) => ({ type: OFFSCREEN_MERGE_STATUS_READ, nonce, jobId }),
        (data, nonce) => readOffscreenMergeStatusReply(data, nonce, jobId, extensionRoot),
        timeLeft,
      );
      if (status && timeLeft()) {
        const [currentHost, currentClient] = await Promise.all([
          readNativeOffscreenIdentity(runtime),
          exactOffscreenClient(clients, url),
        ]);
        if (sameDocument(host, currentHost) && currentClient?.id === client.id && timeLeft())
          return status;
      }
    }
  }
  throw new MergeOffscreenStatusUnavailableError();
}

export type OffscreenActivityObservation =
  | { complete: false; document: null }
  | {
      complete: false;
      document: NativeOffscreenIdentity;
      clientId: string;
      incarnation: string;
      activity: OffscreenActivityAttestation['activity'];
    };

async function exactOffscreenClient(
  clients: OffscreenClients,
  url: string,
): Promise<OffscreenWindowClient | undefined> {
  let windows: OffscreenWindowClient[];
  try {
    windows = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  } catch (cause) {
    throw new MergeOffscreenStatusUnavailableError(undefined, { cause });
  }
  if (!Array.isArray(windows)) return;
  const matching = windows.filter((client) => client?.url === url);
  if (matching.length === 1 && isOffscreenActivityNonce(matching[0]?.id)) return matching[0];
}

async function readClientReply<T>(
  client: OffscreenWindowClient,
  request: (nonce: string) => object,
  readReply: (data: unknown, nonce: string) => T | undefined,
  timeLeft: () => number,
): Promise<T | undefined> {
  if (!timeLeft()) return;
  const nonce = crypto.randomUUID();
  const channel = new MessageChannel();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T | undefined>((resolve) => {
      channel.port1.onmessage = ({ data }: MessageEvent<unknown>) => {
        // Native messages can run before the timeout task even when the
        // same elapsed deadline has already passed.
        const reply = timeLeft() ? readReply(data, nonce) : undefined;
        resolve(reply !== undefined && timeLeft() ? reply : undefined);
      };
      channel.port1.onmessageerror = () => resolve(undefined);
      const message = request(nonce);
      const remaining = timeLeft();
      if (!remaining) {
        resolve(undefined);
        return;
      }
      timer = setTimeout(() => resolve(undefined), Math.ceil(remaining));
      try {
        client.postMessage(message, [channel.port2]);
      } catch {
        resolve(undefined);
      }
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    channel.port1.close();
    channel.port2.close();
  }
}

/** Chrome's runtime replies omit the sender's document ID for an offscreen
 * sender. Instead transfer a private reply port to the uniquely identified
 * WindowClient and recheck both native identities after the read.
 * No document is created. Persisted resources remain outside this observation. */
export function createOffscreenActivityProbe(
  runtime: OffscreenContextRuntime = chrome.runtime,
  clients: OffscreenClients | undefined = (globalThis as { clients?: OffscreenClients }).clients,
) {
  let reading = false;
  return async (live: () => boolean): Promise<OffscreenActivityObservation | undefined> => {
    if (reading || !live()) return;
    reading = true;
    let pendingRechecks: readonly Promise<unknown>[] | undefined;
    try {
      const timeLeft = startOffscreenRead();
      if (!timeLeft) return;
      const valid = () => live() && timeLeft() > 0;
      const before = await readNativeOffscreenIdentity(runtime);
      if (!valid()) return;
      if (!before) return { complete: false, document: null };
      if (!clients) return;
      const url = runtime.getURL(MERGE_OFFSCREEN_DOCUMENT_PATH);
      const client = await exactOffscreenClient(clients, url);
      if (!client || !valid()) return;
      const attestation = await readClientReply(
        client,
        (nonce) => ({ type: OFFSCREEN_ACTIVITY_READ, nonce }),
        (data, nonce) => {
          const received = readOffscreenActivityAttestation(data);
          if (received?.nonce === nonce) return received;
        },
        timeLeft,
      );
      if (!attestation || !valid()) return;
      const rechecks = [
        readNativeOffscreenIdentity(runtime),
        exactOffscreenClient(clients, url),
      ] as const;
      pendingRechecks = rechecks;
      const [after, activeClient] = await Promise.all(rechecks);
      pendingRechecks = undefined;
      if (!sameDocument(before, after) || activeClient?.id !== client.id || !valid()) return;
      return {
        complete: false,
        document: before,
        clientId: client.id,
        incarnation: attestation.incarnation,
        activity: attestation.activity,
      };
    } catch {
      return;
    } finally {
      if (pendingRechecks) {
        // A failed recheck can refuse the observation immediately. The
        // sibling's native work still owns the probe until it settles.
        void Promise.allSettled(pendingRechecks).then(() => {
          reading = false;
        });
      } else {
        reading = false;
      }
    }
  };
}
