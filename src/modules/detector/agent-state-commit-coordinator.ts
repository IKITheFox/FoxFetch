import type { TabMediaState } from '../../shared/types';
import type {
  AgentStateCommitCheckRequest,
  AgentStateCommitPublication,
  AgentStateCommitReply,
} from '../../shared/agent-state-commit';
import {
  captureAgentCommittedState,
  createAgentCommitReceipts,
  readAgentCommitOwner,
  type AgentCommitFrameBinding,
  type AgentCommitOwner,
} from './agent-commit-receipts';
import {
  agentStateCommitResync,
  readAgentStateCommitPublication,
} from './agent-state-commit-protocol';
import { readPersistedTabStateProof } from '../storage/tab-state-persisted-proof';
import { sameSessionSnapshot } from '../storage/session-snapshot';
import { sameCanonicalAgentCommitOwnerView, type AgentPairingWait } from './agent-state-commit-runtime';
import type { CaptureSessionHistoryObservation } from '../resolver/store';
import type {
  AgentMainCertificateObservation,
  AgentMainCertificateReply,
  AgentMainCertificateRequest,
} from '../../shared/agent-main-certificate';
import type {
  AgentWorkerDomainReadRequest,
  AgentWorkerDomainReply,
} from '../../shared/agent-worker-domain';
import {
  readAgentWorkerDomainRequest,
  agentWorkerDomainResync,
  agentWorkerDomainSenderMatches,
} from './agent-worker-domain-protocol';
import { validAgentCommitNonce } from './agent-state-commit-protocol';
import {
  agentMainCertificateResync,
  agentMainCertificateSenderMatches,
  readAgentMainCertificateObservation,
  readAgentMainCertificateRequest,
  type AgentActiveTopDocumentProbe,
  type AgentMainCertificateDeadlineRead,
  type AgentMainCertificateProbe,
} from './agent-main-certificate';

export interface AgentCommitOwnerView {
  owner: AgentCommitOwner;
  frames: AgentCommitFrameBinding[];
}

/** Opaque Worker-local candidate. No state/body is exposed to a message sender. */
export interface AgentCommitCandidate {
  readonly kind: 'foxfetch-agent-commit-candidate';
}

interface AgentCommitPublicationScope {
  signal: AbortSignal;
  current(): boolean;
}

interface Expectations {
  pageUrl: string;
  mediaEpoch: number;
}

type WorkerEvidenceParallelGroup = true | 'media-storage' | 'tab-network';

/** Only a source-owned factory supplies these methods; no implementation crosses the wire. */
export interface AgentWorkerDomainProvider {
  /** Each approved group contains two independent read-only sources. */
  readonly parallelRead?: WorkerEvidenceParallelGroup;
  observe(
    owner: AgentCommitOwner,
    read: DeadlineRead,
    live: () => boolean,
  ): Promise<object | undefined>;
  current(handle: object, owner: AgentCommitOwner): boolean;
  same(previous: object, fresh: object): boolean;
  release(handle: object): void;
}
/** The primary provider also sees the exact persisted state admitted by the
 * receipt. Independent sources continue to own their separate reads. */
export interface AgentWorkerPrimaryDomainProvider extends AgentWorkerDomainProvider {
  observe(
    owner: AgentCommitOwner,
    read: DeadlineRead,
    live: () => boolean,
    committedState?: TabMediaState,
    dockPublicationId?: string,
  ): Promise<object | undefined>;
}
/** Worker-private FIFO owner, never supplied by a message or provider result.
 * A completed READ scope and a new CHECK scope are distinct source leases. */
export interface AgentWorkerReadScopes {
  captureTabStateScope(tabId: number): object | undefined;
  isTabStateScopeCurrent(scope: object): boolean;
  /** Check both scopes and the continuation between their distinct read windows. */
  sameTabStateScopes(previous: object, fresh: object): boolean;
  /** End synchronous observation while the opaque scope stays owned until settlement. */
  retireTabStateScope?(scope: object): void;
  releaseTabStateScope(scope: object): void;
}
/** Persisted capture ownership is independent of the tab FIFO and domain provider. */
export interface AgentWorkerCaptureHistory {
  observe(live: () => boolean): Promise<CaptureSessionHistoryObservation | undefined>;
  current(handle: CaptureSessionHistoryObservation): boolean;
  same(
    previous: CaptureSessionHistoryObservation,
    fresh: CaptureSessionHistoryObservation,
  ): boolean;
  release(handle: CaptureSessionHistoryObservation): void;
}
interface WorkerEvidenceSource {
  source: AgentWorkerDomainProvider;
  handles: object[];
  parallelRead: WorkerEvidenceParallelGroup | undefined;
}
interface WorkerDomainEntry {
  request: AgentWorkerDomainReadRequest;
  runtimeId: string;
  provider: AgentWorkerPrimaryDomainProvider;
  scopeOwner: AgentWorkerReadScopes;
  documentProbe: AgentActiveTopDocumentProbe | undefined;
  captureSource: AgentWorkerCaptureHistory | undefined;
  downloadSource: AgentWorkerDomainProvider | undefined;
  additionalSources: readonly AgentWorkerDomainProvider[] | undefined;
  evidenceSources: WorkerEvidenceSource[];
  parallelEvidence: ReadonlyMap<WorkerEvidenceParallelGroup, readonly WorkerEvidenceSource[]>;
  owner?: AgentCommitOwner;
  documentOrigin?: number;
  mainPending?: boolean;
  consumedMain?: {
    request: AgentMainCertificateRequest;
    observation: AgentMainCertificateObservation;
  };
  id?: string;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
  inUse: boolean;
  consumed: boolean;
  retired: boolean;
  retiringScopes?: true;
  pending: number;
  handles: object[];
  scopes: object[];
  captures: CaptureSessionHistoryObservation[];
}

interface Dependencies {
  readOwner(
    sender: chrome.runtime.MessageSender,
    publication: AgentStateCommitPublication,
    expected: Expectations,
    onPairingWait?: (wait: AgentPairingWait) => void,
  ): Promise<AgentCommitOwnerView | undefined>;
  sourceGeneration(tabId: number): number | undefined;
  readBarrier<T>(tabId: number, operation: () => Promise<T>): Promise<T>;
  readProof?: typeof readPersistedTabStateProof;
  receipts?: ReturnType<typeof createAgentCommitReceipts>;
  /** Elapsed proof deadline (at most 250 ms); tests may shorten it. */
  deadlineMs?: number;
  /** Monotonic elapsed-time source. Defaults to performance.now; no wall-clock fallback. */
  now?: () => number;
  /** Optional read-only native observation; never installs or reactivates an Agent. */
  probeMain?: AgentMainCertificateProbe;
  watchConsumedMain?: (tabId: number) => { current(): boolean; release(): void } | undefined;
  workerDomains?: AgentWorkerPrimaryDomainProvider;
  /** Native active top frame, independent of the tab URL and local frame map. */
  probeWorkerDocument?: AgentActiveTopDocumentProbe;
  /** Mandatory for Worker READ/CHECK, independent of ordinary state receipts. */
  workerReadScopes?: AgentWorkerReadScopes;
  workerCaptureHistory?: AgentWorkerCaptureHistory;
  workerDownloadHistory?: AgentWorkerDomainProvider;
  /** Separate private sources augment, but cannot replace, the complete Worker provider. */
  workerEvidenceSources?: readonly AgentWorkerDomainProvider[];
}

const MAX_PROOF_OPERATIONS = 16;
const MAX_WORKER_EVIDENCE_SOURCES = 16;
type DeadlineRead = <T>(operation: () => Promise<T>) => Promise<T | undefined>;
const same = (a: unknown, b: unknown): boolean => {
  try {
    return sameSessionSnapshot(a, b, { allowUndefined: true, ignoreObjectKeyOrder: true });
  } catch {
    return false;
  }
};

const sameOwnerView = (left: AgentCommitOwnerView, right: AgentCommitOwnerView): boolean =>
  sameCanonicalAgentCommitOwnerView(left, right) ?? same(left, right);

// Only owners already copied and validated by this coordinator can reach a
// Worker provider. Keep each provider's mutable copy independent.
const copyValidatedOwner = (owner: AgentCommitOwner): AgentCommitOwner =>
  Object.assign(Object.create(null) as AgentCommitOwner, owner);

/** Read-only commit coordination. Native reads cannot be cancelled; timed-out
 * work keeps its admission slot until it really settles, never issues a late
 * receipt, and never holds the tab queue merely waiting for that late result.
 * A receipt is staged privately in the bounded store during the real commit;
 * it is not exposed until a later fresh read barrier proves it still current.
 * Clock checks also refuse late results before a timer can dispatch. This is
 * an observed elapsed deadline, not preemption or a physical response-time cap.
 * This is only the Worker half of a future History quieting decision. */
export function createAgentStateCommitCoordinator(dependencies: Dependencies) {
  const deadlineMs = dependencies.deadlineMs ?? 250;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 250)
    throw new Error('Invalid Agent commit deadline');
  const receipts = dependencies.receipts ?? createAgentCommitReceipts();
  const readProof = dependencies.readProof ?? readPersistedTabStateProof;
  const now = dependencies.now ?? (() => performance.now());
  let lastClock: number | undefined;
  // An unreliable monotonic source disables only this optional coordinator
  // until the Worker restarts; it cannot silently acquire a wall-clock fallback.
  let clockFailed = false;
  const readClock = (): number | undefined => {
    if (clockFailed) return undefined;
    try {
      const value = now();
      if (
        typeof value !== 'number' ||
        !Number.isFinite(value) ||
        value < 0 ||
        (lastClock !== undefined && value < lastClock)
      ) {
        clockFailed = true;
        return undefined;
      }
      lastClock = value;
      return value;
    } catch {
      clockFailed = true;
      return undefined;
    }
  };
  const beforeDeadline = (deadline: number): boolean => {
    const observed = readClock();
    return observed !== undefined && observed < deadline;
  };
  const active = new Set<number>();
  const flights = new Map<number, object>();
  const candidates = new WeakMap<
    AgentCommitCandidate,
    {
      receipt: NonNullable<ReturnType<typeof receipts.issue>>;
      publication: AgentStateCommitPublication;
    }
  >();
  const latestCandidates = new Map<number, AgentCommitCandidate>();
  let workerDomainEntries: Map<number, WorkerDomainEntry> | undefined;
  let workerDomainUsedIds: Set<string> | undefined;
  let workerDomainDisabled = false;
  const releaseProviderHandles = ({
    source,
    handles,
  }: Pick<WorkerEvidenceSource, 'source' | 'handles'>): void => {
    for (const handle of [...handles]) {
      try {
        source.release(handle);
        handles.splice(handles.indexOf(handle), 1);
      } catch {
        workerDomainDisabled = true;
      }
    }
  };
  const releaseWorkerDomainEntry = (entry: WorkerDomainEntry): void => {
    if (entry.inUse || entry.pending !== 0 || entry.retiringScopes) return;
    releaseProviderHandles({ source: entry.provider, handles: entry.handles });
    for (const scope of [...entry.scopes]) {
      try {
        entry.scopeOwner.releaseTabStateScope(scope);
        entry.scopes.splice(entry.scopes.indexOf(scope), 1);
      } catch {
        workerDomainDisabled = true;
      }
    }
    for (const capture of [...entry.captures]) {
      try {
        entry.captureSource!.release(capture);
        entry.captures.splice(entry.captures.indexOf(capture), 1);
      } catch {
        workerDomainDisabled = true;
      }
    }
    for (const source of entry.evidenceSources) releaseProviderHandles(source);
    if (
      entry.pending === 0 &&
      entry.handles.length === 0 &&
      entry.scopes.length === 0 &&
      entry.captures.length === 0 &&
      entry.evidenceSources.every(({ handles }) => handles.length === 0) &&
      workerDomainEntries?.get(entry.request.receipt.tabId) === entry
    )
      workerDomainEntries.delete(entry.request.receipt.tabId);
  };
  const retireWorkerReadScope = (entry: WorkerDomainEntry, scope: object): void => {
    try {
      entry.scopeOwner.retireTabStateScope?.(scope);
    } catch {
      workerDomainDisabled = true;
    }
  };
  const retireWorkerDomainEntry = (entry: WorkerDomainEntry): void => {
    const firstRetirement = !entry.retired;
    entry.retired = true;
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      delete entry.timer;
    }
    if (firstRetirement) {
      // Retire the native observation now but keep the opaque scope reserved.
      // In-flight providers may still return a borrowed handle.
      entry.retiringScopes = true;
      for (const scope of entry.scopes) retireWorkerReadScope(entry, scope);
      delete entry.retiringScopes;
    }
    releaseWorkerDomainEntry(entry);
  };
  const alreadyRetained = (entry: WorkerDomainEntry, handle: object): boolean =>
    entry.handles.includes(handle) ||
    entry.scopes.includes(handle) ||
    entry.captures.some((capture) => capture === handle) ||
    entry.evidenceSources.some(({ handles }) => handles.includes(handle));
  function retainWorkerEvidence<T extends object>(
    entry: WorkerDomainEntry,
    retained: T[],
    observe: () => Promise<T | undefined>,
    live: () => boolean,
  ): Promise<T | undefined> {
    if (!live()) return Promise.resolve(undefined);
    entry.pending++;
    let task: Promise<T | undefined>;
    try {
      task = observe();
    } catch (error) {
      entry.pending--;
      throw error;
    }
    return Promise.resolve(task)
      .then((handle) => {
        if (handle && typeof handle === 'object') {
          // Keep the original release owner when another source borrows its handle.
          if (alreadyRetained(entry, handle)) return undefined;
          retained.push(handle);
          if (!live()) {
            retireWorkerDomainEntry(entry);
            return undefined;
          }
        }
        return handle;
      })
      .finally(() => {
        entry.pending--;
        if (entry.retired && !entry.inUse) releaseWorkerDomainEntry(entry);
      });
  }
  const retireWorkerDomainTab = (tabId: number): void => {
    const entry = workerDomainEntries?.get(tabId);
    if (entry) retireWorkerDomainEntry(entry);
  };
  const retireWorkerDomains = (): void => {
    for (const entry of workerDomainEntries?.values() ?? []) retireWorkerDomainEntry(entry);
  };

  const invalidateTab = (tabId: number): void => {
    retireWorkerDomainTab(tabId);
    flights.delete(tabId);
    receipts.invalidateTab(tabId);
    const candidate = latestCandidates.get(tabId);
    if (candidate) candidates.delete(candidate);
    latestCandidates.delete(tabId);
  };

  const sweepWorkerDomains = (): void => {
    const clock = readClock();
    for (const entry of workerDomainEntries?.values() ?? [])
      if (clock === undefined || clock >= entry.until) retireWorkerDomainEntry(entry);
  };
  const current = (tabId: number, generation: number): boolean =>
    dependencies.sourceGeneration(tabId) === generation;
  const refuseReceipt = (receipt: { tabId: number; sourceGeneration: number }): void => {
    // A late failed request must not invalidate a later publication's receipt.
    if (current(receipt.tabId, receipt.sourceGeneration)) invalidateTab(receipt.tabId);
  };
  const bounded = async <T>(
    tabId: number,
    operation: (live: () => boolean, read: DeadlineRead) => Promise<T | undefined>,
    startedAt?: number,
    maximumMs = deadlineMs,
    signal?: AbortSignal,
  ): Promise<T | undefined> => {
    if (signal?.aborted || active.has(tabId) || active.size >= MAX_PROOF_OPERATIONS) return undefined;
    const started = startedAt ?? readClock();
    if (started === undefined) return undefined;
    const duration = Math.min(maximumMs, deadlineMs);
    const deadline = started + duration;
    if (!Number.isFinite(deadline) || deadline <= started) return undefined;
    active.add(tabId);
    const flight = {};
    flights.set(tabId, flight);
    let live = true,
      timer: ReturnType<typeof setTimeout> | undefined;
    let pendingReads = 0,
      workSettled = false,
      decisionFinished = false;
    let expire!: (value: undefined) => void;
    const expired = new Promise<undefined>((resolve) => {
      expire = resolve;
    });
    const expireWork = (): void => {
      live = false;
      expire(undefined);
    };
    const withinDeadline = (): boolean => {
      if (beforeDeadline(deadline)) return true;
      expireWork();
      return false;
    };
    const isLive = (): boolean => live && flights.get(tabId) === flight && withinDeadline();
    const release = (): void => {
      // Releasing the queue is not cancelling native work. Keep its admission
      // charged until every actual native operation has really settled.
      if (decisionFinished && workSettled && pendingReads === 0) {
        active.delete(tabId);
        if (flights.get(tabId) === flight) flights.delete(tabId);
      }
    };
    const read: DeadlineRead = async (nativeOperation) => {
      if (!isLive()) return undefined;
      pendingReads++;
      const native = Promise.resolve().then(() => (isLive() ? nativeOperation() : undefined));
      const settled = (): void => {
        pendingReads--;
        release();
      };
      void native.then(settled, settled);
      const result = await Promise.race([native, expired]);
      return isLive() ? result : undefined;
    };
    const work = Promise.resolve()
      .then(() => operation(isLive, read))
      .then((result) => {
        if (result === undefined || isLive()) return result;
        if (flights.get(tabId) === flight) invalidateTab(tabId);
        return undefined;
      })
      .catch(() => undefined)
      .finally(() => {
        workSettled = true;
        release();
      });
    try {
      signal?.addEventListener('abort', expireWork, { once: true });
      timer = setTimeout(expireWork, duration);
      const result = await Promise.race([work, expired]);
      if (result === undefined || (signal?.aborted !== true && withinDeadline())) return result;
      if (flights.get(tabId) === flight) invalidateTab(tabId);
      return undefined;
    } finally {
      live = false;
      decisionFinished = true;
      signal?.removeEventListener('abort', expireWork);
      if (timer !== undefined) clearTimeout(timer);
      release();
    }
  };

  const workerDomainRuntimeId = (): string | undefined => {
    try {
      const value = globalThis.chrome?.runtime?.id;
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    } catch {
      return;
    }
  };
  const workerEvidenceSourceListCurrent = (entry: WorkerDomainEntry): boolean => {
    const current = dependencies.workerEvidenceSources;
    if (
      current !== entry.additionalSources ||
      dependencies.workerDownloadHistory !== entry.downloadSource
    )
      return false;
    const offset = entry.downloadSource ? 1 : 0;
    return (
      (current?.length ?? 0) + offset === entry.evidenceSources.length &&
      entry.evidenceSources.every(
        ({ source, parallelRead }, i) =>
          source.parallelRead === parallelRead && (i < offset || current?.[i - offset] === source),
      )
    );
  };
  const workerDomainRequestCurrent = (
    sender: chrome.runtime.MessageSender,
    entry: WorkerDomainEntry,
    live: () => boolean,
  ): boolean => {
    const clock = readClock();
    return (
      !workerDomainDisabled &&
      !entry.retired &&
      clock !== undefined &&
      clock < entry.until &&
      live() &&
      workerDomainRuntimeId() === entry.runtimeId &&
      agentWorkerDomainSenderMatches(sender, entry.request, entry.runtimeId) &&
      current(entry.request.receipt.tabId, entry.request.receipt.sourceGeneration) &&
      dependencies.workerDomains === entry.provider &&
      dependencies.workerReadScopes === entry.scopeOwner &&
      dependencies.probeWorkerDocument === entry.documentProbe &&
      dependencies.workerCaptureHistory === entry.captureSource &&
      workerEvidenceSourceListCurrent(entry)
    );
  };
  const workerScopesCurrent = (entry: WorkerDomainEntry): boolean => {
    const fresh = entry.scopes.at(-1);
    if (!fresh) return false;
    if (entry.scopes.length === 1) return entry.scopeOwner.isTabStateScopeCurrent(fresh);
    return (
      entry.scopes.length === 2 && entry.scopeOwner.sameTabStateScopes(entry.scopes[0]!, fresh)
    );
  };
  const workerCapturesCurrent = (entry: WorkerDomainEntry): boolean => {
    const source = entry.captureSource;
    if (!source) return true;
    const [previous, fresh] = entry.captures;
    return (
      (!previous || source.current(previous)) &&
      (!fresh || (source.current(fresh) && source.same(previous!, fresh)))
    );
  };
  const workerEvidenceSourceCurrent = (
    { source, handles }: WorkerEvidenceSource,
    windows: number,
    owner: AgentCommitOwner,
  ): boolean => {
    const [previous, fresh] = handles;
    return (
      handles.length === windows &&
      !!previous &&
      source.current(previous, copyValidatedOwner(owner)) &&
      (windows === 1 ||
        (!!fresh &&
          source.current(fresh, copyValidatedOwner(owner)) &&
          source.same(previous, fresh)))
    );
  };
  const workerIndependentEvidenceCurrent = (entry: WorkerDomainEntry, owner: AgentCommitOwner) =>
    entry.evidenceSources.every((source) =>
      workerEvidenceSourceCurrent(source, entry.scopes.length, owner),
    );
  const workerEvidenceCurrent = (entry: WorkerDomainEntry, owner: AgentCommitOwner): boolean =>
    workerScopesCurrent(entry) &&
    (!entry.captureSource ||
      (entry.captures.length === entry.scopes.length && workerCapturesCurrent(entry))) &&
    workerIndependentEvidenceCurrent(entry, owner) &&
    workerEvidenceSourceListCurrent(entry);
  const workerDomainWindow = async (
    sender: chrome.runtime.MessageSender,
    entry: WorkerDomainEntry,
    previous: object | undefined,
    live: () => boolean,
    read: DeadlineRead,
  ): Promise<AgentCommitOwner | undefined> => {
    const request = entry.request,
      { receipt, publication } = request;
    if (!workerDomainRequestCurrent(sender, entry, live)) return;
    if (
      entry.scopes.length !== (previous ? 1 : 0) ||
      (entry.captureSource && entry.captures.length !== entry.scopes.length) ||
      entry.evidenceSources.some(({ handles }) => handles.length !== entry.scopes.length)
    )
      return;
    const scope = entry.scopeOwner.captureTabStateScope(receipt.tabId);
    if (!scope || typeof scope !== 'object' || alreadyRetained(entry, scope)) return;
    entry.scopes.push(scope);
    if (entry.retired) {
      retireWorkerReadScope(entry, scope);
      return;
    }
    const base = () =>
      workerDomainRequestCurrent(sender, entry, live) &&
      workerScopesCurrent(entry) &&
      workerCapturesCurrent(entry);
    const fence = async (
      expected?: AgentCommitOwnerView,
    ): Promise<
      | {
          view: AgentCommitOwnerView;
          receiptWindow: NonNullable<ReturnType<typeof receipts.captureReadWindow>>;
        }
      | undefined
    > => {
      if (!base()) return;
      const before = await read(() => dependencies.readOwner(sender, publication, receipt));
      if (
        !base() ||
        !before ||
        !readAgentCommitOwner(before.owner) ||
        (expected && !sameOwnerView(expected, before))
      )
        return;
      const proof = await read(() => readProof(receipt.tabId));
      if (!base() || !proof?.complete) return;
      const after = await read(() => dependencies.readOwner(sender, publication, receipt));
      if (
        !base() ||
        !after ||
        !sameOwnerView(before, after) ||
        (expected && !sameOwnerView(expected, after))
      )
        return;
      const receiptWindow = receipts.captureReadWindow(
        receipt,
        after.owner,
        proof.state,
        after.frames,
        proof.identity,
      );
      if (!receiptWindow || !base()) return;
      return { view: after, receiptWindow };
    };
    const baseline = await fence();
    if (!baseline || !base()) return;
    const exactOwner = readAgentCommitOwner(baseline.view.owner);
    if (!exactOwner || (entry.owner && !same(entry.owner, exactOwner))) return;
    const local = () => base() && baseline.receiptWindow.current();
    const ownerCopy = () => copyValidatedOwner(exactOwner);
    if (previous && !entry.provider.current(previous, ownerCopy())) return;
    const guardedRead: DeadlineRead = async (operation) => {
      if (!local()) return;
      const before = await read(() => dependencies.readOwner(sender, publication, receipt));
      if (!local() || !before || !sameOwnerView(baseline.view, before)) return;
      const value = await read(operation);
      if (!local()) return;
      const after = await read(() => dependencies.readOwner(sender, publication, receipt));
      if (!local() || !after || !sameOwnerView(baseline.view, after)) return;
      return value;
    };
    const documentProbe = entry.documentProbe;
    let documentOrigin: number | undefined;
    if (documentProbe) {
      documentOrigin = await documentProbe(ownerCopy(), guardedRead, local);
      if (
        documentOrigin === undefined ||
        !Number.isFinite(documentOrigin) ||
        documentOrigin < 0 ||
        Object.is(documentOrigin, -0) ||
        (previous && !Object.is(documentOrigin, entry.documentOrigin)) ||
        !local()
      )
        return;
    }
    const handle = await read(() =>
      retainWorkerEvidence(
        entry,
        entry.handles,
        () =>
          entry.provider.observe(
            ownerCopy(),
            guardedRead,
            local,
            baseline.receiptWindow.state,
            ...(entry.request.dockPublicationId
              ? ([entry.request.dockPublicationId] as const)
              : []),
          ),
        local,
      ),
    );
    if (
      !local() ||
      !handle ||
      typeof handle !== 'object' ||
      handle === previous ||
      !entry.provider.current(handle, ownerCopy()) ||
      (previous &&
        (!entry.provider.current(previous, ownerCopy()) ||
          !entry.provider.same(previous, handle))) ||
      !local()
    )
      return;
    const primaryCurrent = () =>
      entry.provider.current(handle, ownerCopy()) &&
      (!previous ||
        (entry.provider.current(previous, ownerCopy()) && entry.provider.same(previous, handle)));
    const observeEvidence = async (evidence: WorkerEvidenceSource): Promise<boolean> => {
      const { source, handles } = evidence;
      const retained = handles[0];
      // A source can become temporarily non-current during its own native reads.
      // Check its retained handle around those reads, outside live().
      if (retained && !source.current(retained, ownerCopy())) return false;
      const observed = await read(() =>
        retainWorkerEvidence(
          entry,
          handles,
          () => source.observe(ownerCopy(), guardedRead, local),
          local,
        ),
      );
      return (
        !!observed &&
        typeof observed === 'object' &&
        workerEvidenceSourceCurrent(evidence, entry.scopes.length, exactOwner) &&
        local()
      );
    };
    for (const evidence of entry.evidenceSources) {
      if (evidence.parallelRead === undefined) {
        if (!(await observeEvidence(evidence))) return;
        continue;
      }
      const pair = entry.parallelEvidence.get(evidence.parallelRead);
      if (!pair) return;
      if (evidence !== pair[0]) continue;
      // Each pair finishes inside this FIFO window before the next source starts.
      // The original guard and retention paths still own each late settlement.
      const results = await Promise.allSettled(pair.map(observeEvidence));
      if (
        !results.every((result) => result.status === 'fulfilled' && result.value) ||
        !pair.every((source) =>
          workerEvidenceSourceCurrent(source, entry.scopes.length, exactOwner),
        ) ||
        !local()
      )
        return;
    }
    const final = await fence(baseline.view);
    if (
      !final ||
      !local() ||
      !primaryCurrent() ||
      !workerIndependentEvidenceCurrent(entry, exactOwner) ||
      !local()
    )
      return;
    const finalOwner = readAgentCommitOwner(final.view.owner);
    if (!finalOwner) return;
    const captureSource = entry.captureSource;
    if (captureSource) {
      // Read the locked capture body and markers in this same FIFO window,
      // after other domains. Retain even a late handle before a guard drops it.
      const capture = await guardedRead(() =>
        retainWorkerEvidence(entry, entry.captures, () => captureSource.observe(local), local),
      );
      if (!capture || !workerEvidenceCurrent(entry, finalOwner) || !primaryCurrent() || !local())
        return;
    }
    if (documentProbe) {
      // Capture and the other independent domains can await native work. A
      // same-URL document replacement can precede the local tab notifications.
      const closingOrigin = await documentProbe(ownerCopy(), guardedRead, local);
      if (
        documentOrigin === undefined ||
        !Object.is(closingOrigin, documentOrigin) ||
        !local() ||
        !primaryCurrent() ||
        !workerEvidenceCurrent(entry, finalOwner) ||
        !local()
      )
        return;
      entry.documentOrigin = documentOrigin;
    }
    if (previous && entry.consumedMain) {
      // The joined MAIN read happened outside this CHECK window. Confirm its
      // exact source again before certifying the retained Worker observation.
      const { request: mainRequest, observation } = entry.consumedMain;
      const probe = dependencies.probeMain;
      if (!probe) return;
      const watch = dependencies.watchConsumedMain?.(receipt.tabId);
      if (!watch) return;
      try {
        const mainCurrent = () => local() && watch.current() && primaryCurrent();
        if (!mainCurrent()) return;
        const observed = await probe(ownerCopy(), mainRequest, guardedRead, mainCurrent);
        if (
          !observed ||
          !same(observed, observation) ||
          !mainCurrent() ||
          !workerEvidenceCurrent(entry, finalOwner)
        )
          return;
      } finally {
        watch.release();
      }
    }
    entry.owner = finalOwner;
    return entry.owner;
  };

  async function confirmDocumentWrite(
    committed: TabMediaState,
    publicationValue: AgentStateCommitPublication,
    binding: { documentId: string; generation: number; epoch: number },
    ownsWrite: () => boolean,
    getNativeTab: () => Promise<chrome.tabs.Tab>,
    budgetMs: number,
  ): Promise<boolean> {
    const probeDocument = dependencies.probeWorkerDocument;
    const captured = captureAgentCommittedState(committed);
    const publication = readAgentStateCommitPublication(publicationValue);
    if (!probeDocument || !publication || !captured || captured.state.status !== 'ready')
      return false;
    const { tabId, pageUrl, mediaEpoch } = captured.state;
    const { documentId, generation, epoch } = binding;
    const owner = readAgentCommitOwner({
      schema: 'foxfetch-agent-commit-owner', version: 1, tabId, frameId: 0, documentId,
      pageUrl, mediaEpoch, navigationEpoch: epoch, routeGeneration: epoch,
      sourceGeneration: generation, agentOwner: publication.agentOwner,
      publicationId: publication.publicationId,
    });
    const currentWrite = () => current(tabId, generation) && ownsWrite();
    if (!owner || !currentWrite()) return false;
    const exactTab = (tab: chrome.tabs.Tab | undefined) => tab?.id === tabId &&
      tab.url === pageUrl && tab.active === false && tab.status === 'complete' &&
      tab.pendingUrl === undefined;
    const confirmed = await bounded(tabId, (live, read) =>
      read(() => dependencies.readBarrier(tabId, async () => {
        const valid = () => live() && currentWrite();
        if (!valid() || !exactTab(await read(getNativeTab)) || !valid()) return;
        const proof = await read(() => readProof(tabId));
        if (!valid() || !proof?.complete || proof.identity.format !== 'catalog') return;
        const storedOwner = proof.identity.head.owner;
        if (storedOwner.tabId !== tabId || storedOwner.documentId !== documentId ||
            storedOwner.pageUrl !== pageUrl || storedOwner.mediaEpoch !== mediaEpoch ||
            !same(captured.state, proof.state)) return;
        if ((await probeDocument(owner, read, valid)) === undefined || !valid()) return;
        if (!exactTab(await read(getNativeTab)) || !valid()) return;
        return true;
      })), undefined, budgetMs);
    return confirmed === true && currentWrite();
  }

  return {
    /** Two-window local evidence only. BG/Agent integration is a separate caller. */
    async readWorkerDomain(
      sender: chrome.runtime.MessageSender,
      value: unknown,
    ): Promise<AgentWorkerDomainReply> {
      const request = readAgentWorkerDomainRequest(value);
      if (!request || request.type !== 'AGENT_WORKER_DOMAIN_READ') return agentWorkerDomainResync();
      sweepWorkerDomains();
      const provider = dependencies.workerDomains,
        scopeOwner = dependencies.workerReadScopes,
        runtimeId = workerDomainRuntimeId(),
        started = readClock();
      if (
        workerDomainDisabled ||
        !provider ||
        !scopeOwner ||
        !runtimeId ||
        started === undefined ||
        !agentWorkerDomainSenderMatches(sender, request, runtimeId)
      )
        return agentWorkerDomainResync(request.requestId);
      let entry: WorkerDomainEntry | undefined,
        success = false;
      try {
        workerDomainEntries ??= new Map();
        workerDomainUsedIds ??= new Set();
        if (
          workerDomainUsedIds.size >= 4096 ||
          workerDomainEntries.size >= 8 ||
          workerDomainEntries.has(request.receipt.tabId) ||
          !Number.isFinite(started + 1000) ||
          started + 1000 <= started
        )
          return agentWorkerDomainResync(request.requestId);
        const captureSource = dependencies.workerCaptureHistory;
        const downloadSource = dependencies.workerDownloadHistory;
        const additionalSources = dependencies.workerEvidenceSources;
        if (
          (additionalSources !== undefined && !Array.isArray(additionalSources)) ||
          (additionalSources?.length ?? 0) + (downloadSource ? 1 : 0) > MAX_WORKER_EVIDENCE_SOURCES
        )
          return agentWorkerDomainResync(request.requestId);
        const evidenceSources: WorkerEvidenceSource[] = [];
        const parallelEvidence = new Map<WorkerEvidenceParallelGroup, WorkerEvidenceSource[]>();
        const seen = new Set<object>(captureSource ? [provider, captureSource] : [provider]);
        const sources = downloadSource
          ? [downloadSource, ...(additionalSources ?? [])]
          : (additionalSources ?? []);
        for (const source of sources) {
          if (!source || typeof source !== 'object' || seen.has(source))
            return agentWorkerDomainResync(request.requestId);
          seen.add(source);
          const parallelRead = source.parallelRead;
          if (
            parallelRead !== undefined &&
            (source === downloadSource ||
              (parallelRead !== true &&
                parallelRead !== 'media-storage' &&
                parallelRead !== 'tab-network'))
          )
            return agentWorkerDomainResync(request.requestId);
          const evidence = { source, handles: [], parallelRead };
          evidenceSources.push(evidence);
          if (parallelRead !== undefined) {
            const pair = parallelEvidence.get(parallelRead);
            if (pair) pair.push(evidence);
            else parallelEvidence.set(parallelRead, [evidence]);
          }
        }
        for (const [group, pair] of parallelEvidence)
          if (
            pair.length !== 2 ||
            (group !== true &&
              evidenceSources.indexOf(pair[1]!) !== evidenceSources.indexOf(pair[0]!) + 1)
          )
            return agentWorkerDomainResync(request.requestId);
        entry = {
          request,
          runtimeId,
          provider,
          scopeOwner,
          documentProbe: dependencies.probeWorkerDocument,
          captureSource,
          downloadSource,
          additionalSources,
          evidenceSources,
          parallelEvidence,
          until: started + 1000,
          inUse: true,
          consumed: false,
          retired: false,
          pending: 0,
          handles: [],
          scopes: [],
          captures: [],
        };
        workerDomainEntries.set(request.receipt.tabId, entry);
        const owned = entry;
        const replyDeadline = started + deadlineMs;
        const owner = await bounded(
          request.receipt.tabId,
          (live, read) =>
            read(() =>
              dependencies.readBarrier(request.receipt.tabId, () =>
                workerDomainWindow(sender, owned, undefined, live, read),
              ),
            ),
          started,
        );
        if (
          !owner ||
          !workerDomainRequestCurrent(sender, entry, () => true) ||
          entry.handles.length !== 1 ||
          !provider.current(entry.handles[0]!, copyValidatedOwner(owner)) ||
          !workerEvidenceCurrent(entry, owner) ||
          !beforeDeadline(replyDeadline)
        )
          return agentWorkerDomainResync(request.requestId);
        const id = crypto.randomUUID();
        if (!validAgentCommitNonce(id) || workerDomainUsedIds.has(id))
          return agentWorkerDomainResync(request.requestId);
        workerDomainUsedIds.add(id);
        entry.id = id;
        const clock = readClock();
        if (clock === undefined || clock >= replyDeadline || clock >= entry.until)
          return agentWorkerDomainResync(request.requestId);
        entry.timer = setTimeout(() => retireWorkerDomainEntry(owned), entry.until - clock);
        // The retained observation lifetime never extends the original reply deadline.
        if (
          !workerDomainRequestCurrent(sender, entry, () => true) ||
          !workerEvidenceCurrent(entry, owner) ||
          !beforeDeadline(replyDeadline)
        )
          return agentWorkerDomainResync(request.requestId);
        success = true;
        return {
          schema: 'foxfetch-agent-worker-domain-reply',
          version: 1,
          status: 'observed',
          requestId: request.requestId,
          workerId: request.receipt.workerId,
          receipt: { ...request.receipt },
          observationId: id,
          ...(request.dockPublicationId && { dockPublicationId: request.dockPublicationId }),
        };
      } catch {
        return agentWorkerDomainResync(request.requestId);
      } finally {
        if (entry) {
          entry.inUse = false;
          if (!success) retireWorkerDomainEntry(entry);
          else if (entry.retired) releaseWorkerDomainEntry(entry);
        }
      }
    },
    async checkWorkerDomain(
      sender: chrome.runtime.MessageSender,
      value: unknown,
    ): Promise<AgentWorkerDomainReply> {
      const request = readAgentWorkerDomainRequest(value);
      if (!request || request.type !== 'AGENT_WORKER_DOMAIN_CHECK')
        return agentWorkerDomainResync();
      sweepWorkerDomains();
      const entry = workerDomainEntries?.get(request.receipt.tabId);
      if (
        !entry ||
        entry.id !== request.observationId ||
        entry.consumed ||
        entry.inUse ||
        entry.mainPending ||
        entry.retired ||
        request.requestId === entry.request.requestId ||
        !same(request.receipt, entry.request.receipt) ||
        !same(request.publication, entry.request.publication) ||
        !agentWorkerDomainSenderMatches(sender, request, entry.runtimeId)
      )
        return agentWorkerDomainResync(request.requestId);
      entry.consumed = true;
      entry.inUse = true;
      let started: number;
      try {
        const clock = readClock();
        if (clock === undefined) return agentWorkerDomainResync(request.requestId);
        started = clock;
        const previous = entry.handles[0];
        if (!previous) return agentWorkerDomainResync(request.requestId);
        const owner = await bounded(
          request.receipt.tabId,
          (live, read) =>
            read(() =>
              dependencies.readBarrier(request.receipt.tabId, () =>
                workerDomainWindow(sender, entry, previous, live, read),
              ),
            ),
          started,
        );
        const fresh = entry.handles.find((handle) => handle !== previous);
        if (
          !owner ||
          !workerDomainRequestCurrent(sender, entry, () => true) ||
          !entry.owner ||
          !same(entry.owner, owner) ||
          entry.handles.length !== 2 ||
          !fresh ||
          !entry.provider.current(previous, copyValidatedOwner(owner)) ||
          !entry.provider.current(fresh, copyValidatedOwner(owner)) ||
          !entry.provider.same(previous, fresh) ||
          !workerDomainRequestCurrent(sender, entry, () => true) ||
          !workerEvidenceCurrent(entry, owner)
        )
          return agentWorkerDomainResync(request.requestId);
      } catch {
        return agentWorkerDomainResync(request.requestId);
      } finally {
        entry.inUse = false;
        retireWorkerDomainEntry(entry);
      }
      if (workerDomainDisabled || !beforeDeadline(Math.min(started + deadlineMs, entry.until)))
        return agentWorkerDomainResync(request.requestId);
      return {
        schema: 'foxfetch-agent-worker-domain-reply',
        version: 1,
        status: 'current',
        requestId: request.requestId,
        workerId: request.receipt.workerId,
        receipt: { ...request.receipt },
      };
    },
    async releaseWorkerDomain(
      sender: chrome.runtime.MessageSender,
      value: unknown,
    ): Promise<AgentWorkerDomainReply> {
      const request = readAgentWorkerDomainRequest(value);
      if (!request || request.type !== 'AGENT_WORKER_DOMAIN_RELEASE')
        return agentWorkerDomainResync();
      sweepWorkerDomains();
      const entry = workerDomainEntries?.get(request.receipt.tabId);
      if (
        !entry ||
        entry.id !== request.observationId ||
        !same(request.receipt, entry.request.receipt) ||
        !same(request.publication, entry.request.publication) ||
        workerDomainRuntimeId() !== entry.runtimeId ||
        !agentWorkerDomainSenderMatches(sender, request, entry.runtimeId)
      )
        return agentWorkerDomainResync(request.requestId);
      retireWorkerDomainEntry(entry);
      return workerDomainDisabled
        ? agentWorkerDomainResync(request.requestId)
        : {
            schema: 'foxfetch-agent-worker-domain-reply',
            version: 1,
            status: 'released',
            requestId: request.requestId,
            workerId: request.receipt.workerId,
            receipt: { ...request.receipt },
          };
    },
    /** Runs in the state FIFO with the original mutation generation, after its
     * stored result and final document/media ownership checks are established. */
    async capture(
      sender: chrome.runtime.MessageSender,
      publicationValue: AgentStateCommitPublication,
      committed: TabMediaState,
      mutationGeneration: number | undefined,
      onPairingWait?: (wait: AgentPairingWait) => void,
      scope?: AgentCommitPublicationScope,
    ): Promise<AgentCommitCandidate | undefined> {
      if (mutationGeneration === undefined || (scope && !scope.current())) return undefined;
      const publication = readAgentStateCommitPublication(publicationValue);
      if (!publication) return undefined;
      const captured = captureAgentCommittedState(committed);
      if (!captured) return undefined;
      const { tabId, pageUrl, mediaEpoch } = captured.state;
      if (mediaEpoch === undefined || !current(tabId, mutationGeneration)) return undefined;
      return bounded(tabId, async (withinDeadline, read) => {
        const live = () => withinDeadline() && (!scope || scope.current());
        if (!live() || !current(tabId, mutationGeneration)) return undefined;
        let pairingWait: AgentPairingWait | undefined;
        const before = await read(() => onPairingWait
          ? dependencies.readOwner(sender, publication, { pageUrl, mediaEpoch }, (wait) => { pairingWait = wait; })
          : dependencies.readOwner(sender, publication, { pageUrl, mediaEpoch }));
        if (!live() || !current(tabId, mutationGeneration)) return undefined;
        if (!before) {
          if (pairingWait) onPairingWait?.(pairingWait);
          return undefined;
        }
        const proof = await read(() => readProof(tabId));
        if (!live() || !proof?.complete || !current(tabId, mutationGeneration)) return undefined;
        const after = await read(() =>
          dependencies.readOwner(sender, publication, { pageUrl, mediaEpoch }),
        );
        if (
          !live() ||
          !after ||
          !current(tabId, mutationGeneration) ||
          !sameOwnerView(before, after) ||
          !same(captured.state, proof.state)
        )
          return undefined;
        const owner = readAgentCommitOwner(after.owner);
        if (
          !owner ||
          owner.sourceGeneration !== mutationGeneration ||
          owner.tabId !== tabId ||
          owner.pageUrl !== pageUrl ||
          owner.mediaEpoch !== mediaEpoch ||
          owner.agentOwner !== publication.agentOwner ||
          owner.publicationId !== publication.publicationId
        )
          return undefined;
        const receipt = receipts.issue(
          owner,
          proof.state,
          () => after.frames,
          proof.identity,
          () => live() && current(tabId, mutationGeneration),
        );
        if (!receipt) return undefined;
        if (!live() || !current(tabId, mutationGeneration)) {
          refuseReceipt(receipt);
          return undefined;
        }
        const old = latestCandidates.get(tabId);
        if (old) candidates.delete(old);
        const handle: AgentCommitCandidate = Object.freeze({
          kind: 'foxfetch-agent-commit-candidate',
        });
        candidates.set(handle, { receipt, publication });
        latestCandidates.set(tabId, handle);
        return handle;
      }, undefined, deadlineMs, scope?.signal);
    },

    /** Consumes the opaque candidate after the original handler's restore await.
     * It never registers an Agent, fixes a route, writes state, scans or replays. */
    async finish(
      sender: chrome.runtime.MessageSender,
      handle: AgentCommitCandidate | undefined,
      publicationValue: AgentStateCommitPublication,
      scope?: AgentCommitPublicationScope,
    ): Promise<AgentStateCommitReply> {
      const publication = readAgentStateCommitPublication(publicationValue);
      const candidate = handle ? candidates.get(handle) : undefined;
      if (handle) candidates.delete(handle);
      if (!publication || !candidate || !same(publication, candidate.publication))
        return agentStateCommitResync(publication ?? {});
      const { receipt } = candidate;
      if (latestCandidates.get(receipt.tabId) === handle) latestCandidates.delete(receipt.tabId);
      const result = await bounded(receipt.tabId, (withinDeadline, read) => {
        const live = () => withinDeadline() && (!scope || scope.current());
        return read(() =>
          dependencies.readBarrier(receipt.tabId, async () => {
            if (!live() || !current(receipt.tabId, receipt.sourceGeneration)) return undefined;
            const before = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (!live() || !before || !current(receipt.tabId, receipt.sourceGeneration))
              return undefined;
            const proof = await read(() => readProof(receipt.tabId));
            if (!live() || !proof?.complete || !current(receipt.tabId, receipt.sourceGeneration))
              return undefined;
            const after = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (
              !live() ||
              !after ||
              !current(receipt.tabId, receipt.sourceGeneration) ||
              !sameOwnerView(before, after) ||
              !receipts.check(receipt, after.owner, proof.state, after.frames, proof.identity)
            )
              return undefined;
            if (!live() || !current(receipt.tabId, receipt.sourceGeneration)) return undefined;
            return receipt;
          }),
        );
      }, undefined, deadlineMs, scope?.signal);
      if (!result) {
        refuseReceipt(receipt);
        return agentStateCommitResync({ publicationId: publication.publicationId });
      }
      return {
        schema: 'foxfetch-agent-state-commit-reply',
        version: 1,
        status: 'committed',
        publicationId: publication.publicationId,
        receipt: { ...result },
      };
    },

    async check(
      sender: chrome.runtime.MessageSender,
      request: AgentStateCommitCheckRequest,
    ): Promise<AgentStateCommitReply> {
      const { receipt, publication, queryId } = request;
      const result = await bounded(receipt.tabId, (live, read) =>
        read(() =>
          dependencies.readBarrier(receipt.tabId, async () => {
            if (!live() || !current(receipt.tabId, receipt.sourceGeneration)) return undefined;
            const before = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (!live() || !before || !current(receipt.tabId, receipt.sourceGeneration))
              return undefined;
            const proof = await read(() => readProof(receipt.tabId));
            if (!live() || !proof?.complete || !current(receipt.tabId, receipt.sourceGeneration))
              return undefined;
            const after = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (
              !live() ||
              !after ||
              !current(receipt.tabId, receipt.sourceGeneration) ||
              !sameOwnerView(before, after) ||
              !receipts.check(receipt, after.owner, proof.state, after.frames, proof.identity)
            )
              return undefined;
            if (!live() || !current(receipt.tabId, receipt.sourceGeneration)) return undefined;
            return receipt;
          }),
        ),
      );
      if (!result) {
        refuseReceipt(receipt);
        return agentStateCommitResync({ queryId });
      }
      return {
        schema: 'foxfetch-agent-state-commit-reply',
        version: 1,
        status: 'current',
        queryId,
        receipt: { ...result },
      };
    },
    /** A pairing wait is not a commit receipt. Observe the exact saved body
     * and native owner during the original pairing window. */
    async confirmPairingWrite(
      committed: TabMediaState,
      publication: AgentStateCommitPublication,
      pairing: { documentId: string; generation: number; epoch: number; deadline: number },
      ownsPairing: () => boolean,
      getNativeTab: () => Promise<chrome.tabs.Tab>,
    ): Promise<boolean> {
      return confirmDocumentWrite(committed, publication, pairing,
        () => Date.now() < pairing.deadline && ownsPairing(), getNativeTab, pairing.deadline - Date.now());
    },
    confirmDocumentWrite,
    /** A fresh native document observation bound to this Worker's issued
     * receipt. This does not authorize History quieting or mutate business state. */
    async observeMainCertificate(
      sender: chrome.runtime.MessageSender,
      requestValue: unknown,
    ): Promise<AgentMainCertificateReply> {
      const request = readAgentMainCertificateRequest(requestValue);
      const probe = dependencies.probeMain;
      if (!request || !probe) return agentMainCertificateResync(request?.requestId);
      const { receipt, publication } = request;
      const entry = request.requireConsumedMain
        ? workerDomainEntries?.get(receipt.tabId)
        : undefined;
      const joined =
        entry?.id &&
        same(entry.request.receipt, receipt) &&
        same(entry.request.publication, publication)
          ? entry
          : undefined;
      if (joined && (joined.inUse || joined.consumed || joined.mainPending || joined.consumedMain))
        return agentMainCertificateResync(request.requestId);
      let consumedWatch: ReturnType<NonNullable<Dependencies['watchConsumedMain']>>;
      let runtimeId: unknown;
      try {
        runtimeId = globalThis.chrome?.runtime?.id;
      } catch {
        return agentMainCertificateResync(request.requestId);
      }
      const currentMain = (): boolean => {
        try {
          return (
            globalThis.chrome?.runtime?.id === runtimeId &&
            agentMainCertificateSenderMatches(sender, request, runtimeId) &&
            current(receipt.tabId, receipt.sourceGeneration) &&
            (!joined ||
              (!joined.inUse &&
                !joined.consumed &&
                workerDomainRequestCurrent(sender, joined, () => true))) &&
            (!consumedWatch || consumedWatch.current())
          );
        } catch {
          return false;
        }
      };
      if (!currentMain()) return agentMainCertificateResync(request.requestId);
      const started = readClock();
      if (started === undefined) return agentMainCertificateResync(request.requestId);
      if (request.requireConsumedMain) {
        try {
          consumedWatch = dependencies.watchConsumedMain?.(receipt.tabId);
        } catch {
          return agentMainCertificateResync(request.requestId);
        }
        if (!consumedWatch) return agentMainCertificateResync(request.requestId);
      }
      if (joined) joined.mainPending = true;
      const observe = (live: () => boolean, read: DeadlineRead) =>
        read(() =>
          dependencies.readBarrier(receipt.tabId, async () => {
            if (!live() || !currentMain()) return undefined;
            const before = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (!live() || !before || !currentMain()) return undefined;
            const initialProof = await read(() => readProof(receipt.tabId));
            if (
              !live() ||
              !initialProof?.complete ||
              !currentMain() ||
              !receipts.check(
                receipt,
                before.owner,
                initialProof.state,
                before.frames,
                initialProof.identity,
              )
            )
              return undefined;
            if (!live() || !currentMain()) return undefined;
            // Re-read the complete owner/frame view around each exact-document
            // native await, including a live view that changed before its
            // generation invalidation could arrive. Never recurse into check()
            // or acquire another mutation/read barrier from this callback.
            const guardedRead: AgentMainCertificateDeadlineRead = async (operation) => {
              if (!live() || !currentMain()) return undefined;
              const nativeBefore = await read(() =>
                dependencies.readOwner(sender, publication, receipt),
              );
              if (
                !live() ||
                !nativeBefore ||
                !currentMain() ||
                !sameOwnerView(before, nativeBefore)
              )
                return undefined;
              const value = await read(operation);
              if (!live() || !currentMain()) return undefined;
              const nativeAfter = await read(() =>
                dependencies.readOwner(sender, publication, receipt),
              );
              if (!live() || !nativeAfter || !currentMain() || !sameOwnerView(before, nativeAfter))
                return undefined;
              return value;
            };
            const raw = await read(() =>
              probe(before.owner, request, guardedRead, () => live() && currentMain()),
            );
            if (!live() || !raw || !currentMain()) return undefined;
            const observation = readAgentMainCertificateObservation(raw, before.owner, request);
            if (!observation || !live() || !currentMain()) return undefined;
            const proof = await read(() => readProof(receipt.tabId));
            if (!live() || !proof?.complete || !currentMain()) return undefined;
            const after = await read(() => dependencies.readOwner(sender, publication, receipt));
            if (
              !live() ||
              !after ||
              !currentMain() ||
              !sameOwnerView(before, after) ||
              !receipts.check(receipt, after.owner, proof.state, after.frames, proof.identity)
            )
              return undefined;
            if (!live() || !currentMain()) return undefined;
            return observation;
          }),
        );
      try {
        const result = await bounded(receipt.tabId, observe, started);
        if (!result || !currentMain() || !beforeDeadline(started + deadlineMs)) {
          refuseReceipt(receipt);
          return agentMainCertificateResync(request.requestId);
        }
        if (joined) joined.consumedMain = { request, observation: result };
        return {
          schema: 'foxfetch-agent-main-certificate-reply',
          version: 1,
          status: 'observed',
          requestId: request.requestId,
          receipt: { ...receipt },
          native: result.native,
          main: result.main,
        };
      } finally {
        if (joined) joined.mainPending = false;
        consumedWatch?.release();
      }
    },
    invalidateTab,
    clear(): void {
      retireWorkerDomains();
      flights.clear();
      receipts.clear();
      for (const handle of latestCandidates.values()) candidates.delete(handle);
      latestCandidates.clear();
    },
  };
}
