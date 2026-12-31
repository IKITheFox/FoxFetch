import {
  DEFAULT_SETTINGS,
  SETTINGS_FILENAME_MIGRATION_KEY,
  SETTINGS_KEY,
  VIDEO_SAVE_POLICY_KEY,
} from '../../shared/constants';
import { appSettingsSchema } from '../../shared/schemas';
import { normalizeVersion22Settings } from '../../shared/settings-normalize';
import type { AppSettings } from '../../shared/types';
import { mergeDeepSettings } from '../../shared/utils';
import { createCustomDownloadDirectoryMetadata } from '../downloads/download-target';
import {
  settingsOrderSettings,
  settingsOrderStamp,
  type SettingsOrderJournal,
  type SettingsOrderWitness,
} from './settings-order-journal';

export const SETTINGS_ORDER_STAMP_KEY = '__foxfetchSettingsOrderV2';
export const POLICY_KEY = VIDEO_SAVE_POLICY_KEY;
export const MIGRATION_KEY = SETTINGS_FILENAME_MIGRATION_KEY;
export const WRITE_LOCK = 'foxfetch-settings-write-v2';
const MAX_PLAN_BYTES = 8192;
let absentFingerprint: Promise<string> | undefined;
// Journal validation admits four distinct witness keys. Keep only the last
// verified canonical value for each key, never a native view or its receipt.
const readyViewFingerprints = new Map<SettingsOrderWitness['key'], { text: string; digest: string }>();
type NativeArea = {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};

type NativeSettingsAreas = { sync: NativeArea; local: NativeArea | undefined };

export function nativeSettingsAreas(): NativeSettingsAreas {
  return { sync: chrome.storage.sync, local: chrome.storage.local };
}

export const SETTINGS_FIELDS = [
  'uiLanguage',
  'youtubeEnabled',
  'themeMode',
  'playback',
  'download',
  'autoScanGrantedSites',
  'showAdvancedMedia',
] as const;

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}
async function fingerprintText(text: string): Promise<string> {
  if (text.length * 2 > MAX_PLAN_BYTES) throw new Error('设置记录超出安全边界，请重新打开设置');
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
}

export async function fingerprint(value: unknown): Promise<string> {
  const text = canonical(value);
  if (value !== undefined) return fingerprintText(text);
  // Separate native snapshots still witness absence independently. Only the digest is shared.
  return (absentFingerprint ??= fingerprintText(text).catch((error: unknown) => {
    absentFingerprint = undefined;
    throw error;
  }));
}
export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function stamp(value: unknown) {
  if (!object(value) || !(SETTINGS_ORDER_STAMP_KEY in value)) return undefined;
  return settingsOrderStamp(value[SETTINGS_ORDER_STAMP_KEY]);
}

export function validateNative(value: unknown, settings: boolean, allowLegacy = false): void {
  if (value === undefined) return;
  if (!object(value)) throw new Error('设置原记录不可识别；已保留，请重新打开检查');
  const keys = Object.keys(value);
  const allowed = settings
    ? [...SETTINGS_FIELDS, SETTINGS_ORDER_STAMP_KEY]
    : ['mode', SETTINGS_ORDER_STAMP_KEY, ...(allowLegacy ? ['directory'] : [])];
  if (keys.length > allowed.length || keys.some((key) => !allowed.includes(key)))
    throw new Error('未知设置字段已保留，不能自动迁移');
  stamp(value);
  if (settings) {
    const input: Record<string, unknown> = {};
    for (const key of SETTINGS_FIELDS) if (Object.hasOwn(value, key)) input[key] = value[key];
    settingsOrderSettings(input, true);
  } else if (allowLegacy && value.mode === 'custom' && object(value.directory)) {
    const directory = value.directory;
    if (
      Object.keys(directory).length !== 3 ||
      Object.keys(directory).some((key) => !['handleId', 'name', 'selectedAt'].includes(key)) ||
      typeof directory.handleId !== 'string' ||
      directory.handleId.length > 128 ||
      typeof directory.name !== 'string' ||
      directory.name.length > 1024 ||
      typeof directory.selectedAt !== 'number'
    )
      throw new Error('旧目录候选超出安全边界，原件已保留');
    createCustomDownloadDirectoryMetadata(directory.handleId, directory.name, directory.selectedAt);
  } else if (value.mode !== 'ask' && value.mode !== 'automatic')
    throw new Error('旧保存位置已保留；请重新打开并确认');
}

const LEGACY_DEFAULT_FILENAME_TEMPLATE = '{title}-{index}';

function storedFilenameTemplate(value: unknown): string | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  const download = (value as { download?: unknown }).download;
  if (download == null || typeof download !== 'object') return undefined;
  const template = (download as { filenameTemplate?: unknown }).filenameTemplate;
  return typeof template === 'string' ? template : undefined;
}

/** Project the same raw preferences that the coordinator verifies and records. */
export function projectLegacySettings(
  value: unknown,
  filenameMigrationApplied: boolean,
  policy: unknown,
): AppSettings {
  const merged = mergeDeepSettings(DEFAULT_SETTINGS, (value ?? {}) as Partial<AppSettings>);
  const parsed = appSettingsSchema.safeParse(normalizeVersion22Settings(merged));
  let settings = parsed.success ? parsed.data : DEFAULT_SETTINGS;

  if (!filenameMigrationApplied) {
    const migrateLegacyDefault = storedFilenameTemplate(value) === LEGACY_DEFAULT_FILENAME_TEMPLATE;
    if (migrateLegacyDefault) {
      settings = {
        ...settings,
        download: {
          ...settings.download,
          filenameTemplate: DEFAULT_SETTINGS.download.filenameTemplate,
        },
      };
    }
  }

  // Existing site save choices remain authoritative during the UI migration.
  const mode = (policy as { mode?: string } | undefined)?.mode;
  if (mode === 'ask' || mode === 'automatic')
    settings = { ...settings, download: { ...settings.download, saveAs: mode === 'ask' } };
  return settings;
}

async function initializationSnapshot({ sync, local }: NativeSettingsAreas) {
  const [preferences, policy] = await Promise.all([
    sync.get([SETTINGS_KEY, MIGRATION_KEY]),
    local?.get(POLICY_KEY),
  ]);
  return {
    sync: preferences[SETTINGS_KEY],
    local: policy?.[POLICY_KEY],
    filenameMigrationApplied: preferences[MIGRATION_KEY] === true,
  };
}

export async function settingsWitness(
  area: 'sync' | 'local',
  key: SettingsOrderWitness['key'],
  value: unknown,
  operation: 'write' | 'inherit' = 'inherit',
): Promise<SettingsOrderWitness> {
  const digest = await fingerprint(value);
  return {
    area,
    key,
    operation,
    fingerprint: digest,
    expected: stamp(value) ?? { version: 1, fingerprint: digest },
  };
}

export async function readSettingsBaseline(
  journal: SettingsOrderJournal,
  areas: () => NativeSettingsAreas,
  currentPage?: () => boolean,
) {
  const state = await journal.state();
  if (state) return state;
  if (currentPage && !currentPage()) throw new Error('设置页面已退出');
  const original = await initializationSnapshot(areas());
  validateNative(original.sync, true);
  validateNative(original.local, false, true);
  // Missing journal is not an empty installation when owned native values survive.
  if (stamp(original.sync) || stamp(original.local))
    throw new Error('设置排序记录缺失，请保留原设置并重新打开');
  if (currentPage && !currentPage()) throw new Error('设置页面已退出');
  const current = await initializationSnapshot(areas());
  validateNative(current.sync, true);
  validateNative(current.local, false, true);
  const [originalSync, originalPolicy, syncWitness, policyWitness] = await Promise.all([
    fingerprint(original.sync),
    fingerprint(original.local),
    settingsWitness('sync', SETTINGS_KEY, current.sync),
    settingsWitness('local', POLICY_KEY, current.local),
  ]);
  if (originalPolicy !== policyWitness.fingerprint)
    throw new Error('初始化期间保存位置已变化；原件保留，请重新打开');
  if (
    originalSync !== syncWitness.fingerprint ||
    original.filenameMigrationApplied !== current.filenameMigrationApplied
  )
    throw new Error('初始化期间设置已变化；原件保留，请重新打开');
  // Project only the raw snapshot bound to the durable witnesses.
  const settings = projectLegacySettings(
    current.sync,
    current.filenameMigrationApplied,
    current.local,
  );
  if (currentPage && !currentPage()) throw new Error('设置页面已退出');
  return journal.initState(settings, [syncWitness, policyWitness]);
}

function matchesSettingsWitnessOwner(
  witness: SettingsOrderWitness,
  value: unknown,
): boolean {
  const owner = stamp(value);
  return witness.expected.version === 2
    ? owner !== undefined && canonical(owner) === canonical(witness.expected)
    : owner === undefined;
}

export async function matchesSettingsWitness(
  witness: SettingsOrderWitness,
  value: unknown,
): Promise<boolean> {
  if (!matchesSettingsWitnessOwner(witness, value)) return false;
  return (await fingerprint(value)) === witness.fingerprint;
}

export async function matchesSettingsView(
  { sync, local }: NativeSettingsAreas,
  witnesses: readonly SettingsOrderWitness[],
): Promise<boolean> {
  const syncKeys = witnesses.filter(({ area }) => area === 'sync').map(({ key }) => key);
  const localKeys = new Set<string>([POLICY_KEY]);
  for (const witness of witnesses) if (witness.area === 'local') localKeys.add(witness.key);
  const [preferences, policies] = await Promise.all([
    syncKeys.length ? sync.get(syncKeys) : undefined,
    local?.get([...localKeys]),
  ]);
  const policy = policies?.[POLICY_KEY];
  if (object(policy) && policy.mode === 'custom') return false;
  for (const witness of witnesses) {
    const value = (witness.area === 'sync' ? preferences : policies)?.[witness.key];
    if (!matchesSettingsWitnessOwner(witness, value)) return false;
    if (value === undefined) {
      if ((await fingerprint(value)) !== witness.fingerprint) return false;
      continue;
    }
    const text = canonical(value);
    const previous = readyViewFingerprints.get(witness.key);
    if (previous?.text === text) {
      if (previous.digest !== witness.fingerprint) return false;
      continue;
    }
    const digest = await fingerprintText(text);
    if (digest !== witness.fingerprint) return false;
    readyViewFingerprints.set(witness.key, { text, digest });
  }
  return true;
}

/** Called within the settings write lock, after the options subscriber is installed. */
export async function readReadySettingsViewUnderLock(
  journal: SettingsOrderJournal,
  areas: () => NativeSettingsAreas,
  currentPage?: () => boolean,
) {
  const current = await readSettingsBaseline(journal, areas, currentPage);
  if (
    (currentPage && !currentPage()) ||
    current.writingRequestId ||
    current.activeCount !== 0 ||
    current.latestDesired
  ) {
    return;
  }
  if (
    !(await matchesSettingsView(areas(), current.latestWitnesses)) ||
    (currentPage && !currentPage())
  )
    return;
  return { status: 'ready' as const, receipt: current.latestCommitted, notificationPending: false };
}

export function withSettingsWriteLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (!locks?.request)
    return Promise.reject(new Error('设置保存协调不可用，请重新打开设置'));
  return locks.request(WRITE_LOCK, { mode: 'exclusive' }, work);
}

/** The local reader leaves recovery and publication to the Worker. */
export function readOwnOptionsSettingsView(journal: SettingsOrderJournal, currentPage: () => boolean) {
  return withSettingsWriteLock(async () => {
    if (currentPage())
      return readReadySettingsViewUnderLock(journal, nativeSettingsAreas, currentPage);
  });
}

/** Establish a baseline early only after this page created the native journal schema. */
export async function initializeNewOptionsJournal(
  journal: SettingsOrderJournal,
  currentPage: () => boolean,
  requestedView?: () => boolean,
) {
  const locks = globalThis.navigator?.locks;
  if (!currentPage() || !locks?.request) return;
  return locks.request(WRITE_LOCK, { mode: 'exclusive', ifAvailable: true }, async (lock) => {
    if (!lock || !currentPage()) return;
    await readSettingsBaseline(journal, nativeSettingsAreas, currentPage);
    // The options reader registers its listeners before taking the journal.
    // Keep the fresh journal and native witness checks under the lock already held.
    if (requestedView?.() && currentPage())
      return readReadySettingsViewUnderLock(journal, nativeSettingsAreas, currentPage);
  });
}
