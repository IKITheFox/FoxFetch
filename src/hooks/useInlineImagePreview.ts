import { useEffect, useRef, useState } from 'react';
import type { MediaAsset } from '../shared/types';
import { MAX_ASSETS_PER_TAB } from '../shared/constants';
import { createPreviewQueue } from '../modules/media-products/preview-queue';
import { observePreviewVisibility } from './preview-visibility';

// Per extension UI execution context. The list itself is capped at 1000 assets.
const previews = createPreviewQueue(2, MAX_ASSETS_PER_TAB);

export function useInlineImagePreview(asset: MediaAsset) {
  const cardRef = useRef<HTMLElement>(null);
  const [preview, setPreview] = useState<{ key: string; url: string }>();
  const token = asset.inlineImage?.token;
  const tabId = asset.inlineImage?.tabId;
  const key =
    token && tabId != null
      ? JSON.stringify([
          tabId,
          asset.frameId,
          asset.id,
          asset.pageUrl,
          asset.inlineImage?.pageUrl,
          token,
        ])
      : undefined;
  const assetId = asset.id;
  useEffect(() => {
    const card = cardRef.current;
    if (!card || !key || !token || tabId == null) return;
    let disposed = false;
    let cancel: (() => void) | undefined;
    const unobserve = observePreviewVisibility(card, (visible) => {
      if (!visible) {
        cancel?.();
        cancel = undefined;
        // Release both the displayed string and the browser's offscreen image.
        setPreview(undefined);
        return;
      }
      if (cancel) return;
      cancel = previews.subscribe(
        key,
        async () => {
          const response = await chrome.runtime.sendMessage({
            type: 'GET_INLINE_IMAGE_PREVIEW',
            tabId,
            assetId,
            token,
          });
          return response?.ok &&
            typeof response.data === 'string' &&
            /^data:image\/(?:avif|gif|jpe?g|png|webp);/iu.test(response.data) &&
            response.data.length <= 128 * 1024
            ? response.data
            : undefined;
        },
        (url) => {
          if (!disposed && url) setPreview({ key, url });
        },
      );
    });
    return () => {
      disposed = true;
      cancel?.();
      unobserve();
      // A reused card can become a non-inline asset before the next observer event.
      // Release the old string on identity change as well as on visibility change.
      setPreview(undefined);
    };
  }, [key, token, tabId, assetId]);
  return { cardRef, inlinePreviewUrl: preview?.key === key ? preview?.url : undefined };
}
