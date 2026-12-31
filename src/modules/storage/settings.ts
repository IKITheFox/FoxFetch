import type { AppSettings } from '../../shared/types';
import { settingsOrder } from './settings-order';

export { projectLegacySettings } from './settings-order-baseline';

export async function getSettings(): Promise<AppSettings> {
  const view = await settingsOrder.view();
  if (view.status !== 'ready') throw new Error(view.reason);
  return view.receipt.settings;
}
export async function initializeSettingsOnInstall(): Promise<void> {
  try {
    const view = await settingsOrder.viewOnInstall();
    if (view?.status === 'recovery-required') throw new Error(view.reason);
  } catch {
    // A failed read/migration is not evidence that preferences are missing.
    // Keep the saved values and allow the next normal read to retry. Fresh
    // installations already receive defaults from getSettings without a write.
    console.warn('FoxFetch: settings initialization deferred; saved preferences preserved.');
  }
}

export async function saveSettings(
  patch: Partial<AppSettings>,
  base?: AppSettings,
): Promise<AppSettings> {
  const result = await settingsOrder.save(patch, base);
  if (result.status === 'saved') return result.receipt.settings;
  if (result.status === 'receipt-pending') return result.settings;
  throw new Error(
    result.status === 'failed'
      ? result.error
      : '设置保存结果尚未确认，请保留原值并重新打开设置检查；不要重新发送旧请求',
  );
}
