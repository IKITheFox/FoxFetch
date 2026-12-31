/** Numeric references are legacy-only: never grant automatic recovery from them. */
export interface RequestRuleLease {
  version: 2;
  id: number;
  scope: 'download' | 'merge';
  ownerId: string;
  generation: string;
}
export type RequestRuleReference = number | RequestRuleLease;
export const REQUEST_RULE_V2_START = 1_900_020_000;
export const REQUEST_RULE_V2_LIMIT = REQUEST_RULE_V2_START + 20_000;

export function isRequestRuleLease(value: unknown): value is RequestRuleLease {
  if (!value || typeof value !== 'object') return false;
  const lease = value as RequestRuleLease;
  const start = REQUEST_RULE_V2_START + (lease.scope === 'merge' ? 10_000 : 0);
  return (
    lease.version === 2 &&
    (lease.scope === 'download' || lease.scope === 'merge') &&
    Number.isInteger(lease.id) &&
    lease.id >= start &&
    lease.id < start + 10_000 &&
    typeof lease.ownerId === 'string' &&
    /^[\w-]{1,128}$/u.test(lease.ownerId) &&
    typeof lease.generation === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(lease.generation)
  );
}

export function isRequestRuleReference(value: unknown): value is RequestRuleReference {
  return (
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    isRequestRuleLease(value)
  );
}

export function sameRequestRuleReference(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' || typeof b === 'number') return a === b;
  return (
    isRequestRuleLease(a) &&
    isRequestRuleLease(b) &&
    a.id === b.id &&
    a.scope === b.scope &&
    a.ownerId === b.ownerId &&
    a.generation === b.generation
  );
}

export function assertRequestRuleOwner(ref: RequestRuleReference, ownerId: string): void {
  if (typeof ref !== 'number' && (!isRequestRuleLease(ref) || ref.ownerId !== ownerId))
    throw new Error('媒体请求规则归属无法验证，请重新选择媒体后重试。');
}
