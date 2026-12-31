import {
  canonicalSettingsOrderSettings,
  settingsOrderReceipt,
  type SettingsOrderReceipt,
  type SettingsOrderStamp,
} from './settings-order-receipt';
import {
  createSettingsDomainActivity,
  settingsObservationData,
} from './settings-domain-observation';

export interface SettingsFanoutTab {
  id?: number | undefined;
}

export interface SettingsFanoutDependencies {
  queryTabs(): Promise<SettingsFanoutTab[]>;
  readFrames(tabId: number): Promise<number[]>;
  sendFrame(tabId: number, frameId: number, receipt: SettingsOrderReceipt): Promise<unknown>;
  broadcast(receipt: SettingsOrderReceipt): Promise<unknown>;
  ack(stamp: SettingsOrderStamp): Promise<unknown>;
}

export type SettingsFanoutFailure =
  | 'query-rejected'
  | 'invalid-tabs'
  | 'read-frames-rejected'
  | 'invalid-frames'
  | 'send-frame-rejected'
  | 'frame-unsupported'
  | 'broadcast-rejected'
  | 'ack-rejected'
  | 'ack-not-current';
type Status = 'queued' | 'running' | 'succeeded' | 'failed';
interface Delivery {
  token: symbol;
  receipt: SettingsOrderReceipt;
  query: Status;
  broadcast: Status;
  ack: Status;
  tabs?: SettingsFanoutTab[] | undefined;
  tabCursor: number;
  tabId?: number | undefined;
  readingFrames: boolean;
  frames?: number[] | undefined;
  frameCursor: number;
  sendingFrames: number;
  failure?: SettingsFanoutFailure;
}

export interface SettingsFanoutSnapshot {
  inFlight: number;
  maxInFlight: number;
  pending: boolean;
  desiredStamp: SettingsOrderStamp | null;
  status: {
    query: Status | 'idle';
    broadcast: Status | 'idle';
    frames: 'idle' | 'pending' | 'delivering' | 'succeeded' | 'failed';
    ack: Status | 'idle';
  };
  lastFailure?: SettingsFanoutFailure;
}

function stamp(receipt: SettingsOrderReceipt): SettingsOrderStamp {
  return {
    version: 2,
    authorityId: receipt.authorityId,
    requestId: receipt.requestId,
    revision: receipt.revision,
  };
}

function integer(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Capability replies identify this request, not merely a matching revision number. */
function supportedReply(value: unknown, receipt: SettingsOrderReceipt): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  const item = value as Record<string, unknown>;
  const keys = ['version', 'authorityId', 'requestId', 'revision', 'status'];
  const own = Reflect.ownKeys(item);
  if (
    own.length !== keys.length ||
    own.some((key) => typeof key !== 'string' || !keys.includes(key))
  )
    return false;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(item, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return false;
  }
  return (
    item.version === 2 &&
    item.authorityId === receipt.authorityId &&
    item.requestId === receipt.requestId &&
    item.revision === receipt.revision &&
    (item.status === 'applied' || item.status === 'ignored')
  );
}

/** Detached native fanout. A hung Promise retains its slot until it really settles. */
export class SettingsFanoutScheduler {
  private readonly maximum: number;
  private inFlight = 0;
  private delivery?: Delivery;
  private pumpQueued = false;
  private readonly historyActivity = createSettingsDomainActivity();

  /** Pure private snapshot. No retry, notification, cursor advancement or IO. */
  readHistoryObservation() {
    try {
      if (!this.historyActivity.idle() || this.inFlight !== 0 || this.pumpQueued) return;
      const delivery = this.delivery;
      if (
        delivery &&
        (delivery.ack !== 'succeeded' || delivery.failure || !this.framesDone(delivery))
      )
        return;
      if (delivery) settingsOrderReceipt(delivery.receipt);
      const current = delivery
        ? {
            receipt: delivery.receipt,
            query: delivery.query,
            broadcast: delivery.broadcast,
            ack: delivery.ack,
            tabs: delivery.tabs,
            tabCursor: delivery.tabCursor,
            tabId: delivery.tabId,
            readingFrames: delivery.readingFrames,
            frames: delivery.frames,
            frameCursor: delivery.frameCursor,
            sendingFrames: delivery.sendingFrames,
            failure: delivery.failure,
          }
        : undefined;
      const identities: object[] = [
        this.dependencies,
        this.dependencies.queryTabs,
        this.dependencies.readFrames,
        this.dependencies.sendFrame,
        this.dependencies.broadcast,
        this.dependencies.ack,
      ];
      if (delivery) identities.push(delivery);
      return settingsObservationData(
        {
          maximum: this.maximum,
          inFlight: this.inFlight,
          pumpQueued: this.pumpQueued,
          current,
          activity: this.historyActivity.facts(),
        },
        identities,
      );
    } catch {
      return;
    }
  }

  constructor(
    private readonly dependencies: SettingsFanoutDependencies,
    options: { maxInFlight?: number } = {},
  ) {
    const maximum = options.maxInFlight ?? 4;
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 4)
      throw new Error('SETTINGS_FANOUT_INVALID_LIMIT');
    this.maximum = maximum;
  }

  publish(value: SettingsOrderReceipt): void {
    const historyTicket = this.historyActivity.begin();
    try {
      const receipt = settingsOrderReceipt(value);
      const previous = this.delivery;
      if (previous) {
        if (receipt.authorityId !== previous.receipt.authorityId)
          throw new Error('SETTINGS_FANOUT_AUTHORITY_MISMATCH');
        if (receipt.revision < previous.receipt.revision) return;
        if (receipt.revision === previous.receipt.revision) {
          if (
            receipt.requestId !== previous.receipt.requestId ||
            canonicalSettingsOrderSettings(receipt.settings) !==
              canonicalSettingsOrderSettings(previous.receipt.settings)
          )
            throw new Error('SETTINGS_FANOUT_RECEIPT_CONFLICT');
          return;
        }
      }
      this.replace(receipt);
    } finally {
      this.historyActivity.end(historyTicket);
    }
  }

  /** Restart failed delivery only; healthy native work retains its cursor and slots. */
  retry(): void {
    const historyTicket = this.historyActivity.begin();
    try {
      if (this.delivery?.failure) this.replace(this.delivery.receipt);
      else this.schedule();
    } finally {
      this.historyActivity.end(historyTicket);
    }
  }

  snapshot(): SettingsFanoutSnapshot {
    const current = this.delivery;
    const frames = !current
      ? 'idle'
      : current.failure
        ? 'failed'
        : this.framesDone(current)
          ? 'succeeded'
          : current.readingFrames || current.sendingFrames
            ? 'delivering'
            : 'pending';
    return {
      inFlight: this.inFlight,
      maxInFlight: this.maximum,
      pending: current !== undefined && current.ack !== 'succeeded',
      desiredStamp: current ? stamp(current.receipt) : null,
      status: {
        query: current?.query ?? 'idle',
        broadcast: current?.broadcast ?? 'idle',
        frames,
        ack: current?.ack ?? 'idle',
      },
      ...(current?.failure ? { lastFailure: current.failure } : {}),
    };
  }

  private replace(receipt: SettingsOrderReceipt): void {
    if (this.delivery) {
      // Old operations hold only token/receipt/ids. They cannot retain old work arrays.
      this.delivery.tabs = undefined;
      this.delivery.frames = undefined;
    }
    this.delivery = {
      token: Symbol(),
      receipt,
      query: 'queued',
      broadcast: 'queued',
      ack: 'queued',
      tabCursor: 0,
      readingFrames: false,
      frameCursor: 0,
      sendingFrames: 0,
    };
    this.schedule();
  }

  private schedule(): void {
    this.historyActivity.change();
    if (this.pumpQueued) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.pump();
    });
  }

  private fail(current: Delivery, code: SettingsFanoutFailure): void {
    current.failure ??= code;
    // Preserve the desired receipt, but no longer retain a cursor we will not resume.
    current.tabs = undefined;
    current.frames = undefined;
  }

  private launch<T>(
    token: symbol,
    operation: () => Promise<T>,
    success: (current: Delivery, value: T) => void,
    rejected: (current: Delivery) => void,
  ): void {
    const historyTicket = this.historyActivity.begin();
    this.inFlight += 1;
    let pending: Promise<T>;
    try {
      pending = Promise.resolve(operation());
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending
      .then(
        (value) => {
          const current = this.delivery;
          if (current?.token === token) success(current, value);
        },
        () => {
          const current = this.delivery;
          if (current?.token === token) rejected(current);
        },
      )
      .catch(() => {
        // A malformed native reply cannot leave an unhandled rejection or release early.
        const current = this.delivery;
        if (current?.token === token) rejected(current);
      })
      .finally(() => {
        this.inFlight -= 1;
        this.schedule();
        this.historyActivity.end(historyTicket);
      });
  }

  private framesDone(current: Delivery): boolean {
    return (
      current.query === 'succeeded' &&
      current.tabs !== undefined &&
      current.tabCursor >= current.tabs.length &&
      current.tabId === undefined &&
      !current.readingFrames &&
      current.sendingFrames === 0
    );
  }

  private pump(): void {
    const historyTicket = this.historyActivity.begin();
    try {
      const current = this.delivery;
      if (!current || current.failure || current.ack === 'succeeded') return;
      const token = current.token;
      const receipt = current.receipt;
      if (current.query === 'queued' && this.inFlight < this.maximum) {
        current.query = 'running';
        this.launch(
          token,
          () => this.dependencies.queryTabs(),
          (next, tabs) => {
            if (!Array.isArray(tabs)) {
              next.query = 'failed';
              this.fail(next, 'invalid-tabs');
              return;
            }
            next.query = 'succeeded';
            if (!next.failure) next.tabs = tabs;
          },
          (next) => {
            next.query = 'failed';
            this.fail(next, 'query-rejected');
          },
        );
      }
      if (current.broadcast === 'queued' && this.inFlight < this.maximum) {
        current.broadcast = 'running';
        this.launch(
          token,
          () => this.dependencies.broadcast(receipt),
          (next) => {
            next.broadcast = 'succeeded';
          },
          (next) => {
            next.broadcast = 'failed';
            this.fail(next, 'broadcast-rejected');
          },
        );
      }
      // No all-tab/task closure list: skip at most eight native entries per work turn.
      let steps = 0;
      while (current.query === 'succeeded' && current.tabs && !current.failure && steps < 8) {
        steps += 1;
        if (current.tabId !== undefined) {
          if (current.readingFrames) break;
          if (current.frames === undefined) {
            if (this.inFlight >= this.maximum) break;
            const tabId = current.tabId;
            current.readingFrames = true;
            this.launch(
              token,
              () => this.dependencies.readFrames(tabId),
              (next, frames) => {
                next.readingFrames = false;
                if (!Array.isArray(frames)) {
                  this.fail(next, 'invalid-frames');
                  return;
                }
                if (!next.failure) {
                  next.frames = frames;
                  next.frameCursor = 0;
                }
              },
              (next) => {
                next.readingFrames = false;
                this.fail(next, 'read-frames-rejected');
              },
            );
            break;
          }
          if (current.frameCursor < current.frames.length) {
            if (this.inFlight >= this.maximum) break;
            const tabId = current.tabId;
            const frameId = current.frames[current.frameCursor];
            if (!integer(frameId)) {
              this.fail(current, 'invalid-frames');
              break;
            }
            current.frameCursor += 1;
            current.sendingFrames += 1;
            this.launch(
              token,
              () => this.dependencies.sendFrame(tabId, frameId, receipt),
              (next, reply) => {
                next.sendingFrames -= 1;
                if (!supportedReply(reply, receipt)) this.fail(next, 'frame-unsupported');
              },
              (next) => {
                next.sendingFrames -= 1;
                this.fail(next, 'send-frame-rejected');
              },
            );
            continue;
          }
          if (current.sendingFrames > 0) break;
          current.tabId = undefined;
          current.frames = undefined;
          current.frameCursor = 0;
          continue;
        }
        if (current.tabCursor >= current.tabs.length) break;
        const tab = current.tabs[current.tabCursor];
        current.tabCursor += 1;
        if (!tab || typeof tab !== 'object') {
          this.fail(current, 'invalid-tabs');
          break;
        }
        if (tab.id === undefined) continue;
        if (!integer(tab.id)) {
          this.fail(current, 'invalid-tabs');
          break;
        }
        current.tabId = tab.id;
      }
      if (
        !current.failure &&
        this.framesDone(current) &&
        current.broadcast === 'succeeded' &&
        current.ack === 'queued' &&
        this.inFlight < this.maximum
      ) {
        current.ack = 'running';
        const acknowledged = stamp(receipt);
        this.launch(
          token,
          () => this.dependencies.ack(acknowledged),
          (next, result) => {
            if (result === false) {
              next.ack = 'failed';
              this.fail(next, 'ack-not-current');
              return;
            }
            next.ack = 'succeeded';
            next.tabs = [];
          },
          (next) => {
            next.ack = 'failed';
            this.fail(next, 'ack-rejected');
          },
        );
      }
      if (
        steps === 8 &&
        !current.failure &&
        this.inFlight < this.maximum &&
        !current.readingFrames &&
        current.sendingFrames === 0 &&
        !this.framesDone(current)
      )
        this.schedule();
    } finally {
      this.historyActivity.end(historyTicket);
    }
  }
}
