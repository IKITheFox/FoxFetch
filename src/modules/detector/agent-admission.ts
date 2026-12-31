export class AgentAdmissionError extends Error {
  constructor(readonly code: 'AGENT_BUSY' | 'AGENT_TIMEOUT') {
    super(code === 'AGENT_BUSY' ? '媒体代理请求繁忙，请稍后重试。' : '媒体代理请求等待超时，请重试。');
    this.name = 'AgentAdmissionError';
  }
}

interface Entry {
  start(): void;
}
interface Lane {
  active: Entry | undefined;
  waiting: Entry[];
}

/** A caller deadline is not cancellation of a Chrome scripting operation. */
export class AgentAdmission {
  private readonly lanes = new Map<number, Lane>();
  private total = 0;

  constructor(private readonly limits = { perTab: 8, total: 128, timeoutMs: 30_000 }) {
    for (const value of Object.values(limits)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid agent admission limit');
    }
    this.limits = { ...limits };
  }

  run<T>(tabId: number, operation: (checkDeadline: () => void) => Promise<T>): Promise<T> {
    const existing = this.lanes.get(tabId);
    if (this.total >= this.limits.total ||
      (existing && existing.waiting.length + Number(Boolean(existing.active)) >= this.limits.perTab)) {
      return Promise.reject(new AgentAdmissionError('AGENT_BUSY'));
    }
    const lane = existing ?? { active: undefined, waiting: [] };
    this.lanes.set(tabId, lane);
    this.total++;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let expired = false;
      const deadline = Date.now() + this.limits.timeoutMs;
      const checkDeadline = () => {
        if (expired || Date.now() >= deadline) throw new AgentAdmissionError('AGENT_TIMEOUT');
      };
      const finish = (error: unknown, value: T | undefined, failed: boolean) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          if (Date.now() >= deadline) reject(new AgentAdmissionError('AGENT_TIMEOUT'));
          else if (failed) reject(error);
          else resolve(value as T);
        }
        // Only native settlement releases this slot, even after caller timeout.
        lane.active = undefined;
        this.total--;
        const next = lane.waiting.shift();
        if (next) { lane.active = next; next.start(); }
        else if (this.lanes.get(tabId) === lane) this.lanes.delete(tabId);
      };
      const entry: Entry = {
        start: () => {
          void Promise.resolve().then(() => { checkDeadline(); return operation(checkDeadline); })
            .then(value => finish(undefined, value, false), error => finish(error, undefined, true));
        },
      };
      const timer = setTimeout(() => {
        expired = true;
        settled = true;
        reject(new AgentAdmissionError('AGENT_TIMEOUT'));
        if (lane.active === entry) return;
        const index = lane.waiting.indexOf(entry);
        if (index >= 0) { lane.waiting.splice(index, 1); this.total--; }
      }, this.limits.timeoutMs);
      if (lane.active) lane.waiting.push(entry);
      else { lane.active = entry; entry.start(); }
    });
  }
}
