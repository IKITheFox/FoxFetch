import type { MediaAsset, MediaKind } from '../../shared/types';

export type PopupAssetFilter = 'all' | MediaKind;

export const POPUP_RECENT_ASSET_LIMIT = 50;

export function selectRecentPopupAssets(
  assets: readonly MediaAsset[],
  filter: PopupAssetFilter,
): MediaAsset[] {
  const selected: MediaAsset[] = [];
  for (let i = 0, length = assets.length; i < length; i++) {
    const asset = assets[i];
    // Preserve filter's hole handling without checking membership on dense rows.
    if (asset === undefined && !(i in assets)) continue;
    if (filter !== 'all' && asset!.kind !== filter) continue;
    if (selected.push(asset!) === POPUP_RECENT_ASSET_LIMIT) break;
  }
  return selected;
}
