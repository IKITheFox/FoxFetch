import type { BilibiliPrivateHistoryBatchObservation } from './bilibili-private-history-batch';
import { readBilibiliHistoryEdgeBinding } from './bilibili-history-edge-binding';
import type {
  BilibiliHistorySigner,
  BilibiliHistoryVerifier,
} from './bilibili-history-attestation';

/** Static provenance/world privacy are properties
 * of the packaged entry paths, NOT facts established by markers, ACKs or IDs.
 * Only a verified batch can establish its static MAIN producer. Transport
 * state and verified batches do not authorize suppression of ordinary work.
 */
export interface BilibiliOwnedTransportObservation {
  readonly phase: 'cold' | 'pending' | 'connected' | 'terminal';
  readonly authority: 'unestablished';
  readonly delivery: 'ordinary';
  readonly reason: string;
  readonly sequence: number;
  readonly acknowledged: number;
  readonly candidateBatches: number;
  readonly receivedBatches: number;
  readonly acknowledgedBatches: number;
}

export interface BilibiliTransportedHistoryBatch {
  readonly authority: 'unestablished' | 'static-main-authenticated';
  readonly batch: BilibiliPrivateHistoryBatchObservation;
}

export interface BilibiliOwnedMainTransport {
  status(): BilibiliOwnedTransportObservation;
  checkpoint(): BilibiliOwnedTransportObservation;
  destroy(): void;
  /** Bounded diagnostic receipt only. No authority to change ordinary delivery. */
  observeOwnedBatch(input: unknown): void;
}

export interface BilibiliOwnedIsolatedTransport {
  readonly schema: 'foxfetch-bilibili-owned-notification-handle';
  readonly version: 1;
  readonly buildId: string;
  status(): BilibiliOwnedTransportObservation;
  ping(): boolean;
  subscribeBatches(
    consume: (observation: BilibiliTransportedHistoryBatch) => void,
  ): (() => void) | undefined;
  checkpoint(): BilibiliOwnedTransportObservation;
  destroy(): void;
}

/** Explicit native surface injection is for finite unit models. Production
 * static entries omit it; all Window/port constructors are read inside start.
 * These fields are capabilities, not runtime proofs that they are pristine.
 */
export interface BilibiliOwnedNativeSurface {
  windowRef: object;
  sourceRef?: object;
  MessageEventPrototype: object;
  EventPrototype: object;
  EventTargetPrototype: object;
  MessagePortPrototype: object;
  windowPostMessage: (...args: never[]) => unknown;
  isTrustedWindowMessage(event: unknown): boolean;
  createChannel(): { port1: object; port2: object };
}

type Callable = (...args: never[]) => unknown;
type Listener = (event: unknown) => void;
interface Intrinsics {
  windowRef: object;
  sourceRef: object;
  data(event: unknown): unknown;
  source(event: unknown): unknown;
  ports(event: unknown): unknown;
  isTrustedWindowMessage(event: unknown): boolean;
  stop(event: unknown): void;
  add(target: object, type: 'message' | 'pagehide', listener: Listener): void;
  remove(target: object, type: 'message' | 'pagehide', listener: Listener): void;
  post(port: object, data: string): void;
  start(port: object): void;
  close(port: object): void;
  transfer(data: string, port: object): void;
  createChannel(): { port1: object; port2: object };
}

// Captured before page execution in the MAIN static entry. Importing this leaf
// does not touch Window/Document, create a channel, install listeners or send.
const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const define = Object.defineProperty;
const ownKeys = Reflect.ownKeys;
const getPrototype = Object.getPrototypeOf;
const freeze = Object.freeze;
const create = Object.create;
const assign = Object.assign;
const plainPrototype = Object.prototype;
const hasOwn = Object.hasOwn;
const isArray = Array.isArray;
const is = Object.is;
const safeInteger = Number.isSafeInteger;
const number = Number;
const string = String;
const regexExec = RegExp.prototype.exec;
const startsWith = String.prototype.startsWith;
const endsWith = String.prototype.endsWith;
const slice = String.prototype.slice;
const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;
const MAX_OBSERVATIONS = 4096;
const SLOT = '__foxfetchBilibiliOwnedNotificationTransportV1__';
const HANDLE_SCHEMA = 'foxfetch-bilibili-owned-notification-handle';
const NAMESPACE = 'foxfetch-bilibili-owned-notification:';
const BUILD = /^foxfetch-media-agent-source-v1-[a-f0-9]{64}$/;
const MESSAGE = /^(READY|PING|ACK|BATCH_ACK):(0|[1-9][0-9]{0,15})$/;
// The optional suffix has bounded delimiter-free IDs and leaves legacy records intact.
const BATCH_MESSAGE =
  /^BATCH:([1-9][0-9]{0,3}):(0|[1-9][0-9]{0,15}):(0|[1-9][0-9]{0,15}):(0|[1-9][0-9]{0,15}):([01])(?::(push|replace):([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128}))?$/;
const BATCH_PACKET_LIMIT = 512;
const BATCH_TAG_LENGTH = 64;
const BATCH_TAG = /^[a-f0-9]{64}$/u;
const BATCH_KEYS = [
  'version',
  'kind',
  'ownerEpoch',
  'generation',
  'batchId',
  'routeCallbacks',
  'cachedReadyCallbacks',
] as const;
const BOUND_BATCH_KEYS = [...BATCH_KEYS, 'edge'] as const;
const HANDLE_KEYS = [
  'schema',
  'version',
  'buildId',
  'status',
  'ping',
  'subscribeBatches',
  'checkpoint',
  'destroy',
] as const;
const constructing = new WeakSet<object>();
const validBuild = (value: unknown): value is string =>
  typeof value === 'string' && !!apply(regexExec, BUILD, [value]);
const counter = (value: unknown): value is number =>
  typeof value === 'number' && safeInteger(value) && value >= 0 && !is(value, -0);
const object = (value: unknown): value is object => value !== null && typeof value === 'object';
const invoke = (method: Callable, receiver: unknown, args: unknown[]) =>
  apply(method, receiver, args);

function nativeMethod(target: object, key: string): Callable {
  const item = descriptor(target, key);
  if (!item || !hasOwn(item, 'value') || typeof item.value !== 'function')
    throw new Error('Missing native transport method');
  return item.value as Callable;
}

function browserSurface(): BilibiliOwnedNativeSurface | undefined {
  // Late/recovery code must NEVER call this constructor path. A loading state,
  // URL, token or public record would not establish static/fresh provenance.
  if (typeof window === 'undefined' || typeof MessageChannel !== 'function') return undefined;
  const Channel = MessageChannel;
  return {
    windowRef: window,
    MessageEventPrototype: MessageEvent.prototype,
    EventPrototype: Event.prototype,
    EventTargetPrototype: EventTarget.prototype,
    MessagePortPrototype: MessagePort.prototype,
    windowPostMessage: window.postMessage,
    // The native MessageEvent getter has already checked the event receiver.
    // Event.isTrusted is an unforgeable own property in the browser.
    isTrustedWindowMessage: (event) => (event as MessageEvent).isTrusted === true,
    createChannel: () => new Channel(),
  };
}

function capture(surface: BilibiliOwnedNativeSurface | undefined): Intrinsics | undefined {
  if (!surface) return undefined;
  try {
    const data = descriptor(surface.MessageEventPrototype, 'data')?.get as Callable | undefined;
    const ports = descriptor(surface.MessageEventPrototype, 'ports')?.get as Callable | undefined;
    const source = descriptor(surface.MessageEventPrototype, 'source')?.get as Callable | undefined;
    if (
      !data ||
      !ports ||
      !source ||
      typeof surface.windowPostMessage !== 'function' ||
      typeof surface.isTrustedWindowMessage !== 'function' ||
      typeof surface.createChannel !== 'function'
    )
      return undefined;
    const stop = nativeMethod(surface.EventPrototype, 'stopImmediatePropagation');
    const add = nativeMethod(surface.EventTargetPrototype, 'addEventListener');
    const remove = nativeMethod(surface.EventTargetPrototype, 'removeEventListener');
    const post = nativeMethod(surface.MessagePortPrototype, 'postMessage');
    const start = nativeMethod(surface.MessagePortPrototype, 'start');
    const close = nativeMethod(surface.MessagePortPrototype, 'close');
    const windowPost = surface.windowPostMessage;
    const isTrustedWindowMessage = surface.isTrustedWindowMessage;
    const makeChannel = surface.createChannel;
    const target = surface.windowRef;
    const sourceRef = surface.sourceRef ?? target;
    return freeze({
      windowRef: target,
      sourceRef,
      data: (event: unknown) => invoke(data, event, []),
      ports: (event: unknown) => invoke(ports, event, []),
      source: (event: unknown) => invoke(source, event, []),
      isTrustedWindowMessage,
      stop: (event: unknown) => {
        invoke(stop, event, []);
      },
      add: (receiver: object, type: 'message' | 'pagehide', listener: Listener) => {
        invoke(add, receiver, [type, listener, true]);
      },
      remove: (receiver: object, type: 'message' | 'pagehide', listener: Listener) => {
        invoke(remove, receiver, [type, listener, true]);
      },
      post: (port: object, value: string) => {
        invoke(post, port, [value]);
      },
      start: (port: object) => {
        invoke(start, port, []);
      },
      close: (port: object) => {
        invoke(close, port, []);
      },
      transfer: (value: string, port: object) => {
        invoke(windowPost, target, [value, '*', [port]]);
      },
      createChannel: () => invoke(makeChannel, surface, []) as { port1: object; port2: object },
    });
  } catch {
    return undefined;
  }
}

function readDataRecord(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (!object(value)) return undefined;
  const initialPrototype = getPrototype(value);
  if (initialPrototype !== plainPrototype && initialPrototype !== null) return undefined;
  const names = ownKeys(value);
  if (names.length !== keys.length) return undefined;
  const copy = create(null) as Record<string, unknown>;
  const seen: PropertyDescriptor[] = [];
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]!;
    let found = false;
    for (let candidate = 0; candidate < names.length; candidate++) {
      if (names[candidate] === key) {
        found = true;
        break;
      }
    }
    if (!found) return undefined;
    const item = descriptor(value, key);
    if (!item || !hasOwn(item, 'value') || !item.enumerable) return undefined;
    copy[key] = item.value as unknown;
    seen.push(item);
  }
  const after = ownKeys(value);
  if (getPrototype(value) !== initialPrototype || after.length !== names.length) return undefined;
  for (let index = 0; index < after.length; index++)
    if (after[index] !== names[index]) return undefined;
  for (let index = 0; index < keys.length; index++) {
    const item = descriptor(value, keys[index]!);
    const old = seen[index]!;
    if (
      !item ||
      !hasOwn(item, 'value') ||
      !is(item.value, old.value) ||
      item.enumerable !== old.enumerable ||
      item.writable !== old.writable ||
      item.configurable !== old.configurable
    )
      return undefined;
  }
  return copy;
}

interface BatchIdentity {
  ownerEpoch: number;
  generation: number;
  batchId: number;
}
function isNewerBatch(batch: BatchIdentity, previous: BatchIdentity | undefined): boolean {
  return (
    !previous ||
    batch.ownerEpoch > previous.ownerEpoch ||
    (batch.ownerEpoch === previous.ownerEpoch &&
      (batch.generation > previous.generation ||
        (batch.generation === previous.generation && batch.batchId > previous.batchId)))
  );
}

function observeBatch(input: unknown): BilibiliPrivateHistoryBatchObservation | undefined {
  try {
    const bound = object(input) && descriptor(input, 'edge') !== undefined;
    const batch = readDataRecord(input, bound ? BOUND_BATCH_KEYS : BATCH_KEYS);
    if (
      !batch ||
      batch.version !== 1 ||
      batch.kind !== 'history-batch-complete' ||
      !counter(batch.ownerEpoch) ||
      !counter(batch.generation) ||
      !counter(batch.batchId) ||
      batch.routeCallbacks !== 1 ||
      !counter(batch.cachedReadyCallbacks) ||
      (batch.cachedReadyCallbacks !== 0 && batch.cachedReadyCallbacks !== 1)
    )
      return undefined;
    const edge = bound ? readBilibiliHistoryEdgeBinding(batch.edge) : undefined;
    if (bound && !edge) return undefined;
    return {
      version: 1,
      kind: 'history-batch-complete',
      ownerEpoch: batch.ownerEpoch,
      generation: batch.generation,
      batchId: batch.batchId,
      routeCallbacks: 1,
      cachedReadyCallbacks: batch.cachedReadyCallbacks,
      ...(edge ? { edge } : {}),
    };
  } catch {
    return undefined;
  }
}

function lifecycle(intrinsics: Intrinsics | undefined, onTerminal?: () => void) {
  let phase: BilibiliOwnedTransportObservation['phase'] = 'cold';
  let reason = 'static-transport-not-started';
  let terminal = false,
    sequence = 0,
    acknowledged = 0,
    candidateBatches = 0,
    receivedBatches = 0,
    acknowledgedBatches = 0;
  let lastBatch: BatchIdentity | undefined;
  let port: object | undefined, listener: Listener | undefined;
  let watchingPageHide = false;
  const onPageHide: Listener = (event) => {
    const pagehide = event as Event | undefined;
    if (pagehide?.isTrusted === true && pagehide.currentTarget === intrinsics?.windowRef)
      fail('destroyed');
  };
  const status = (): BilibiliOwnedTransportObservation =>
    freeze({
      phase,
      reason,
      authority: 'unestablished',
      delivery: 'ordinary',
      sequence,
      acknowledged,
      candidateBatches,
      receivedBatches,
      acknowledgedBatches,
    });
  const close = () => {
    const previous = port,
      handler = listener;
    port = listener = undefined;
    if (!previous || !intrinsics) return;
    try {
      if (handler) intrinsics.remove(previous, 'message', handler);
    } catch {
      /* terminal cleanup only */
    }
    try {
      intrinsics.close(previous);
    } catch {
      /* no retry */
    }
  };
  const fail = (why: string) => {
    if (terminal) return;
    terminal = true;
    phase = 'terminal';
    reason = why;
    if (watchingPageHide) {
      watchingPageHide = false;
      try {
        intrinsics?.remove(intrinsics.windowRef, 'pagehide', onPageHide);
      } catch {
        /* terminal cleanup only */
      }
    }
    onTerminal?.();
    close();
  };
  return {
    status,
    fail,
    terminal: () => terminal,
    watchPageHide() {
      if (!intrinsics || terminal || watchingPageHide) return;
      watchingPageHide = true;
      intrinsics.add(intrinsics.windowRef, 'pagehide', onPageHide);
    },
    pending() {
      if (!terminal) {
        phase = 'pending';
        reason = 'awaiting-current-ack';
      }
    },
    connected() {
      if (!terminal) {
        phase = 'connected';
        reason = 'transport-observation-only';
      }
    },
    bind(value: object, callback: Listener) {
      if (terminal || !intrinsics) {
        try {
          intrinsics?.close(value);
        } catch {
          /* no retry */
        }
        throw new Error('Terminal transport');
      }
      port = value;
      listener = callback;
      intrinsics.add(value, 'message', callback);
      if (terminal) throw new Error('Transport ended during listener registration');
      intrinsics.start(value);
    },
    send(value: string) {
      if (terminal || !port || !intrinsics) throw new Error('No live endpoint');
      intrinsics.post(port, value);
    },
    sequence: () => sequence,
    acknowledged: () => acknowledged,
    next() {
      if (terminal || sequence === MAX_SEQUENCE) throw new Error('Terminal or exhausted transport');
      return ++sequence;
    },
    ack(value: number) {
      if (!terminal) acknowledged = value;
    },
    receivedBatches: () => receivedBatches,
    receiveBatch() {
      if (!terminal) receivedBatches++;
    },
    ackBatch(value: number) {
      if (!terminal) acknowledgedBatches = value;
    },
    checkpoint() {
      if (phase === 'pending') fail('checkpoint-without-current-ack');
      return status();
    },
    destroy() {
      fail('destroyed');
    },
    observeOwnedBatch(input: unknown) {
      if (terminal || candidateBatches === MAX_OBSERVATIONS) return;
      const candidate = observeBatch(input);
      if (!candidate || terminal || !isNewerBatch(candidate, lastBatch)) return;
      // Copied bounded scalars only. This monotonic observation watermark
      // rejects replay; it is not a source-owner authorization or consumer gate.
      lastBatch = candidate;
      candidateBatches++;
      return candidate;
    },
  };
}

function protocol(buildId: string) {
  const prefix = `${NAMESPACE}1:${buildId}:`;
  const payload = (value: unknown, limit = 256): string | undefined =>
    typeof value === 'string' && value.length <= limit && apply(startsWith, value, [prefix])
      ? apply(slice, value, [prefix.length])
      : undefined;
  return {
    handoff: `${prefix}HANDOFF`,
    possibleHandoff(value: unknown) {
      return (
        typeof value === 'string' &&
        value.length <= 256 &&
        apply(startsWith, value, [NAMESPACE]) &&
        apply(endsWith, value, [':HANDOFF'])
      );
    },
    packet: (type: 'PING' | 'ACK' | 'READY' | 'BATCH_ACK', sequence: number) =>
      `${prefix}${type}:${sequence}`,
    batch(sequence: number, value: BilibiliPrivateHistoryBatchObservation) {
      const record = `${prefix}BATCH:${sequence}:${value.ownerEpoch}:${value.generation}:${value.batchId}:${value.cachedReadyCallbacks}`;
      const edge = value.edge;
      return edge ? `${record}:${edge.navigationType}:${edge.fromId}:${edge.toId}` : record;
    },
    read(value: unknown): { type: string; sequence: number } | undefined {
      const raw = payload(value);
      if (raw === undefined) return;
      const match = apply(regexExec, MESSAGE, [raw]) as RegExpExecArray | null;
      if (!match) return undefined;
      const sequence = number(match[2]);
      return safeInteger(sequence) ? { type: match[1]!, sequence } : undefined;
    },
    readBatch(value: unknown):
      | {
          sequence: number;
          tag: string | undefined;
          packet: string;
          batch: BilibiliPrivateHistoryBatchObservation;
        }
      | undefined {
      if (typeof value !== 'string' || value.length > BATCH_PACKET_LIMIT + BATCH_TAG_LENGTH + 1)
        return;
      const delimiter = value.length - BATCH_TAG_LENGTH - 1;
      const tag =
        value[delimiter] === '.' ? (apply(slice, value, [delimiter + 1]) as string) : undefined;
      if (tag !== undefined && !apply(regexExec, BATCH_TAG, [tag])) return;
      const packet = tag === undefined ? value : (apply(slice, value, [0, delimiter]) as string);
      const raw = payload(packet, BATCH_PACKET_LIMIT);
      if (raw === undefined) return;
      const match = apply(regexExec, BATCH_MESSAGE, [raw]) as RegExpExecArray | null;
      if (!match || match[0] !== raw) return;
      const sequence = number(match[1]);
      const ownerEpoch = number(match[2]);
      const generation = number(match[3]);
      const batchId = number(match[4]);
      if (
        sequence > MAX_OBSERVATIONS ||
        !counter(ownerEpoch) ||
        !counter(generation) ||
        !counter(batchId)
      )
        return;
      const edge =
        match[6] === undefined
          ? undefined
          : readBilibiliHistoryEdgeBinding({
              navigationType: match[6],
              fromId: match[7],
              toId: match[8],
            });
      if (match[6] !== undefined && !edge) return;
      return {
        sequence,
        tag,
        packet,
        batch: freeze({
          version: 1,
          kind: 'history-batch-complete',
          ownerEpoch,
          generation,
          batchId,
          routeCallbacks: 1,
          cachedReadyCallbacks: match[5] === '1' ? 1 : 0,
          ...(edge ? { edge } : {}),
        }),
      };
    },
  };
}

function closePorts(intrinsics: Intrinsics, value: unknown): void {
  if (!isArray(value) || value.length > 4) return;
  for (let index = 0; index < value.length; index++) {
    const item = descriptor(value, string(index));
    if (item && hasOwn(item, 'value') && object(item.value))
      try {
        intrinsics.close(item.value);
      } catch {
        /* no retry */
      }
  }
}
function singlePort(value: unknown): object | undefined {
  if (!isArray(value) || value.length !== 1) return undefined;
  const item = descriptor(value, '0');
  return item && hasOwn(item, 'value') && object(item.value) ? item.value : undefined;
}

/** ONLY for the fresh packaged static MAIN entry. Legacy/recovery must not
 * import/call this API. Keep the returned controller inside that entry closure;
 * never publish it in MAIN global/DOM/logs. The wire carries diagnostics only.
 */
export function startStaticBilibiliMainTransport(
  buildId: string,
  surface?: BilibiliOwnedNativeSurface,
  signBatch?: BilibiliHistorySigner,
): BilibiliOwnedMainTransport {
  const intrinsics = validBuild(buildId) ? capture(surface ?? browserSurface()) : undefined;
  let pendingBatch: BilibiliPrivateHistoryBatchObservation | undefined;
  let batchSequence = 0,
    sentBatch = 0,
    batchAck = 0,
    observingBatch = false;
  const life = lifecycle(intrinsics, () => {
    pendingBatch = undefined;
  });
  const wire = intrinsics ? protocol(buildId) : undefined;
  const sendBatch = (sequence: number, packet: string) => {
    if (life.terminal()) return;
    sentBatch = sequence;
    life.send(packet);
  };
  const sendNextBatch = () => {
    if (
      !wire ||
      life.terminal() ||
      life.acknowledged() === 0 ||
      batchAck !== batchSequence ||
      !pendingBatch
    )
      return;
    const next = pendingBatch;
    pendingBatch = undefined;
    try {
      const sequence = ++batchSequence;
      const packet = wire.batch(sequence, next);
      const signing = signBatch?.(packet);
      if (!signing) sendBatch(sequence, packet);
      else
        void (async () => {
          try {
            const tag = await signing;
            if (life.terminal()) return;
            if (
              typeof tag !== 'string' ||
              tag.length !== BATCH_TAG_LENGTH ||
              !apply(regexExec, BATCH_TAG, [tag])
            ) {
              life.fail('main-batch-attestation-unavailable');
              return;
            }
            sendBatch(sequence, `${packet}.${tag}`);
          } catch {
            life.fail('main-batch-send-error');
          }
        })();
    } catch {
      life.fail('main-batch-send-error');
    }
  };
  const control = freeze({
    status: life.status,
    checkpoint: life.checkpoint,
    destroy: life.destroy,
    observeOwnedBatch(input: unknown) {
      if (observingBatch) return;
      observingBatch = true;
      try {
        const batch = life.observeOwnedBatch(input);
        if (!batch) return;
        // One outstanding record and one latest pending record. This is the
        // observed subsequence, never evidence that no candidate was skipped.
        pendingBatch = batch;
        sendNextBatch();
      } finally {
        observingBatch = false;
      }
    },
  });
  if (!intrinsics || !wire) {
    life.fail('unknown-build-or-native-surface');
    return control;
  }
  let accepted = false,
    entered = false;
  const onWindow: Listener = (event) => {
    let ports: unknown;
    try {
      const data = intrinsics.data(event);
      if (!wire.possibleHandoff(data) || !intrinsics.isTrustedWindowMessage(event)) return;
      intrinsics.stop(event);
      ports = intrinsics.ports(event);
      if (life.terminal()) {
        closePorts(intrinsics, ports);
        return;
      }
      if (
        data !== wire.handoff ||
        entered ||
        accepted ||
        intrinsics.source(event) !== intrinsics.sourceRef
      ) {
        closePorts(intrinsics, ports);
        life.fail('mismatched-duplicate-or-reentrant-handoff');
        return;
      }
      entered = true;
      accepted = true;
      const port = singlePort(ports);
      if (!port) {
        closePorts(intrinsics, ports);
        life.fail('invalid-port-list');
        return;
      }
      life.bind(port, (portEvent) => {
        if (life.terminal()) return;
        try {
          intrinsics.stop(portEvent);
          const message = wire.read(intrinsics.data(portEvent));
          if (message?.type === 'BATCH_ACK') {
            if (message.sequence !== sentBatch || message.sequence !== batchAck + 1) {
              life.fail('main-batch-ack-error');
              return;
            }
            batchAck = message.sequence;
            life.ackBatch(batchAck);
            sendNextBatch();
            return;
          }
          if (!message || message.type !== 'PING' || message.sequence !== life.sequence() + 1) {
            life.fail('main-protocol-error');
            return;
          }
          life.pending();
          life.next();
          life.send(wire.packet('ACK', message.sequence));
          life.ack(message.sequence);
          life.connected();
          sendNextBatch();
        } catch {
          life.fail('main-port-error');
        }
      });
      life.send(wire.packet('READY', 0));
    } catch {
      closePorts(intrinsics, ports);
      life.fail('main-handoff-error');
    } finally {
      entered = false;
    }
  };
  try {
    life.pending();
    intrinsics.add(intrinsics.windowRef, 'message', onWindow);
    life.watchPageHide();
  } catch {
    life.fail('main-listener-error');
  }
  // One terminal guard deliberately survives destroy until document collection:
  // removing it could disclose an endpoint from an already queued transfer.
  return control;
}

/** Read only. Never invokes unknown methods, creates a channel, sends, repairs
 * or rebinds a slot. Cross-IIFE brands cannot be shared; the same extension's
 * ISOLATED global own-data privacy is a prerequisite, NOT public-record auth.
 * Descriptor observations reject getters/changes, not all transparent Proxies.
 */
export function readKnownBilibiliIsolatedTransport(
  expectedBuildId: string,
  isolatedGlobal: object = globalThis,
): BilibiliOwnedIsolatedTransport | undefined {
  if (!validBuild(expectedBuildId)) return undefined;
  try {
    const slot = descriptor(isolatedGlobal, SLOT);
    if (!slot || !hasOwn(slot, 'value') || slot.enumerable || slot.writable || slot.configurable)
      return undefined;
    const value: unknown = slot.value;
    const data = readDataRecord(value, HANDLE_KEYS);
    if (
      !data ||
      !object(value) ||
      getPrototype(value) !== null ||
      data.schema !== HANDLE_SCHEMA ||
      data.version !== 1 ||
      data.buildId !== expectedBuildId
    )
      return undefined;
    for (const key of HANDLE_KEYS) {
      const item = descriptor(value, key);
      if (!item || item.writable || item.configurable) return undefined;
    }
    for (const key of ['status', 'ping', 'subscribeBatches', 'checkpoint', 'destroy'])
      if (typeof data[key] !== 'function') return undefined;
    const after = descriptor(isolatedGlobal, SLOT);
    if (
      !after ||
      !hasOwn(after, 'value') ||
      after.value !== value ||
      after.enumerable ||
      after.writable ||
      after.configurable
    )
      return undefined;
    return value as BilibiliOwnedIsolatedTransport;
  } catch {
    return undefined;
  }
}

/** ONLY for the fresh packaged static ISOLATED entry, before wake/recovery.
 * Install the private own-data handle before constructing a port, so reentry
 * shares the same tombstone. Unknown/different-build slots never reconstruct.
 */
export function bootStaticBilibiliIsolatedTransport(
  buildId: string,
  isolatedGlobal: object = globalThis,
  surface?: BilibiliOwnedNativeSurface,
  verifyBatch?: BilibiliHistoryVerifier,
): BilibiliOwnedIsolatedTransport | undefined {
  if (!validBuild(buildId)) return undefined;
  let claimed = false;
  try {
    if (descriptor(isolatedGlobal, SLOT))
      return readKnownBilibiliIsolatedTransport(buildId, isolatedGlobal);
    if (constructing.has(isolatedGlobal)) return undefined;
    constructing.add(isolatedGlobal);
    claimed = true;
    const intrinsics = capture(surface ?? browserSurface());
    let subscriber: { consume: (observation: BilibiliTransportedHistoryBatch) => void } | undefined;
    let latest: BatchIdentity | undefined;
    const life = lifecycle(intrinsics, () => {
      subscriber = undefined;
      latest = undefined;
    });
    const wire = protocol(buildId);
    let ready = false,
      entered = false,
      verifyingBatch = false;
    const receiveBatch = (
      packet: NonNullable<ReturnType<typeof wire.readBatch>>,
      authority: BilibiliTransportedHistoryBatch['authority'],
    ) => {
      if (life.terminal()) return;
      latest = packet.batch;
      life.receiveBatch();
      const current = subscriber;
      life.send(wire.packet('BATCH_ACK', packet.sequence));
      if (current && subscriber === current && !life.terminal()) {
        try {
          current.consume(freeze({ authority, batch: packet.batch }));
        } catch {
          if (subscriber === current) subscriber = undefined;
        }
      }
    };
    const ping = () => {
      if (!ready || entered || life.terminal() || life.acknowledged() !== life.sequence())
        return false;
      entered = true;
      try {
        const sequence = life.next();
        life.pending();
        life.send(wire.packet('PING', sequence));
        return !life.terminal();
      } catch {
        life.fail('isolated-send-error');
        return false;
      } finally {
        entered = false;
      }
    };
    const handle = freeze(
      assign(create(null) as BilibiliOwnedIsolatedTransport, {
        schema: HANDLE_SCHEMA,
        version: 1,
        buildId,
        status: life.status,
        checkpoint: life.checkpoint,
        destroy: life.destroy,
        ping,
        subscribeBatches(consume: (observation: BilibiliTransportedHistoryBatch) => void) {
          if (subscriber || life.terminal() || typeof consume !== 'function') return;
          const subscription = { consume };
          subscriber = subscription;
          if (ready && life.sequence() === 0) ping();
          if (life.terminal()) return;
          return () => {
            if (subscriber === subscription) subscriber = undefined;
          };
        },
      }),
    );
    define(isolatedGlobal, SLOT, {
      value: handle,
      configurable: false,
      writable: false,
      enumerable: false,
    });
    if (!intrinsics) {
      life.fail('unknown-native-surface');
      return handle;
    }
    let outgoing: object | undefined;
    try {
      if (life.terminal()) return handle;
      const channel = intrinsics.createChannel();
      outgoing = channel.port2;
      if (life.terminal()) {
        intrinsics.close(channel.port1);
        intrinsics.close(outgoing);
        outgoing = undefined;
        return handle;
      }
      life.pending();
      life.bind(channel.port1, (event) => {
        if (life.terminal()) return;
        try {
          intrinsics.stop(event);
          const data = intrinsics.data(event);
          const packet = wire.readBatch(data);
          if (packet) {
            if (
              !ready ||
              life.acknowledged() === 0 ||
              verifyingBatch ||
              packet.sequence !== life.receivedBatches() + 1 ||
              !isNewerBatch(packet.batch, latest)
            ) {
              life.fail('isolated-batch-error');
              return;
            }
            if (packet.tag === undefined) receiveBatch(packet, 'unestablished');
            else {
              const tag = packet.tag;
              verifyingBatch = true;
              void (async () => {
                try {
                  if (!(await verifyBatch?.(packet.packet, tag))) {
                    life.fail('isolated-batch-attestation-invalid');
                    return;
                  }
                  receiveBatch(packet, 'static-main-authenticated');
                } catch {
                  life.fail('isolated-batch-attestation-error');
                } finally {
                  verifyingBatch = false;
                }
              })();
            }
            return;
          }
          const message = wire.read(data);
          if (!message) {
            life.fail('isolated-protocol-error');
            return;
          }
          if (!ready && message.type === 'READY' && message.sequence === 0) {
            ready = true;
            if (subscriber) ping();
            return;
          }
          if (
            ready &&
            message.type === 'ACK' &&
            message.sequence === life.sequence() &&
            message.sequence > life.acknowledged()
          ) {
            life.ack(message.sequence);
            life.connected();
            return;
          }
          life.fail('isolated-protocol-error');
        } catch {
          life.fail('isolated-port-error');
        }
      });
      life.watchPageHide();
      if (life.terminal()) {
        intrinsics.close(outgoing);
        outgoing = undefined;
        return handle;
      }
      intrinsics.transfer(wire.handoff, outgoing);
      outgoing = undefined;
    } catch {
      if (outgoing)
        try {
          intrinsics.close(outgoing);
        } catch {
          /* no retry */
        }
      life.fail('isolated-handoff-error');
    }
    return handle;
  } catch {
    return undefined;
  } finally {
    if (claimed) constructing.delete(isolatedGlobal);
  }
}
