- Fix a default-save task that could stay in verification when Chrome finished the download early and session storage failed.
- Improve Bilibili episode detection across tabs and release tab data on close.

The Bilibili audit verified a signed-in download and playback of an H.264/AAC file, including three seeks. The HEVC-specific check remained unmet. Settings first-open latency and idle heap growth remain open. This release excludes subsequent YouTube development changes. The versioned package passed type checking, production build and ZIP verification. Live playback was checked on the audited build before the version bump.

### 中文说明

- 修复 Chrome 提前完成下载且会话写入失败时，默认保存任务可能停在校验中的问题。
- 改进哔哩哔哩多标签换集识别和关闭标签后的数据释放。

哔哩哔哩阶段验收已验证登录态下载、H.264/AAC 成品播放和三点跳转。原 HEVC 专项未通过，设置页首次打开耗时和静置后内存增长仍需跟踪。本版不含后续 YouTube 开发改动。改版号后已通过类型检查、生产构建和 ZIP 校验，真实播放验证使用改版号前的验收构建。
