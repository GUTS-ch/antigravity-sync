# Changelog

## [v1.2.4] - 2026-12-11
### Fixed
- **彻底修复跨用户名同步写坏嵌套 Protobuf 导致对话内容明显丢失的高危 Bug** (`src/core/pathRewriter.js`)：
  - 根因：`rewriteProtobufBytes()` 此前在遇到 `wireType === 2` 字段时先调用 `tryDecodeCleanUtf8()`，导致字段 1 标签 `0x0A`（`\n`）或 `RunCommand`（`0x2A`/`0x32`）配合 32–127 字节长度前缀被误判为纯文本，直接替换路径后只改了外层长度、未更新内层长度 varint，致使 Antigravity 反序列化 `steps.step_payload` 时失败丢步。
  - 修复：调整为**优先递归解析嵌套 Protobuf**，仅在非合法嵌套消息时才作为纯文本重写，并增加重写后线格式合法性校验，杜绝写出任何非法 Protobuf。
  - 新增 **v1.2.3 遗留损坏 Protobuf 自动无损修复引擎**（`repairCorruptedProtobufBytes`）：在拉取导入与「🔧 修复本机文件路径」时自动检测并无损修复此前受损的嵌套消息内层长度 varint，并补齐 `file:///c%3A/` 编码盘符 URI 重映射。
- **修复仅打开/查看对话就会触发误回推云端的问题** (`src/core/antigravityStore.js`)：
  - 计算 `annotationHash` 时忽略易变的 `last_user_view_time:{...}`；当摘要库存在权威时间戳且无活跃 `-wal` 写入时，忽略 Antigravity 启动刷新的空 `.db` / `.pbtxt` `mtime`，防止无修改对话反复回推覆盖云端。
  - 导入并重映射 `.db` 路径后自动执行 `VACUUM` 回收空闲页，避免数据库体积异常膨胀。

## [v1.2.3] - 2026-12-10
### Fixed
- **彻底解决 GitHub 60 秒 CDN 缓存导致的 `SHA-256 不匹配` 报错** (`src/core/githubSync.js`)：
  - 所有 GitHub REST API 请求强制禁用缓存（`cache: 'no-store'` + `Cache-Control: no-cache`）。
  - 上传加密包与分片时在 `manifest.enc` 中记录不可变的 **Git Blob SHA**（`bundleGitSha` / `bundleChunkGitShas`），拉取时优先直接通过内容寻址接口 `GET /git/blobs/{sha}` 下载，并自动解析分支最新 Commit SHA 拉取清单；对旧版清单命中缓存时自动回退 Blob SHA 重拉，彻底杜绝推送后 60 秒内跨端拉取撞缓存。
- **加固侧边栏摘要与 FTS5 全文搜索索引备份还原** (`src/core/antigravityStore.js`)：
  - `extractSummaryRecords` 新增锁冲突重试与 WAL 隔离副本回退读取，避免 Antigravity 运行期间漏读 `conversations_fts`。
  - `mergeSummaryRecords` 改为动态匹配 `conversations_fts` 列结构；当拉取到旧版云端包缺少 FTS 索引时，自动基于对话标题与摘要合成基础 FTS5 搜索索引，确保下载后侧边栏搜索立即可用。

## [v1.2.2] - 2026-12-09
### Added
- **本地同步状态账本（`.agy_sync_state.json`）** (`src/core/syncStateStore.js`)：记录每个对话上次同步的云端密文 SHA-256 与本机落盘哈希，彻底根治因 SQLite `VACUUM INTO` 压缩、WAL 时间戳或跨用户名路径重写导致的“反复重复拉取”死循环。
- **双向同步删除与防误删保护**：
  - 本地删除对话后，同步时自动清理 GitHub 仓库中对应的所有加密包/分片文件，并在加密清单写入软删除墓碑（Tombstone）；
  - 其他终端同步时自动同步删除本地对应对话（删除前自动备份至 `.sync_backups/deleted_*`）；若另一台电脑在删除后又继续产生了新消息，则自动保留新内容不误删；
  - 内置防误删熔断保护（账本绑定于数据目录内部，且单次待删云端 ≥10 个并超过 50% 时自动熔断转为安全拉取）。
- **旧分片孤儿清理与阶段性 Checkpoint**：更新大对话时自动清理云端不再需要的旧分片文件，且每上传 5 个对话或单个大对话自动提交一次清单 Checkpoint，断网不丢进度。

### Fixed
- 修复 `exportConversationBundle` 未保存 `effectiveLastModifiedMs` 导致导入后 `.db` 时间戳与云端清单脱节、引发无限重复拉取的根因 Bug。
- 修复 `rewriteBrainTextFiles()` 和 `repairLocalDataDirPaths()` 改写文本/数据库后未还原原文件 `mtime` 导致时间戳被刷新的问题。
- 修复 `snapshotSqliteDb` 在数据库被 Antigravity 占用时直接回退读取未合并 `-wal` 的旧 `.db` 的隐患，改为临时目录复制 `.db + .db-wal + .db-shm` 并执行 WAL checkpoint。
- 修复 `fetch` 无单请求超时导致代理抖动时卡死转圈的问题，增加 60 秒单请求超时、3 次退避重试与 409 SHA 冲突自动重拉，并优化 `401 / 403 / 404` 及文件被 Antigravity 占用 (`EBUSY`) 时的中文诊断提示。
- 修复 `conversation_summaries.db` 锁冲突合并失败被静默忽略的问题，改为最多 5 次退避重试并在失败时输出明确日志告警。
- 修复本机监听端口意外设为 `19529` 与内嵌中继端口冲突的问题（保存时自动校正为 `19527`）。

## [v1.2.1] - 2026-12-09
### Fixed
- 修复大体积对话上传 GitHub 报 `400 Bad Request` 的问题：新增 **4 MB 自动分片加密上传与拉取重组机制**（单对话最高支持 300 MB），并增加 SHA-256 完整性校验与瞬时网络错误自动重试。

## [v1.2.0] - 2026-12-09
### Added
- **内置 GitHub 私有仓库端到端加密云端同步** (`src/core/githubSync.js`)：纯 GitHub REST API 直连，免装 Git，自动兼容 Windows 系统代理（如 FlClash），支持跨网络、不同时开机的异步双向同步。
- 主界面新增 GitHub 云端同步卡片、云端差异对比选项以及设置页一键创建私有同步仓库/测试连接工具。

### Fixed
- 修复重启软件后，之前开启的「内嵌中继服务器」未自动恢复启动的问题。

## [v1.1.0] - 2026-12-08
### Added
- **Protobuf 二进制安全路径重映射引擎** (`src/core/pathRewriter.js`)：跨不同 Windows 用户名终端同步时，自动将 `.db`、`.pbtxt`、`brain/` 文本及 `conversation_summaries.db` 中的旧机绝对路径重映射为本机真实路径。
- **一键修复本机文件路径**：主界面新增「🔧 修复本机文件路径」按钮。
- **Antigravity Sync 专属图标**：基于 Antigravity 图标定制多分辨率 `icon.ico` / `icon.png`。

### Fixed
- 修复 Windows 右下角系统托盘图标因 SVG data URL 而不显示的问题。
- 修复默认自动同步与文件监听回环导致的反复循环同步问题。
- 修复 `.system_generated/logs/media/` 聊天截图/媒体文件被默认跳过的问题。

## [v1.0.0] - 2026-12-03
### Added
- 初始版本发布：支持局域网 UDP 自动发现 + 跨公网中继双模同步、AES-256-GCM 端到端加密、SQLite `VACUUM INTO` 安全快照、摘要库逐行合并与自动安全备份。
