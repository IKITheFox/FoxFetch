import type { MediaAsset } from '../../shared/types';
import type { NetworkRequestContext } from '../network/observer';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  }
  return value;
}

/** Exact evidence only: no URL normalization, credential stripping or track folding. */
export function pendingObservationIdentity(
  asset: MediaAsset,
  context: NetworkRequestContext,
): string {
  const evidence = { ...asset };
  delete evidence.lastObservedAt;
  // Discovery/observation clocks change on repeated requests, not resource identity.
  return JSON.stringify(canonical({ ...evidence, discoveredAt: 0, context }));
}
