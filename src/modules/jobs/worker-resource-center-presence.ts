type TimerHandle = ReturnType<typeof setTimeout>;

interface PresenceOptions {
  setTimeout(callback: () => void, delay: number): TimerHandle;
  clearTimeout(timer: TimerHandle): void;
  setDockSuppressed(tabId: number, suppressed: boolean): Promise<void>;
}

interface Connection {
  port: chrome.runtime.Port;
  tabId: number | undefined;
  attaching: boolean;
  onMessage(message: unknown): void;
  onDisconnect(): void;
}

interface PendingTimer {
  handle: TimerHandle | undefined;
  cancelled: boolean;
}

/** Worker-owned presence and local settlement evidence. The caller owns the
 * native timer/task adapter and decides whether a connected port belongs here. */
export function createWorkerResourceCenterPresence(options: PresenceOptions) {
  const connections = new Map<chrome.runtime.Port, Connection>();
  const tabs = new Map<number, Set<Connection>>();
  const timers = new Map<number, PendingTimer>();
  const owner = {};
  let known = true;
  let epoch = 0;
  let transitioning = 0;
  let pendingDock = 0;

  const change = () => {
    if (epoch === Number.MAX_SAFE_INTEGER) known = false;
    else epoch++;
  };

  const transition = (work: () => void) => {
    transitioning++;
    change();
    try {
      work();
    } catch (error) {
      known = false;
      throw error;
    } finally {
      transitioning--;
    }
  };

  const current = (connection: Connection) => connections.get(connection.port) === connection;
  const has = (tabId: number) => tabs.has(tabId);

  function dispatchDock(tabId: number, suppressed: boolean): void {
    pendingDock++;
    let settled = false;
    const settle = () => {
      if (settled) {
        known = false;
        return;
      }
      settled = true;
      pendingDock--;
      change();
    };
    try {
      const actual = options.setDockSuppressed(tabId, suppressed);
      // Charge the actual task tail even if its tab or port is retired first.
      void Reflect.apply(Promise.prototype.then, actual, [settle, settle]);
    } catch {
      known = false;
    }
  }

  function cancelTimerHandle(handle: TimerHandle): void {
    try {
      options.clearTimeout(handle);
    } catch {
      known = false;
    }
  }

  function clearPendingTimer(tabId: number): void {
    const timer = timers.get(tabId);
    if (!timer) return;
    timers.delete(tabId);
    timer.cancelled = true;
    if (timer.handle !== undefined) cancelTimerHandle(timer.handle);
  }

  function scheduleRelease(tabId: number, delay: 1_200 | 5_000): void {
    clearPendingTimer(tabId);
    const timer: PendingTimer = { handle: undefined, cancelled: false };
    timers.set(tabId, timer);
    try {
      timer.handle = options.setTimeout(() => {
        if (timers.get(tabId) !== timer) return;
        transition(() => {
          timers.delete(tabId);
          if (!has(tabId)) dispatchDock(tabId, false);
        });
      }, delay);
      if (timer.cancelled) cancelTimerHandle(timer.handle);
    } catch {
      known = false;
      if (timers.get(tabId) === timer) timers.delete(tabId);
    }
  }

  function unbind(connection: Connection): void {
    const tabId = connection.tabId;
    if (tabId === undefined) return;
    connection.tabId = undefined;
    const group = tabs.get(tabId);
    if (!group?.delete(connection)) {
      known = false;
      return;
    }
    if (group.size > 0) return;
    tabs.delete(tabId);
    scheduleRelease(tabId, 1_200);
  }

  function bind(connection: Connection, tabId: number): void {
    if (!current(connection) || connection.tabId === tabId) return;
    transition(() => {
      unbind(connection);
      if (!current(connection) || connection.tabId !== undefined) return;
      connection.tabId = tabId;
      const group = tabs.get(tabId) ?? new Set<Connection>();
      group.add(connection);
      tabs.set(tabId, group);
      clearPendingTimer(tabId);
      if (current(connection) && connection.tabId === tabId) dispatchDock(tabId, true);
    });
  }

  function removeListeners(connection: Connection): void {
    const { port, onMessage, onDisconnect } = connection;
    try {
      if (port.onMessage.removeListener(onMessage) !== undefined) known = false;
    } catch {
      known = false;
    }
    try {
      if (port.onDisconnect.removeListener(onDisconnect) !== undefined) known = false;
    } catch {
      known = false;
    }
  }

  function connect(port: chrome.runtime.Port): void {
    if (connections.has(port)) return;
    transition(() => {
      const connection: Connection = {
        port,
        tabId: undefined,
        attaching: true,
        onMessage(message) {
          if (!current(connection) || !message || typeof message !== 'object') return;
          let tabId: unknown;
          try {
            if (Object.getOwnPropertyDescriptor(message, 'type')?.value !== 'BIND_RESOURCE_CENTER')
              return;
            tabId = Object.getOwnPropertyDescriptor(message, 'tabId')?.value;
          } catch {
            known = false;
            return;
          }
          if (typeof tabId === 'number' && Number.isInteger(tabId)) bind(connection, tabId);
        },
        onDisconnect() {
          if (!current(connection)) return;
          transition(() => {
            connections.delete(port);
            unbind(connection);
            if (!connection.attaching) removeListeners(connection);
          });
        },
      };
      connections.set(port, connection);
      try {
        if (port.onDisconnect.addListener(connection.onDisconnect) !== undefined) known = false;
        if (current(connection) && port.onMessage.addListener(connection.onMessage) !== undefined)
          known = false;
      } catch {
        known = false;
        connection.onDisconnect();
      } finally {
        connection.attaching = false;
        if (!current(connection)) removeListeners(connection);
      }
    });
  }

  function retireTab(tabId: number): Set<Connection> | undefined {
    const group = tabs.get(tabId);
    tabs.delete(tabId);
    if (group) {
      for (const connection of group) {
        if (connection.tabId === tabId) connection.tabId = undefined;
        else known = false;
      }
    }
    clearPendingTimer(tabId);
    return group;
  }

  return {
    has,
    connect,
    markOpening(tabId: number): void {
      transition(() => {
        clearPendingTimer(tabId);
        dispatchDock(tabId, true);
        scheduleRelease(tabId, 5_000);
      });
    },
    yieldTab(tabId: number): void {
      transition(() => {
        const group = retireTab(tabId);
        if (!group) return;
        for (const connection of group) {
          if (!current(connection) || connection.tabId !== undefined) continue;
          try {
            if (connection.port.postMessage({ type: 'RESOURCE_CENTER_YIELD' }) !== undefined)
              known = false;
          } catch {
            // A failed post does not establish that the native port retired.
            known = false;
          }
        }
      });
    },
    removeTab(tabId: number): void {
      transition(() => {
        retireTab(tabId);
      });
    },
    readWorkerScope() {
      if (!known) return undefined;
      return {
        owner,
        epoch,
        settled: transitioning === 0 && timers.size === 0 && pendingDock === 0,
      };
    },
  };
}
