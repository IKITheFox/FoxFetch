// This channel carries only a boolean. It cannot issue commands or start a capture.
const channel = 'foxfetch-cache-retry-v1';
const origin = 'https://www.bilibili.com/';

export function serveCacheRetry(
  url: () => string,
  subscribe: (send: (active: boolean) => void) => () => void,
): () => void {
  const releases = new Set<() => void>();
  let disposed = false;
  const connect = (port: chrome.runtime.Port) => {
    if (
      disposed ||
      port.name !== channel ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.url !== chrome.runtime.getURL('sidepanel.html') ||
      !url().startsWith(origin)
    )
      return;
    let unsubscribe: (() => void) | undefined;
    let last = false;
    const close = () => {
      if (!releases.delete(close)) return;
      unsubscribe?.();
      try {
        port.onDisconnect.removeListener(close);
      } catch {
        /* invalid context */
      }
      try {
        port.disconnect();
      } catch {
        /* already closed */
      }
    };
    releases.add(close);
    try {
      port.onDisconnect.addListener(close);
      unsubscribe = subscribe((active) => {
        if (!releases.has(close) || active === last) return;
        last = active;
        try {
          port.postMessage(active);
        } catch {
          close();
        }
      });
      // The initial synchronous notification can itself lose the port.
      if (!releases.has(close)) unsubscribe();
    } catch {
      close();
    }
  };
  chrome.runtime.onConnect?.addListener(connect);
  return () => {
    disposed = true;
    for (const release of releases) release();
    chrome.runtime.onConnect?.removeListener(connect);
  };
}

export function observeCacheRetry(tabId: number, pageUrl: string, show: (active: boolean) => void) {
  if (!pageUrl.startsWith(origin) || !globalThis.chrome?.tabs?.connect) return;
  let disposed = false;
  let retire: (() => void) | undefined;
  const connect = () => {
    if (disposed) return;
    retire?.();
    let port: chrome.runtime.Port;
    try {
      port = chrome.tabs.connect(tabId, { name: channel, frameId: 0 });
    } catch {
      return;
    }
    const message = (active: unknown) => {
      if (!disposed && retire === close && typeof active === 'boolean') show(active);
    };
    const close = () => {
      if (retire !== close) return;
      retire = undefined;
      if (!disposed) show(false);
      try {
        port.onMessage.removeListener(message);
      } catch {
        /* invalid context */
      }
      try {
        port.onDisconnect.removeListener(close);
      } catch {
        /* invalid context */
      }
      try {
        port.disconnect();
      } catch {
        /* already closed */
      }
    };
    retire = close;
    try {
      port.onDisconnect.addListener(close);
      port.onMessage.addListener(message);
    } catch {
      close();
    }
  };
  const updated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (id, change, tab) => {
    if (disposed || id !== tabId) return;
    if (change.status === 'loading' || change.url) retire?.();
    if (change.status === 'complete' && tab.url === pageUrl) connect();
  };
  chrome.tabs.onUpdated.addListener(updated);
  connect();
  return () => {
    disposed = true;
    retire?.();
    chrome.tabs.onUpdated.removeListener(updated);
  };
}
