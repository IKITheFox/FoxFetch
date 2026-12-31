import { t as uiText } from '../shared/i18n';
// Failed retirement remains owned even when initialization returned no handle.
// Do not acquire another frame until native releases have actually succeeded.
const failedDisposals = new Set<() => void>();
let retryingDisposals = false;
function retryFailedDisposals() {
  if (retryingDisposals) throw new Error('Settings frame cleanup is in progress');
  retryingDisposals = true;
  const errors: unknown[] = [];
  try {
    for (const dispose of [...failedDisposals]) {
      try { dispose(); } catch (error) { errors.push(error); }
    }
  } finally {
    retryingDisposals = false;
  }
  if (errors.length) throw new AggregateError(errors, 'Settings frame cleanup must finish before reopening');
}
/** Only control messages cross the frame boundary; preferences stay in the extension frame. */
export async function mountSettingsFrame(
  container: HTMLElement,
  options: {
    token: string;
    section?: 'permissions';
    fallback?: boolean;
    onClose: () => void;
    onDrag?: (dx: number, dy: number) => void;
  },
) {
  retryFailedDisposals();
  const root = container.attachShadow({ mode: 'closed' });
  const frame = document.createElement('iframe');
  frame.title = uiText('E0399');
  container.style.overflow = 'clip';
  container.style.overflowAnchor = 'none';
  frame.style.cssText =
    'display:block;border:0;width:100%;height:100%;min-height:0;color-scheme:normal';
  const url = new URL(chrome.runtime.getURL('settings-float.html'));
  url.searchParams.set('token', options.token);
  if (options.section) url.hash = options.section;
  if (options.fallback) url.searchParams.set('fallback', '1');
  frame.src = url.href;
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // A host can be destroyed between mount() returning and attaching its ready
  // handler. Preserve rejection for callers without an unhandled-rejection gap.
  void ready.catch(() => undefined);
  let disposed = false;
  const timer = setTimeout(() => rejectReady(new Error(uiText('E1555'))), 10000);
  const releases: Array<() => void> = [
    () => container.remove(),
    () => {
      clearTimeout(timer);
      rejectReady(new DOMException('Settings frame disposed before readiness', 'AbortError'));
    },
  ];
  let releasing = false;
  const dispose = () => {
    if (releasing) throw new Error('Settings frame cleanup is in progress');
    disposed = true;
    releasing = true;
    failedDisposals.add(dispose);
    const errors: unknown[] = [];
    // Retain only failed releases for an explicit retry. One failing native
    // removal must not skip the other listener, timer or owned container.
    try {
      for (const release of releases.splice(0).reverse()) {
        try { release(); } catch (error) { releases.push(release); errors.push(error); }
      }
    } finally {
      releasing = false;
      if (!releases.length) failedDisposals.delete(dispose);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Settings frame cleanup failed');
  };
  const listener = (event: MessageEvent) => {
    if (disposed) return;
    if (
      event.source !== frame.contentWindow ||
      event.origin !== new URL(chrome.runtime.getURL('/')).origin
    )
      return;
    const message = event.data;
    if (message?.type === 'FOXF_SETTINGS_FAILED') {
      clearTimeout(timer);
      rejectReady(new Error(uiText('E1555')));
    }
    if (message?.type === 'FOXF_SETTINGS_READY') {
      clearTimeout(timer);
      resolveReady();
    }
    if (message?.type === 'FOXF_SETTINGS_CLOSED') options.onClose();
    if (
      message?.type === 'FOXF_SETTINGS_DRAG' &&
      Number.isFinite(message.dx) &&
      Number.isFinite(message.dy)
    )
      options.onDrag?.(
        Math.max(-2000, Math.min(2000, message.dx)),
        Math.max(-2000, Math.min(2000, message.dy)),
      );
  };
  const escape = (event: KeyboardEvent) => {
    if (disposed || event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    frame.contentWindow?.postMessage({ type: 'FOXF_SETTINGS_CLOSE' }, new URL(url).origin);
  };
  try {
    // Register release first: an API can partially register and then throw.
    releases.push(() => window.removeEventListener('message', listener));
    window.addEventListener('message', listener);
    releases.push(() => window.removeEventListener('keydown', escape));
    window.addEventListener('keydown', escape);
    root.append(frame);
  } catch (error) {
    try { dispose(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Settings frame initialization and cleanup failed', { cause: cleanupError });
    }
    throw error;
  }
  return {
    ready,
    section: () =>
      !disposed && frame.contentWindow?.postMessage({ type: 'FOXF_SETTINGS_PERMISSIONS' }, new URL(url).origin),
    close: () =>
      !disposed && frame.contentWindow?.postMessage({ type: 'FOXF_SETTINGS_CLOSE' }, new URL(url).origin),
    dispose,
  };
}

let overlay: Awaited<ReturnType<typeof mountSettingsFrame>> | undefined;
let opening: Promise<void> | undefined;
/** Extension popup/resource-center host. Underlying React tree remains mounted. */
export function openLocalSettings(section?: 'permissions', fallback = false): Promise<void> {
  if (overlay) {
    if (section) overlay.section();
    return overlay.ready;
  }
  if (opening) return opening;
  opening = (async () => {
    retryFailedDisposals();
    const result = await chrome.runtime.sendMessage({ type: 'ISSUE_SETTINGS_FRAME' });
    if (!result?.ok) throw new Error(uiText('E1556'));
    const container = document.createElement('div');
    container.style.cssText =
      'position:fixed;z-index:2147483647;left:max(10px,calc(50% - 205px));top:5vh;width:min(410px,calc(100vw - 20px));height:85vh;border:1px solid #45454d;border-radius:20px;overflow:hidden;box-shadow:0 18px 60px #0006;background:#0b0c10';
    const previousFocus = document.activeElement as HTMLElement | null;
    const viewport = window.visualViewport;
    let closed = false;
    let releasing = false;
    let frame: Awaited<ReturnType<typeof mountSettingsFrame>> | undefined;
    const releases: Array<() => void> = [
      () => previousFocus?.focus(),
      () => container.remove(),
    ];
    const clamp = (dx = 0, dy = 0) => {
      if (closed) return;
      const width = viewport?.width ?? innerWidth;
      const height = viewport?.height ?? innerHeight;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      container.style.boxSizing = 'border-box';
      container.style.width = `${Math.min(410, Math.max(1, width - 20))}px`;
      container.style.height = `${Math.max(1, Math.min(height * 0.85, height - 20))}px`;
      const rect = container.getBoundingClientRect();
      container.style.left = `${Math.max(left, Math.min(left + width - rect.width, rect.left + dx))}px`;
      container.style.top = `${Math.max(top, Math.min(top + height - rect.height, rect.top + dy))}px`;
    };
    const resize = () => clamp();
    const close = () => {
      if (releasing) throw new Error('Settings host cleanup is in progress');
      if (!closed) {
        closed = true;
        if (overlay === frame) overlay = undefined;
      }
      releasing = true;
      failedDisposals.add(close);
      const errors: unknown[] = [];
      try {
        for (const release of releases.splice(0).reverse()) {
          try { release(); } catch (error) { releases.push(release); errors.push(error); }
        }
      } finally {
        releasing = false;
        if (!releases.length) failedDisposals.delete(close);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Settings host cleanup failed');
    };
    try {
      document.body.append(container);
      frame = await mountSettingsFrame(container, {
        token: result.data,
        fallback,
        ...(section ? { section } : {}),
        onClose: close,
        onDrag: clamp,
      });
      releases.push(() => frame!.dispose());
      if (closed) throw new DOMException('Settings host closed during mount', 'AbortError');
      overlay = frame;
      releases.push(() => window.removeEventListener('resize', resize));
      window.addEventListener('resize', resize);
      if (viewport) {
        releases.push(() => viewport.removeEventListener('resize', resize));
        viewport.addEventListener('resize', resize);
        releases.push(() => viewport.removeEventListener('scroll', resize));
        viewport.addEventListener('scroll', resize);
      }
      clamp();
      await frame.ready;
    } catch (error) {
      try { close(); } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Settings open and host cleanup failed', { cause: cleanupError });
      }
      throw error;
    }
  })().finally(() => {
    opening = undefined;
  });
  return opening;
}
