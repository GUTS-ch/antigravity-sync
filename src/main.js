const { app, BrowserWindow, ipcMain, Tray, Menu, dialog, Notification, nativeImage, nativeTheme, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { loadConfig, saveConfig, loadManifestCache, saveManifestCache } = require('./configStore');
const { SyncNode } = require('./core/syncNode');
const { GitHubCloudSync } = require('./core/githubSync');
const { NasCloudSync } = require('./core/nasSync');
const { repairLocalDataDirPaths } = require('./core/pathRewriter');
const { createRelayServer } = require('../relay-server/server');

const APP_BOOT_TS = Date.now();
let mainWindow = null;
let tray = null;
let isQuitting = false;
let syncNode = null;
let embeddedRelay = null;
let githubCloud = null;
let githubSyncing = false;
let nasCloud = null;
let nasSyncing = false;
let startupLogsBuffer = [];
let logSeq = 0;

function getThemeColors(theme) {
  if (theme === 'light') {
    return {
      backgroundColor: '#f7f7f8',
      overlayColor: '#ffffff',
      symbolColor: '#111318',
    };
  }
  return {
    backgroundColor: '#0f1012',
    overlayColor: '#141518',
    symbolColor: '#a1a1aa',
  };
}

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
  let out = payload;
  if (channel === 'log' && payload && typeof payload === 'object') {
    out = payload.id ? payload : { ...payload, id: ++logSeq };
    startupLogsBuffer.push(out);
    if (startupLogsBuffer.length > 80) startupLogsBuffer.shift();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, out);
  }
}

function isGithubConfigured(cfg) {
  return Boolean(
    cfg &&
      cfg.githubEnabled &&
      cfg.githubToken &&
      cfg.githubToken.trim() &&
      cfg.githubRepo &&
      cfg.githubRepo.trim() &&
      cfg.accountId &&
      cfg.syncKey
  );
}

function getGithubStatus(cfg = loadConfig()) {
  return {
    enabled: Boolean(cfg.githubEnabled),
    configured: isGithubConfigured(cfg),
    repo: cfg.githubRepo || '',
    branch: cfg.githubBranch || 'main',
    syncing: githubSyncing,
    lastSyncAt: cfg.githubLastSyncAt || 0,
    lastCloudCount: cfg.githubLastCloudCount || 0,
    autoSyncOnStart: Boolean(cfg.githubAutoSyncOnStart),
  };
}

function isNasConfigured(cfg) {
  return Boolean(
    cfg &&
      cfg.nasEnabled &&
      ((cfg.nasLanUrl && cfg.nasLanUrl.trim()) || (cfg.nasWanUrl && cfg.nasWanUrl.trim())) &&
      cfg.nasToken &&
      cfg.nasToken.trim() &&
      cfg.accountId &&
      cfg.syncKey
  );
}

function getNasStatus(cfg = loadConfig()) {
  return {
    enabled: Boolean(cfg.nasEnabled),
    configured: isNasConfigured(cfg),
    lanUrl: cfg.nasLanUrl || '',
    wanUrl: cfg.nasWanUrl || '',
    syncing: nasSyncing,
    lastSyncAt: cfg.nasLastSyncAt || 0,
    lastCloudCount: cfg.nasLastCloudCount || 0,
    lastEndpointMode: cfg.nasLastEndpointMode || '',
    lastVaultId: cfg.nasLastVaultId || '',
    autoSyncOnStart: Boolean(cfg.nasAutoSyncOnStart),
  };
}

function createWindow() {
  const cfg = loadConfig();
  const theme = cfg.theme === 'light' ? 'light' : 'dark';
  nativeTheme.themeSource = theme;
  const palette = getThemeColors(theme);

  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 920,
    minHeight: 620,
    show: false,
    title: 'Antigravity Sync',
    icon: createAppIcon(),
    backgroundColor: palette.backgroundColor,
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: palette.overlayColor,
      symbolColor: palette.symbolColor,
      height: 52,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      const readyMs = Date.now() - APP_BOOT_TS;
      sendToRenderer('log', {
        ts: Date.now(),
        level: 'info',
        message: `[启动性能] 主窗口就绪 ${readyMs}ms`,
      });
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    const latestCfg = loadConfig();
    if (!isQuitting && latestCfg.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  tray = new Tray(createTrayIcon());
  tray.setToolTip('Antigravity Sync — 多终端一键同步');

  const updateTrayMenu = () => {
    const cfg = loadConfig();
    const peers = syncNode ? syncNode.getOnlinePeers() : [];
    const ghReady = isGithubConfigured(cfg);
    const nasReady = isNasConfigured(cfg);
    const statusNotes = [`${peers.length} 台在线`];
    if (nasReady) statusNotes.push('NAS 已就绪');
    if (ghReady) statusNotes.push('GitHub 云端已就绪');
    const menu = Menu.buildFromTemplate([
      {
        label: `打开主界面 (${statusNotes.join(' · ')})`,
        click: () => {
          if (mainWindow) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: '一键全部同步',
        enabled: Boolean((syncNode && syncNode.running && peers.length > 0) || nasReady || ghReady),
        click: async () => {
          try {
            await runSyncAll();
          } catch {}
        },
      },
      {
        label: '立即与 NAS 云盘同步',
        enabled: nasReady && !nasSyncing,
        click: async () => {
          try {
            await runNasSyncNow();
          } catch {}
        },
      },
      {
        label: '立即与 GitHub 云端同步',
        enabled: ghReady && !githubSyncing,
        click: async () => {
          try {
            await runGithubSyncNow();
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

async function runGithubSyncNow() {
  const cfg = loadConfig();
  if (!isGithubConfigured(cfg)) {
    throw new Error('请先在「账号与设置」中填写同步账号、同步密钥以及 GitHub 仓库与 Token');
  }
  if (githubSyncing) {
    throw new Error('GitHub 云端正在同步中，请稍候');
  }

  githubSyncing = true;
  sendToRenderer('github-status-changed', getGithubStatus(cfg));
  refreshTrayMenu();

  try {
    const { stats, cloudCount } = await githubCloud.syncWithCloud(cfg, {
      onProgress: (prog) => sendToRenderer('sync-progress', prog),
      onLog: (level, message) => sendToRenderer('log', { ts: Date.now(), level, message }),
    });

    const updatedCfg = saveConfig({
      githubLastSyncAt: Date.now(),
      githubLastCloudCount: cloudCount,
    });

    if (syncNode) {
      const refreshed = await syncNode.refreshLocalManifestAsync();
      saveManifestCache(updatedCfg.dataDir, refreshed);
    }
    sendToRenderer('sync-complete', stats);
    sendToRenderer('github-status-changed', getGithubStatus(updatedCfg));

    if (
      Notification.isSupported() &&
      (stats.pulled > 0 || stats.pushed > 0 || stats.deletedRemote > 0 || stats.deletedLocal > 0)
    ) {
      const segs = [`拉取 ${stats.pulled}`, `推送 ${stats.pushed}`];
      if (stats.deletedRemote > 0) segs.push(`删云端 ${stats.deletedRemote}`);
      if (stats.deletedLocal > 0) segs.push(`删本机 ${stats.deletedLocal}`);
      new Notification({
        title: 'Antigravity GitHub 云端同步完成',
        body: `${segs.join(' · ')}，云端共 ${cloudCount} 个对话`,
      }).show();
    }

    return stats;
  } finally {
    githubSyncing = false;
    sendToRenderer('github-status-changed', getGithubStatus());
    refreshTrayMenu();
  }
}

async function runNasSyncNow() {
  const cfg = loadConfig();
  if (!isNasConfigured(cfg)) {
    throw new Error('请先在「账号与设置」中填写同步账号、同步密钥以及 NAS 地址与 Access Token');
  }
  if (nasSyncing) {
    throw new Error('NAS 私有云盘正在同步中，请稍候');
  }

  nasSyncing = true;
  sendToRenderer('nas-status-changed', getNasStatus(cfg));
  refreshTrayMenu();

  try {
    const { stats, cloudCount, endpointMode, vaultId } = await nasCloud.syncWithCloud(cfg, {
      onProgress: (prog) => sendToRenderer('sync-progress', prog),
      onLog: (level, message) => sendToRenderer('log', { ts: Date.now(), level, message }),
    });

    const updatedCfg = saveConfig({
      nasLastSyncAt: Date.now(),
      nasLastCloudCount: cloudCount,
      nasLastEndpointMode: endpointMode || '',
      nasLastVaultId: vaultId || '',
    });

    if (syncNode) {
      const refreshed = await syncNode.refreshLocalManifestAsync();
      saveManifestCache(updatedCfg.dataDir, refreshed);
    }
    sendToRenderer('sync-complete', stats);
    sendToRenderer('nas-status-changed', getNasStatus(updatedCfg));

    if (
      Notification.isSupported() &&
      (stats.pulled > 0 || stats.pushed > 0 || stats.deletedRemote > 0 || stats.deletedLocal > 0)
    ) {
      const segs = [`拉取 ${stats.pulled}`, `推送 ${stats.pushed}`];
      if (stats.deletedRemote > 0) segs.push(`删云端 ${stats.deletedRemote}`);
      if (stats.deletedLocal > 0) segs.push(`删本机 ${stats.deletedLocal}`);
      const modeLabel = endpointMode === 'lan' ? '局域网直连' : '外网线路';
      new Notification({
        title: `Antigravity NAS 云盘同步完成 (${modeLabel})`,
        body: `${segs.join(' · ')}，NAS 共 ${cloudCount} 个对话`,
      }).show();
    }

    return stats;
  } finally {
    nasSyncing = false;
    sendToRenderer('nas-status-changed', getNasStatus());
    refreshTrayMenu();
  }
}

async function runSyncAll() {
  const cfg = loadConfig();
  const peers = syncNode ? syncNode.getOnlinePeers() : [];
  const nasReady = isNasConfigured(cfg);
  const ghReady = isGithubConfigured(cfg);

  if (peers.length === 0 && !nasReady && !ghReady) {
    throw new Error('当前既未检测到同账号在线终端，也未启用 NAS 私有云盘或 GitHub 私有仓库同步');
  }

  const results = [];
  if (nasReady) {
    const nasStats = await runNasSyncNow();
    results.push(nasStats);
  }
  if (ghReady) {
    const ghStats = await runGithubSyncNow();
    results.push(ghStats);
  }
  if (peers.length > 0 && syncNode && syncNode.running) {
    const peerStats = await syncNode.syncAllPeers();
    results.push(...peerStats);
  }
  return results;
}

function initSyncNode() {
  const cfg = loadConfig();
  githubCloud = new GitHubCloudSync();
  nasCloud = new NasCloudSync();
  syncNode = new SyncNode(cfg);

  // Instant fast metadata preload (~10-15ms) merged with cached brain sizes
  const cachedMetaMap = loadManifestCache(cfg.dataDir);
  syncNode.getFastManifest(cachedMetaMap);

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
    if (Array.isArray(manifest) && manifest.length > 0 && !manifest[0].isQuickEstimate) {
      saveManifestCache(syncNode.config.dataDir, manifest);
    }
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

  // Defer network sockets, scrypt key derivation & full async brain scan until after first paint
  setImmediate(() => {
    // Auto-restore embedded relay if previously enabled
    if (cfg.embeddedRelayEnabled) {
      const relayPort = Number(cfg.embeddedRelayPort || 19529);
      embeddedRelay = createRelayServer({
        port: relayPort,
        onLog: (msg) => sendToRenderer('log', { ts: Date.now(), level: 'info', message: `[本机中继] ${msg}` }),
      });
      embeddedRelay.start().catch((err) => {
        embeddedRelay = null;
        sendToRenderer('log', { ts: Date.now(), level: 'warn', message: `自动恢复本机中继失败: ${err.message}` });
      });
    }

    const scanStartTs = Date.now();
    const runBgScan = () =>
      syncNode
        .refreshLocalManifestAsync()
        .then((manifest) => {
          const scanMs = Date.now() - scanStartTs;
          saveManifestCache(cfg.dataDir, manifest);
          sendToRenderer('log', {
            ts: Date.now(),
            level: 'info',
            message: `[启动性能] 后台索引完成 ${scanMs}ms · 共 ${manifest.length} 个本机对话`,
          });
        })
        .catch(() => {});

    // Auto-start if user already saved accountId & syncKey
    if (cfg.accountId && cfg.syncKey) {
      syncNode
        .start(cfg, { cachedMetaMap, skipInitialAsyncScan: true })
        .then(() => runBgScan())
        .catch((err) => {
          sendToRenderer('log', { ts: Date.now(), level: 'error', message: `自动上线失败: ${err.message}` });
          runBgScan();
        });
    } else {
      runBgScan();
    }
  });

  // Optional single-shot cloud sync on app startup (sequential to avoid overlapping DB writes)
  const autoRunNas = isNasConfigured(cfg) && cfg.nasAutoSyncOnStart;
  const autoRunGh = isGithubConfigured(cfg) && cfg.githubAutoSyncOnStart;
  if (autoRunNas || autoRunGh) {
    setTimeout(async () => {
      if (autoRunNas) {
        try {
          await runNasSyncNow();
        } catch (err) {
          sendToRenderer('log', { ts: Date.now(), level: 'warn', message: `启动自动 NAS 同步失败: ${err.message}` });
        }
      }
      if (autoRunGh) {
        try {
          await runGithubSyncNow();
        } catch (err) {
          sendToRenderer('log', { ts: Date.now(), level: 'warn', message: `启动自动云端同步失败: ${err.message}` });
        }
      }
    }, 2000);
  }
}

function registerIpcHandlers() {
  ipcMain.handle('get-init-state', () => {
    const config = loadConfig();
    const status = syncNode ? syncNode.getStatus() : null;
    const peers = syncNode ? syncNode.getOnlinePeers() : [];
    const manifest = syncNode ? syncNode.getCachedLocalManifest() : [];
    return {
      appVersion: app.getVersion(),
      config,
      status,
      peers,
      manifest,
      githubStatus: getGithubStatus(config),
      nasStatus: getNasStatus(config),
      embeddedRelayRunning: Boolean(embeddedRelay),
      initialLogs: startupLogsBuffer.slice(),
    };
  });

  ipcMain.handle('save-and-start', async (_evt, partialCfg) => {
    const normalized = { ...partialCfg };
    if (normalized.listenPort && Number(normalized.listenPort) === Number(normalized.embeddedRelayPort || 19529)) {
      normalized.listenPort = 19527;
      sendToRenderer('log', {
        ts: Date.now(),
        level: 'warn',
        message: '检测到本机监听端口与中继默认端口 (19529) 冲突，已自动调整为 19527',
      });
    }
    const saved = saveConfig(normalized);
    if (!saved.accountId || !saved.syncKey) {
      throw new Error('请填写同步账号和同步密钥');
    }
    const cachedMetaMap = loadManifestCache(saved.dataDir);
    await syncNode.start(saved, { cachedMetaMap });
    const ghStatus = getGithubStatus(saved);
    const nasStatus = getNasStatus(saved);
    sendToRenderer('github-status-changed', ghStatus);
    sendToRenderer('nas-status-changed', nasStatus);
    refreshTrayMenu();
    return {
      config: saved,
      status: syncNode.getStatus(),
      peers: syncNode.getOnlinePeers(),
      manifest: syncNode.getCachedLocalManifest(),
      githubStatus: ghStatus,
      nasStatus,
    };
  });

  ipcMain.handle('stop-sync-node', async () => {
    if (syncNode) {
      await syncNode.stop();
    }
    return { status: syncNode.getStatus() };
  });

  ipcMain.handle('refresh-local', async () => {
    if (!syncNode) return [];
    const manifest = await syncNode.refreshLocalManifestAsync();
    saveManifestCache(syncNode.config.dataDir, manifest);
    return manifest;
  });

  ipcMain.handle('preview-diff', async (_evt, peerId) => {
    if (peerId === 'nas-cloud') {
      return await nasCloud.previewCloudDiff(loadConfig());
    }
    if (peerId === 'github-cloud') {
      return await githubCloud.previewCloudDiff(loadConfig());
    }
    return await syncNode.previewDiffWithPeer(peerId);
  });

  ipcMain.handle('sync-peer', async (_evt, peerId) => {
    if (peerId === 'nas-cloud') {
      return await runNasSyncNow();
    }
    if (peerId === 'github-cloud') {
      return await runGithubSyncNow();
    }
    return await syncNode.syncWithPeer(peerId);
  });

  ipcMain.handle('sync-all', async () => {
    return await runSyncAll();
  });

  ipcMain.handle('nas-test-connection', async (_evt, partialCfg) => {
    const merged = { ...loadConfig(), ...(partialCfg || {}) };
    return await nasCloud.testConnection(merged);
  });

  ipcMain.handle('nas-preview-diff', async () => {
    return await nasCloud.previewCloudDiff(loadConfig());
  });

  ipcMain.handle('nas-sync-now', async () => {
    return await runNasSyncNow();
  });

  ipcMain.handle('github-test-connection', async (_evt, partialCfg) => {
    const merged = { ...loadConfig(), ...(partialCfg || {}) };
    return await githubCloud.testConnection(merged);
  });

  ipcMain.handle('github-create-vault', async (_evt, { token, repoName }) => {
    const useToken = (token && token.trim()) || loadConfig().githubToken;
    return await githubCloud.createPrivateVaultRepo(useToken, repoName || 'antigravity-chat-vault');
  });

  ipcMain.handle('github-preview-diff', async () => {
    return await githubCloud.previewCloudDiff(loadConfig());
  });

  ipcMain.handle('github-sync-now', async () => {
    return await runGithubSyncNow();
  });

  ipcMain.handle('repair-local-paths', async () => {
    const cfg = loadConfig();
    sendToRenderer('log', { ts: Date.now(), level: 'info', message: `开始扫描并修复 ${cfg.dataDir} 下的跨终端绝对路径...` });
    const report = repairLocalDataDirPaths(cfg.dataDir, { createBackup: true });
    const healInfo = report.repairedProtobufFields > 0 ? `、自动无损修复 ${report.repairedProtobufFields} 处受损 Protobuf 字段` : '';
    sendToRenderer('log', {
      ts: Date.now(),
      level: report.repairedConversations > 0 ? 'success' : 'info',
      message: `路径修复完成：扫描 ${report.scannedConversations} 个对话，修复 ${report.repairedConversations} 个对话（重映射 ${report.modifiedDbFields} 处数据库路径${healInfo}、${report.modifiedBrainFiles} 个附件文本），原文件已备份至 .sync_backups`,
    });
    if (syncNode) {
      const manifest = await syncNode.refreshLocalManifestAsync();
      saveManifestCache(cfg.dataDir, manifest);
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

  ipcMain.handle('open-path', async (_evt, targetPath) => {
    const dir = (targetPath && String(targetPath).trim()) || loadConfig().dataDir;
    if (!dir || !fs.existsSync(dir)) {
      throw new Error('目标目录不存在');
    }
    const errMsg = await shell.openPath(dir);
    if (errMsg) throw new Error(errMsg);
    return { ok: true };
  });

  ipcMain.handle('set-theme', (_evt, theme) => {
    const nextTheme = theme === 'light' ? 'light' : 'dark';
    saveConfig({ theme: nextTheme });
    nativeTheme.themeSource = nextTheme;
    if (mainWindow && !mainWindow.isDestroyed()) {
      const palette = getThemeColors(nextTheme);
      mainWindow.setBackgroundColor(palette.backgroundColor);
      if (typeof mainWindow.setTitleBarOverlay === 'function') {
        mainWindow.setTitleBarOverlay({
          color: palette.overlayColor,
          symbolColor: palette.symbolColor,
          height: 52,
        });
      }
    }
    return { theme: nextTheme };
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
    initSyncNode();
    registerIpcHandlers();
    createWindow();
    refreshTrayMenu = createTray();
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
