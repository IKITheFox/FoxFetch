import type {
  AgentWorkerDomainReadRequest,
  AgentWorkerDomainCheckRequest,
  AgentWorkerDomainReleaseRequest,
} from '../../shared/agent-worker-domain';
import {
  captureAgentStateCommitClient,
  readAgentStateCommitClientCapture,
  releaseAgentStateCommitClientCapture,
  type AgentStateCommitClientCaptureView,
} from './agent-state-commit-client';

export interface AgentWorkerDomainClientOptions {
  /** Source-owned deterministic ordinary controls only. No wire provider. */
  randomUUID?: () => string;
  now?: () => number;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const RECEIPT_KEYS = [
  'schema',
  'version',
  'workerId',
  'receiptId',
  'publicationId',
  'agentOwner',
  'tabId',
  'documentId',
  'pageUrl',
  'navigationEpoch',
  'mediaEpoch',
  'sourceGeneration',
] as const;
const PUBLICATION_KEYS = ['schema', 'version', 'agentOwner', 'publicationId'] as const;
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Fixed small wire records only. No getters, normalization or raw references
 * survive admission; repeated descriptors detect observable drift, not every
 * transparent Proxy. Enumeration itself is not a physical allocation bound. */
function own(
  value: unknown,
  keys: readonly string[],
  checks: Array<() => boolean>,
): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return undefined;
    const names = Reflect.ownKeys(value);
    if (
      names.length !== keys.length ||
      names.some((key) => typeof key !== 'string' || !keys.includes(key))
    )
      return undefined;
    const descriptors: PropertyDescriptor[] = [];
    const result: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !Object.hasOwn(field, 'value') || !field.enumerable) return undefined;
      descriptors.push(field);
      result[key] = field.value;
    }
    const stable = (): boolean => {
      try {
        if (Object.getPrototypeOf(value) !== prototype) return false;
        const after = Reflect.ownKeys(value);
        if (after.length !== names.length || after.some((key, index) => key !== names[index]))
          return false;
        for (let index = 0; index < keys.length; index++) {
          const field = Object.getOwnPropertyDescriptor(value, keys[index]!);
          const before = descriptors[index]!;
          if (
            !field ||
            !Object.hasOwn(field, 'value') ||
            !Object.is(field.value, before.value) ||
            field.enumerable !== before.enumerable ||
            field.configurable !== before.configurable ||
            field.writable !== before.writable
          )
            return false;
        }
        return true;
      } catch {
        return false;
      }
    };
    if (!stable()) return undefined;
    checks.push(stable);
    return result;
  } catch {
    return undefined;
  }
}
const same = (a: Record<string, unknown>, b: Record<string, unknown>, keys: readonly string[]) =>
  keys.every((key) => Object.is(a[key], b[key]));
function reply(
  value: unknown,
  token:
    AgentWorkerDomainReadRequest | AgentWorkerDomainCheckRequest | AgentWorkerDomainReleaseRequest,
  status: 'observed' | 'current' | 'released',
): { observationId?: string } | undefined {
  const checks: Array<() => boolean> = [];
  const dockPublicationId =
    token.type === 'AGENT_WORKER_DOMAIN_READ' ? token.dockPublicationId : undefined;
  const keys = [
    'schema',
    'version',
    'status',
    'requestId',
    'workerId',
    'receipt',
    ...(status === 'observed' ? ['observationId'] : []),
    ...(status === 'observed' && dockPublicationId ? ['dockPublicationId'] : []),
  ];
  const outer = own(value, ['ok', 'data'], checks);
  const data = outer?.ok === true ? own(outer.data, keys, checks) : undefined;
  const receipt = data ? own(data.receipt, RECEIPT_KEYS, checks) : undefined;
  if (
    !outer ||
    !data ||
    !receipt ||
    data.schema !== 'foxfetch-agent-worker-domain-reply' ||
    data.version !== 1 ||
    data.status !== status ||
    data.requestId !== token.requestId ||
    data.workerId !== token.receipt.workerId ||
    !same(receipt, token.receipt as unknown as Record<string, unknown>, RECEIPT_KEYS) ||
    (status === 'observed' &&
      (!uuid(data.observationId) || data.dockPublicationId !== dockPublicationId))
  )
    return undefined;
  const latestOuter = own(value, ['ok', 'data'], checks);
  const latestData = own(outer.data, keys, checks);
  const latestReceipt = own(data.receipt, RECEIPT_KEYS, checks);
  if (
    !latestOuter ||
    !latestData ||
    !latestReceipt ||
    !same(outer, latestOuter, ['ok', 'data']) ||
    !same(data, latestData, keys) ||
    !same(receipt, latestReceipt, RECEIPT_KEYS) ||
    !checks.reverse().every((check) => check())
  )
    return undefined;
  return status === 'observed' ? { observationId: data.observationId as string } : {};
}
interface Lease {
  view: AgentStateCommitClientCaptureView;
  observationId: string;
}
interface Flow {
  capture: object;
  view: AgentStateCommitClientCaptureView;
  read: AgentWorkerDomainReadRequest;
  until: number;
  requestUntil: number;
  phase: 'reading' | 'admitting' | 'observed' | 'checking' | 'checked';
  observationId?: string;
  check?: AgentWorkerDomainCheckRequest;
  mainRead?: 'pending' | 'settling' | 'complete';
}

/** The existing Worker flow owns the capture. Only the actual MAIN tail settles this borrow. */
export interface AgentWorkerMainReadBorrow {
  read(): AgentStateCommitClientCaptureView | undefined;
  readonly remainingMs: number;
  finish(accepted: boolean): void;
}

let mainReadBorrowers:
  WeakMap<object, (commitClient: unknown) => AgentWorkerMainReadBorrow | undefined> | undefined;

export function borrowAgentWorkerDomainMainRead(
  workerClient: unknown,
  commitClient: unknown,
): AgentWorkerMainReadBorrow | undefined {
  if (!workerClient || typeof workerClient !== 'object') return undefined;
  return mainReadBorrowers?.get(workerClient)?.(commitClient);
}

const mainReadPending = (flow: Flow): boolean =>
  flow.mainRead === 'pending' || flow.mainRead === 'settling';

/** Source-owned evidence lifecycle only: no Chrome, timers, source batches,
 * consumer captures, complete/quiet flag or cancellation of native work.
 * One local flow/lease/release at a time; 4096 nonce tombstones then unknown.
 * Worker CHECK retires remotely. RELEASE is best-effort original-tuple cleanup,
 * including after invalidation; a missing reply cannot authenticate a new publication.
 */
export function createAgentWorkerDomainClient(
  commitClient: unknown,
  options: AgentWorkerDomainClientOptions = {},
) {
  let known = true,
    destroyed = false;
  let randomUUID: (() => string) | undefined, now: (() => number) | undefined;
  try {
    randomUUID = options.randomUUID ?? (() => globalThis.crypto.randomUUID());
    now = options.now ?? (() => globalThis.performance.now());
  } catch {
    known = false;
  }
  let clockHigh: number | undefined, nonces: Set<string> | undefined;
  let flow: Flow | undefined, cleanup: Lease | undefined;
  let lifecycle: object = {};
  let pendingRelease:
    | {
        token: AgentWorkerDomainReleaseRequest;
        until: number | undefined;
        lifecycle: object;
        claimed: boolean;
      }
    | undefined;
  const clock = (): number | undefined => {
    if (!known) return undefined;
    try {
      const value = now!();
      if (
        !Number.isFinite(value) ||
        value < 0 ||
        Object.is(value, -0) ||
        (clockHigh !== undefined && value < clockHigh)
      )
        throw new Error('Unknown monotonic clock');
      clockHigh = value;
      return value;
    } catch {
      known = false;
      return undefined;
    }
  };
  const nonce = (): string | undefined => {
    try {
      nonces ??= new Set();
      const value = randomUUID?.();
      if (!uuid(value) || nonces.size >= 4096 || nonces.has(value)) return undefined;
      nonces.add(value);
      return value;
    } catch {
      return undefined;
    }
  };
  const endFlow = (current: Flow): void => {
    if (flow !== current) return;
    if (current.observationId)
      cleanup = { view: current.view, observationId: current.observationId };
    flow = undefined;
    if (!mainReadPending(current))
      releaseAgentStateCommitClientCapture(commitClient, current.capture);
  };
  const liveTime = (current: Flow): number | undefined => {
    if (destroyed || !known || flow !== current) return undefined;
    const value = clock();
    const source = readAgentStateCommitClientCapture(commitClient, current.capture);
    if (
      value === undefined ||
      value >= current.until ||
      value >= current.requestUntil ||
      !source ||
      !same(
        source.publication as unknown as Record<string, unknown>,
        current.view.publication as unknown as Record<string, unknown>,
        PUBLICATION_KEYS,
      ) ||
      !same(
        source.receipt as unknown as Record<string, unknown>,
        current.view.receipt as unknown as Record<string, unknown>,
        RECEIPT_KEYS,
      )
    ) {
      endFlow(current);
      return undefined;
    }
    return flow === current && !destroyed ? value : undefined;
  };
  const live = (current: Flow): boolean => liveTime(current) !== undefined;
  const borrowMainRead = (client: unknown): AgentWorkerMainReadBorrow | undefined => {
    const current = flow;
    if (
      client !== commitClient ||
      !current ||
      current.phase !== 'observed' ||
      current.mainRead !== undefined
    )
      return undefined;
    // Claim before calling the source-owned clock. Reentrant CHECK and
    // duplicate borrows cannot acquire this flow during admission.
    current.mainRead = 'pending';
    const finish = (accepted: boolean): void => {
      if (current.mainRead !== 'pending') return;
      current.mainRead = 'settling';
      const keep = accepted === true && live(current);
      current.mainRead = 'complete';
      if (flow !== current) releaseAgentStateCommitClientCapture(commitClient, current.capture);
      else if (!keep) endFlow(current);
    };
    const time = liveTime(current);
    if (time === undefined) {
      finish(false);
      return undefined;
    }
    try {
      return Object.freeze({
        remainingMs: Math.min(current.until, current.requestUntil) - time,
        read() {
          if (current.mainRead !== 'pending' || !live(current)) return undefined;
          return current.mainRead === 'pending' ? current.view : undefined;
        },
        finish,
      });
    } catch {
      finish(false);
      return undefined;
    }
  };
  const invalidate = (): void => {
    lifecycle = {};
    if (flow) endFlow(flow);
  };
  const releaseBlocksRead = (time: number): boolean =>
    pendingRelease?.lifecycle === lifecycle &&
    (pendingRelease.until === undefined || time < pendingRelease.until);
  const beginRelease = (): AgentWorkerDomainReleaseRequest | undefined => {
    if (flow) endFlow(flow);
    if (!cleanup) return undefined;
    if (pendingRelease) {
      // Keep the one real transport slot occupied until it settles. The Worker
      // retires this later lease on CHECK or at its original expiry.
      cleanup = undefined;
      return undefined;
    }
    const previous = cleanup;
    const fence = lifecycle;
    const requestId = nonce();
    if (!requestId || cleanup !== previous || lifecycle !== fence) return undefined;
    try {
      const token: AgentWorkerDomainReleaseRequest = Object.freeze({
        type: 'AGENT_WORKER_DOMAIN_RELEASE',
        version: 1,
        requestId,
        publication: previous.view.publication,
        receipt: previous.view.receipt,
        observationId: previous.observationId,
      });
      const time = clock();
      if (cleanup !== previous || lifecycle !== fence) return undefined;
      cleanup = undefined;
      pendingRelease = {
        token,
        until: time === undefined ? undefined : time + 250,
        lifecycle: fence,
        claimed: false,
      };
      return token;
    } catch {
      return undefined;
    }
  };
  const client = {
    beginRead(dockPublicationId?: string): AgentWorkerDomainReadRequest | undefined {
      if (
        destroyed ||
        !known ||
        flow ||
        cleanup ||
        (dockPublicationId !== undefined && !uuid(dockPublicationId))
      )
        return undefined;
      const fence = lifecycle;
      const time = clock();
      if (
        time === undefined ||
        lifecycle !== fence ||
        releaseBlocksRead(time) ||
        !Number.isFinite(time + 1000) ||
        time + 1000 <= time
      )
        return undefined;
      const capture = captureAgentStateCommitClient(commitClient);
      if (!capture) return undefined;
      let retained = false;
      try {
        const view = readAgentStateCommitClientCapture(commitClient, capture);
        const requestId = view ? nonce() : undefined;
        if (
          !view ||
          !requestId ||
          destroyed ||
          lifecycle !== fence ||
          flow ||
          cleanup ||
          releaseBlocksRead(time)
        )
          return undefined;
        const token: AgentWorkerDomainReadRequest = Object.freeze({
          type: 'AGENT_WORKER_DOMAIN_READ',
          version: 1,
          requestId,
          publication: view.publication,
          receipt: view.receipt,
          ...(dockPublicationId && { dockPublicationId }),
        });
        if (destroyed || lifecycle !== fence) return undefined;
        const current: Flow = {
          capture,
          view,
          read: token,
          until: time + 1000,
          requestUntil: time + 250,
          phase: 'reading',
        };
        flow = current;
        retained = true;
        if (!live(current)) return undefined;
        return token;
      } catch {
        return undefined;
      } finally {
        if (!retained) releaseAgentStateCommitClientCapture(commitClient, capture);
      }
    },
    acceptObserved(token: unknown, response: unknown): boolean {
      const current = flow;
      if (!current || current.phase !== 'reading' || token !== current.read) return false;
      current.phase = 'admitting';
      if (!live(current)) {
        endFlow(current);
        return false;
      }
      const result = reply(response, current.read, 'observed');
      if (!result?.observationId || !live(current)) {
        endFlow(current);
        return false;
      }
      current.observationId = result.observationId;
      current.phase = 'observed';
      current.requestUntil = current.until;
      return true;
    },
    beginCheck(): AgentWorkerDomainCheckRequest | undefined {
      const current = flow;
      if (
        !current ||
        current.phase !== 'observed' ||
        !current.observationId ||
        mainReadPending(current)
      )
        return undefined;
      current.phase = 'admitting';
      if (!live(current)) {
        endFlow(current);
        return undefined;
      }
      const requestId = nonce(),
        time = clock();
      try {
        if (!requestId || time === undefined || !live(current)) {
          endFlow(current);
          return undefined;
        }
        const token: AgentWorkerDomainCheckRequest = Object.freeze({
          type: 'AGENT_WORKER_DOMAIN_CHECK',
          version: 1,
          requestId,
          publication: current.view.publication,
          receipt: current.view.receipt,
          observationId: current.observationId,
        });
        if (!live(current)) return undefined;
        current.check = token;
        current.requestUntil = Math.min(current.until, time + 250);
        current.phase = 'checking';
        return token;
      } catch {
        endFlow(current);
        return undefined;
      }
    },
    acceptCurrent(token: unknown, response: unknown): boolean {
      const current = flow;
      if (!current || current.phase !== 'checking' || !current.check || token !== current.check)
        return false;
      current.phase = 'admitting';
      if (!live(current)) {
        endFlow(current);
        return false;
      }
      const result = reply(response, current.check, 'current');
      if (!result || !live(current)) {
        endFlow(current);
        return false;
      }
      current.phase = 'checked';
      return true;
    },
    beginRelease(): AgentWorkerDomainReleaseRequest | undefined {
      return destroyed ? undefined : beginRelease();
    },
    acceptReleased(token: unknown, response: unknown): boolean {
      const pending = pendingRelease;
      if (destroyed || !pending || pending.claimed || token !== pending.token) return false;
      pending.claimed = true;
      const result =
        pending.lifecycle === lifecycle ? reply(response, pending.token, 'released') : undefined;
      const time = clock();
      if (pendingRelease !== pending) return false;
      pendingRelease = undefined;
      return (
        !!result &&
        pending.lifecycle === lifecycle &&
        time !== undefined &&
        pending.until !== undefined &&
        time < pending.until
      );
    },
    invalidate,
    destroy(): AgentWorkerDomainReleaseRequest | undefined {
      if (destroyed) return undefined;
      invalidate();
      destroyed = true;
      const release = beginRelease();
      cleanup = pendingRelease = undefined;
      nonces = undefined;
      return release;
    },
  };
  try {
    mainReadBorrowers ??= new WeakMap();
    mainReadBorrowers.set(client, borrowMainRead);
  } catch {
    // Optional MAIN borrowing cannot prevent ordinary Worker reads.
  }
  return client;
}
