/** The original native dispatch could not be ruled out. Keep the staged intent
 * pending so its next continuation can verify the same download again. */
export class PermissionDownloadRecoveryUncertainError extends Error {
  constructor() {
    super('暂时无法核对已有下载，请稍后重试原任务或查看浏览器下载列表');
    this.name = 'PermissionDownloadRecoveryUncertainError';
  }
}
