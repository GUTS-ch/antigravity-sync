const EventEmitter = require('node:events');
const http = require('node:http');
const dgram = require('node:dgram');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const WebSocket = require('ws');
const {
  deriveAccountKeys,
  deriveAccountKeysAsync,
  encryptBuffer,
  decryptBuffer,
  encryptJSON,
  decryptJSON,
  signString,
  verifySignature,
} = require('./crypto');
const {
  getDefaultDataDir,
  scanSingleConversation,
  scanConversations,
  scanConversationsFast,
  scanConversationsAsync,
  exportConversationBundle,
  importConversationBundle,
} = require('./antigravityStore');
const { computeSyncPlan } = require('./diffEngine');

const DEFAULT_HTTP_PORT = 19527;
const DEFAULT_UDP_PORT = 19528;
const PEER_TTL_MS = 12000;
const BEACON_INTERVAL_MS = 3000;

function getBroadcastAddresses() {
  const addrs = new Set(['255.255.255.255']);
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && info.address && info.netmask) {
        const ipParts = info.address.split('.').map(Number);
        const maskParts = info.netmask.split('.').map(Number);
        if (ipParts.length === 4 && maskParts.length === 4) {
          const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 255))).join('.');
          addrs.add(bcast);
        }
      }
    }
  }
  return [...addrs];
}

function getLocalIPv4() {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal) {
        return info.address;
      }
    }
  }
  return '127.0.0.1';
}

function readRequestBody(req, maxBytes = 128 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('请求体超出大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function httpRequestBuffer(urlStr, options = {}, bodyBuf = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: options.method || 'GET',
        headers: {
          ...(options.headers || {}),
          ...(bodyBuf ? { 'Content-Length': bodyBuf.length } : {}),
        },
        timeout: options.timeout || 30000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ statusCode: res.statusCode, body: buf });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${buf.toString('utf8').slice(0, 200)}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * SyncNode: WorkBuddy-style same-account online detection + dual-mode (LAN P2P & Relay) E2EE sync.
 */
class SyncNode extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = {
      accountId: config.accountId || '',
      syncKey: config.syncKey || '',
      deviceId: config.deviceId || crypto.randomUUID(),
      deviceName: config.deviceName || os.hostname(),
      dataDir: config.dataDir || getDefaultDataDir(),
      listenPort: config.listenPort ?? DEFAULT_HTTP_PORT,
      udpPort: config.udpPort ?? DEFAULT_UDP_PORT,
      enableLanDiscovery: config.enableLanDiscovery !== false,
      relayUrl: config.relayUrl || '',
      autoSyncOnOnline: Boolean(config.autoSyncOnOnline), // Default false: manual click-to-sync; if true, single-shot on peer online then idle
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
      conflictPolicy: config.conflictPolicy || 'newest',
    };

    this.keys = null;
    this.running = false;
    this.httpServer = null;
    this.actualPort = null;
    this.udpSocket = null;
    this.beaconTimer = null;
    this.pruneTimer = null;

    this.relayWs = null;
    this.relayConnected = false;
    this.relayReconnectTimer = null;
    this.pendingRpc = new Map();

    // deviceId -> peerInfo (unified LAN + Relay)
    this.lanPeers = new Map();
    this.relayPeers = new Map();
    this.knownOnlineIds = new Set();

    // Active sync locks & single-shot auto-sync tracker
    this.syncingPeers = new Set();
    this.autoSyncedPeers = new Set();
    this.autoSyncTimers = new Map();
    this.fsWatchers = [];
    this.localChangeTimer = null;
    this.pendingChangedIds = new Set();
    this.pendingFullRescan = false;
    this.lastLocalManifest = [];
    this._scanInFlight = null;
  }

  log(level, message) {
    const entry = { ts: Date.now(), level, message };
    this.emit('log', entry);
  }

  getCachedLocalManifest() {
    return this.lastLocalManifest;
  }

  getFastManifest(cachedMetaMap = null) {
    this.lastLocalManifest = scanConversationsFast(
      this.config.dataDir,
      {
        includeBrain: this.config.includeBrain,
        skipLogs: this.config.skipLogs,
      },
      cachedMetaMap
    );
    return this.lastLocalManifest;
  }

  getLocalManifest() {
    this.lastLocalManifest = scanConversations(this.config.dataDir, {
      includeBrain: this.config.includeBrain,
      skipLogs: this.config.skipLogs,
    });
    return this.lastLocalManifest;
  }

  refreshLocalManifestAsync() {
    if (this._scanInFlight) {
      return this._scanInFlight;
    }
    const opts = {
      includeBrain: this.config.includeBrain,
      skipLogs: this.config.skipLogs,
    };
    const dataDir = this.config.dataDir;
    const p = scanConversationsAsync(dataDir, opts)
      .then((manifest) => {
        this.lastLocalManifest = manifest;
        this.emit('local-changed', manifest);
        return manifest;
      })
      .finally(() => {
        if (this._scanInFlight === p) {
          this._scanInFlight = null;
        }
      });
    this._scanInFlight = p;
    return p;
  }

  getOnlinePeers() {
    const merged = new Map();
    const now = Date.now();

    // Add Relay peers first
    for (const [id, p] of this.relayPeers.entries()) {
      merged.set(id, {
        deviceId: id,
        deviceName: p.deviceName,
        ip: p.ip || '',
        port: null,
        transport: 'relay',
        conversationCount: p.conversationCount || 0,
        lastSeen: p.lastSeen || now,
        syncing: this.syncingPeers.has(id),
      });
    }

    // Overlay LAN peers (prefer faster direct LAN transport when both available)
    for (const [id, p] of this.lanPeers.entries()) {
      if (now - p.lastSeen > PEER_TTL_MS) continue;
      merged.set(id, {
        deviceId: id,
        deviceName: p.deviceName,
        ip: p.ip,
        port: p.port,
        transport: merged.has(id) ? 'lan+relay' : 'lan',
        conversationCount: p.conversationCount || 0,
        lastSeen: p.lastSeen,
        syncing: this.syncingPeers.has(id),
      });
    }

    return [...merged.values()].sort((a, b) => a.deviceName.localeCompare(b.deviceName));
  }

  _emitPeersUpdated() {
    const peers = this.getOnlinePeers();
    const currentIds = new Set(peers.map((p) => p.deviceId));

    // Detect newly online peers (WorkBuddy-style online trigger!)
    for (const peer of peers) {
      if (!this.knownOnlineIds.has(peer.deviceId)) {
        this.knownOnlineIds.add(peer.deviceId);
        this.log('info', `检测到同账号终端上线: ${peer.deviceName} (${peer.transport.toUpperCase()})`);
        this.emit('peer-online', peer);

        if (this.config.autoSyncOnOnline && !this.autoSyncedPeers.has(peer.deviceId)) {
          this.autoSyncedPeers.add(peer.deviceId);
          this._scheduleAutoSync(peer.deviceId, '检测到对端首次上线（单次同步后自动挂起）');
        }
      }
    }

    // Detect offline peers
    for (const oldId of [...this.knownOnlineIds]) {
      if (!currentIds.has(oldId)) {
        this.knownOnlineIds.delete(oldId);
        this.log('info', `终端已离线: ${oldId.slice(0, 8)}`);
      }
    }

    this.emit('peers-updated', peers);
  }

  _scheduleAutoSync(peerId, reason) {
    if (!this.running || !this.config.autoSyncOnOnline) return;
    if (this.autoSyncTimers.has(peerId)) {
      clearTimeout(this.autoSyncTimers.get(peerId));
    }
    // Deterministic slight stagger: smaller deviceId initiates earlier to avoid simultaneous collision
    const delayMs = this.config.deviceId < peerId ? 1200 : 3800;
    const timer = setTimeout(async () => {
      this.autoSyncTimers.delete(peerId);
      if (!this.running || this.syncingPeers.has(peerId)) return;
      const peer = this.getOnlinePeers().find((p) => p.deviceId === peerId);
      if (!peer) return;
      try {
        this.log('info', `[自动同步] ${reason} -> 开始与 ${peer.deviceName} 增量同步`);
        await this.syncWithPeer(peerId);
      } catch (err) {
        this.log('warn', `[自动同步] 与 ${peer.deviceName} 同步失败: ${err.message}`);
      }
    }, delayMs);
    this.autoSyncTimers.set(peerId, timer);
  }

  async start(newConfig = null, startOpts = {}) {
    if (this.running) {
      await this.stop();
    }
    if (newConfig) {
      this.config = { ...this.config, ...newConfig };
    }

    this.keys = await deriveAccountKeysAsync(this.config.accountId, this.config.syncKey);
    this.running = true;

    this.getFastManifest(startOpts.cachedMetaMap || null);
    await this._startHttpServer();

    if (this.config.enableLanDiscovery) {
      await this._startLanDiscovery();
    }

    if (this.config.relayUrl && this.config.relayUrl.trim()) {
      this._connectRelay();
    }

    this._startFileWatchers();

    this.log(
      'success',
      `同步节点已上线 | 设备: ${this.config.deviceName} | 本机端口: ${this.actualPort} | 本地对话: ${this.lastLocalManifest.length} 个`
    );
    this.emit('status-changed', this.getStatus());

    if (!startOpts.skipInitialAsyncScan) {
      this.refreshLocalManifestAsync().catch(() => {});
    }
  }

  async stop() {
    this.running = false;

    for (const timer of this.autoSyncTimers.values()) clearTimeout(timer);
    this.autoSyncTimers.clear();
    if (this.localChangeTimer) {
      clearTimeout(this.localChangeTimer);
      this.localChangeTimer = null;
    }

    for (const w of this.fsWatchers) {
      try {
        w.close();
      } catch {}
    }
    this.fsWatchers = [];

    if (this.beaconTimer) {
      clearInterval(this.beaconTimer);
      this.beaconTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    if (this.relayReconnectTimer) {
      clearTimeout(this.relayReconnectTimer);
      this.relayReconnectTimer = null;
    }

    if (this.udpSocket) {
      try {
        this.udpSocket.close();
      } catch {}
      this.udpSocket = null;
    }

    if (this.relayWs) {
      try {
        this.relayWs.close();
      } catch {}
      this.relayWs = null;
    }
    this.relayConnected = false;

    for (const { reject, timer } of this.pendingRpc.values()) {
      clearTimeout(timer);
      reject(new Error('同步服务已停止'));
    }
    this.pendingRpc.clear();

    if (this.httpServer) {
      await new Promise((resolve) => this.httpServer.close(() => resolve()));
      this.httpServer = null;
    }

    this.lanPeers.clear();
    this.relayPeers.clear();
    this.knownOnlineIds.clear();
    this.autoSyncedPeers.clear();
    this.emit('peers-updated', []);
    this.emit('status-changed', this.getStatus());
  }

  getStatus() {
    return {
      running: this.running,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      accountId: this.config.accountId,
      localIp: getLocalIPv4(),
      listenPort: this.actualPort,
      relayConnected: this.relayConnected,
      relayUrl: this.config.relayUrl,
      enableLanDiscovery: this.config.enableLanDiscovery,
      autoSyncOnOnline: this.config.autoSyncOnOnline,
      conversationCount: this.lastLocalManifest.length,
    };
  }

  // ==================== Local HTTP P2P Server ====================

  async _startHttpServer() {
    const server = http.createServer(async (req, res) => {
      try {
        const token = req.headers['x-agy-token'];
        if (!this.keys || token !== this.keys.accountToken) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden: 账号鉴权失败');
          return;
        }

        const url = new URL(req.url, 'http://localhost');

        if (req.method === 'GET' && url.pathname === '/api/ping') {
          const payload = encryptJSON(
            {
              deviceId: this.config.deviceId,
              deviceName: this.config.deviceName,
              conversationCount: this.lastLocalManifest.length,
              ts: Date.now(),
            },
            this.keys.aesKey
          );
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(payload);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/manifest') {
          const manifest = this.getLocalManifest();
          const payload = encryptJSON({ deviceId: this.config.deviceId, manifest }, this.keys.aesKey);
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end(payload);
          return;
        }

        if (req.method === 'GET' && url.pathname.startsWith('/api/bundle/')) {
          const convId = decodeURIComponent(url.pathname.slice('/api/bundle/'.length));
          const gzipBuf = exportConversationBundle(this.config.dataDir, convId, {
            includeBrain: this.config.includeBrain,
            skipLogs: this.config.skipLogs,
          });
          const encBuf = encryptBuffer(gzipBuf, this.keys.aesKey);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          res.end(encBuf);
          return;
        }

        if (req.method === 'POST' && url.pathname.startsWith('/api/bundle/')) {
          const convId = decodeURIComponent(url.pathname.slice('/api/bundle/'.length));
          const encBuf = await readRequestBody(req);
          const gzipBuf = decryptBuffer(encBuf, this.keys.aesKey);
          const result = importConversationBundle(this.config.dataDir, gzipBuf, { createBackup: true });
          this.getLocalManifest();
          this.emit('local-changed', this.lastLocalManifest);
          this.log('success', `收到对端推送并安全合并对话: ${convId.slice(0, 8)}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result }));
          return;
        }

        res.writeHead(404);
        res.end('Not Found');
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(err.message || 'Internal Server Error');
      }
    });

    const tryListen = (port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '0.0.0.0', () => {
          server.removeListener('error', reject);
          resolve(server.address().port);
        });
      });

    try {
      this.actualPort = await tryListen(this.config.listenPort);
    } catch {
      // Fallback to OS-assigned free port if default port is already in use
      this.actualPort = await tryListen(0);
    }
    this.httpServer = server;
  }

  // ==================== LAN UDP Broadcast Discovery ====================

  async _startLanDiscovery() {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });

    socket.on('error', (err) => {
      this.log('warn', `局域网发现端口异常: ${err.message}`);
    });

    socket.on('message', (msg, rinfo) => {
      if (!this.running || !this.keys) return;
      let packet;
      try {
        packet = JSON.parse(msg.toString('utf8'));
      } catch {
        return;
      }

      if (packet.type !== 'agy-beacon') return;
      if (packet.deviceId === this.config.deviceId) return;
      if (packet.accountToken !== this.keys.accountToken) return;

      const sigBase = `${packet.accountToken}:${packet.deviceId}:${packet.port}:${packet.ts}`;
      if (!verifySignature(sigBase, packet.sig, this.keys.authKey)) return;

      this.lanPeers.set(packet.deviceId, {
        deviceId: packet.deviceId,
        deviceName: String(packet.deviceName || '未命名终端'),
        ip: rinfo.address,
        port: Number(packet.port),
        conversationCount: Number(packet.conversationCount || 0),
        lastSeen: Date.now(),
      });

      this._emitPeersUpdated();
    });

    await new Promise((resolve) => {
      socket.bind(this.config.udpPort, () => {
        try {
          socket.setBroadcast(true);
        } catch {}
        resolve();
      });
    });

    this.udpSocket = socket;

    const sendBeacon = () => {
      if (!this.running || !this.udpSocket || !this.keys) return;
      const ts = Date.now();
      const sigBase = `${this.keys.accountToken}:${this.config.deviceId}:${this.actualPort}:${ts}`;
      const beacon = Buffer.from(
        JSON.stringify({
          type: 'agy-beacon',
          accountToken: this.keys.accountToken,
          deviceId: this.config.deviceId,
          deviceName: this.config.deviceName,
          port: this.actualPort,
          conversationCount: this.lastLocalManifest.length,
          ts,
          sig: signString(sigBase, this.keys.authKey),
        }),
        'utf8'
      );

      for (const addr of getBroadcastAddresses()) {
        this.udpSocket.send(beacon, 0, beacon.length, this.config.udpPort, addr, () => {});
      }
    };

    sendBeacon();
    this.beaconTimer = setInterval(sendBeacon, BEACON_INTERVAL_MS);

    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, p] of this.lanPeers.entries()) {
        if (now - p.lastSeen > PEER_TTL_MS) {
          this.lanPeers.delete(id);
          changed = true;
        }
      }
      if (changed) this._emitPeersUpdated();
    }, 4000);
  }

  // ==================== Cross-Internet Relay WebSocket ====================

  _connectRelay() {
    if (!this.running || !this.config.relayUrl) return;
    let url = this.config.relayUrl.trim();
    if (!/^wss?:\/\//i.test(url)) {
      url = `ws://${url}`;
    }

    try {
      const ws = new WebSocket(url, { maxPayload: 128 * 1024 * 1024 });
      this.relayWs = ws;

      ws.on('open', () => {
        if (!this.running) {
          ws.close();
          return;
        }
        this.relayConnected = true;
        ws.send(
          JSON.stringify({
            type: 'register',
            accountToken: this.keys.accountToken,
            deviceId: this.config.deviceId,
            deviceName: this.config.deviceName,
            conversationCount: this.lastLocalManifest.length,
          })
        );
        this.log('success', `已连接中继信令服务器: ${url}`);
        this.emit('status-changed', this.getStatus());
      });

      ws.on('message', async (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }

        if (msg.type === 'peer_list' && Array.isArray(msg.peers)) {
          this.relayPeers.clear();
          for (const p of msg.peers) {
            if (p.deviceId !== this.config.deviceId) {
              this.relayPeers.set(p.deviceId, { ...p, lastSeen: Date.now() });
            }
          }
          this._emitPeersUpdated();
          return;
        }

        if (msg.type === 'rpc_res' && msg.reqId && this.pendingRpc.has(msg.reqId)) {
          const entry = this.pendingRpc.get(msg.reqId);
          clearTimeout(entry.timer);
          this.pendingRpc.delete(msg.reqId);
          if (msg.error) {
            entry.reject(new Error(msg.error));
          } else {
            entry.resolve(msg.payload);
          }
          return;
        }

        if (msg.type === 'rpc_req' && msg.reqId && msg.fromDeviceId) {
          await this._handleRelayRpcRequest(msg);
        }
      });

      ws.on('close', () => {
        const wasConnected = this.relayConnected;
        this.relayConnected = false;
        this.relayPeers.clear();
        this._emitPeersUpdated();
        this.emit('status-changed', this.getStatus());
        if (wasConnected && this.running) {
          this.log('warn', '中继连接已断开，5 秒后自动重连...');
        }
        if (this.running && this.config.relayUrl) {
          this.relayReconnectTimer = setTimeout(() => this._connectRelay(), 5000);
        }
      });

      ws.on('error', (err) => {
        if (this.running) {
          this.log('warn', `中继连接错误: ${err.message}`);
        }
      });
    } catch (err) {
      this.log('warn', `中继地址无效: ${err.message}`);
    }
  }

  async _handleRelayRpcRequest(msg) {
    const sendRes = (payload, error = null) => {
      if (this.relayWs && this.relayWs.readyState === 1) {
        this.relayWs.send(
          JSON.stringify({
            type: 'rpc_res',
            reqId: msg.reqId,
            toDeviceId: msg.fromDeviceId,
            payload,
            error,
          })
        );
      }
    };

    try {
      const reqData = decryptJSON(msg.payload, this.keys.aesKey);
      if (reqData.action === 'get_manifest') {
        const manifest = this.getLocalManifest();
        sendRes(encryptJSON({ deviceId: this.config.deviceId, manifest }, this.keys.aesKey));
        return;
      }

      if (reqData.action === 'get_bundle') {
        const gzipBuf = exportConversationBundle(this.config.dataDir, reqData.conversationId, {
          includeBrain: this.config.includeBrain,
          skipLogs: this.config.skipLogs,
        });
        const encBuf = encryptBuffer(gzipBuf, this.keys.aesKey);
        sendRes(encBuf.toString('base64'));
        return;
      }

      if (reqData.action === 'push_bundle') {
        const encBuf = Buffer.from(reqData.bundleEncB64, 'base64');
        const gzipBuf = decryptBuffer(encBuf, this.keys.aesKey);
        const result = importConversationBundle(this.config.dataDir, gzipBuf, { createBackup: true });
        this.getLocalManifest();
        this.emit('local-changed', this.lastLocalManifest);
        this.log('success', `[中继] 收到对端推送并合并对话: ${reqData.conversationId.slice(0, 8)}`);
        sendRes(encryptJSON({ ok: true, result }, this.keys.aesKey));
        return;
      }

      sendRes(null, `未知的 RPC 指令: ${reqData.action}`);
    } catch (err) {
      sendRes(null, err.message || 'RPC 处理失败');
    }
  }

  _sendRelayRpc(toDeviceId, reqObj, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      if (!this.relayWs || this.relayWs.readyState !== 1) {
        reject(new Error('中继服务器未连接'));
        return;
      }
      const reqId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pendingRpc.delete(reqId);
        reject(new Error('中继传输超时'));
      }, timeoutMs);

      this.pendingRpc.set(reqId, { resolve, reject, timer });

      const payload = encryptJSON(reqObj, this.keys.aesKey);
      this.relayWs.send(
        JSON.stringify({
          type: 'rpc_req',
          reqId,
          toDeviceId,
          payload,
        })
      );
    });
  }

  // ==================== File Watchers for Live Auto-Sync ====================

  _startFileWatchers() {
    const dirsToWatch = [
      path.join(this.config.dataDir, 'conversations'),
      path.join(this.config.dataDir, 'annotations'),
    ];

    const extractConvId = (filename) => {
      if (!filename || typeof filename !== 'string') return null;
      const base = path.basename(filename);
      if (base.endsWith('.db-wal')) return base.slice(0, -7);
      if (base.endsWith('.db-shm')) return base.slice(0, -7);
      if (base.endsWith('.db')) return base.slice(0, -3);
      if (base.endsWith('.pbtxt')) return base.slice(0, -6);
      return null;
    };

    const notifyRelayCount = (manifest) => {
      if (this.relayWs && this.relayWs.readyState === 1) {
        this.relayWs.send(
          JSON.stringify({
            type: 'status_update',
            conversationCount: manifest.length,
            deviceName: this.config.deviceName,
          })
        );
      }
    };

    const triggerLocalChanged = (filename) => {
      if (!this.running) return;
      const convId = extractConvId(filename);
      if (convId && /^[a-zA-Z0-9_-]+$/.test(convId)) {
        this.pendingChangedIds.add(convId);
      } else {
        this.pendingFullRescan = true;
      }

      if (this.localChangeTimer) clearTimeout(this.localChangeTimer);
      this.localChangeTimer = setTimeout(async () => {
        this.localChangeTimer = null;
        const ids = [...this.pendingChangedIds];
        const needFull =
          this.pendingFullRescan ||
          ids.length === 0 ||
          ids.length > 8 ||
          this.lastLocalManifest.length === 0 ||
          this.lastLocalManifest.some((m) => m.isQuickEstimate);
        this.pendingChangedIds.clear();
        this.pendingFullRescan = false;

        try {
          if (!needFull) {
            const opts = {
              includeBrain: this.config.includeBrain,
              skipLogs: this.config.skipLogs,
            };
            const map = new Map(this.lastLocalManifest.map((m) => [m.conversationId, m]));
            for (const id of ids) {
              const updated = scanSingleConversation(this.config.dataDir, id, opts);
              if (updated) {
                map.set(id, updated);
              } else {
                map.delete(id);
              }
            }
            const nextManifest = [...map.values()].sort(
              (a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
            );
            this.lastLocalManifest = nextManifest;
            this.emit('local-changed', nextManifest);
            notifyRelayCount(nextManifest);
          } else {
            const manifest = await this.refreshLocalManifestAsync();
            notifyRelayCount(manifest);
          }
        } catch {}
      }, 4500);
    };

    for (const dir of dirsToWatch) {
      if (fs.existsSync(dir)) {
        try {
          const watcher = fs.watch(dir, { persistent: false }, (_evt, filename) =>
            triggerLocalChanged(filename)
          );
          this.fsWatchers.push(watcher);
        } catch {}
      }
    }
  }

  // ==================== Unified Transport Helpers (LAN preferred, Relay fallback) ====================

  _getPeerTransport(peerId) {
    const lan = this.lanPeers.get(peerId);
    if (lan && Date.now() - lan.lastSeen <= PEER_TTL_MS) {
      return { mode: 'lan', peer: lan };
    }
    const relay = this.relayPeers.get(peerId);
    if (relay && this.relayConnected) {
      return { mode: 'relay', peer: relay };
    }
    throw new Error('目标终端当前不在线');
  }

  async fetchPeerManifest(peerId) {
    const { mode, peer } = this._getPeerTransport(peerId);
    if (mode === 'lan') {
      const { body } = await httpRequestBuffer(`http://${peer.ip}:${peer.port}/api/manifest`, {
        headers: { 'x-agy-token': this.keys.accountToken },
      });
      return decryptJSON(body.toString('utf8'), this.keys.aesKey).manifest;
    }

    const encRes = await this._sendRelayRpc(peerId, { action: 'get_manifest' });
    return decryptJSON(encRes, this.keys.aesKey).manifest;
  }

  async pullConversationFromPeer(peerId, conversationId) {
    const { mode, peer } = this._getPeerTransport(peerId);
    let encBuf;
    if (mode === 'lan') {
      const { body } = await httpRequestBuffer(
        `http://${peer.ip}:${peer.port}/api/bundle/${encodeURIComponent(conversationId)}`,
        { headers: { 'x-agy-token': this.keys.accountToken }, timeout: 120000 }
      );
      encBuf = body;
    } else {
      const encB64 = await this._sendRelayRpc(
        peerId,
        { action: 'get_bundle', conversationId },
        120000
      );
      encBuf = Buffer.from(encB64, 'base64');
    }

    const gzipBuf = decryptBuffer(encBuf, this.keys.aesKey);
    return importConversationBundle(this.config.dataDir, gzipBuf, { createBackup: true });
  }

  async pushConversationToPeer(peerId, conversationId) {
    const { mode, peer } = this._getPeerTransport(peerId);
    const gzipBuf = exportConversationBundle(this.config.dataDir, conversationId, {
      includeBrain: this.config.includeBrain,
      skipLogs: this.config.skipLogs,
    });
    const encBuf = encryptBuffer(gzipBuf, this.keys.aesKey);

    if (mode === 'lan') {
      await httpRequestBuffer(
        `http://${peer.ip}:${peer.port}/api/bundle/${encodeURIComponent(conversationId)}`,
        {
          method: 'POST',
          headers: {
            'x-agy-token': this.keys.accountToken,
            'Content-Type': 'application/octet-stream',
          },
          timeout: 120000,
        },
        encBuf
      );
      return { ok: true };
    }

    const resEnc = await this._sendRelayRpc(
      peerId,
      {
        action: 'push_bundle',
        conversationId,
        bundleEncB64: encBuf.toString('base64'),
      },
      120000
    );
    return decryptJSON(resEnc, this.keys.aesKey);
  }

  // ==================== High-Level Diff & One-Click Sync ====================

  async previewDiffWithPeer(peerId) {
    const localManifest = this.getLocalManifest();
    const remoteManifest = await this.fetchPeerManifest(peerId);
    return computeSyncPlan(localManifest, remoteManifest, this.config.conflictPolicy);
  }

  async syncWithPeer(peerId) {
    if (this.syncingPeers.has(peerId)) {
      throw new Error('正在与该终端同步中，请稍候');
    }

    const peerInfo = this.getOnlinePeers().find((p) => p.deviceId === peerId);
    const peerLabel = peerInfo ? peerInfo.deviceName : peerId.slice(0, 8);

    this.syncingPeers.add(peerId);
    this._emitPeersUpdated();

    const stats = {
      peerId,
      peerName: peerLabel,
      pushed: 0,
      pulled: 0,
      skipped: 0,
      errors: [],
    };

    try {
      this.emit('sync-progress', {
        peerId,
        peerName: peerLabel,
        phase: 'diff',
        percent: 5,
        message: `正在与 ${peerLabel} 比对对话清单...`,
      });

      const plan = await this.previewDiffWithPeer(peerId);
      const totalTasks = plan.toPull.length + plan.toPush.length;
      stats.skipped = plan.inSync.length;

      if (totalTasks === 0) {
        this.log('info', `与 ${peerLabel} 全部 ${stats.skipped} 个对话均已一致，无需传输`);
        this.emit('sync-progress', {
          peerId,
          peerName: peerLabel,
          phase: 'done',
          percent: 100,
          message: `已与 ${peerLabel} 保持一致`,
        });
        this.emit('sync-complete', stats);
        return stats;
      }

      let completed = 0;

      // 1. Pull newer/missing conversations from peer
      for (const item of plan.toPull) {
        this.emit('sync-progress', {
          peerId,
          peerName: peerLabel,
          phase: 'pull',
          percent: Math.round(10 + (completed / totalTasks) * 85),
          message: `正在拉取: ${item.title}`,
        });
        try {
          await this.pullConversationFromPeer(peerId, item.conversationId);
          stats.pulled += 1;
          this.log('success', `← 拉取成功: ${item.title}`);
        } catch (err) {
          stats.errors.push(`拉取 ${item.title} 失败: ${err.message}`);
          this.log('error', `拉取 ${item.title} 失败: ${err.message}`);
        }
        completed += 1;
      }

      // 2. Push newer/missing conversations to peer
      for (const item of plan.toPush) {
        this.emit('sync-progress', {
          peerId,
          peerName: peerLabel,
          phase: 'push',
          percent: Math.round(10 + (completed / totalTasks) * 85),
          message: `正在推送: ${item.title}`,
        });
        try {
          await this.pushConversationToPeer(peerId, item.conversationId);
          stats.pushed += 1;
          this.log('success', `→ 推送成功: ${item.title}`);
        } catch (err) {
          stats.errors.push(`推送 ${item.title} 失败: ${err.message}`);
          this.log('error', `推送 ${item.title} 失败: ${err.message}`);
        }
        completed += 1;
      }

      this.getLocalManifest();
      this.emit('local-changed', this.lastLocalManifest);

      const summaryMsg = `与 ${peerLabel} 同步完成：拉取 ${stats.pulled} 个，推送 ${stats.pushed} 个，一致 ${stats.skipped} 个`;
      this.log(stats.errors.length ? 'warn' : 'success', summaryMsg);
      this.emit('sync-progress', {
        peerId,
        peerName: peerLabel,
        phase: 'done',
        percent: 100,
        message: summaryMsg,
      });
      this.emit('sync-complete', stats);
      return stats;
    } finally {
      this.syncingPeers.delete(peerId);
      this._emitPeersUpdated();
    }
  }

  async syncAllPeers() {
    const peers = this.getOnlinePeers();
    if (peers.length === 0) {
      throw new Error('当前未检测到同账号在线终端');
    }
    const results = [];
    for (const peer of peers) {
      const r = await this.syncWithPeer(peer.deviceId);
      results.push(r);
    }
    return results;
  }
}

module.exports = { SyncNode, DEFAULT_HTTP_PORT, DEFAULT_UDP_PORT };
