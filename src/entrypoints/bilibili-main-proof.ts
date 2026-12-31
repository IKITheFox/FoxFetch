import { readBilibiliMainDocumentCertificate } from '../modules/detector/bilibili-main-document-certificate';

/** Future native requests inject this bundled file in the exact MAIN document.
 * Merely evaluating this entry does not grant a History quieting capability. */
export default defineUnlistedScript({
  globalName: true,
  main() {
    return readBilibiliMainDocumentCertificate();
  },
});
