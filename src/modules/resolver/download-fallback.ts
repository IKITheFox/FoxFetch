import { budgetedSessionStorage } from '../storage/session-budget';
import { DIRECT_DOWNLOAD_ADMISSION_EXPIRED } from '../../shared/constants';
import type { DownloadRecord } from '../../shared/types';

const FALLBACK_CONTEXTS_KEY = 'foxfetch:mse-download-fallbacks';
const FALLBACK_CONTEXT_TTL_MS = 30 * 60_000;
const MAX_FALLBACK_CONTEXTS = 64;

export interface MseDownloadFallbackContext {
  chromeDownloadId: number;
  tabId: number;
  assetId: string;
  createdAt: number;
  expiresAt: number;
}

let mutationTail: Promise<void> = Promise.resolve();

/** Preserve the supplied logical clock while counting queue and storage waits. */
function operationClock(now: number): () => number {
  const started = performance.now();
  return () => now + Math.max(0, performance.now() - started);
}

function serialize<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(operation, operation);
  mutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function isContext(value: unknown): value is MseDownloadFallbackContext {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<MseDownloadFallbackContext>;
  return (
    isId(candidate.chromeDownloadId) &&
    isId(candidate.tabId) &&
    typeof candidate.assetId === 'string' &&
    candidate.assetId.length > 0 &&
    typeof candidate.createdAt === 'number' &&
    Number.isSafeInteger(candidate.createdAt) &&
    candidate.createdAt >= 0 &&
    typeof candidate.expiresAt === 'number' &&
    Number.isSafeInteger(candidate.expiresAt) &&
    candidate.expiresAt > candidate.createdAt &&
    candidate.expiresAt - candidate.createdAt <= FALLBACK_CONTEXT_TTL_MS
  );
}

async function readContexts(now: () => number): Promise<{
  contexts: MseDownloadFallbackContext[];
  conflicts: Set<number>;
  needsCleanup: boolean;
}> {
  const stored = (await budgetedSessionStorage.get(FALLBACK_CONTEXTS_KEY))[FALLBACK_CONTEXTS_KEY];
  const conflicts = new Set<number>();
  if (!Array.isArray(stored)) return { contexts: [], conflicts, needsCleanup: stored !== undefined };
  const readTime = now();
  const unique = new Map<number, MseDownloadFallbackContext>();
  for (const context of stored) {
    if (!isContext(context) || context.createdAt > readTime || context.expiresAt <= readTime) continue;
    const id = context.chromeDownloadId;
    if (conflicts.has(id)) continue;
    const first = unique.get(id);
    // Preserve the first same-tab record, including its original expiry.
    // A tab closure must never turn a cross-tab collision into a valid grant.
    if (!first) unique.set(id, context);
    else if (first.tabId !== context.tabId) {
      unique.delete(id);
      conflicts.add(id);
    }
  }
  const contexts = [...unique.values()];
  return {
    contexts,
    conflicts,
    needsCleanup: contexts.length !== stored.length || contexts.length > MAX_FALLBACK_CONTEXTS,
  };
}

async function writeContexts(contexts: readonly MseDownloadFallbackContext[], now: () => number, terminalOnly = false): Promise<void> {
  // serialize() owns this source until settlement. Reserve the full source
  // envelope before making the sorted/truncated persistent projection. The
  // temporary JSON estimate and earlier read/incoming sources are not covered
  // by this ticket; this is not an end-to-end physical memory cap.
  const maxBytes = (JSON.stringify(contexts).length + FALLBACK_CONTEXTS_KEY.length + 5) * 2;
  await budgetedSessionStorage.setPrepared(
    // Only removal/expiry paths use reserved terminal headroom. Incoming
    // observations must never promote their additions to the critical lane.
    terminalOnly
      ? { writeClass: 'critical', purpose: 'fallback-finalization', maxBytes }
      : { writeClass: 'observation', maxBytes },
    () => ({
      [FALLBACK_CONTEXTS_KEY]: contexts
        // Admission can wait: preserve the operation's supplied logical clock
        // and never revive a source merely because it was live before the wait.
        .filter(context => context.expiresAt > now())
        .sort((left, right) => right.createdAt - left.createdAt)
        .slice(0, MAX_FALLBACK_CONTEXTS),
    }),
  );
}

export async function rememberMseDownloadFallbacks(
  tabId: number,
  records: readonly DownloadRecord[],
  now = Date.now(),
): Promise<void> {
  const currentTime = operationClock(now);
  const incoming = records.flatMap((record): MseDownloadFallbackContext[] =>
    !isId(record.chromeDownloadId) || (record.owner && record.owner.tabId !== tabId)
      ? []
      : [
          {
            chromeDownloadId: record.chromeDownloadId,
            tabId,
            assetId: record.assetId,
            createdAt: now,
            expiresAt: now + FALLBACK_CONTEXT_TTL_MS,
          },
        ],
  ).filter(isContext);
  if (incoming.length === 0) return;

  await serialize(async () => {
    const { contexts: current, conflicts, needsCleanup } = await readContexts(currentTime);
    const liveIncoming = incoming.filter(context => context.expiresAt > currentTime());
    if (liveIncoming.length === 0 && !needsCleanup) return;
    const byDownloadId = new Map(current.map(context => [context.chromeDownloadId, context]));
    let changed = needsCleanup;
    for (const context of liveIncoming) {
      const id = context.chromeDownloadId;
      if (conflicts.has(id)) continue;
      const first = byDownloadId.get(id);
      if (!first) {
        byDownloadId.set(id, context);
        changed = true;
      } else if (first.tabId !== context.tabId || first.assetId !== context.assetId) {
        byDownloadId.delete(id);
        conflicts.add(id);
        changed = true;
      }
    }
    if (changed) await writeContexts([...byDownloadId.values()], currentTime);
  });
}

export function takeMseDownloadFallback(
  chromeDownloadId: number,
  now = Date.now(),
): Promise<MseDownloadFallbackContext | undefined> {
  if (!isId(chromeDownloadId) || !Number.isSafeInteger(now) || now < 0) return Promise.resolve(undefined);
  const currentTime = operationClock(now);
  return serialize(async () => {
    const { contexts: current, needsCleanup } = await readContexts(currentTime);
    const found = current.find((context) => context.chromeDownloadId === chromeDownloadId);
    if (found) {
      await writeContexts(
        current.filter((context) => context.chromeDownloadId !== chromeDownloadId),
        currentTime,
        true,
      );
    } else if (needsCleanup) {
      await writeContexts(current, currentTime, true);
    }
    // Removal may itself queue behind another storage transaction. Never grant
    // a stale fallback merely because it was live before that await.
    return found && found.expiresAt > currentTime() ? found : undefined;
  });
}

export async function clearMseDownloadFallbacksForTab(
  tabId: number,
  now = Date.now(),
): Promise<void> {
  if (!isId(tabId) || !Number.isSafeInteger(now) || now < 0) return;
  const currentTime = operationClock(now);
  await serialize(async () => {
    const { contexts: current, needsCleanup } = await readContexts(currentTime);
    const remaining = current.filter((context) => context.tabId !== tabId);
    if (remaining.length !== current.length || needsCleanup) await writeContexts(remaining, currentTime, true);
  });
}

export function shouldStartMseCacheFallback(error?: string): boolean {
  if (error === DIRECT_DOWNLOAD_ADMISSION_EXPIRED) return false;
  const normalized = error?.trim().toUpperCase() ?? '';
  return (
    !normalized.includes('USER_') && !normalized.includes('FILE_') && !normalized.includes('CRASH')
  );
}
