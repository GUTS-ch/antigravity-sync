# Changelog

## [v1.2.1] - 2026-12-09
### Fixed
- **修复大体积对话上传 GitHub 报 `400 Bad Request` 的问题** (`src/core/githubSync.js`)：
  - 新增 **4 MB 自动分片加密上传与拉取重组机制**（单对话最高支持 300 MB，彻底绕过 GitHub REST API 单次请求体体积上限）。
  - 所有分片拉取合并后均执行 **SHA-256 完整性校验**，并新增瞬时网络错误 / 5xx / 429 自动重试。

## [v1.2.0] - 2026-12-09
### Added
- **内置 GitHub 私有仓库端到端加密云端同步** (`src/core/githubSync.js`)：
  - 纯 GitHub REST API 通信，**免装 Git**，在 Electron 主进程自动兼容 Windows 系统代理（如 FlClash）。
  - 所有对话包与索引清单均先在本地使用 **AES-256-GCM** 加密后再上传，彻底解决**公司电脑 ↔ 家里电脑跨网络、不同时开机**的异步同步痛点。
  - 支持 **「✨ 一键创建私有同步仓库」**、**「🔍 测试连接」**、**「🔍 云端差异对比」**、**「☁️ 立即双向同步」** 以及可选的「启动软件时自动与 GitHub 云端同步一次」。
  - 顶部「⚡ 一键全部同步」与系统托盘菜单均已集成 GitHub 云端同步。
- **新增 GitHub 云端同步端到端测试** (`test/github-sync.test.js`)：使用本地 Mock GitHub REST API 验证跨终端异步加密推送、拉取、冲突合并、密钥隔离与 409 并发重试。

### Fixed
- 修复重启软件后，之前开启的「内嵌中继服务器 (`embeddedRelayEnabled`)」未自动恢复启动的问题。

## [v1.1.0] - 2026-12-08
### Added
- **Protobuf 二进制安全路径重映射引擎** (`src/core/pathRewriter.js`)：跨不同 Windows 用户名终端同步时，自动将 `.db`、`.pbtxt`、`brain/` 文本及 `conversation_summaries.db` 中的旧机绝对路径重映射为本机真实路径，彻底解决同步后网页/附件打不开的问题。
- **一键修复本机文件路径**：主界面新增「🔧 修复本机文件路径」按钮，可一键修复历史已同步对话中的失效路径。
- **Antigravity Sync 专属图标**：基于 Antigravity 图标定制多分辨率 `icon.ico` / `icon.png`，并内嵌到便携版 `.exe` 中。

### Fixed
- 修复 Windows 右下角系统托盘图标因 SVG data URL 而不显示的问题，改为原生加载 `.ico` / `.png`。
- 修复默认自动同步与文件监听回环导致的反复循环同步问题：默认切换为按需手动单次同步，并还原导入文件时间戳。
- 修复 `.system_generated/logs/media/` 聊天截图/媒体文件被默认跳过的问题。

## [v1.0.0] - 2026-12-03
### Added
- 初始版本发布：支持局域网 UDP 自动发现 + 跨公网中继双模同步、AES-256-GCM 端到端加密、SQLite `VACUUM INTO` 安全快照、摘要库逐行合并与自动安全备份。
