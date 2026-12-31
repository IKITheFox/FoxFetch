/** Keys exist only in the fresh static MAIN and ISOLATED entry closures. */
export type BilibiliHistorySigner = (packet: string) => Promise<string | undefined> | undefined;
export type BilibiliHistoryVerifier = (packet: string, tag: string) => Promise<boolean>;

type BrowserWindow = Window & typeof globalThis;
const apply = Reflect.apply;
const getOwn = Object.getOwnPropertyDescriptor;
const exec = RegExp.prototype.exec;
const buildPattern = /^foxfetch-media-agent-source-v1-[a-f0-9]{64}$/u;
const hexPattern = /^[a-f0-9]{64}$/u;
const alphabet = '0123456789abcdef';

function eventNames(buildId: string) {
  if (typeof buildId !== 'string' || !apply(exec, buildPattern, [buildId])) return;
  const base = `foxfetch:history-attestation:${buildId}`;
  return { offer: `${base}:offer`, close: `${base}:close` };
}

function startingDocument(view: BrowserWindow) {
  const doc = view.document;
  if (
    view.top === view &&
    view.opener === null &&
    doc.defaultView === view &&
    doc.readyState === 'loading'
  )
    return doc;
}

function capture(view: BrowserWindow) {
  const doc = startingDocument(view);
  if (!doc || !view.isSecureContext) return;
  const { EventTarget, Event, CustomEvent, Uint8Array, TextEncoder } = view;
  const { addEventListener, removeEventListener, dispatchEvent } = EventTarget.prototype;
  const { preventDefault, stopImmediatePropagation } = Event.prototype;
  const detail = getOwn(CustomEvent.prototype, 'detail')?.get;
  const currentTarget = getOwn(Event.prototype, 'currentTarget')?.get;
  const crypto = view.crypto;
  const subtle = crypto.subtle;
  if (!detail || !currentTarget || !subtle) return;
  const { importKey, sign, verify } = subtle;
  const getRandomValues = crypto.getRandomValues;
  const fill = Uint8Array.prototype.fill;
  const indexOf = String.prototype.indexOf;
  const encoder = new TextEncoder();
  const encode = TextEncoder.prototype.encode;
  const hex = (bytes: Uint8Array) => {
    let value = '';
    for (let i = 0; i < 32; i++) {
      const octet = bytes[i]!;
      value += alphabet[octet >>> 4]! + alphabet[octet & 15]!;
    }
    return value;
  };
  const unhex = (value: unknown) => {
    if (typeof value !== 'string' || value.length !== 64 || !apply(exec, hexPattern, [value]))
      return;
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i++)
      bytes[i] =
        (apply(indexOf, alphabet, [value[2 * i]!]) << 4) |
        apply(indexOf, alphabet, [value[2 * i + 1]!]);
    return bytes;
  };
  return {
    current: () => view.document === doc && doc.defaultView === view,
    enrolling: () => startingDocument(view) === doc,
    listen: (name: string, listener: EventListener) =>
      apply(addEventListener, doc, [name, listener, true]),
    remove: (name: string, listener: EventListener) =>
      apply(removeEventListener, doc, [name, listener, true]),
    watchPageHide: (retire: () => void) => {
      const onPageHide = (event: Event) => {
        if (event.isTrusted !== true || event.currentTarget !== view) return;
        try {
          apply(removeEventListener, view, ['pagehide', onPageHide]);
        } finally {
          retire();
        }
      };
      apply(addEventListener, view, ['pagehide', onPageHide]);
    },
    detail: (event: Event) => apply(currentTarget, event, []) === doc && apply(detail, event, []),
    accept: (event: Event) => {
      apply(stopImmediatePropagation, event, []);
      apply(preventDefault, event, []);
    },
    offer: (name: string, value: string) =>
      apply(dispatchEvent, doc, [new CustomEvent(name, { detail: value, cancelable: true })]) ===
      false,
    rawKey: () => apply(getRandomValues, crypto, [new Uint8Array(32)]) as Uint8Array<ArrayBuffer>,
    clear: (raw: Uint8Array) => apply(fill, raw, [0]),
    hex,
    unhex,
    async key(raw: Uint8Array<ArrayBuffer>, usage: 'sign' | 'verify') {
      try {
        return await apply(importKey, subtle, [
          'raw',
          raw,
          { name: 'HMAC', hash: 'SHA-256' },
          false,
          [usage],
        ]);
      } catch {
        return;
      }
    },
    async sign(key: CryptoKey, packet: string) {
      const tag = await apply(sign, subtle, ['HMAC', key, apply(encode, encoder, [packet])]);
      return hex(new Uint8Array(tag));
    },
    verify: (key: CryptoKey, packet: string, tag: Uint8Array<ArrayBuffer>) =>
      apply(verify, subtle, ['HMAC', key, tag, apply(encode, encoder, [packet])]),
  };
}

/** The independent MAIN finalizer can close an unclaimed receiver. It cannot enroll a peer. */
export function closeStaticBilibiliHistoryEnrollment(
  buildId: string,
  view: BrowserWindow = window,
) {
  try {
    const names = eventNames(buildId);
    const doc = view.document;
    if (view.top === view && doc.defaultView === view && names)
      apply(view.EventTarget.prototype.dispatchEvent, doc, [new view.Event(names.close)]);
  } catch {
    // No change to ordinary capture when either static entry is unavailable.
  }
}

export function startStaticBilibiliHistorySigner(
  buildId: string,
  view: BrowserWindow = window,
): BilibiliHistorySigner | undefined {
  try {
    const names = eventNames(buildId);
    const native = names && capture(view);
    if (!names || !native) return;
    let key: Promise<CryptoKey | undefined> | undefined;
    let open = true;
    const close = () => {
      open = false;
      native.remove(names.offer, enroll);
      native.remove(names.close, close);
    };
    const enroll: EventListener = (event) => {
      if (!open || !native.enrolling()) return;
      let raw: Uint8Array<ArrayBuffer> | undefined;
      try {
        raw = native.unhex(native.detail(event));
        if (!raw) return;
        close();
        key = native.key(raw, 'sign');
        native.accept(event);
      } catch {
        key = undefined;
      } finally {
        if (raw) native.clear(raw);
      }
    };
    native.listen(names.close, close);
    native.watchPageHide(() => {
      key = undefined;
      close();
    });
    native.listen(names.offer, enroll);
    return (packet) => {
      const expected = key;
      if (!expected || !native.current()) return;
      return (async () => {
        const ready = await expected;
        if (!ready || expected !== key || !native.current()) return;
        const tag = await native.sign(ready, packet);
        if (expected === key && native.current()) return tag;
      })();
    };
  } catch {
    return;
  }
}

export function enrollStaticBilibiliHistoryVerifier(
  buildId: string,
  view: BrowserWindow = window,
): BilibiliHistoryVerifier | undefined {
  try {
    const names = eventNames(buildId);
    const native = names && capture(view);
    if (!names || !native) return;
    let key: Promise<CryptoKey | undefined> | undefined;
    let live = true;
    native.watchPageHide(() => {
      live = false;
      key = undefined;
    });
    const raw = native.rawKey();
    try {
      if (native.offer(names.offer, native.hex(raw)) && live && native.enrolling())
        key = native.key(raw, 'verify');
    } finally {
      native.clear(raw);
    }
    if (!key) return;
    return async (packet, tag) => {
      const expected = key;
      const bytes = native.unhex(tag);
      if (!expected || !bytes || !native.current()) return false;
      const ready = await expected;
      if (!ready || key !== expected || !native.current()) return false;
      const valid = await native.verify(ready, packet, bytes);
      return valid && key === expected && native.current();
    };
  } catch {
    return;
  }
}
