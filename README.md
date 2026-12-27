<p align="center">
  <img src="./build/icon.png" alt="Antigravity Sync Logo" width="112" height="112" />
</p>

<h1 align="center">Antigravity Sync</h1>

<p align="center">
  <strong>多终端 Antigravity 聊天记录一键同步工具（私有 NAS 云盘 · GitHub 私有仓库加密同步 · 同账号在线发现 · 跨用户名路径自动修复）</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-Windows%20x64-0078D6?style=flat-square&logo=windows" alt="Platform" />
  <img src="https://img.shields.io/badge/Version-v1.5.0-3B82F6?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/Encryption-AES--256--GCM-10B981?style=flat-square" alt="Encryption" />
  <img src="https://img.shields.io/badge/License-MIT-8B5CF6?style=flat-square" alt="License" />
</p>

---

## ✨ 简介

**Antigravity Sync** 是一款专为 **Google Antigravity** 打造的 Windows 桌面聊天文件同步软件。参考 WorkBuddy 的设备在线发现思路，支持多台电脑登录同一同步账号后实时感知在线状态，并一键完成双向增量同步。

它针对 Antigravity 的底层存储结构（WAL 模式 SQLite、Protobuf 二进制步骤载荷、`brain/` 产物与媒体、`conversation_summaries.db` 摘要与全文索引）做了深度适配，确保跨终端同步后**聊天记录完整合并、网页与附件链接可直接打开、不损坏本地数据库**。

---

## 🚀 核心特性

- **四模全场景同步（私有 NAS 云盘 + 云端异步 + 局域网直连 + 中继）**
  - **🏠 私有 NAS 云盘同步（v1.4 新增，推荐）**：配合自带零依赖 Docker 服务端 [`nas-server/`](./nas-server/)，支持局域网地址（自动绕过代理，千兆直连）与外网地址（外出自动无缝回退）双线择优，纯二进制流无 Base64 膨胀、乐观锁原子提交、SQLite 行级增量与 CAS 大附件去重，可与 GitHub 云端并存且基线互不干扰。
  - **☁️ GitHub 私有仓库云端同步（v1.3 增量加速，可选 / 异地冷备）**：纯 HTTPS API 直连，**免装 Git**、自动兼容系统代理（如 FlClash）。支持 **SQLite 行级增量同步**、**大附件 CAS 内容寻址去重**、**二进制 v2 封装** 与 **Git Data API 并发上传 + 单次原子提交**；所有数据先在本地 AES-256-GCM 加密再上传，**无需两台电脑同时开机**，内置「✨ 一键创建私有同步仓库」与「🔍 云端差异对比」。
  - **📡 局域网零配置直连**：同一 Wi-Fi / 路由器下的终端通过 HMAC 签名 UDP 广播在 3 秒内自动发现彼此，直接建立高速局域网加密通道。
  - **🌐 跨公网中继模式（可选）**：附带轻量级中继服务端 [`relay-server/server.js`](./relay-server/server.js)，部署到任意云服务器/NAS（或软件内一键启动本机中继）即可跨网实时同步。
- **端到端加密（E2EE）**
  - 基于 `scrypt` 密钥派生与 **AES-256-GCM** 认证加密。中继服务器与局域网广播仅见账号哈希指纹，无法获取明文密钥或解密任何聊天数据。
- **二进制安全的跨设备路径自动重映射**
  - 针对两台电脑 Windows 用户名不同（如 `C:\Users\Office\...` ↔ `C:\Users\Home\...`，含中文用户名及 `%XX` URL 编码）导致同步后聊天内网页/图片打不开的问题，内置递归 **Protobuf Wire-Format 路径重写引擎**，导入时自动重写数据库二进制字段及 `brain/` 文本产物中的路径，并精确重算每层 varint 长度前缀。
  - 主界面提供 **「🔧 修复本机文件路径」** 一键修复工具。
- **按需单次同步，绝不循环刷盘**
  - 默认采用**手动点击一键同步**（单次同步完成即停）；即使开启「首次上线自动同步」，每台设备也仅在首次上线时触发 1 次并自动挂起。
- **Antigravity 专属安全合并与自动备份**
  - 导出时使用 SQLite `VACUUM INTO` 生成一致性快照，避免 Antigravity 运行时 WAL 锁损坏数据。
  - 逐行合并 `conversation_summaries.db`（含 `conversations_fts` 全文索引与 `conversation_parents`），保留双端各自独有的历史对话。
  - 每次覆盖前自动备份至 `%USERPROFILE%\.gemini\antigravity\.sync_backups\`（自动轮转保留最近 30 份）。
- **极简中性双色界面与交互体验（v1.5 重构）**
  - 采用 Antigravity 极简中性设计语言（支持深色/浅色一键切换、Windows 一体化标题栏、全线性 SVG 图标与规范圆角层级）。
  - 非阻塞 Toast 通知与内置结构化弹窗；聊天对话页支持实时搜索、差异状态筛选与页内直达同步；设置页支持密钥明文切换、未保存修改提示与 `Ctrl+S` 快捷保存；日志页支持级别筛选与一键复制。
- **冷启动加速 + 安装版/便携版双发行（v1.5 优化）**
  - 首屏采用 ~10ms 快速元数据与持久化显示缓存渲染，完整 `brain/` 校验与 `scrypt` 密钥派生异步后台执行，文件监听按单对话 O(1) 增量刷新；打包自动裁剪冗余语言包（解压体积直降 52 MB）。
  - 同时提供 **中文向导安装版（`Setup.exe`，支持自选安装路径、零解压秒启、托盘瞬时唤醒）** 与 **免安装单文件便携版（`Portable.exe`）**，支持最小化到右下角系统托盘后台常驻。

---

## 🏗️ 同步架构

```mermaid
flowchart LR
    A["终端 A (公司电脑)<br/>C:\Users\UserA\.gemini\antigravity"] <-->|"HTTPS AES-256-GCM 密文"| G["GitHub 私有仓库<br/>(异步云端 · 无需同时开机)"]
    G <-->|"HTTPS AES-256-GCM 密文"| B["终端 B (家里电脑)<br/>C:\Users\UserB\.gemini\antigravity"]
    A <-->|"LAN 直连 / 自建中继"| B
```

---

## 📦 快速开始

### 1. 下载安装（推荐安装版）
前往本仓库的 **[Releases](../../releases)** 页面下载最新版（均免安装 Node.js 或 Git，自动保留原有配置）：

- **日常主力机推荐**：`Antigravity-Sync-1.5.0-Setup.exe` — 中文向导式安装，可自由选择任意盘符/目录安装，日常零解压秒启、托盘唤醒瞬时响应。
- **跨机临时使用**：`Antigravity-Sync-1.5.0-Portable.exe` — 单文件免安装便携版，已裁剪冗余语言包，拷走双击即可运行。

### 1.5 部署私有 NAS 云盘服务端（可选）
参见 [`nas-server/README.md`](./nas-server/README.md)，在 iStoreOS / 飞牛 / 群晖 Docker 中执行 `docker compose up -d --build` 即可（仅需约 30MB 内存，限制 `128m`）。然后在软件「账号与设置 → 私有 NAS 云盘同步」开启开关并填写局域网地址、可选外网地址和 `ACCESS_TOKEN` 即可。

### 2. 跨网络异步同步（可选：GitHub 私有仓库）
1. 打开 **Antigravity Sync**，先登录你的「同步账号」与「同步密钥」（多台电脑保持完全一致）。
2. 进入 **「账号与设置 → GitHub 私有仓库同步」**：
   - 填入你的 GitHub Personal Access Token（Classic PAT 勾选 `repo`，或 Fine-grained PAT 开启 Contents 读写）。
   - 点击 **「一键创建私有仓库」**（或在另一台电脑直接填入已创建的 `用户名/antigravity-chat-vault`）。
   - 打开启用开关后点击底部 **「保存并上线」**（或按 `Ctrl+S`）。
3. 回到主页即可点击 **「立即同步」** 或顶部 **「一键全部同步」**。

### 3. 局域网实时同步
1. 在两台 Windows 电脑上分别打开 **Antigravity Sync**。
2. 输入**完全一致**的「同步账号」与「同步密钥」，并设置各自的设备名称（如 `办公室电脑`、`家里台式机`）。
3. 点击 **「登录并上线」**。
4. 在「同账号在线终端」看到对方在线后，点击 **「一键全部同步」**（或先点 **「差异对比」** 预览变更并直接在差异页执行同步）。
5. 同步完成后，重启或刷新 Antigravity 客户端即可看到完整合并后的对话与附件。

---

## 🌐 部署跨公网中继服务端（可选）

如果两台电脑不在同一局域网（例如公司电脑 ↔ 家里电脑），可在任意云服务器或 NAS 上启动自带的轻量中继：

```bash
cd relay-server
npm install ws
PORT=19529 node server.js
```

然后在各终端的 **「账号与设置 → 跨公网中继地址」** 中填入 `ws://你的服务器IP:19529` 并保存上线即可。

---

## 🛠️ 本地开发与构建

> 环境要求：Node.js 22+（需内置 `node:sqlite`）

```powershell
# 安装依赖
npm install

# 启动桌面端开发运行
npm start

# 运行全部自动化测试（Protobuf 路径重写 + 端到端双向同步 + GitHub 云端同步 + v1.3 增量/CAS/原子提交）
npm test

# 打包 Windows x64 安装向导 + 便携版（也可分别执行 build:setup / build:portable）
npm run build:win
```

---

## 📁 目录结构

```text
antigravity-sync/
├── build/                      # 应用图标 (icon.ico / icon.png) 与 NSIS 向导脚本 (installer.nsh)
├── scripts/
│   └── afterPack.js            # 打包后自动裁剪冗余 Chromium 语言包与许可文件
├── nas-server/
│   ├── server.js               # 零依赖私有 NAS 云盘服务端 (HTTP + 原子乐观锁)
│   ├── Dockerfile              # Docker 镜像定义 (node:22-alpine)
│   ├── docker-compose.yml      # iStoreOS / NAS 一键编排 (mem_limit: 128m)
│   └── README.md               # NAS 部署与反代说明
├── relay-server/
│   └── server.js               # 跨公网轻量中继信令服务端
├── src/
│   ├── core/
│   │   ├── antigravityStore.js # Antigravity 数据扫描、v2/增量导出与安全合并
│   │   ├── bundleFormat.js     # 二进制 v2 (`AGYB`) / SQLite 增量 (`AGYD`) 封装与选择性压缩
│   │   ├── crypto.js           # scrypt 密钥派生 + AES-256-GCM 端到端加密
│   │   ├── diffEngine.js       # 双向增量差异比对与冲突策略
│   │   ├── githubSync.js       # GitHub Git Data API 并发原子提交、CAS 去重与增量云同步
│   │   ├── nasSync.js          # 私有 NAS 云盘同步引擎（双地址自动择优 + 二进制直传）
│   │   ├── pathRewriter.js     # Protobuf 二进制安全路径重映射与一键修复
│   │   ├── rowDigestStore.js   # SQLite 7 表逐行摘要计算、行级差分与原子合并
│   │   ├── syncStateStore.js   # 本地同步基线账本（防循环拉取与防误删）
│   │   └── syncNode.js         # 局域网 UDP 发现 + HTTP/Relay 双模同步节点
│   ├── renderer/               # Electron 桌面端前端界面
│   ├── configStore.js          # 本地配置持久化
│   ├── main.js                 # Electron 主进程与系统托盘
│   └── preload.js              # 安全 IPC 桥接
└── test/
    ├── e2e-sync.test.js        # 端到端同步自动化测试
    ├── github-sync.test.js     # GitHub 私有仓库云同步测试
    ├── path-rewriter.test.js   # Protobuf 路径重写与完整性测试
    ├── v130-incremental.test.js # v1.3.0 行级增量、CAS 去重与 Git Data API 测试
    └── nas-sync.test.js        # v1.4.0 私有 NAS 云盘、双地址切换与多作用域隔离测试
```

---

## 📄 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
