const http = require('node:http');
const { WebSocketServer } = require('ws');

/**
 * Lightweight Antigravity Sync Relay Server (WorkBuddy-style Presence & E2EE Relay).
 * - Groups terminals by opaque `accountToken` (never sees plaintext account/key or chat contents).
 * - Broadcasts real-time online peer list whenever a terminal connects or disconnects.
 * - Routes end-to-end encrypted RPC packets between online terminals under the same account.
 */
function createRelayServer(options = {}) {
  const port = options.port !== undefined && options.port !== null ? Number(options.port) : Number(process.env.PORT || 19529);
  const host = options.host || process.env.HOST || '0.0.0.0';
  const onLog = typeof options.onLog === 'function' ? options.onLog : (msg) => console.log(`[Relay] ${msg}`);

  // accountToken -> Map<deviceId, { ws, deviceId, deviceName, conversationCount, connectedAt, ip }>
  const rooms = new Map();

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      let totalClients = 0;
      for (const room of rooms.values()) totalClients += room.size;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: totalClients, uptime: process.uptime() }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Antigravity Sync Relay Server is running.\n');
  });

  const wss = new WebSocketServer({
    server,
    maxPayload: 128 * 1024 * 1024, // 128MB max frame for large encrypted chat bundles
  });

  function broadcastPeerList(accountToken) {
    const room = rooms.get(accountToken);
    if (!room) return;

    const allPeers = [];
    for (const info of room.values()) {
      allPeers.push({
        deviceId: info.deviceId,
        deviceName: info.deviceName,
        conversationCount: info.conversationCount,
        connectedAt: info.connectedAt,
        ip: info.ip,
      });
    }

    for (const info of room.values()) {
      if (info.ws.readyState === 1) {
        const others = allPeers.filter((p) => p.deviceId !== info.deviceId);
        info.ws.send(JSON.stringify({ type: 'peer_list', peers: others }));
      }
    }
  }

  wss.on('connection', (ws, req) => {
    let registeredToken = null;
    let registeredDeviceId = null;
    const remoteIp = req.socket.remoteAddress || '';

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      if (msg.type === 'register') {
        const { accountToken, deviceId, deviceName, conversationCount } = msg;
        if (!accountToken || !deviceId) return;

        // Clean up previous registration if re-registering
        if (registeredToken && rooms.has(registeredToken)) {
          rooms.get(registeredToken).delete(registeredDeviceId);
          broadcastPeerList(registeredToken);
        }

        registeredToken = String(accountToken);
        registeredDeviceId = String(deviceId);

        if (!rooms.has(registeredToken)) {
          rooms.set(registeredToken, new Map());
        }
        const room = rooms.get(registeredToken);
        room.set(registeredDeviceId, {
          ws,
          deviceId: registeredDeviceId,
          deviceName: String(deviceName || '未命名设备'),
          conversationCount: Number(conversationCount || 0),
          connectedAt: Date.now(),
          ip: remoteIp.replace(/^::ffff:/, ''),
        });

        onLog(`设备上线: ${deviceName} (${registeredDeviceId.slice(0, 8)}) [房间人数: ${room.size}]`);
        ws.send(JSON.stringify({ type: 'registered', deviceId: registeredDeviceId }));
        broadcastPeerList(registeredToken);
        return;
      }

      if (msg.type === 'status_update' && registeredToken && registeredDeviceId) {
        const room = rooms.get(registeredToken);
        const entry = room && room.get(registeredDeviceId);
        if (entry) {
          if (typeof msg.conversationCount === 'number') entry.conversationCount = msg.conversationCount;
          if (typeof msg.deviceName === 'string') entry.deviceName = msg.deviceName;
          broadcastPeerList(registeredToken);
        }
        return;
      }

      if ((msg.type === 'rpc_req' || msg.type === 'rpc_res') && registeredToken && registeredDeviceId) {
        const room = rooms.get(registeredToken);
        if (!room) return;
        const target = room.get(String(msg.toDeviceId || ''));
        if (target && target.ws.readyState === 1) {
          target.ws.send(
            JSON.stringify({
              ...msg,
              fromDeviceId: registeredDeviceId,
            })
          );
        } else if (msg.type === 'rpc_req') {
          ws.send(
            JSON.stringify({
              type: 'rpc_res',
              reqId: msg.reqId,
              fromDeviceId: msg.toDeviceId,
              toDeviceId: registeredDeviceId,
              error: '目标设备已离线',
            })
          );
        }
      }
    });

    ws.on('close', () => {
      if (registeredToken && rooms.has(registeredToken)) {
        const room = rooms.get(registeredToken);
        const existing = room.get(registeredDeviceId);
        if (existing && existing.ws === ws) {
          room.delete(registeredDeviceId);
          onLog(`设备离线: ${existing.deviceName} (${registeredDeviceId.slice(0, 8)})`);
          if (room.size === 0) {
            rooms.delete(registeredToken);
          } else {
            broadcastPeerList(registeredToken);
          }
        }
      }
    });
  });

  // Heartbeat keepalive
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 15000);

  return {
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          onLog(`中继信令服务已启动: ws://${host}:${addr.port}`);
          resolve({ port: addr.port, host });
        });
      });
    },
    stop() {
      clearInterval(heartbeat);
      return new Promise((resolve) => {
        for (const ws of wss.clients) {
          try {
            ws.terminate();
          } catch {}
        }
        wss.close(() => {
          server.close(() => resolve());
        });
      });
    },
  };
}

if (require.main === module) {
  const srv = createRelayServer();
  srv.start().catch((err) => {
    console.error('[Relay] 启动失败:', err);
    process.exit(1);
  });
}

module.exports = { createRelayServer };
