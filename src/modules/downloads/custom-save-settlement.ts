import { captureCustomSaveOutcomeSnapshot } from './custom-save-journal';
import type {
  CustomDirectorySaveOutcome,
  MergeCustomSaveAcknowledgement,
} from '../jobs/offscreen-protocol';

export const CUSTOM_SAVE_SETTLEMENT_MAX_PENDING = 64;
export const CUSTOM_SAVE_SETTLEMENT_MAX_QUEUED_BYTES = 2 * 1024 * 1024;

export class CustomSaveSettlementBusyError extends Error {
  readonly code = 'CUSTOM_SAVE_SETTLEMENT_BUSY';
  readonly retryable = true;
  constructor() {
    super('保存结果正在同步，请稍后重试；不要重复写入文件。');
    this.name = 'CustomSaveSettlementBusyError';
  }
}

export interface CustomSaveReceiptInput {
  version: 2;
  jobId: string;
  requestId: string;
  receiptId: string;
  outcomes: CustomDirectorySaveOutcome[];
}

interface SettlementTask {
  signature: string;
  promise: Promise<MergeCustomSaveAcknowledgement>;
}

function identifier(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum)
    throw new Error('CUSTOM_SAVE_RECEIPT_IDENTITY_INVALID');
  for (const character of value)
    if (character.codePointAt(0)! <= 0x1f) throw new Error('CUSTOM_SAVE_RECEIPT_IDENTITY_INVALID');
  return value;
}

/** A realm-local receipt lane, not an origin-wide or physical-heap budget.
 * A refused receipt stays with the durable journal/offscreen outbox. Slots
 * cover capture, the entire settlement chain, and actual cleanup settlement. */
export function createCustomSaveSettlementQueue() {
  const tasks = new Map<string, SettlementTask>();
  let pending = 0;
  let bytes = 0;
  return {
    inspect: () => ({ pending, bytes, tasks: tasks.size }),
    run(
      input: unknown,
      settle: (receipt: CustomSaveReceiptInput) => Promise<MergeCustomSaveAcknowledgement>,
    ): Promise<MergeCustomSaveAcknowledgement> {
      // Count before reading outcomes or allocating a signature/copy.
      if (pending >= CUSTOM_SAVE_SETTLEMENT_MAX_PENDING)
        return Promise.reject(new CustomSaveSettlementBusyError());
      pending++;
      let reservedBytes = 0;
      const release = () => {
        pending--;
        bytes -= reservedBytes;
      };
      let receipt: CustomSaveReceiptInput;
      let key: string;
      let signature: string;
      try {
        if (!input || typeof input !== 'object') throw new Error('CUSTOM_SAVE_RECEIPT_INVALID');
        const value = input as Partial<CustomSaveReceiptInput>;
        if (value.version !== 2 || !value.requestId || !value.receiptId)
          throw new Error('旧保存回执无法核验，请先检查保存目录，再重新选择。');
        const jobId = identifier(value.jobId, 256);
        const requestId = identifier(value.requestId, 36);
        const receiptId = identifier(value.receiptId, 36);
        // Reserve the maximum bounded incoming envelope before its producer.
        reservedBytes = 32 * 1024;
        if (reservedBytes > CUSTOM_SAVE_SETTLEMENT_MAX_QUEUED_BYTES - bytes) {
          reservedBytes = 0;
          throw new CustomSaveSettlementBusyError();
        }
        bytes += reservedBytes;
        const outcomes = captureCustomSaveOutcomeSnapshot(value.outcomes);
        receipt = { version: 2, jobId, requestId, receiptId, outcomes };
        key = JSON.stringify([jobId, requestId, receiptId]);
        signature = JSON.stringify(outcomes);
        // The snapshot and signature are separate retained views: account both.
        const actualBytes = (JSON.stringify(receipt).length + key.length + signature.length) * 2;
        if (actualBytes > reservedBytes) throw new CustomSaveSettlementBusyError();
        bytes += actualBytes - reservedBytes;
        reservedBytes = actualBytes;
        const existing = tasks.get(key);
        if (existing) {
          if (existing.signature !== signature) throw new Error('CUSTOM_SAVE_RECEIPT_CONFLICT');
          release();
          return existing.promise;
        }
      } catch (error) {
        release();
        return Promise.reject(error);
      }
      // Install a scalar-keyed task before dispatch: synchronous reentrancy or
      // a concurrent identical receipt cannot run the settlement twice.
      const task: SettlementTask = {
        signature,
        promise: Promise.resolve().then(() => settle(receipt)),
      };
      task.promise = task.promise.finally(() => {
        if (tasks.get(key) === task) tasks.delete(key);
        release();
      });
      tasks.set(key, task);
      return task.promise;
    },
  };
}
