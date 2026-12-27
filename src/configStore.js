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
    theme: 'dark',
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

let cachedConfig = null;
let cachedMtimeMs = -1;

function loadConfig() {
  const cfgPath = getConfigPath();
  try {
    const st = fs.statSync(cfgPath);
    if (cachedConfig && st.mtimeMs === cachedMtimeMs) {
      return { ...cachedConfig };
    }
    const defaults = getDefaultConfig();
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cachedConfig = { ...defaults, ...raw };
    cachedMtimeMs = st.mtimeMs;
    return { ...cachedConfig };
  } catch {
    if (cachedConfig && cachedMtimeMs === -1) {
      return { ...cachedConfig };
    }
    const defaults = getDefaultConfig();
    cachedConfig = defaults;
    cachedMtimeMs = -1;
    return { ...defaults };
  }
}

function saveConfig(partial) {
  const current = loadConfig();
  const merged = { ...current, ...partial };
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = getConfigPath();
  fs.writeFileSync(cfgPath, JSON.stringify(merged, null, 2), 'utf8');
  cachedConfig = { ...merged };
  try {
    cachedMtimeMs = fs.statSync(cfgPath).mtimeMs;
  } catch {
    cachedMtimeMs = -1;
  }
  return merged;
}

function getManifestCachePath() {
  return path.join(getConfigDir(), 'manifest-cache.json');
}

function loadManifestCache(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(getManifestCachePath(), 'utf8'));
    if (raw && raw.dataDir === dataDir && raw.entries && typeof raw.entries === 'object') {
      return raw.entries;
    }
  } catch {}
  return {};
}

function saveManifestCache(dataDir, manifest) {
  try {
    const entries = {};
    for (const item of manifest || []) {
      if (!item || !item.conversationId) continue;
      entries[item.conversationId] = {
        brainFileCount: item.brainFileCount || 0,
        brainSize: item.brainSize || 0,
        brainDigest: item.brainDigest || '',
        totalSize: item.totalSize || 0,
        lastModifiedMs: item.lastModifiedMs || 0,
        annotationHash: item.annotationHash || '',
      };
    }
    const dir = getConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      getManifestCachePath(),
      JSON.stringify({ dataDir, updatedAt: Date.now(), entries }),
      'utf8'
    );
  } catch {}
}

module.exports = {
  loadConfig,
  saveConfig,
  getConfigPath,
  loadManifestCache,
  saveManifestCache,
};
