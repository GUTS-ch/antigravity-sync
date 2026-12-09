const fs = require('node:fs');
const path = require('node:path');

const STATE_FILENAME = '.agy_sync_state.json';

function getSyncStatePath(dataDir) {
  return path.join(dataDir, STATE_FILENAME);
}

/**
 * Load sync baseline state for a specific scope (e.g. `github:owner/repo:namespace`).
 * Stored inside `dataDir` itself so switching to a fresh/empty `dataDir` can NEVER
 * accidentally trigger mass deletion of cloud conversations!
 */
function loadSyncState(dataDir, scopeKey) {
  const filePath = getSyncStatePath(dataDir);
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.scopes) return {};
    const scope = parsed.scopes[scopeKey];
    return scope && typeof scope === 'object' ? { ...scope } : {};
  } catch {
    return {};
  }
}

/**
 * Atomically persist updated sync baseline state for a scope.
 */
function saveSyncState(dataDir, scopeKey, scopeMap) {
  if (!dataDir || !fs.existsSync(dataDir)) return;
  const filePath = getSyncStatePath(dataDir);
  let root = { version: 1, scopes: {} };
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.scopes) {
        root = parsed;
      }
    }
  } catch {}

  root.version = 1;
  root.updatedAt = Date.now();
  root.scopes[scopeKey] = scopeMap;

  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(root, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

module.exports = {
  getSyncStatePath,
  loadSyncState,
  saveSyncState,
};
