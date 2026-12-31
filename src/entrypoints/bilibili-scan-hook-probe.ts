import { BILIBILI_MANIFEST_HOOK_VERSION } from '../modules/detector/bilibili-manifest-capture-main';
import {
  BILIBILI_MANIFEST_INSTALL_STATE_KEY,
  inspectBilibiliManifestMainWorld,
  type BilibiliScanHookProbe,
} from '../modules/detector/bilibili-scan-hook-preflight';
import { probeMseCaptureMainWorld } from '../modules/resolver/mse-hook-injection';

export default defineUnlistedScript({
  globalName: true,
  main(): BilibiliScanHookProbe {
    const mse = probeMseCaptureMainWorld();
    if (window.top !== window) return { mse };
    return {
      mse,
      manifest: inspectBilibiliManifestMainWorld(
        BILIBILI_MANIFEST_INSTALL_STATE_KEY,
        BILIBILI_MANIFEST_HOOK_VERSION,
      ),
    };
  },
});
