export type MergeJobRevision = number | `${bigint}`;

const lastNumericRevision = Number.MAX_SAFE_INTEGER;
const lastNumericText = String(lastNumericRevision);
const firstExtendedRevision = '9007199254740992';

export function isMergeJobRevision(value: unknown): value is MergeJobRevision {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0;
  return typeof value === 'string' && value.length >= lastNumericText.length && value.length <= 32 &&
    value[0] !== '0' && !/[^0-9]/u.test(value) &&
    (value.length > lastNumericText.length || value > lastNumericText);
}

export function readMergeJobRevision(value: unknown): MergeJobRevision {
  // Older builds could persist this exact number after one mutation at the ceiling.
  if (value === lastNumericRevision + 1) return firstExtendedRevision;
  return isMergeJobRevision(value) ? value : 0;
}

export function mergeJobRevisionFields(revision: MergeJobRevision): {
  revision: MergeJobRevision;
  schemaVersion: 1 | 2;
} {
  return { revision, schemaVersion: typeof revision === 'number' ? 1 : 2 };
}

export function advanceMergeJobRevision(value: MergeJobRevision | undefined) {
  const current = readMergeJobRevision(value);
  if (typeof current === 'number' && current < lastNumericRevision)
    return mergeJobRevisionFields(current + 1);
  const next = (BigInt(current) + 1n).toString();
  if (!isMergeJobRevision(next)) throw new RangeError('Merge job revision exhausted');
  return mergeJobRevisionFields(next);
}

export function compareMergeJobRevisions(left: MergeJobRevision, right: MergeJobRevision): number {
  if (left === right) return 0;
  if (typeof left === 'number') {
    if (typeof right === 'string') return -1;
    return left < right ? -1 : 1;
  }
  if (typeof right === 'number') return 1;
  return left.length - right.length || (left < right ? -1 : 1);
}
