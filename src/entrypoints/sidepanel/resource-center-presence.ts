export const RESOURCE_CENTER_PORT_NAME = 'foxfetch-resource-center';

const HEARTBEAT_INTERVAL_MS = 22_000;
const RECONNECT_DELAY_MS = 750;
const MAX_CONSECUTIVE_RECONNECTS = 3;

type RuntimeWithConnect = Pick<typeof chrome.runtime, 'connect'>;

/**
 * Keeps the background informed while the resource center owns a tab. The
 * returned cleanup is deliberately idempotent for React Strict Mode and page
 * teardown races.
 */
export function connectResourceCenterPresence(
  tabId: number,
  runtime: RuntimeWithConnect = chrome.runtime,
): () => void {
  let disposed = false;
  let reconnects = 0;
  let activePort: chrome.runtime.Port | undefined;
  let releaseActivePort: (() => void) | undefined;
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHeartbeat = () => {
    if (heartbeatTimer === undefined) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  };

  const scheduleReconnect = () => {
    if (disposed || reconnectTimer !== undefined || reconnects >= MAX_CONSECUTIVE_RECONNECTS) return;
    reconnects++;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, RECONNECT_DELAY_MS);
  };

  const connect = () => {
    if (disposed) return;

    let port: chrome.runtime.Port;
    try {
      port = runtime.connect({ name: RESOURCE_CENTER_PORT_NAME });
    } catch {
      scheduleReconnect();
      return;
    }
    activePort = port;

    const release = (disconnect: boolean) => {
      if (activePort !== port) return;
      activePort = undefined;
      releaseActivePort = undefined;
      clearHeartbeat();
      // Clear ownership before touching browser callbacks. A queued callback
      // can still run after removeListener, but no longer owns this connection.
      try {
        port.onDisconnect.removeListener(handleDisconnect);
      } catch {
        /* invalidated context */
      }
      try {
        port.onMessage?.removeListener(handleMessage);
      } catch {
        /* invalidated context */
      }
      if (disconnect) {
        try {
          port.disconnect();
        } catch {
          /* already disconnected */
        }
      }
    };

    const handleDisconnect = () => {
      if (disposed || activePort !== port) return;
      release(false);
      scheduleReconnect();
    };

    const handleMessage = (message: unknown) => {
      if (
        disposed ||
        activePort !== port ||
        !message ||
        typeof message !== 'object' ||
        !('type' in message) ||
        message.type !== 'RESOURCE_CENTER_YIELD'
      )
        return;
      disposed = true;
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      release(true);
      window.close();
    };

    releaseActivePort = () => release(true);
    try {
      port.onDisconnect.addListener(handleDisconnect);
      if (disposed || activePort !== port) return;
      port.onMessage?.addListener(handleMessage);
      if (disposed || activePort !== port) return;
      // Re-bind on every connection because an MV3 service worker restart loses
      // its in-memory tab-to-port mapping.
      port.postMessage({ type: 'BIND_RESOURCE_CENTER', tabId });
    } catch {
      release(true);
      scheduleReconnect();
      return;
    }

    if (disposed || activePort !== port) return;
    clearHeartbeat();
    heartbeatTimer = setInterval(() => {
      if (disposed || activePort !== port) return;
      try {
        port.postMessage({ type: 'RESOURCE_CENTER_PING', tabId });
        // A successful bind can still disconnect immediately if the receiver is absent.
        if (activePort === port) reconnects = 0;
      } catch {
        release(true);
        scheduleReconnect();
      }
    }, HEARTBEAT_INTERVAL_MS);
  };

  connect();

  return () => {
    if (disposed) return;
    disposed = true;
    clearHeartbeat();
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }

    releaseActivePort?.();
  };
}
