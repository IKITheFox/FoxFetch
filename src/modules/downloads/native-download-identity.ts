type NativeDownloadState = 'in_progress' | 'complete' | 'interrupted';

export type OwnedNativeDownload = Readonly<{
  state: NativeDownloadState;
  paused: boolean;
  canResume: boolean;
  exists: boolean;
  error?: string;
}>;

function ownData(item: object, field: string): unknown {
  const property = Object.getOwnPropertyDescriptor(item, field);
  if (property && !Object.hasOwn(property, 'value')) throw new Error('Unknown download field');
  return property?.value;
}

/** Interpret one exact-ID Chrome search. A foreign or malformed match does
 * not prove absence. The returned fields contain no URL, identity, or path. */
export function inspectExactNativeDownload(
  rows: unknown,
  expected: { id: number; extensionId: string; url: string },
): OwnedNativeDownload | 'absent' | undefined {
  try {
    if (
      !Number.isSafeInteger(expected.id) ||
      expected.id < 0 ||
      Object.is(expected.id, -0) ||
      !expected.extensionId ||
      !Array.isArray(rows) ||
      Object.getPrototypeOf(rows) !== Array.prototype ||
      rows.length > 1 ||
      Reflect.ownKeys(rows).length !== rows.length + 1
    )
      return;
    if (rows.length === 0) return 'absent';
    const item = ownData(rows, '0');
    if (!item || typeof item !== 'object' || Object.getPrototypeOf(item) !== Object.prototype)
      return;
    const url = ownData(item, 'url'),
      state = ownData(item, 'state'),
      paused = ownData(item, 'paused'),
      canResume = ownData(item, 'canResume'),
      exists = ownData(item, 'exists'),
      error = ownData(item, 'error');
    if (
      !Object.is(ownData(item, 'id'), expected.id) ||
      ownData(item, 'byExtensionId') !== expected.extensionId ||
      typeof url !== 'string' ||
      new URL(expected.url).href !== url ||
      (state !== 'in_progress' && state !== 'complete' && state !== 'interrupted') ||
      typeof paused !== 'boolean' ||
      typeof canResume !== 'boolean' ||
      typeof exists !== 'boolean' ||
      (error !== undefined && (typeof error !== 'string' || error.length > 128))
    )
      return;
    return { state, paused, canResume, exists, ...(error === undefined ? {} : { error }) };
  } catch {
    return;
  }
}
