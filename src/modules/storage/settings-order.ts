import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../shared/constants';
import type { AppSettings } from '../../shared/types';
import { appSettingsSchema } from '../../shared/schemas';
import { mergeDeepSettings } from '../../shared/utils';
import { normalizeVersion22Settings } from '../../shared/settings-normalize';
import { mergeSettingsDraft } from './settings-ui';
import {
  SETTINGS_ORDER_STAMP_KEY,
  SETTINGS_FIELDS,
  POLICY_KEY,
  MIGRATION_KEY,
  canonical,
  fingerprint,
  matchesSettingsView,
  matchesSettingsWitness,
  nativeSettingsAreas,
  object,
  readReadySettingsViewUnderLock,
  readSettingsBaseline,
  settingsWitness,
  stamp,
  validateNative,
  withSettingsWriteLock,
} from './settings-order-baseline';
import { SettingsFanoutScheduler } from './settings-fanout';
import {
  createSettingsDomainActivity,
  settingsObservationData,
  type SettingsHistoryRead,
  type SettingsHistoryObservation,
} from './settings-domain-observation';
import {
  SettingsOrderJournal,
  settingsOrderStamp,
  settingsOrderSettings,
  type SettingsOrderPlan,
  type SettingsOrderReceipt,
  type SettingsOrderRecord,
  type SettingsOrderWitness,
  type SettingsOrderWritePlan,
  type SettingsOrderCandidate,
  settingsOrderCandidate,
} from './settings-order-journal';

export { SETTINGS_ORDER_STAMP_KEY } from './settings-order-baseline';

const MAX_PENDING = 32;

export interface SettingsImportCandidate extends SettingsOrderCandidate {
  settings: AppSettings;
}
export type SettingsOrderView =
  | { status: 'ready'; receipt: SettingsOrderReceipt; notificationPending: boolean }
  | {
      status: 'recovery-required';
      receipt?: SettingsOrderReceipt;
      reason: string;
      candidate?: SettingsImportCandidate;
    };
export type SettingsSaveResult =
  | {
      status: 'saved';
      requestId: string;
      storageCommitted: true;
      receipt: SettingsOrderReceipt;
      notificationPending: boolean;
    }
  | {
      status: 'receipt-pending';
      requestId: string;
      storageCommitted: true;
      receiptPending: true;
      settings: AppSettings;
    }
  | { status: 'partial'; requestId: string; storageCommitted: false; recoveryRequired: true }
  | { status: 'failed'; requestId: string; storageCommitted: false; error: string }
  | { status: 'queued'; requestId: string; storageCommitted: false };
export interface SettingsSaveToken {
  version: 2;
  authorityId: string;
  requestId: string;
}

function ownedStamp(entry: SettingsOrderRecord) {
  return settingsOrderStamp({
    version: 2,
    authorityId: entry.authorityId,
    requestId: entry.requestId,
    revision: entry.revision,
  });
}
const NESTED_FIELDS = {
  playback: ['defaultRate', 'lockRate', 'preservesPitch', 'seekStep', 'showController'],
  download: ['preference', 'saveAs', 'concurrentDownloads', 'filenameTemplate'],
};
function capturePatch(input: Partial<AppSettings>): Partial<AppSettings> {
  if (!object(input)) throw new Error('无效设置请求，请重新打开设置');
  const copy: Record<string, unknown> = {};
  const copyField = (source: Record<string, unknown>, key: string) => {
    const field = Object.getOwnPropertyDescriptor(source, key);
    if (!field || !('value' in field)) throw new Error('设置请求必须是不可变数据');
    const value: unknown = field.value;
    if (
      !['string', 'boolean', 'number', 'undefined'].includes(typeof value) ||
      (typeof value === 'string' && value.length > 120) ||
      (typeof value === 'number' && !Number.isFinite(value))
    )
      throw new Error('设置字段无效');
    return value;
  };
  for (const key in input) {
    if (!Object.hasOwn(input, key)) throw new Error('无效设置字段');
    if (!SETTINGS_FIELDS.includes(key as (typeof SETTINGS_FIELDS)[number]))
      throw new Error('未知设置字段');
    if (key === 'playback' || key === 'download') {
      const field = Object.getOwnPropertyDescriptor(input, key);
      if (!field || !('value' in field) || !object(field.value)) throw new Error('无效设置字段');
      const source = field.value as Record<string, unknown>,
        nested: Record<string, unknown> = {};
      for (const name in source) {
        if (!Object.hasOwn(source, name) || !NESTED_FIELDS[key].includes(name))
          throw new Error('未知设置字段');
        nested[name] = copyField(source, name);
      }
      copy[key] = nested;
    } else copy[key] = copyField(input, key);
  }
  return settingsOrderSettings(copy, true);
}

export class SettingsOrderCoordinator {
  private tail: Promise<unknown> = Promise.resolve();
  private installOpening: { viewRequested: boolean } | undefined;
  private pending = 0;
  private readonly processing = new Map<string, Promise<SettingsSaveResult>>();
  private readonly nativeCommitted = new Map<string, AppSettings>();
  private publish: ((receipt: SettingsOrderReceipt) => void) | undefined;
  private readonly historyActivity = createSettingsDomainActivity();
  private historyFanout: SettingsFanoutScheduler | undefined;

  bindHistoryFanout(fanout: SettingsFanoutScheduler): void {
    this.historyActivity.change();
    this.historyFanout = fanout instanceof SettingsFanoutScheduler ? fanout : undefined;
  }

  private readHistoryLocal() {
    try {
      if (
        !this.historyActivity.idle() ||
        this.pending !== 0 ||
        this.processing.size !== 0 ||
        this.nativeCommitted.size !== 0 ||
        !this.historyFanout ||
        !this.publish
      )
        return;
      const journal = this.journal.readHistoryObservation(),
        fanout = this.historyFanout.readHistoryObservation();
      if (!journal?.complete || !fanout?.complete) return;
      return settingsObservationData(
        {
          pending: this.pending,
          processing: [...this.processing],
          nativeCommitted: [...this.nativeCommitted],
          activity: this.historyActivity.facts(),
        },
        [this.journal, this.historyFanout, this.tail, this.publish],
        [journal, fanout],
      );
    } catch {
      return;
    }
  }

  private async readHistoryPersisted(read: SettingsHistoryRead, live: () => boolean) {
    const journal = await this.journal.readHistoryRaw(read, live);
    if (
      !journal ||
      !live() ||
      journal.state.activeCount !== 0 ||
      journal.state.writingRequestId !== null ||
      journal.state.latestDesired !== null
    )
      return;
    const areas = this.areas();
    if (!areas.local) return;
    const sync = await this.historyActivity.native(read, live, () =>
      areas.sync.get([SETTINGS_KEY, MIGRATION_KEY]),
    );
    const local = await this.historyActivity.native(read, live, () =>
      areas.local!.get([
        POLICY_KEY,
        'foxfetch:merge-path-policy:youtube',
        'foxfetch:merge-path-policy:bilibili',
      ]),
    );
    if (!sync || !local || !live()) return;
    const raw = { sync, local, journal: journal.raw };
    if (!settingsObservationData(raw).complete) return;
    const exactArea = (value: Record<string, unknown>, keys: readonly string[]) => {
      if (
        Object.getPrototypeOf(value) !== Object.prototype ||
        Reflect.ownKeys(value).some((key) => typeof key !== 'string' || !keys.includes(key))
      )
        throw new Error('Unknown native settings fields');
    };
    exactArea(sync, [SETTINGS_KEY, MIGRATION_KEY]);
    exactArea(local, [
      POLICY_KEY,
      'foxfetch:merge-path-policy:youtube',
      'foxfetch:merge-path-policy:bilibili',
    ]);
    if (sync[MIGRATION_KEY] !== undefined && sync[MIGRATION_KEY] !== true) return;
    validateNative(sync[SETTINGS_KEY], true);
    for (const key of [
      POLICY_KEY,
      'foxfetch:merge-path-policy:youtube',
      'foxfetch:merge-path-policy:bilibili',
    ])
      validateNative(local[key], false);
    const latest = journal.state.latestCommitted;
    const witnesses = journal.state.latestWitnesses;
    const digest = (value: unknown) =>
      this.historyActivity.native(read, live, () => fingerprint(value));
    if (
      !witnesses.some((item) => item.area === 'sync' && item.key === SETTINGS_KEY) ||
      !witnesses.some((item) => item.area === 'local' && item.key === POLICY_KEY)
    )
      return;
    for (const witness of witnesses) {
      const value = (witness.area === 'sync' ? sync : local)[witness.key];
      const owner = stamp(value);
      if (
        witness.expected.version === 2
          ? !owner || canonical(owner) !== canonical(witness.expected)
          : owner !== undefined
      )
        return;
      if ((await digest(value)) !== witness.fingerprint || !live()) return;
    }
    // Historical write witnesses have reconstructable exact payloads. Inherited
    // witnesses retain their raw fingerprint and strict earlier-stamp binding;
    // only witnesses for currently stored values are compared to current native IO.
    for (const entry of journal.records) {
      for (const witness of entry.plan.write?.witnesses ?? []) {
        if (witness.operation !== 'write') continue;
        const target = entry.plan.write!.target;
        const value =
          witness.key === SETTINGS_KEY
            ? { ...target, [SETTINGS_ORDER_STAMP_KEY]: ownedStamp(entry) }
            : {
                mode: target.download.saveAs ? 'ask' : 'automatic',
                [SETTINGS_ORDER_STAMP_KEY]: ownedStamp(entry),
              };
        if ((await digest(value)) !== witness.fingerprint || !live()) return;
      }
    }
    for (const key of [
      'foxfetch:merge-path-policy:youtube',
      'foxfetch:merge-path-policy:bilibili',
    ] as const) {
      const value = local[key];
      if (value === undefined || witnesses.some((witness) => witness.key === key)) continue;
      const owner = stamp(value);
      if (!owner || owner.authorityId !== latest.authorityId) return;
      const original = journal.records.find(
        (entry) =>
          entry.phase === 'committed' &&
          entry.authorityId === owner.authorityId &&
          entry.requestId === owner.requestId &&
          entry.revision === owner.revision,
      );
      const witness = original?.plan.write?.witnesses.find(
        (item) => item.key === key && item.operation === 'write',
      );
      if (!witness || (await digest(value)) !== witness.fingerprint || !live()) return;
    }
    if (
      journal.records.some(
        (entry) => entry.phase === 'committed' && entry.kind === 'settings-save',
      ) &&
      sync[MIGRATION_KEY] !== true
    )
      return;
    const fields: Record<string, unknown> = {};
    const current = sync[SETTINGS_KEY];
    if (object(current))
      for (const key of SETTINGS_FIELDS)
        if (Object.hasOwn(current, key)) fields[key] = current[key];
    const projected = appSettingsSchema.parse(
      normalizeVersion22Settings(
        mergeDeepSettings(DEFAULT_SETTINGS, settingsOrderSettings(fields, true)),
      ),
    );
    const policy = local[POLICY_KEY];
    if (object(policy)) projected.download.saveAs = policy.mode === 'ask';
    if (canonical(projected) !== canonical(latest.settings)) return;
    return settingsObservationData(raw);
  }

  /** Fresh raw reads only. Never calls view/read/wait/recover/init/notify. */
  observeHistoryDomain(
    read: SettingsHistoryRead,
    live: () => boolean = () => true,
  ): Promise<SettingsHistoryObservation | undefined> {
    return this.historyActivity.observe(
      read,
      live,
      () => this.readHistoryLocal(),
      (reader, alive) => this.readHistoryPersisted(reader, alive),
    );
  }
  isHistoryDomainCurrent(handle: SettingsHistoryObservation): boolean {
    return this.historyActivity.current(handle, () => this.readHistoryLocal());
  }
  sameHistoryDomain(left: SettingsHistoryObservation, right: SettingsHistoryObservation): boolean {
    return this.historyActivity.same(left, right, () => this.readHistoryLocal());
  }
  releaseHistoryDomain(handle: SettingsHistoryObservation): void {
    this.historyActivity.release(handle);
  }
  constructor(
    readonly journal = new SettingsOrderJournal(),
    private readonly areas = nativeSettingsAreas,
  ) {}
  setPublisher(publish: (receipt: SettingsOrderReceipt) => void) {
    this.historyActivity.change();
    this.publish = publish;
  }
  private notify(receipt: SettingsOrderReceipt) {
    // Publication is detached; an observer cannot negate an already committed save.
    try {
      this.publish?.(receipt);
    } catch {
      /* durable desired receipt remains pending */
    }
  }
  private locked<T>(work: () => Promise<T>): Promise<T> {
    const historyTicket = this.historyActivity.begin();
    return this.historyActivity.task(historyTicket, withSettingsWriteLock(work));
  }
  private async raw() {
    const areas = this.areas();
    const [sync, local] = await Promise.all([
      areas.sync.get(SETTINGS_KEY),
      areas.local?.get(POLICY_KEY) ?? Promise.resolve<Record<string, unknown>>({}),
    ]);
    return { sync: sync[SETTINGS_KEY], local: local[POLICY_KEY] };
  }
  private async matches(witnesses: readonly SettingsOrderWitness[]): Promise<boolean> {
    const areas = this.areas();
    for (const witness of witnesses) {
      const value = (await areas[witness.area]?.get(witness.key))?.[witness.key];
      if (!(await matchesSettingsWitness(witness, value))) return false;
    }
    return true;
  }
  private baseline() {
    return readSettingsBaseline(this.journal, this.areas);
  }

  private async recover(record: SettingsOrderRecord): Promise<SettingsOrderReceipt | undefined> {
    if (record.phase === 'uncertain' || !record.plan.write) return undefined;
    let receipt: SettingsOrderReceipt | undefined;
    if (record.phase === 'storage-committed') receipt = await this.journal.commit(record.requestId);
    else {
      if (!(await this.matches(record.plan.write.witnesses))) return undefined;
      if (record.phase === 'writing') {
        await this.journal.markStorageCommitted(record.requestId, record.plan.write.target);
        receipt = await this.journal.commit(record.requestId);
      } else receipt = record.receipt;
    }
    // Retain native success only while its durable first receipt is unresolved.
    if (receipt) this.nativeCommitted.delete(record.requestId);
    return receipt;
  }
  private async candidate(): Promise<SettingsImportCandidate> {
    const raw = await this.raw();
    validateNative(raw.sync, true);
    validateNative(raw.local, false, true);
    const fields: Record<string, unknown> = {};
    if (object(raw.sync))
      for (const key of SETTINGS_FIELDS)
        if (Object.hasOwn(raw.sync, key)) fields[key] = raw.sync[key];
    let settings = appSettingsSchema.parse(
      normalizeVersion22Settings(
        mergeDeepSettings(DEFAULT_SETTINGS, settingsOrderSettings(fields, true)),
      ),
    );
    if (object(raw.local) && (raw.local.mode === 'ask' || raw.local.mode === 'automatic'))
      settings = {
        ...settings,
        download: { ...settings.download, saveAs: raw.local.mode === 'ask' },
      };
    const witness = settingsOrderCandidate({
      fingerprint: await fingerprint(raw),
      ...(object(raw.local) && raw.local.mode === 'custom'
        ? { legacyPolicy: { mode: 'custom', directory: raw.local.directory } }
        : {}),
    });
    return { ...witness, settings };
  }
  async viewOnInstall(): Promise<SettingsOrderView | undefined> {
    if (this.installOpening) return;
    const opening = { viewRequested: false };
    this.installOpening = opening;
    try {
      // Opening IndexedDB does not read or change authority. Let a real
      // consumer share it and acquire the write lock without a duplicate view.
      await this.journal.prepareConnection();
      if (!opening.viewRequested) return await this.view();
    } finally {
      this.installOpening = undefined;
    }
  }

  /** Top-level options may read a committed view locally. The Worker still
   * owns recovery and publication, even when this read creates the baseline. */
  viewReadyForOptions(): Promise<Extract<SettingsOrderView, { status: 'ready' }> | undefined> {
    return this.locked(() => readReadySettingsViewUnderLock(this.journal, this.areas));
  }

  async view(): Promise<SettingsOrderView> {
    if (this.installOpening) this.installOpening.viewRequested = true;
    return this.locked(async () => {
      let current = await this.baseline();
      if (current.writingRequestId) {
        const writing = await this.journal.read(current.writingRequestId);
        if (!writing) throw new Error('设置排序记录无法验证');
        const receipt = await this.recover(writing);
        if (!receipt)
          return {
            status: 'recovery-required',
            receipt: current.latestCommitted,
            reason: '设置保存结果尚未确认；请勿重复写入，重新打开后检查恢复状态。',
          };
        this.notify(receipt);
        const recovered = await this.journal.state();
        if (!recovered) throw new Error('设置排序记录不可用');
        current = recovered;
      }
      if (!(await matchesSettingsView(this.areas(), current.latestWitnesses))) {
        let candidate: SettingsImportCandidate | undefined;
        try {
          candidate = await this.candidate();
        } catch {
          /* unknown original is preserved, never imported */
        }
        return {
          status: 'recovery-required',
          receipt: current.latestCommitted,
          reason: '检测到旧版本或外部设置变化；原值已保留，请确认导入或升级后再保存。',
          ...(candidate ? { candidate } : {}),
        };
      }
      if (current.latestDesired) this.notify(current.latestDesired);
      return {
        status: 'ready',
        receipt: current.latestCommitted,
        notificationPending: current.latestDesired !== null,
      };
    });
  }

  stage(
    patch: Partial<AppSettings>,
    base?: AppSettings,
    authorityId?: string,
  ): Promise<SettingsSaveToken> {
    return this.enqueue(
      () => ({
        patch: capturePatch(patch),
        ...(base === undefined ? {} : { base: settingsOrderSettings(base, false) }),
      }),
      'settings-save',
      authorityId,
    );
  }
  stagePolicy(platform: 'youtube' | 'bilibili', mode: 'automatic' | 'ask') {
    return this.enqueue(() => {
      if (!['youtube', 'bilibili'].includes(platform) || !['automatic', 'ask'].includes(mode))
        throw new Error('无效保存位置策略');
      return { policy: { platform, mode } };
    }, 'video-policy');
  }
  stageImport(
    authorityId: string,
    candidateFingerprint: string,
    saveAs: boolean,
  ): Promise<SettingsSaveToken> {
    return this.enqueue(
      () => {
        if (typeof saveAs !== 'boolean') throw new Error('必须明确选择保存位置');
        return {
          patch: { download: { ...DEFAULT_SETTINGS.download, saveAs } },
          candidate: settingsOrderCandidate({ fingerprint: candidateFingerprint }),
        };
      },
      'settings-save',
      authorityId,
    );
  }
  private enqueue(
    capture: () => SettingsOrderPlan,
    kind: SettingsOrderRecord['kind'],
    authorityId?: string,
    finish?: () => Promise<void>,
    settled?: (work: Promise<SettingsSaveResult>) => void,
  ) {
    const historyTicket = this.historyActivity.begin();
    // A fixed bounded envelope is reserved before reading/copying caller fields.
    if (this.pending >= MAX_PENDING) {
      this.historyActivity.end(historyTicket);
      return Promise.reject(new Error('设置保存繁忙；未写入，请稍后重试'));
    }
    this.pending += 1;
    let plan: SettingsOrderPlan;
    try {
      plan = capture();
    } catch (error) {
      this.pending -= 1;
      this.historyActivity.end(historyTicket);
      return Promise.reject(error);
    }
    let accepted!: (entry: SettingsOrderRecord) => void, rejected!: (error: unknown) => void;
    const prepare = new Promise<SettingsOrderRecord>((resolve, reject) => {
      accepted = resolve;
      rejected = reject;
    });
    const work: Promise<SettingsSaveResult> = this.tail.then(() =>
      this.locked(async () => {
        let state = await this.baseline();
        if (state.writingRequestId) {
          const owner = await this.journal.read(state.writingRequestId);
          const recovered = owner && (await this.recover(owner));
          if (!recovered) throw new Error('设置结果尚待恢复，未接受新保存，请重新打开检查');
          this.notify(recovered);
          state = (await this.journal.state())!;
        }
        if (authorityId !== undefined && authorityId !== state.authorityId)
          throw new Error('设置界面版本已变化，请重新打开');
        const older = (await this.journal.list()).find((entry) => entry.phase === 'prepared');
        if (older) {
          const previous = await this.processLocked(older);
          if (previous.status !== 'saved' && previous.status !== 'failed')
            throw new Error('较早设置请求尚待恢复；未接受新保存');
        }
        if (plan.candidate) {
          const confirmed = await this.candidate();
          if (confirmed.fingerprint !== plan.candidate.fingerprint)
            throw new Error('候选设置已变化，请重新确认');
          plan = {
            patch: {
              ...confirmed.settings,
              download: { ...confirmed.settings.download, saveAs: plan.patch!.download!.saveAs },
            },
            candidate: settingsOrderCandidate({
              fingerprint: confirmed.fingerprint,
              ...(confirmed.legacyPolicy ? { legacyPolicy: confirmed.legacyPolicy } : {}),
            }),
          };
        }
        const entry = await this.journal.reserve(kind, plan);
        this.processing.set(entry.requestId, work);
        accepted(entry);
        const result = await this.processLocked(entry, Boolean(plan.candidate));
        if (finish && result.status === 'saved') {
          let finishFailed = false;
          let finishFailure: unknown;
          try {
            await finish();
          } catch (error) {
            finishFailed = true;
            finishFailure = error;
          }
          if (finishFailed) {
            const original = await this.journal.read(entry.requestId);
            const previous = original!.plan.write!.before.download.saveAs ? 'ask' : 'automatic';
            const rollback = await this.journal.reserve('video-policy', {
              policy: { platform: plan.policy!.platform, mode: previous },
            });
            const restored = await this.processLocked(rollback);
            if (restored.status !== 'saved')
              throw new Error('保存位置恢复尚未确认，请保留原值并重新打开检查', {
                cause: 'SETTINGS_COMPENSATION_UNCONFIRMED',
              });
            throw finishFailure;
          }
        } else if (finish && result.status !== 'saved')
          throw new Error('保存位置回执待恢复，未执行会话确认');
        return result;
      }),
    );
    this.tail = work.catch(() => undefined);
    settled?.(work);
    void work.catch(rejected);
    void prepare.catch(() => undefined);
    void work
      .finally(() => {
        this.pending -= 1;
        this.historyActivity.end(historyTicket);
      })
      .catch(() => undefined);
    return prepare.then((entry) => {
      void work
        .finally(() => {
          this.processing.delete(entry.requestId);
        })
        .catch(() => undefined);
      return { version: 2 as const, authorityId: entry.authorityId, requestId: entry.requestId };
    });
  }

  private async writePlan(
    entry: SettingsOrderRecord,
    confirmedImport = false,
  ): Promise<SettingsOrderWritePlan> {
    const state = await this.baseline();
    if (entry.plan.candidate) {
      if (
        !confirmedImport ||
        (await this.candidate()).fingerprint !== entry.plan.candidate.fingerprint
      )
        throw new Error('候选设置必须重新确认，不会自动导入');
    } else if (!(await this.matches(state.latestWitnesses))) {
      throw new Error('外部设置变化需要确认导入');
    }
    const before = state.latestCommitted.settings;
    const patch = entry.plan.policy
      ? { download: { ...before.download, saveAs: entry.plan.policy.mode === 'ask' } }
      : (entry.plan.patch ?? {});
    const next = appSettingsSchema.parse(
      normalizeVersion22Settings(
        entry.plan.base
          ? mergeSettingsDraft(entry.plan.base, mergeDeepSettings(entry.plan.base, patch), before)
          : mergeDeepSettings(before, patch),
      ),
    );
    const owner = ownedStamp(entry);
    const raw = await this.raw();
    // External sync and writes outside this coordinator are not serialized
    // by our lock. Bind the exact input used below, including inherited keys.
    if (entry.plan.candidate) {
      if ((await fingerprint(raw)) !== entry.plan.candidate.fingerprint)
        throw new Error('候选设置已变化，请重新确认');
    } else {
      const preferences = state.latestWitnesses.find((item) => item.key === SETTINGS_KEY);
      const policy = state.latestWitnesses.find((item) => item.key === POLICY_KEY);
      if (!preferences || !policy ||
          !(await matchesSettingsWitness(preferences, raw.sync)) ||
          !(await matchesSettingsWitness(policy, raw.local)))
        throw new Error('外部设置变化需要确认导入');
      if (object(raw.local) && raw.local.mode === 'custom')
        throw new Error('旧目录候选已保留；请先重新打开设置并确认候选，再选择保存位置');
    }
    const writeSync = entry.kind === 'settings-save';
    const writeLocal = Boolean(
      entry.plan.policy || entry.plan.patch?.download?.saveAs !== undefined,
    );
    const witnesses = [
      await settingsWitness(
        'sync',
        SETTINGS_KEY,
        writeSync ? { ...next, [SETTINGS_ORDER_STAMP_KEY]: owner } : raw.sync,
        writeSync ? 'write' : 'inherit',
      ),
      await settingsWitness(
        'local',
        POLICY_KEY,
        writeLocal
          ? { mode: next.download.saveAs ? 'ask' : 'automatic', [SETTINGS_ORDER_STAMP_KEY]: owner }
          : raw.local,
        writeLocal ? 'write' : 'inherit',
      ),
    ];
    if (entry.plan.policy) {
      const key = `foxfetch:merge-path-policy:${entry.plan.policy.platform}` as const;
      const original = (await this.areas().local?.get(key))?.[key];
      // The shared mode is authoritative. Old custom/unknown per-platform
      // metadata remains intact; choosing a mode does not delete its handle witness.
      if (
        original === undefined ||
        (object(original) &&
          (original.mode === 'ask' || original.mode === 'automatic') &&
          Object.keys(original).every(
            (field) => field === 'mode' || field === SETTINGS_ORDER_STAMP_KEY,
          ))
      )
        witnesses.push(
          await settingsWitness(
            'local',
            key,
            { mode: entry.plan.policy.mode, [SETTINGS_ORDER_STAMP_KEY]: owner },
            'write',
          ),
        );
    }
    return { before, target: next, witnesses };
  }
  private async write(entry: SettingsOrderRecord): Promise<SettingsSaveResult> {
    const plan = entry.plan.write!,
      areas = this.areas(),
      owner = ownedStamp(entry);
    try {
      if (entry.kind === 'settings-save')
        // The retired-template marker shares the first explicit, witnessed SAVE;
        // GET projection never starts an unjournaled native migration.
        await areas.sync.set({
          [SETTINGS_KEY]: { ...plan.target, [SETTINGS_ORDER_STAMP_KEY]: owner },
          [MIGRATION_KEY]: true,
        });
      if (entry.plan.policy || entry.plan.patch?.download?.saveAs !== undefined) {
        if (!areas.local) throw new Error('本地设置存储不可用');
        const policy = {
          mode: plan.target.download.saveAs ? 'ask' : 'automatic',
          [SETTINGS_ORDER_STAMP_KEY]: owner,
        };
        await areas.local.set({
          [POLICY_KEY]: policy,
          ...(entry.plan.policy &&
          plan.witnesses.some(
            (witness) =>
              witness.operation === 'write' &&
              witness.key === `foxfetch:merge-path-policy:${entry.plan.policy!.platform}`,
          )
            ? { [`foxfetch:merge-path-policy:${entry.plan.policy.platform}`]: policy }
            : {}),
        });
      }
      if (!(await this.matches(plan.witnesses))) throw new Error('设置提交见证不匹配');
    } catch {
      // A settled rejection or old-value read does not prove a native write had no effect.
      await this.journal.markUncertain(entry.requestId).catch(() => undefined);
      return {
        status: 'partial',
        requestId: entry.requestId,
        storageCommitted: false,
        recoveryRequired: true,
      };
    }
    this.nativeCommitted.set(entry.requestId, plan.target);
    try {
      await this.journal.markStorageCommitted(entry.requestId, plan.target);
      const receipt = await this.journal.commit(entry.requestId);
      this.nativeCommitted.delete(entry.requestId);
      this.notify(receipt);
      return {
        status: 'saved',
        requestId: entry.requestId,
        storageCommitted: true,
        receipt,
        notificationPending: (await this.journal.state())!.latestDesired !== null,
      };
    } catch {
      return {
        status: 'receipt-pending',
        requestId: entry.requestId,
        storageCommitted: true,
        receiptPending: true,
        settings: plan.target,
      };
    }
  }
  private async processLocked(
    request: SettingsOrderRecord,
    confirmedImport = false,
  ): Promise<SettingsSaveResult> {
    // Any realm can finish earlier known prepared records. Claim is IDB-atomic;
    // unknown/writing records never authorize a second native execution.
    for (let count = 0; count < MAX_PENDING; count += 1) {
      const state = await this.baseline();
      if (state.writingRequestId) {
        const writing = await this.journal.read(state.writingRequestId);
        const recovered = writing && (await this.recover(writing));
        if (!recovered) break;
        this.notify(recovered);
      }
      const first = (await this.journal.list()).find((item) => item.phase === 'prepared');
      if (!first) break;
      let plan: SettingsOrderWritePlan;
      try {
        plan = await this.writePlan(
          first,
          confirmedImport && first.requestId === request.requestId,
        );
      } catch {
        await this.journal.markFailed(first.requestId, 'validation-or-conflict');
        continue;
      }
      const claimed = await this.journal.claim(first.requestId, plan);
      if (!claimed) break;
      const result = await this.write(claimed);
      if (first.requestId === request.requestId) return result;
      if (result.status !== 'saved') break;
    }
    return this.readResult(request.requestId);
  }
  private async readResult(requestId: string): Promise<SettingsSaveResult> {
    const entry = await this.journal.read(requestId);
    if (!entry) throw new Error('设置保存回执已不存在；请读取当前设置，不要重新发送旧保存');
    if (entry.phase === 'committed')
      return {
        status: 'saved',
        requestId,
        storageCommitted: true,
        receipt: entry.receipt!,
        notificationPending: (await this.journal.state())!.latestDesired !== null,
      };
    if (entry.phase === 'storage-committed')
      return {
        status: 'receipt-pending',
        requestId,
        storageCommitted: true,
        receiptPending: true,
        settings: entry.receipt!.settings,
      };
    if (entry.phase === 'failed')
      return {
        status: 'failed',
        requestId,
        storageCommitted: false,
        error: '设置未保存：冲突或候选尚未确认；请先重新打开设置，确认候选或重新读取后重试',
      };
    const known = this.nativeCommitted.get(requestId);
    if (known)
      return {
        status: 'receipt-pending',
        requestId,
        storageCommitted: true,
        receiptPending: true,
        settings: known,
      };
    if (entry.phase === 'uncertain' || entry.phase === 'writing')
      return { status: 'partial', requestId, storageCommitted: false, recoveryRequired: true };
    return { status: 'queued', requestId, storageCommitted: false };
  }
  async read(token: SettingsSaveToken): Promise<SettingsSaveResult> {
    const state = await this.journal.state();
    if (token.version !== 2 || state?.authorityId !== token.authorityId)
      throw new Error('设置保存回执不属于当前版本，请重新打开设置');
    if (!this.processing.has(token.requestId)) {
      const entry = await this.journal.read(token.requestId);
      if (entry && (entry.phase === 'writing' || entry.phase === 'storage-committed')) {
        await this.locked(async () => {
          const current = await this.journal.read(token.requestId);
          const receipt = current && (await this.recover(current));
          if (receipt) {
            this.nativeCommitted.delete(token.requestId);
            this.notify(receipt);
          }
        }).catch(() => undefined);
      }
    }
    return this.readResult(token.requestId);
  }
  async wait(token: SettingsSaveToken): Promise<SettingsSaveResult> {
    await this.read(token);
    const work = this.processing.get(token.requestId);
    if (work) return work;
    const entry = await this.journal.read(token.requestId);
    return entry?.phase === 'prepared'
      ? this.locked(() => this.processLocked(entry))
      : this.readResult(token.requestId);
  }
  async save(patch: Partial<AppSettings>, base?: AppSettings): Promise<SettingsSaveResult> {
    return this.wait(await this.stage(patch, base));
  }
  async savePolicy(platform: 'youtube' | 'bilibili', mode: 'automatic' | 'ask') {
    return this.wait(await this.stagePolicy(platform, mode));
  }
  async commitPolicy(
    platform: 'youtube' | 'bilibili',
    mode: 'automatic' | 'ask',
    finish: () => Promise<void>,
  ) {
    let completion!: Promise<SettingsSaveResult>;
    await this.enqueue(
      () => ({ policy: { platform, mode } }),
      'video-policy',
      undefined,
      finish,
      (work) => {
        completion = work;
      },
    );
    return completion;
  }
}

export const settingsOrder = new SettingsOrderCoordinator();
