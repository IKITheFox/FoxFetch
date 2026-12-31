import { estimateSessionBytes, sessionWriteClass, type SessionWriteClass } from './session-budget';
import type { SessionAdmissionLease } from './session-global-admission';

type Reserve = (writeClass: SessionWriteClass, bytes: number) => Promise<SessionAdmissionLease>;

export interface PreparedSessionWriteDescriptor {
  writeClass: SessionWriteClass;
  maxBytes: number;
  /** Trusted store verifies terminal-only changes using its committed revision. */
  purpose?: 'capture-finalization' | 'fallback-finalization';
}

export function assertPreparedSessionWriteDescriptor(descriptor: PreparedSessionWriteDescriptor): void {
  const { writeClass, maxBytes, purpose } = descriptor;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
      (writeClass !== 'observation' && writeClass !== 'critical') ||
      (purpose !== undefined &&
        ((purpose !== 'capture-finalization' && purpose !== 'fallback-finalization') || writeClass !== 'critical'))) {
    throw new Error('Invalid prepared session write descriptor');
  }
}

function matchesWriteClass(snapshot: Record<string, unknown>, descriptor: PreparedSessionWriteDescriptor): boolean {
  const keys = Object.keys(snapshot);
  if (descriptor.purpose === 'capture-finalization') {
    return descriptor.writeClass === 'critical' && keys.length === 1 &&
      keys[0] === 'foxfetch:source-capture-sessions';
  }
  if (descriptor.purpose === 'fallback-finalization') {
    return descriptor.writeClass === 'critical' && keys.length === 1 &&
      keys[0] === 'foxfetch:mse-download-fallbacks';
  }
  return sessionWriteClass(keys) === descriptor.writeClass;
}

/** Opt-in producer boundary, not a replacement for synchronous-snapshot set.
 * produce must create the payload only after admission, not close over a queued
 * prebuilt copy. Admission covers the owned snapshot until commit settles.
 * The commit callback must not retain it beyond settlement or release early.
 */
export async function writePreparedSessionSnapshot(
  reserve: Reserve,
  descriptor: PreparedSessionWriteDescriptor,
  produce: () => Record<string, unknown>,
  commit: (snapshot: Record<string, unknown>) => Promise<void>,
): Promise<void> {
  // Copy metadata before the first await; later caller mutation cannot enlarge
  // or reclassify an already-issued lease.
  const { writeClass, maxBytes, purpose } = descriptor;
  const ownedDescriptor = { writeClass, maxBytes, ...(purpose === undefined ? {} : { purpose }) };
  assertPreparedSessionWriteDescriptor(ownedDescriptor);
  const lease = await reserve(writeClass, maxBytes);
  let failed = false;
  let primary: unknown;
  try {
    await lease.run(async () => {
      // Own the exact value before any commit await. Producer-owned state can
      // subsequently change without changing the submitted snapshot.
      const produced = produce();
      if (
        !matchesWriteClass(produced, ownedDescriptor) ||
        estimateSessionBytes(produced) > maxBytes
      ) {
        throw new Error('Prepared session write exceeds its reserved envelope');
      }
      const snapshot = structuredClone(produced);
      // Dynamic properties can differ during capture. Only the owned snapshot
      // is authoritative for commit; preflight avoids obvious oversized copies.
      if (
        !matchesWriteClass(snapshot, ownedDescriptor) ||
        estimateSessionBytes(snapshot) > maxBytes
      ) {
        throw new Error('Prepared session write exceeds its reserved envelope');
      }
      await commit(snapshot);
    });
  } catch (error) {
    failed = true;
    primary = error;
  }
  try {
    await lease.release();
  } catch (cleanup) {
    if (failed) {
      throw new AggregateError([primary, cleanup], 'Prepared session write and lease release failed', {
        cause: cleanup,
      });
    }
    throw cleanup;
  }
  if (failed) throw primary;
}
