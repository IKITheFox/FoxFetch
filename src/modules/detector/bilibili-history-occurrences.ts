import type { BilibiliHistoryEdgeBinding } from './bilibili-history-edge-binding';
import type { BilibiliHistoryMainComparison } from './bilibili-history-main-comparison';
import type { BilibiliPrivateHistoryNotificationDispatch } from './bilibili-private-history-batch';

type BrowserWindow = Window & typeof globalThis;
const apply = Reflect.apply;
const descriptor = Object.getOwnPropertyDescriptor;
const freeze = Object.freeze;
const define = Object.defineProperty;
const prototype = Object.getPrototypeOf;
const exec = RegExp.prototype.exec;
const slot = '__foxfetchBilibiliHistoryOccurrenceV1__';
const build = /^foxfetch-media-agent-source-v1-[a-f0-9]{64}$/u;
const edgePacket =
  /^(push|replace):([A-Za-z0-9_-]{1,128}):([A-Za-z0-9_-]{1,128})(?::(unchanged|changed))?$/u;
const events = ['foxfetch:bilibili-route-changed', 'foxfetch:bilibili-manifest-ready'] as const;

interface OccurrenceReader {
  readonly buildId: string;
  take(event: Event): HistoryOccurrence | undefined;
}

interface HistoryOccurrence {
  readonly edge: BilibiliHistoryEdgeBinding;
  readonly mainComparison?: Exclude<BilibiliHistoryMainComparison, 'unknown'>;
}
type OccurrenceDispatcher = BilibiliPrivateHistoryNotificationDispatch & { isAvailable(): boolean };

function namesFor(buildId: string) {
  if (typeof buildId !== 'string' || !apply(exec, build, [buildId])) return;
  const prefix = `foxfetch:history-occurrence:${buildId}`;
  return {
    offer: `${prefix}:offer`,
    close: `${prefix}:close`,
    edge: `${prefix}:edge`,
    clear: `${prefix}:clear`,
  };
}

function capture(view: BrowserWindow) {
  const doc = view.document;
  if (
    view.top !== view ||
    view.opener !== null ||
    !view.isSecureContext ||
    doc.defaultView !== view ||
    doc.readyState !== 'loading'
  )
    return;
  const { EventTarget, Event, FocusEvent, CustomEvent } = view;
  const targetPrototype = EventTarget.prototype;
  const { addEventListener, removeEventListener, dispatchEvent } = targetPrototype;
  const { preventDefault, stopImmediatePropagation } = Event.prototype;
  const target = descriptor(Event.prototype, 'target')?.get;
  const currentTarget = descriptor(Event.prototype, 'currentTarget')?.get;
  const relatedTarget = descriptor(FocusEvent.prototype, 'relatedTarget')?.get;
  const detail = descriptor(CustomEvent.prototype, 'detail')?.get;
  if (!target || !currentTarget || !relatedTarget || !detail) return;
  return {
    doc,
    Event,
    FocusEvent,
    CustomEvent,
    dispatchEvent,
    // A Node, including a detached fragment, leaves a DOM path on the event.
    // Use a parentless native EventTarget before redispatching on Window.
    createChannel: () => new EventTarget(),
    current: () => view.document === doc && doc.defaultView === view,
    listen: (target: EventTarget, name: string, listener: EventListener) =>
      apply(addEventListener, target, [name, listener, true]),
    remove: (target: EventTarget, name: string, listener: EventListener) =>
      apply(removeEventListener, target, [name, listener, true]),
    watchPageHide: (retire: () => void) => {
      const onPageHide = (event: Event) => {
        if (event.isTrusted !== true || event.currentTarget !== view) return;
        try {
          apply(removeEventListener, view, ['pagehide', onPageHide, true]);
        } finally {
          retire();
        }
      };
      apply(addEventListener, view, ['pagehide', onPageHide, true]);
    },
    dispatch: (target: EventTarget, event: Event) => apply(dispatchEvent, target, [event]),
    accept(event: Event) {
      apply(stopImmediatePropagation, event, []);
      apply(preventDefault, event, []);
    },
    related(event: Event): EventTarget | undefined {
      const value = apply(relatedTarget, event, []);
      if (value && prototype(value) === targetPrototype) return value;
    },
    target: (event: Event) => apply(target, event, []),
    currentTarget: (event: Event) => apply(currentTarget, event, []),
    detail: (event: Event) => apply(detail, event, []),
  };
}

/** The independent MAIN finalizer can close enrollment, never grant it. */
export function closeStaticBilibiliOccurrenceEnrollment(
  buildId: string,
  view: BrowserWindow = window,
) {
  try {
    const names = namesFor(buildId);
    if (names && view.top === view && view.document.defaultView === view)
      apply(view.EventTarget.prototype.dispatchEvent, view.document, [new view.Event(names.close)]);
  } catch {
    // Optional occurrence evidence never controls installation.
  }
}

export function startStaticBilibiliOccurrenceDispatcher(
  buildId: string,
  view: BrowserWindow = window,
): OccurrenceDispatcher | undefined {
  try {
    const names = namesFor(buildId);
    const native = names && capture(view);
    if (!native || !names) return;
    let channel: EventTarget | undefined;
    let open = true;
    let dispatching = false;
    const close = () => {
      open = false;
      native.remove(native.doc, names.offer, enroll);
      native.remove(native.doc, names.close, close);
    };
    const enroll: EventListener = (event) => {
      if (!open || !native.current() || native.doc.readyState !== 'loading') return;
      try {
        const related = native.related(event);
        if (!related) return;
        close();
        native.accept(event);
        channel = related;
      } catch {
        channel = undefined;
      }
    };
    native.listen(native.doc, names.close, close);
    native.watchPageHide(() => {
      channel = undefined;
      close();
    });
    native.listen(native.doc, names.offer, enroll);
    const deliver: BilibiliPrivateHistoryNotificationDispatch = (
      event,
      Constructor,
      dispatch,
      edge,
      comparison,
    ) => {
      const target = channel;
      if (
        !target ||
        dispatching ||
        !native.current() ||
        Constructor !== native.CustomEvent ||
        dispatch !== native.dispatchEvent ||
        prototype(event) !== native.CustomEvent.prototype ||
        native.target(event) !== null
      )
        return false;
      const arm = new native.CustomEvent(names.edge, {
        detail: `${edge.navigationType}:${edge.fromId}:${edge.toId}${
          comparison === 'changed' || comparison === 'unchanged' ? `:${comparison}` : ''
        }`,
      });
      const clear = new native.Event(names.clear);
      dispatching = true;
      try {
        try {
          native.dispatch(target, arm);
          native.dispatch(target, event);
        } catch {
          // Once armed, only native Window dispatch can see the event before retargeting.
        }
        native.dispatch(view, event);
        return true;
      } finally {
        dispatching = false;
        try {
          native.dispatch(target, clear);
        } catch {
          channel = undefined;
        }
      }
    };
    return freeze(
      Object.assign(deliver, { isAvailable: () => !!channel && !dispatching && native.current() }),
    );
  } catch {
    return;
  }
}

export function bootStaticBilibiliOccurrenceReader(
  buildId: string,
  isolatedGlobal: object = globalThis,
  view: BrowserWindow = window,
): void {
  try {
    const names = namesFor(buildId);
    const native = names && capture(view);
    if (!native || !names || descriptor(isolatedGlobal, slot)) return;
    const channel = native.createChannel();
    let occurrence: HistoryOccurrence | undefined;
    let exact: Event | undefined;
    let live = true;
    const clear = () => {
      exact = occurrence = undefined;
    };
    native.listen(channel, names.edge, (event) => {
      clear();
      if (!live || !native.current()) return;
      const value = native.detail(event);
      if (typeof value !== 'string' || value.length > 276) return;
      const match = apply(exec, edgePacket, [value]);
      if (match?.[0] === value && match[2] !== match[3])
        occurrence = freeze({
          edge: freeze({
            navigationType: match[1] as 'push' | 'replace',
            fromId: match[2]!,
            toId: match[3]!,
          }),
          ...(match[4] === 'unchanged' || match[4] === 'changed'
            ? { mainComparison: match[4] }
            : {}),
        });
    });
    const observe: EventListener = (event) => {
      if (live && occurrence && !exact && native.current() && native.target(event) === channel)
        exact = event;
      else clear();
    };
    for (const type of events) native.listen(channel, type, observe);
    native.listen(channel, names.clear, clear);
    native.watchPageHide(() => {
      live = false;
      clear();
    });
    const accepted = !native.dispatch(
      native.doc,
      new native.FocusEvent(names.offer, {
        relatedTarget: channel,
        cancelable: true,
      }),
    );
    if (!accepted || !live || !native.current()) return;
    const reader: OccurrenceReader = freeze({
      buildId,
      take(event: Event) {
        const observed = event === exact ? occurrence : undefined;
        clear();
        if (
          observed &&
          live &&
          native.current() &&
          native.target(event) === view &&
          native.currentTarget(event) === view
        )
          return observed;
      },
    });
    define(isolatedGlobal, slot, { value: reader });
  } catch {
    // Taking evidence is optional and does not alter ordinary delivery.
  }
}

export function takeStaticBilibiliOccurrence(
  buildId: string,
  event: Event,
  isolatedGlobal: object = globalThis,
): HistoryOccurrence | undefined {
  try {
    const value = descriptor(isolatedGlobal, slot);
    if (!value || value.configurable || value.writable || value.enumerable) return;
    const reader: OccurrenceReader | undefined = value.value;
    if (reader?.buildId === buildId) return reader.take(event);
  } catch {
    return;
  }
}
