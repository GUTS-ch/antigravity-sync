# Antigravity NAS Vault 服务端

零依赖轻量级 HTTP 私有云盘服务端（纯 Node.js 内置模块），专为 **Antigravity Sync v1.4.0+** 设计：

- **全程零明文**：服务端只保存客户端本地 `AES-256-GCM` 加密后的密文块与加密清单，不接触账号密码与聊天明文。
- **低内存占用**：二进制流式直写临时文件并原子 `rename` 落盘，空闲内存约 30 MB，适配 `iStoreOS` / `J2900` 软路由硬限制 `128m` 内存部署。
- **乐观锁防并发损坏**：按命名空间串行化提交 `manifest.enc`，遇到双端同时同步返回 `409 Conflict`，客户端自动合并重试且无需重传数据块。
- **双地址自动择优**：自动持久化 `.vault_id`，客户端通过局域网或外网访问同一台 NAS 时共享同一同步基线账本。

## 1. Docker 部署（推荐，适用于 iStoreOS / 飞牛 / 群晖）

1. 将整个 `nas-server/` 目录上传到 NAS（例如 `/mnt/nas/app/antigravity-nas-vault`）。
2. 编辑 `docker-compose.yml`，把 `ACCESS_TOKEN` 改成你的强随机令牌（例如 32 位字母数字），并确认存储卷路径（iStoreOS 默认 `/mnt/nas/antigravity-vault:/data`）。
3. 启动容器：

```bash
cd /mnt/nas/app/antigravity-nas-vault
docker compose up -d --build
```

4. 验证服务：

```bash
curl http://127.0.0.1:19530/health
```

> 若未手动设置 `ACCESS_TOKEN`，服务端首次启动会自动生成随机令牌并保存到 `/data/.access_token`，可在 `docker logs antigravity-nas-vault` 中查看。

## 2. 直接用 Node.js 启动

```bash
PORT=19530 DATA_DIR=./data ACCESS_TOKEN=你的强令牌 node server.js
```

## 3. 客户端配置

打开 **Antigravity Sync → 账号与设置 → 2. 私有 NAS 云盘同步**：

- **局域网地址**：`http://192.168.31.2:19530`
- **外网地址（可选）**：`https://sync.fortheemperor.work` 或 `http://云服务器公网IP:19530`
- **NAS 访问令牌 (Access Token)**：与容器 `ACCESS_TOKEN` 一致

每次同步会先探活局域网地址（约 1.8s 超时），在家走内网千兆直连，外出自动切换外网地址。

## 4. FRP / Nginx 反向代理注意点

- 客户端默认使用 **8 MB 二进制分片** 上传，Nginx 反代请确保请求体上限足够大：

```nginx
client_max_body_size 32m;
proxy_request_buffering off;
proxy_read_timeout 300s;
proxy_send_timeout 300s;
```
