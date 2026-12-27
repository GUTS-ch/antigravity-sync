# Changelog

## [v1.5.0] - 2026-12-27
### Changed
- **Antigravity 极简视觉重构** (`src/renderer/index.html`, `src/renderer/styles.css`, `src/renderer/app.js`, `src/main.js`)：
  - 彻底移除深蓝底色与蓝紫/蓝绿渐变卡片与按钮，统一采用 Antigravity 风格中性深色（支持顶栏一键切换深色/浅色外观）与 Windows 一体化标题栏（`titleBarOverlay`）。
  - 规范全应用圆角体系：`6px`（标签/徽章/代码片段）、`8px`（全部按钮/输入框/导航项/图标底块）、`12px`（卡片/表格/弹窗/日志区）。
  - 全面移除所有 Emoji，替换为统一 `1.75px` 描边的简约线性 SVG 图标与旋转加载态。
  - 修复按钮文字在窄宽或长副标题挤压下折行的问题（全站按钮强制单行 `white-space: nowrap; flex-shrink: 0` + 弹性头部布局）。
- **交互体验升级** (`src/renderer/app.js`, `src/main.js`, `src/preload.js`)：
  - 用非阻塞右下角 Toast 通知与内置结构化弹窗替换全部原生阻塞 `alert()`（路径修复带确认提示、4 项指标卡片与一键打开目录，「下线断开」增加二次确认）。
  - 聊天对话页新增标题/ID 实时搜索、点击复制对话 ID、差异状态筛选条（全部 / 仅看差异 / 待推送 / 待拉取 / 待删除）以及差异页直达「同步差异」按钮。
  - 日志页新增级别筛选（全部 / 成功 / 警告 / 错误）、一键复制日志与 500 行 DOM 上限保护。
  - 设置页升级为自定义扁平开关、密钥/Token 明文切换眼睛图标、底部悬浮保存条（含未保存修改提示、放弃修改与 `Ctrl+S` 快捷保存）及「打开目录」快捷按钮。

### Performance
- **冷启动与大目录扫描大幅提速** (`src/main.js`, `src/core/syncNode.js`, `src/core/antigravityStore.js`, `src/core/crypto.js`, `src/configStore.js`)：
  - 消除启动时主线程连续两次同步全量扫描 `brain/`（数千文件）的阻塞问题：首屏仅用 ~10ms 读取摘要库 + 持久化 UI 缓存（`manifest-cache.json`）立即渲染，完整 `brain/` 校验改为 `fs.promises` 并发异步后台索引。
  - 密钥派生 `scrypt` 改为异步线程池执行；文件监听 `fs.watch` 改为按变动文件名做 O(1) 单条对话增量刷新，不再因日常聊天写入触发全量重扫。
  - 剪枝 `.system_generated/logs/chunks` 目录遍历并缓存 `.pbtxt` 归一化哈希；配置文件增加 `mtime` 内存缓存；日志页新增 `[启动性能]` 耗时记录。
- **Windows 打包瘦身与中文向导安装版** (`scripts/afterPack.js`, `build/installer.nsh`, `package.json`)：
  - 打包钩子自动裁剪 50+ 无用 Chromium 语言包（保留 `zh-CN` / `en-US`）与 `11.7 MB` 冗余许可文件，解压体积直降 **52.42 MB**（便携版体积降至 `73.34 MB`）。
  - 新增标准中文向导安装版 `Antigravity-Sync-1.5.0-Setup.exe`（`oneClick: false` + `allowToChangeInstallationDirectory: true` + `differentialPackage: false`）：支持自选任意盘符安装目录、不向 C 盘写入 80 MB 更新器缓存副本，彻底告别单文件便携版每次启动 5–8 秒解压与托盘二次唤醒重解压。

## [v1.4.0] - 2026-12-24
### Added
- **私有 NAS 云盘同步引擎（`NasCloudSync`）** (`src/core/nasSync.js`, `src/main.js`, `src/preload.js`, `src/renderer/`)：
  - 新增「🏠 私有 NAS 云盘同步」主卡片、设置区块、差异对比选项、系统托盘快捷菜单与连接测试（独立显示局域网/外网延迟、剩余空间与 VaultID）。
  - **双地址智能择优**：支持同时配置局域网地址（自动绕过系统/FlClash 代理，千兆直连优先）与外网地址（外出/公司自动无缝回退，若局域网返回 `401` 鉴权错误则直接提示不掩盖）。
  - **全量复用 v1.3 核心能力**：纯二进制流直传（无 Base64 +33% 膨胀）、默认 `8 MB` 分片 + 4 路并发、SQLite 7 表行级增量（`AGYD`）、`>64 KB` 大附件 CAS 去重与本地磁盘复用、Protobuf 跨用户名安全路径重写、双向同步删除墓碑与防误删熔断保护。
- **零依赖 NAS Vault Docker 服务端** (`nas-server/`)：
  - 仅依赖 Node.js 内置模块，流式直写临时文件并原子 `fs.renameSync` 落盘，支持 `mem_limit: 128m` 低内存部署到 `iStoreOS` / 软路由；按命名空间串行化提交 `manifest.enc` 并提供乐观锁（`409 Conflict` 自动合并重试）。
  - 严格鉴权（恒定时间 `Bearer ACCESS_TOKEN` 校验）、命名空间与对象路径穿越防护、持久化 `.vault_id` 确保内外网共享同一账本。
  - 附带 `Dockerfile`、`docker-compose.yml` 与中文部署说明（含 Nginx/FRP 反代配置要点）。
- **多作用域行级增量基线隔离** (`src/core/rowDigestStore.js`)：
  - `.agy_sync_rows/<id>.json` 升级为 v2 多作用域格式（向下兼容 v1），支持同时启用「私有 NAS 云盘」和「GitHub 私有仓库」而互不覆盖行级增量基线。

## [v1.3.1] - 2026-12-14
### Fixed
- **修复低上行带宽下上传超大对话（100+ MB）易触发 GitHub 边缘断连、瞬态 401 / HTML 400 导致整条对话失败的问题** (`src/core/githubSync.js`)：
  - 将默认上传分片从 `4 MB` 调整为 **`2 MB`**（Base64 JSON ~2.67 MB），上传并发从 `4` 收敛为 **`2`**（下载保持 4 路并发），并通过全局上传并发信号量彻底消除「多 CAS 附件 × 多分片」嵌套并发（最高曾达 16 路），避免慢上行链路卡死或触发 GitHub 边缘慢传超时。
  - 所有 GitHub 请求显式设置 `credentials: 'omit'`，杜绝 Electron Chromium 会话 Cookie 干扰 Bearer Token 鉴权。
  - `_withRetry` 新增对**同次同步已验权后的瞬态 `401`**、GitHub 边缘 HTML `400 Bad request` 及带 `Retry-After` 的 `403` 次级限流的指数退避自动重试（最多 4 次）；同时保留 `401` 错误的 GitHub 原始诊断信息，不再一概误报为 Token 过期。

## [v1.3.0] - 2026-12-13
### Added
- **SQLite 行级增量同步引擎（`AGYD`）** (`src/core/rowDigestStore.js`, `src/core/antigravityStore.js`, `src/core/githubSync.js`)：
  - 为每个对话本地维护 7 张 Antigravity SQLite 表的逐行 SHA-256 摘要及 `brain/` 文件哈希（`.agy_sync_rows/<id>.json`）。继续已有对话时，仅导出/上传新增、历史变更（如后台任务状态更新）和被删行 + 变动的 `brain/` 产物，体积从几十/上百 MB 降至通常仅数 KB。
  - 接收端在隔离临时副本中完成跨用户名嵌套 Protobuf 内存重写、事务合并、表结构与精确行数校验、`PRAGMA quick_check` 后再原子替换；仅 `brain/` 变动（0 行 SQLite 变更）时跳过重写 `.db`；任何基线偏差触发 `DeltaMismatchError` 自动无感回退全量基线拉取自愈；增量超过 15 次或累计超 15 MB 时自动压实为新基线并清理旧增量。
- **`brain/` 大附件内容寻址去重（CAS）与噪声目录过滤** (`src/core/bundleFormat.js`, `src/core/antigravityStore.js`, `src/core/githubSync.js`)：
  - 大于 64 KB 的 `brain/` 文件（如录屏 `.mp4`、截图 `.png`、3D 模型 `.glb`）按内容 SHA-256 独立加密存储于 `vault/<ns>/blobs/`，云端与本地磁盘双向去重（同一附件全仓库仅上传一次，本地已有同哈希文件时拉取零下载），并按最终清单引用计数安全垃圾回收孤立附件。
  - 自动跳过 `brain/` 下的 `node_modules`、`.git`、`__pycache__`、`.venv`、`venv` 噪声目录。
- **二进制 v2 数据包封装（`AGYB`）+ Git Data API 并发上传与单次原子提交** (`src/core/bundleFormat.js`, `src/core/githubSync.js`)：
  - 取代 v1 的整包 JSON+Base64，消除二进制媒体与 SQLite 的 +33% 膨胀，对 `.mp4/.png/.jpg/.webp/.glb/.zip/.pdf` 等已压缩格式跳过 gzip，并压缩 v2 头部元数据；100% 向下兼容旧版 `v1.2.x` 云端数据并支持平滑升级。
  - 推送时使用 Git Data API（`POST /git/blobs` 4 路并发上传分片与 CAS 附件 + `POST /git/trees` + `POST /git/commits` + `PATCH /git/refs/heads/{branch}`），将多对话上传、旧文件清理、孤立附件 GC 与 `manifest.enc` 合并为**单次原子 Commit**，遇到 409/422 并发冲突自动合并树重试且无需重传数据块；空仓库或受限环境自动无缝回退 `/contents/` 接口。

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
