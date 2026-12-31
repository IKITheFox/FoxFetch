import { bootstrapBilibiliManifestMain } from '../modules/detector/bilibili-manifest-bootstrap';

/** Late/warm ordinary recovery: no static transport constructor import. */
export default defineUnlistedScript({
  main() {
    bootstrapBilibiliManifestMain();
  },
});
