import type { AppSettings } from '../../shared/types';

export interface SettingsOrderStamp {
  version: 2;
  authorityId: string;
  requestId: string;
  revision: number;
}

export interface SettingsOrderReceipt extends SettingsOrderStamp {
  settings: AppSettings;
}

export type SettingsOrderJournalErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RECORD'
  | 'NOT_INITIALIZED'
  | 'NOT_FOUND'
  | 'INVALID_PHASE'
  | 'CAPACITY'
  | 'COUNTER_EXHAUSTED'
  | 'CLOSED';

export class SettingsOrderJournalError extends Error {
  constructor(readonly code: SettingsOrderJournalErrorCode) {
    super(code);
    this.name = 'SettingsOrderJournalError';
  }
}

type Plain = Record<string, unknown>;
const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/iu;

export function fail(code: SettingsOrderJournalErrorCode): never {
  throw new SettingsOrderJournalError(code);
}

export function object(value: unknown): Plain {
  if (value === null || typeof value !== 'object') fail('INVALID_INPUT');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail('INVALID_INPUT');
  return value as Plain;
}

export function fields(value: unknown, required: string[], optional: string[] = []): Plain {
  const item = object(value);
  const allowed = new Set([...required, ...optional]);
  if (required.some((key) => !Object.hasOwn(item, key))) fail('INVALID_INPUT');
  for (const key of Reflect.ownKeys(item)) {
    if (typeof key !== 'string' || !allowed.has(key)) fail('INVALID_INPUT');
    const descriptor = Object.getOwnPropertyDescriptor(item, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('INVALID_INPUT');
  }
  return item;
}

export function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    fail('INVALID_INPUT');
  return value;
}

export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) fail('INVALID_INPUT');
  return value;
}

export function choice<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail('INVALID_INPUT');
  return value as T;
}

function boolean(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('INVALID_INPUT');
  return value;
}

function number(value: unknown, minimum: number, maximum: number, integer = false): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < minimum ||
    value > maximum ||
    (integer && !Number.isSafeInteger(value))
  )
    fail('INVALID_INPUT');
  return value;
}

/** Strict allowlist validation happens before copying or serializing input. */
export function settingsOrderSettings(value: unknown, partial: false): AppSettings;
export function settingsOrderSettings(value: unknown, partial: true): Partial<AppSettings>;
export function settingsOrderSettings(
  value: unknown,
  partial = false,
): AppSettings | Partial<AppSettings> {
  const required = [
    'themeMode',
    'playback',
    'download',
    'autoScanGrantedSites',
    'showAdvancedMedia',
  ];
  const item = fields(
    value,
    partial ? [] : required,
    partial ? [...required, 'uiLanguage', 'youtubeEnabled'] : ['uiLanguage', 'youtubeEnabled'],
  );
  const result: Plain = {};
  if (item.uiLanguage !== undefined) result.uiLanguage = choice(item.uiLanguage, ['zh-CN', 'en']);
  if (item.youtubeEnabled !== undefined) result.youtubeEnabled = boolean(item.youtubeEnabled);
  if (Object.hasOwn(item, 'themeMode'))
    result.themeMode = choice(item.themeMode, ['auto', 'light', 'dark']);
  if (Object.hasOwn(item, 'autoScanGrantedSites'))
    result.autoScanGrantedSites = boolean(item.autoScanGrantedSites);
  if (Object.hasOwn(item, 'showAdvancedMedia'))
    result.showAdvancedMedia = boolean(item.showAdvancedMedia);
  if (Object.hasOwn(item, 'playback')) {
    const keys = ['defaultRate', 'lockRate', 'preservesPitch', 'seekStep', 'showController'];
    const playback = fields(item.playback, partial ? [] : keys, partial ? keys : []);
    const parsed: Plain = {};
    for (const key of keys) {
      if (!Object.hasOwn(playback, key)) continue;
      parsed[key] =
        key === 'defaultRate'
          ? number(playback[key], 0.0625, 16)
          : key === 'seekStep'
            ? number(playback[key], 1, 120)
            : boolean(playback[key]);
    }
    result.playback = parsed;
  }
  if (Object.hasOwn(item, 'download')) {
    const requiredDownload = ['saveAs', 'concurrentDownloads', 'filenameTemplate'];
    const download = fields(
      item.download,
      partial ? [] : requiredDownload,
      partial ? [...requiredDownload, 'preference'] : ['preference'],
    );
    const parsed: Plain = {};
    if (download.preference !== undefined)
      parsed.preference = choice(download.preference, ['compatibility', 'quality', 'size']);
    if (Object.hasOwn(download, 'saveAs')) parsed.saveAs = boolean(download.saveAs);
    if (Object.hasOwn(download, 'concurrentDownloads'))
      parsed.concurrentDownloads = number(download.concurrentDownloads, 1, 8, true);
    if (Object.hasOwn(download, 'filenameTemplate')) {
      if (
        typeof download.filenameTemplate !== 'string' ||
        download.filenameTemplate.length < 1 ||
        download.filenameTemplate.length > 120
      )
        fail('INVALID_INPUT');
      parsed.filenameTemplate = download.filenameTemplate;
    }
    result.download = parsed;
  }
  return result as unknown as AppSettings | Partial<AppSettings>;
}

export function settingsOrderStamp(value: unknown): SettingsOrderStamp {
  const item = fields(value, ['version', 'authorityId', 'requestId', 'revision']);
  if (item.version !== 2) fail('INVALID_INPUT');
  return {
    version: 2,
    authorityId: uuid(item.authorityId),
    requestId: uuid(item.requestId),
    revision: positive(item.revision),
  };
}

export function settingsOrderReceipt(value: unknown): SettingsOrderReceipt {
  const item = fields(value, ['version', 'authorityId', 'requestId', 'revision', 'settings']);
  const stamp = settingsOrderStamp({
    version: item.version,
    authorityId: item.authorityId,
    requestId: item.requestId,
    revision: item.revision,
  });
  return { ...stamp, settings: settingsOrderSettings(item.settings, false) };
}

export function canonicalSettingsOrderSettings(value: AppSettings): string {
  return JSON.stringify(settingsOrderSettings(value, false));
}
