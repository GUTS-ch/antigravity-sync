const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, Notification, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { loadConfig, saveConfig } = require('./configStore');
const { SyncNode } = require('./core/syncNode');
const { repairLocalDataDirPaths } = require('./core/pathRewriter');
const { createRelayServer } = require('../relay-server/server');

let mainWindow = null;
let tray = null;
let isQuitting = false;
let syncNode = null;
let embeddedRelay = null;

function createAppIcon() {
  const iconPng = path.join(__dirname, '..', 'build', 'icon.png');
  const iconIco = path.join(__dirname, '..', 'build', 'icon.ico');
  if (fs.existsSync(iconIco)) {
    const img = nativeImage.createFromPath(iconIco);
    if (!img.isEmpty()) return img;
  }
  if (fs.existsSync(iconPng)) {
    const img = nativeImage.createFromPath(iconPng);
    if (!img.isEmpty()) return img;
  }
  return nativeImage.createEmpty();
}

function createTrayIcon() {
  const iconIco = path.join(__dirname, '..', 'build', 'icon.ico');
  const iconPng = path.join(__dirname, '..', 'build', 'icon.png');
  if (fs.existsSync(iconIco)) {
    const img = nativeImage.createFromPath(iconIco);
    if (!img.isEmpty()) return img;
  }
  if (fs.existsSync(iconPng)) {
    const img = nativeImage.createFromPath(iconPng);
    if (!img.isEmpty()) return img.resize({ width: 16, height: 16, quality: 'best' });
  }
  return nativeImage.createEmpty();
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1060,
    height: 740,
    minWidth: 880,
    minHeight: 620,
    title: 'Antigravity Sync — 多终端一键同步',
    icon: createAppIcon(),
    backgroundColor: '#0b1020',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    const cfg = loadConfig();
    if (!isQuitting && cfg.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Antigravity Sync — 同账号在线同步');

  const updateTrayMenu = () => {
    const peers = syncNode ? syncNode.getOnlinePeers() : [];
    const menu = Menu.buildFromTemplate([
      {
        label: `打开主界面 (${peers.length} 台同账号终端在线)`,
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: '一键全部同步',
        enabled: Boolean(syncNode && syncNode.running && peers.length > 0),
        click: async () => {
          try {
            await syncNode.syncAllPeers();
          } catch {}
        },
      },
      { type: 'separator' },
      {
        label: '退出 Antigravity Sync',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  };

  updateTrayMenu();
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });

  return updateTrayMenu;
}

let refreshTrayMenu = () => {};

function initSyncNode() {
  const cfg = loadConfig();
  syncNode = new SyncNode(cfg);

  syncNode.on('peers-updated', (peers) => {
    sendToRenderer('peers-updated', peers);
    refreshTrayMenu();
  });

  syncNode.on('status-changed', (status) => {
    sendToRenderer('status-changed', status);
    refreshTrayMenu();
  });

  syncNode.on('local-changed', (manifest) => {
    sendToRenderer('local-changed', manifest);
  });

  syncNode.on('sync-progress', (progress) => {
    sendToRenderer('sync-progress', progress);
  });

  syncNode.on('sync-complete', (stats) => {
    sendToRenderer('sync-complete', stats);
    if (Notification.isSupported() && (stats.pulled > 0 || stats.pushed > 0)) {
      new Notification({
        title: 'Antigravity 聊天同步完成',
        body: `与 ${stats.peerName} 同步：拉取 ${stats.pulled} 个，推送 ${stats.pushed} 个`,
      }).show();
    }
  });

  syncNode.on('log', (entry) => {
    sendToRenderer('log', entry);
  });

  // Auto-start if user already saved accountId & syncKey
  if (cfg.accountId && cfg.syncKey) {
    syncNode.start(cfg).catch((err) => {
      sendToRenderer('log', { ts: Date.now(), level: 'error', message: `自动上线失败: ${err.message}` });
    });
  }
}

function registerIpcHandlers() {
  ipcMain.handle('get-init-state', () => {
    const config = loadConfig();
    const status = syncNode ? syncNode.getStatus() : null;
    const peers = syncNode ? syncNode.getOnlinePeers() : [];
    const manifest = syncNode ? syncNode.getLocalManifest() : [];
    return {
      config,
      status,
      peers,
      manifest,
      embeddedRelayRunning: Boolean(embeddedRelay),
    };
  });

  ipcMain.handle('save-and-start', async (_evt, partialCfg) => {
    const saved = saveConfig(partialCfg);
    if (!saved.accountId || !saved.syncKey) {
      throw new Error('请填写同步账号和同步密钥');
    }
    await syncNode.start(saved);
    return {
      config: saved,
      status: syncNode.getStatus(),
      peers: syncNode.getOnlinePeers(),
      manifest: syncNode.getLocalManifest(),
    };
  });

  ipcMain.handle('stop-sync-node', async () => {
    if (syncNode) {
      await syncNode.stop();
    }
    return { status: syncNode.getStatus() };
  });

  ipcMain.handle('refresh-local', () => {
    return syncNode ? syncNode.getLocalManifest() : [];
  });

  ipcMain.handle('preview-diff', async (_evt, peerId) => {
    return await syncNode.previewDiffWithPeer(peerId);
  });

  ipcMain.handle('sync-peer', async (_evt, peerId) => {
    return await syncNode.syncWithPeer(peerId);
  });

  ipcMain.handle('sync-all', async () => {
    return await syncNode.syncAllPeers();
  });

  ipcMain.handle('repair-local-paths', async () => {
    const cfg = loadConfig();
    sendToRenderer('log', { ts: Date.now(), level: 'info', message: `开始扫描并修复 ${cfg.dataDir} 下的跨终端绝对路径...` });
    const report = repairLocalDataDirPaths(cfg.dataDir, { createBackup: true });
    sendToRenderer('log', {
      ts: Date.now(),
      level: report.repairedConversations > 0 ? 'success' : 'info',
      message: `路径修复完成：扫描 ${report.scannedConversations} 个对话，修复 ${report.repairedConversations} 个对话（重映射 ${report.modifiedDbFields} 处数据库路径、${report.modifiedBrainFiles} 个附件文本），原文件已备份至 .sync_backups`,
    });
    if (syncNode) {
      sendToRenderer('local-changed', syncNode.getLocalManifest());
    }
    return report;
  });

  ipcMain.handle('choose-data-dir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Antigravity 数据目录 (.gemini/antigravity)',
      properties: ['openDirectory'],
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  ipcMain.handle('toggle-embedded-relay', async (_evt, { enable, port }) => {
    if (enable) {
      if (embeddedRelay) {
        await embeddedRelay.stop();
        embeddedRelay = null;
      }
      const relayPort = Number(port || 19529);
      embeddedRelay = createRelayServer({
        port: relayPort,
        onLog: (msg) => sendToRenderer('log', { ts: Date.now(), level: 'info', message: `[本机中继] ${msg}` }),
      });
      const info = await embeddedRelay.start();
      saveConfig({ embeddedRelayEnabled: true, embeddedRelayPort: info.port });
      return { running: true, port: info.port };
    } else {
      if (embeddedRelay) {
        await embeddedRelay.stop();
        embeddedRelay = null;
      }
      saveConfig({ embeddedRelayEnabled: false });
      return { running: false };
    }
  });
}

// Single instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    createWindow();
    refreshTrayMenu = createTray();
    initSyncNode();
    registerIpcHandlers();
  });

  app.on('before-quit', async () => {
    isQuitting = true;
    if (syncNode) {
      try {
        await syncNode.stop();
      } catch {}
    }
    if (embeddedRelay) {
      try {
        await embeddedRelay.stop();
      } catch {}
    }
  });
}
