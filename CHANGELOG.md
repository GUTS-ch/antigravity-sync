# Changelog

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
