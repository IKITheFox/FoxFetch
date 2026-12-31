import {
  buildMediaProducts,
  isTrustedMediaAssetForDisplay,
  type MediaProduct,
  type MediaProductPageInfo,
} from '../../modules/media-products';
import type { MediaAsset, MediaKind } from '../../shared/types';

export interface ResourceCenterMediaInventory {
  /** Finished media cards shown by default. */
  products: readonly MediaProduct[];
  /** Trusted, independently useful files that are not part of a product. */
  assets: readonly MediaAsset[];
  /** Original observations, kept in a collapsed diagnostics section. */
  rawAssets: readonly MediaAsset[];
  counts: Readonly<Record<MediaKind, number>>;
}

/**
 * Turns noisy detector output into the default Resource Center inventory.
 * Product source tracks remain available in rawAssets for troubleshooting, but
 * they are never counted as several separate videos in the primary library.
 */
export function buildResourceCenterMediaInventory(
  allAssets: readonly MediaAsset[],
  info: MediaProductPageInfo,
  showPlaylists: boolean,
): ResourceCenterMediaInventory {
  const products = buildMediaProducts(allAssets, info).filter(
    (product) =>
      product.videoTracks.length > 0 &&
      (product.capabilities.complete || product.capabilities.videoOnly),
  );
  const productAssetIds = new Set<string>();
  const counts: Record<MediaKind, number> = {
    image: 0,
    video: products.length,
    audio: 0,
    playlist: 0,
  };
  for (const product of products) {
    for (const track of product.videoTracks) {
      for (const source of track.sources) productAssetIds.add(source.id);
    }
    for (const track of product.audioTracks) {
      for (const source of track.sources) productAssetIds.add(source.id);
    }
    if (product.capabilities.audioOnly) counts.audio += 1;
  }
  const assets = allAssets.filter(
    (asset) =>
      !productAssetIds.has(asset.id) &&
      (showPlaylists || asset.kind !== 'playlist') &&
      isTrustedMediaAssetForDisplay(asset, info),
  );
  const primaryAssetIds = new Set<string>();
  for (const asset of assets) {
    primaryAssetIds.add(asset.id);
    switch (asset.kind) {
      case 'image':
      case 'video':
      case 'audio':
      case 'playlist':
        counts[asset.kind] += 1;
        break;
    }
  }
  const rawAssets = allAssets.filter((asset) => !primaryAssetIds.has(asset.id));

  return {
    products,
    assets,
    rawAssets,
    counts,
  };
}
