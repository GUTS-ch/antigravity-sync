const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { getDefaultDataDir } = require('./core/antigravityStore');

function getConfigDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(appData, 'AntigravitySync');
}

function getConfigPath() {
  return path.join(getConfigDir(), 'config.json');
}

function getDefaultConfig() {
  return {
    accountId: '',
    syncKey: '',
    deviceId: crypto.randomUUID(),
    deviceName: os.hostname(),
    dataDir: getDefaultDataDir(),
    listenPort: 19527,
    udpPort: 19528,
    enableLanDiscovery: true,
    relayUrl: '',
    autoSyncOnOnline: false,
    includeBrain: true,
    skipLogs: true,
    conflictPolicy: 'newest',
    minimizeToTray: true,
    embeddedRelayEnabled: false,
    embeddedRelayPort: 19529,
    githubEnabled: false,
    githubToken: '',
    githubRepo: '',
    githubBranch: 'main',
    githubAutoSyncOnStart: false,
    syncDeletes: true,
    githubLastSyncAt: 0,
    githubLastCloudCount: 0,
    nasEnabled: false,
    nasLanUrl: '',
    nasWanUrl: '',
    nasToken: '',
    nasAutoSyncOnStart: false,
    nasLastSyncAt: 0,
    nasLastCloudCount: 0,
    nasLastEndpointMode: '',
    nasLastVaultId: '',
  };
}

function loadConfig() {
  const defaults = getDefaultConfig();
  const cfgPath = getConfigPath();
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      return { ...defaults, ...raw };
    }
  } catch {}
  return defaults;
}

function saveConfig(partial) {
  const current = loadConfig();
  const merged = { ...current, ...partial };
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getConfigPath(), JSON.stringify(merged, null, 2), 'utf8');
  return merged;
}

module.exports = {
  loadConfig,
  saveConfig,
  getConfigPath,
};
