/** Same-document browser entry transition. The identifiers correlate observations only. */
export interface BilibiliHistoryEdgeBinding {
  readonly navigationType: 'push' | 'replace';
  readonly fromId: string;
  readonly toId: string;
}

const entryId = /^[A-Za-z0-9_-]{1,128}$/u;
const fieldNames = ['navigationType', 'fromId', 'toId'] as const;

export function readBilibiliHistoryEdgeBinding(
  value: unknown,
): BilibiliHistoryEdgeBinding | undefined {
  try {
    if (!value || typeof value !== 'object') return;
    // Availability is checked only when this optional evidence is requested.
    const apply = Reflect.apply;
    const regexpExec = RegExp.prototype.exec;
    const ownKeys = Reflect.ownKeys;
    const descriptor = Object.getOwnPropertyDescriptor;
    const getPrototype = Object.getPrototypeOf;
    const hasOwn = Object.hasOwn;
    const freeze = Object.freeze;
    const prototype = getPrototype(value);
    if ((prototype !== Object.prototype && prototype !== null) || ownKeys(value).length !== 3)
      return;
    const fields = fieldNames.map((name) => descriptor(value, name));
    if (fields.some((property) => !property || !property.enumerable || !hasOwn(property, 'value')))
      return;
    const navigationType: unknown = fields[0]!.value;
    const fromId: unknown = fields[1]!.value;
    const toId: unknown = fields[2]!.value;
    if (
      (navigationType !== 'push' && navigationType !== 'replace') ||
      typeof fromId !== 'string' ||
      typeof toId !== 'string' ||
      fromId === toId ||
      apply(regexpExec, entryId, [fromId])?.[0] !== fromId ||
      apply(regexpExec, entryId, [toId])?.[0] !== toId
    )
      return;
    if (getPrototype(value) !== prototype || ownKeys(value).length !== fieldNames.length) return;
    for (let index = 0; index < fieldNames.length; index++) {
      const original = fields[index]!;
      const current = descriptor(value, fieldNames[index]!);
      if (
        !current ||
        !hasOwn(current, 'value') ||
        current.value !== original.value ||
        current.enumerable !== original.enumerable ||
        current.writable !== original.writable ||
        current.configurable !== original.configurable
      )
        return;
    }
    return freeze({ navigationType, fromId, toId });
  } catch {
    return undefined;
  }
}
