import { readBilibiliMainDocumentEvidence } from '../modules/detector/bilibili-main-document-certificate';

export default defineUnlistedScript({
  globalName: true,
  main() {
    return readBilibiliMainDocumentEvidence();
  },
});
