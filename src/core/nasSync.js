const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { deriveAccountKeys, encryptBuffer, decryptBuffer, sha256Buffer, sha256File } = require('./crypto');
const {
  scanSingleConversation,
  scanConversations,
  exportConversationBundleV2,
  inspectBundleCasRefs,
  computeBrainFileHashes,
  importConversationBundle,
  deleteLocalConversation,
} = require('./antigravityStore');
const { compressSelective, decompressSelective } = require('./bundleFormat');
const {
  loadConvSyncMeta,
  saveConvSyncMeta,
  deleteConvSyncMeta,
  computeDbRowState,
} = require('./rowDigestStore');
const { computeSyncPlan } = require('./diffEngine');
const { loadSyncState, saveSyncState } = require('./syncStateStore');

const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MB raw binary chunks (no Base64 bloat)
const MAX_SINGLE_CONVERSATION_BYTES = 500 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;
const DEFAULT_LAN_PROBE_TIMEOUT_MS = 1800;
const DEFAULT_CONCURRENCY = 4;
const MAX_DELTAS_PER_BASE = 15;
const MAX_CUMULATIVE_DELTA_BYTES = 15 * 1024 * 1024;
const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
const MAX_COMMIT_RETRIES = 3;

function normalizeNasBaseUrl(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) {
    s = `http://${s}`;
  }
  const u = new URL(s);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`NAS 地址协议不支持: ${u.protocol}，请使用 http:// 或 https://`);
  }
  // Strip trailing slashes and preserve optional base path
  const cleanPath = u.pathname.replace(/\/+$/, '');
  return `${u.origin}${cleanPath}`;
}

function isPrivateLanHost(urlStr) {
  let hostname;
  try {
    hostname = new URL(urlStr).hostname.toLowerCase();
  } catch {
    return false;
  }
  // Strip brackets around IPv6 literal
  hostname = hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname === '::1' || hostname.endsWith('.local')) {
    return true;
  }
  if (/^fe80:/i.test(hostname)) {
    return true;
  }
  const m = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function encodeObjectKeyPath(key) {
  return String(key || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function getWanFetchFallback() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch {}
  return globalThis.fetch.bind(globalThis);
}

function formatFriendlyNasError(status, detail) {
  const msg = detail ? String(detail).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  if (status === 401) {
    return 'NAS 访问令牌无效 (401)：请核对软件中的 Access Token 与服务端 ACCESS_TOKEN 是否一致';
  }
  if (status === 413) {
    return `NAS 拒绝了过大的上传分片 (413)${msg ? `: ${msg}` : ''}，请检查反代/Nginx client_max_body_size`;
  }
  if (status === 409) {
    return 'NAS 清单发生并发冲突 (409)';
  }
  return `NAS 请求失败 (${status})${msg ? `: ${msg}` : ''}`;
}

function formatSizeShort(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function computeHeadVersionSha256(baseId, baseBundleSha256, deltas) {
  if (!Array.isArray(deltas) || deltas.length === 0) {
    return baseBundleSha256 || '';
  }
  const latest = deltas[deltas.length - 1];
  return sha256Buffer(
    Buffer.from(`${baseId || ''}:${baseBundleSha256 || ''}:${latest.seq}:${latest.sha256 || ''}`, 'utf8')
  );
}

async function runWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  if (items.length === 0) return results;
  let nextIdx = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const workers = [];
  for (let w = 0; w < count; w++) {
    workers.push(
      (async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= items.length) break;
          results[i] = await workerFn(items[i], i);
        }
      })()
    );
  }
  await Promise.all(workers);
  return results;
}

/**
 * Private NAS Cloud Vault E2EE Sync Engine (v1.4.0).
 * - Reuses v1.3 binary bundles (`AGYB`), SQLite row-level delta (`AGYD`), CAS deduplication,
 *   Protobuf safe path rewriting, tombstones, and mass-delete circuit breaker.
 * - Dual-endpoint smart routing: prefers LAN URL directly (bypassing local proxy) and falls back
 *   seamlessly to WAN URL when away from home.
 * - Zero Base64 bloat on object uploads/downloads + true atomic optimistic-locked manifest commits.
 */
class NasCloudSync {
  constructor(options = {}) {
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : null;
    this.chunkBytes = Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES;
    this.maxSingleConversationBytes = Number(options.maxSingleConversationBytes) || MAX_SINGLE_CONVERSATION_BYTES;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    this.lanProbeTimeoutMs = Number(options.lanProbeTimeoutMs) || DEFAULT_LAN_PROBE_TIMEOUT_MS;
    this.uploadConcurrency = Math.max(1, Number(options.uploadConcurrency) || DEFAULT_CONCURRENCY);
    this.downloadConcurrency = Math.max(1, Number(options.downloadConcurrency) || DEFAULT_CONCURRENCY);
    this.retryBaseDelayMs = Number(options.retryBaseDelayMs) || 800;
    this.maxDeltasPerBase = Number(options.maxDeltasPerBase) || MAX_DELTAS_PER_BASE;
    this.maxCumulativeDeltaBytes = Number(options.maxCumulativeDeltaBytes) || MAX_CUMULATIVE_DELTA_BYTES;
    this.casMinBytes = options.casMinBytes !== undefined ? Number(options.casMinBytes) : undefined;
  }

  _getFetchImpl(baseUrl) {
    if (this.fetchImpl) return this.fetchImpl;
    // Always bypass system/FlClash proxy for private LAN hosts
    if (isPrivateLanHost(baseUrl)) {
      return globalThis.fetch.bind(globalThis);
    }
    return getWanFetchFallback();
  }

  _buildHeaders(token, extra = {}) {
    const cleanToken = String(token || '').trim();
    const headers = {
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
      'User-Agent': 'Antigravity-Sync/1.4.0',
      ...extra,
    };
    if (cleanToken) {
      headers.Authorization = `Bearer ${cleanToken}`;
    }
    return headers;
  }

  async _fetchWithTimeout(baseUrl, url, init = {}, timeoutMs = this.requestTimeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const fn = this._getFetchImpl(baseUrl);
    try {
      return await fn(url, {
        cache: 'no-store',
        credentials: 'omit',
        ...init,
        signal: controller.signal,
      });
    } catch (err) {
      if (err && (err.name === 'AbortError' || /aborted|timeout/i.test(err.message || ''))) {
        const timeoutErr = new Error(`请求超时 (${(timeoutMs / 1000).toFixed(1)}s)`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _withRetry(fn, retries = 2) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const retryable =
          err.isTimeout ||
          !err.status ||
          err.status >= 500 ||
          err.status === 429 ||
          err.status === 408;
        if (!retryable || attempt === retries) throw err;
        const delayMs = Math.min(8000, this.retryBaseDelayMs * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    throw lastErr;
  }

  async _requestJson(baseUrl, token, method, apiPath, bodyObj = null, timeoutMs = this.requestTimeoutMs) {
    const url = `${baseUrl}${apiPath}`;
    const headers = this._buildHeaders(
      token,
      bodyObj !== null ? { 'Content-Type': 'application/json' } : {}
    );
    const res = await this._fetchWithTimeout(
      baseUrl,
      url,
      {
        method,
        headers,
        body: bodyObj !== null ? JSON.stringify(bodyObj) : undefined,
      },
      timeoutMs
    );
    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { error: text.slice(0, 200) };
      }
    }
    if (!res.ok) {
      const detail = (json && (json.error || json.detail || json.message)) || `HTTP ${res.status}`;
      const err = new Error(formatFriendlyNasError(res.status, detail));
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  async _probeSingleEndpoint(baseUrl, token, mode, timeoutMs) {
    const start = Date.now();
    try {
      const info = await this._requestJson(baseUrl, token, 'GET', '/api/v1/ping', null, timeoutMs);
      return {
        configured: true,
        ok: true,
        mode,
        url: baseUrl,
        latencyMs: Date.now() - start,
        vaultId: String((info && info.vaultId) || ''),
        version: String((info && info.version) || ''),
        diskFreeBytes: info && info.diskFreeBytes !== undefined ? info.diskFreeBytes : null,
        diskTotalBytes: info && info.diskTotalBytes !== undefined ? info.diskTotalBytes : null,
        error: null,
      };
    } catch (err) {
      return {
        configured: true,
        ok: false,
        mode,
        url: baseUrl,
        latencyMs: Date.now() - start,
        vaultId: '',
        version: '',
        diskFreeBytes: null,
        diskTotalBytes: null,
        error: err.message,
        status: err.status || 0,
      };
    }
  }

  async _putObject(baseUrl, token, ns, key, buf) {
    const sha256 = sha256Buffer(buf);
    const url = `${baseUrl}/api/v1/vault/${encodeURIComponent(ns)}/objects/${encodeObjectKeyPath(key)}`;
    const res = await this._fetchWithTimeout(baseUrl, url, {
      method: 'PUT',
      headers: this._buildHeaders(token, {
        'Content-Type': 'application/octet-stream',
        'X-Content-Sha256': sha256,
      }),
      body: buf,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      let detail = txt.slice(0, 200);
      try {
        const j = JSON.parse(txt);
        detail = j.error || j.detail || detail;
      } catch {}
      const err = new Error(formatFriendlyNasError(res.status, detail));
      err.status = res.status;
      throw err;
    }
    return { key, size: buf.length, sha256 };
  }

  async _getObject(baseUrl, token, ns, key) {
    const url = `${baseUrl}/api/v1/vault/${encodeURIComponent(ns)}/objects/${encodeObjectKeyPath(key)}`;
    const res = await this._fetchWithTimeout(baseUrl, url, {
      method: 'GET',
      headers: this._buildHeaders(token),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(formatFriendlyNasError(res.status, txt.slice(0, 200)));
      err.status = res.status;
      throw err;
    }
    const arrBuf = await res.arrayBuffer();
    return Buffer.from(arrBuf);
  }

  async _listKeys(baseUrl, token, ns) {
    const res = await this._withRetry(() =>
      this._requestJson(baseUrl, token, 'GET', `/api/v1/vault/${encodeURIComponent(ns)}/list`)
    );
    return new Set(Array.isArray(res && res.keys) ? res.keys : []);
  }

  _getNamespace(accountId, syncKey) {
    const keys = deriveAccountKeys(accountId, syncKey);
    const ns = keys.accountToken.slice(0, 16);
    return {
      keys,
      ns,
      vaultDir: `vault/${ns}`,
    };
  }

  _getScopeKey(vaultId, vaultDir) {
    return `nas:${vaultId}:${vaultDir}`;
  }

  // ==================== Public Endpoint Discovery & Test ====================

  async resolveEndpoint(config) {
    const lanUrl = normalizeNasBaseUrl(config.nasLanUrl);
    const wanUrl = normalizeNasBaseUrl(config.nasWanUrl);
    const token = String(config.nasToken || '').trim();

    if (!lanUrl && !wanUrl) {
      throw new Error('请先填写 NAS 局域网地址或外网地址');
    }

    if (lanUrl && wanUrl) {
      const lanProbe = await this._probeSingleEndpoint(lanUrl, token, 'lan', this.lanProbeTimeoutMs);
      if (lanProbe.ok) {
        return {
          baseUrl: lanUrl,
          mode: 'lan',
          fallbackFromLan: false,
          vaultId: lanProbe.vaultId,
          version: lanProbe.version,
          diskFreeBytes: lanProbe.diskFreeBytes,
          diskTotalBytes: lanProbe.diskTotalBytes,
          latencyMs: lanProbe.latencyMs,
        };
      }
      // Do NOT mask an authentication error by silently falling back to WAN
      if (lanProbe.status === 401) {
        throw new Error(lanProbe.error);
      }
      const wanProbe = await this._probeSingleEndpoint(wanUrl, token, 'wan', Math.min(this.requestTimeoutMs, 10000));
      if (wanProbe.ok) {
        return {
          baseUrl: wanUrl,
          mode: 'wan',
          fallbackFromLan: true,
          lanError: lanProbe.error,
          vaultId: wanProbe.vaultId,
          version: wanProbe.version,
          diskFreeBytes: wanProbe.diskFreeBytes,
          diskTotalBytes: wanProbe.diskTotalBytes,
          latencyMs: wanProbe.latencyMs,
        };
      }
      if (wanProbe.status === 401) {
        throw new Error(wanProbe.error);
      }
      throw new Error(`无法连接 NAS（局域网: ${lanProbe.error}；外网: ${wanProbe.error}）`);
    }

    const singleUrl = lanUrl || wanUrl;
    const singleMode = lanUrl ? 'lan' : 'wan';
    const timeout = singleMode === 'lan' ? Math.max(this.lanProbeTimeoutMs, 3500) : Math.min(this.requestTimeoutMs, 10000);
    const probe = await this._probeSingleEndpoint(singleUrl, token, singleMode, timeout);
    if (!probe.ok) {
      throw new Error(`无法连接 NAS (${singleUrl}): ${probe.error}`);
    }
    return {
      baseUrl: singleUrl,
      mode: singleMode,
      fallbackFromLan: false,
      vaultId: probe.vaultId,
      version: probe.version,
      diskFreeBytes: probe.diskFreeBytes,
      diskTotalBytes: probe.diskTotalBytes,
      latencyMs: probe.latencyMs,
    };
  }

  async testConnection(config) {
    const lanUrl = normalizeNasBaseUrl(config.nasLanUrl);
    const wanUrl = normalizeNasBaseUrl(config.nasWanUrl);
    const token = String(config.nasToken || '').trim();

    const empty = {
      configured: false,
      ok: false,
      url: '',
      latencyMs: 0,
      vaultId: '',
      version: '',
      diskFreeBytes: null,
      diskTotalBytes: null,
      error: null,
    };

    const [lan, wan] = await Promise.all([
      lanUrl
        ? this._probeSingleEndpoint(lanUrl, token, 'lan', Math.max(this.lanProbeTimeoutMs, 2500))
        : Promise.resolve({ ...empty }),
      wanUrl
        ? this._probeSingleEndpoint(wanUrl, token, 'wan', Math.min(this.requestTimeoutMs, 10000))
        : Promise.resolve({ ...empty }),
    ]);

    const preferred = lan.ok ? lan : wan.ok ? wan : null;
    return {
      lan,
      wan,
      activeMode: preferred ? preferred.mode : '',
      vaultId: preferred ? preferred.vaultId : '',
      version: preferred ? preferred.version : '',
      diskFreeBytes: preferred ? preferred.diskFreeBytes : null,
      diskTotalBytes: preferred ? preferred.diskTotalBytes : null,
    };
  }

  // ==================== Manifest & Diff ====================

  async fetchCloudManifest(config, endpointOverride = null) {
    const endpoint = endpointOverride || (await this.resolveEndpoint(config));
    const token = String(config.nasToken || '').trim();
    const { keys, ns, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const url = `${endpoint.baseUrl}/api/v1/vault/${encodeURIComponent(ns)}/manifest`;

    const res = await this._withRetry(() =>
      this._fetchWithTimeout(endpoint.baseUrl, url, {
        method: 'GET',
        headers: this._buildHeaders(token),
      })
    );

    if (res.status === 404) {
      return {
        endpoint,
        version: 0,
        vaultId: endpoint.vaultId,
        ns,
        vaultDir,
        data: {
          version: 2,
          updatedAt: 0,
          updatedByDevice: '',
          conversations: {},
          tombstones: {},
          blobs: {},
        },
        manifestArray: [],
      };
    }

    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(formatFriendlyNasError(res.status, txt.slice(0, 200)));
      err.status = res.status;
      throw err;
    }

    const version = Number(res.headers.get('x-manifest-version') || 0);
    const headerVaultId = String(res.headers.get('x-vault-id') || endpoint.vaultId || '');
    const encBuf = Buffer.from(await res.arrayBuffer());

    let plainBuf;
    try {
      plainBuf = decryptBuffer(encBuf, keys.aesKey);
    } catch {
      throw new Error('NAS 云端清单解密失败：请确认本机「同步账号」和「同步密钥」与其他终端完全一致');
    }

    const data = JSON.parse(plainBuf.toString('utf8'));
    const conversationsMap = (data && data.conversations) || {};
    const tombstonesMap = (data && data.tombstones) || {};
    const blobsMap = (data && data.blobs) || {};
    const manifestArray = Object.values(conversationsMap).sort(
      (a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
    );

    return {
      endpoint: { ...endpoint, vaultId: headerVaultId || endpoint.vaultId },
      version,
      vaultId: headerVaultId || endpoint.vaultId,
      ns,
      vaultDir,
      data: {
        version: data.version || 2,
        updatedAt: data.updatedAt || 0,
        updatedByDevice: data.updatedByDevice || '',
        conversations: conversationsMap,
        tombstones: tombstonesMap,
        blobs: blobsMap,
      },
      manifestArray,
    };
  }

  async previewCloudDiff(config) {
    const endpoint = await this.resolveEndpoint(config);
    const { vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const scopeKey = this._getScopeKey(endpoint.vaultId, vaultDir);

    const localManifest = scanConversations(config.dataDir, {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    });
    const remote = await this.fetchCloudManifest(config, endpoint);
    const syncState = loadSyncState(config.dataDir, scopeKey);

    const plan = computeSyncPlan(
      localManifest,
      remote.manifestArray,
      config.conflictPolicy || 'newest',
      {
        syncState,
        remoteTombstones: remote.data.tombstones || {},
        syncDeletes: config.syncDeletes !== false,
      }
    );

    return {
      ...plan,
      cloudMeta: {
        updatedAt: remote.data.updatedAt,
        updatedByDevice: remote.data.updatedByDevice,
        cloudCount: remote.manifestArray.length,
        tombstoneCount: Object.keys(remote.data.tombstones || {}).length,
        casBlobCount: Object.keys(remote.data.blobs || {}).length,
        endpointMode: endpoint.mode,
        activeUrl: endpoint.baseUrl,
        vaultId: endpoint.vaultId,
      },
    };
  }

  // ==================== Full Bidirectional Incremental Sync ====================

  async syncWithCloud(config, callbacks = {}) {
    const onProgress = typeof callbacks.onProgress === 'function' ? callbacks.onProgress : () => {};
    const onLog = typeof callbacks.onLog === 'function' ? callbacks.onLog : () => {};

    onProgress({
      peerId: 'nas-cloud',
      peerName: 'NAS 私有云盘',
      phase: 'diff',
      percent: 3,
      message: '正在探活 NAS 私有云盘线路...',
    });

    const endpoint = await this.resolveEndpoint(config);
    const baseUrl = endpoint.baseUrl;
    const token = String(config.nasToken || '').trim();
    const modeLabel = endpoint.mode === 'lan' ? '局域网直连' : '外网线路';

    if (endpoint.fallbackFromLan) {
      onLog('info', `[NAS] 局域网不可达 (${endpoint.lanError})，已自动切换至外网地址: ${baseUrl}`);
    } else {
      onLog('info', `[NAS] 已连通${modeLabel}: ${baseUrl} (${endpoint.latencyMs}ms)`);
    }

    const { keys, ns, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const scopeKey = this._getScopeKey(endpoint.vaultId, vaultDir);
    const scanOpts = {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    };

    const stats = {
      peerId: 'nas-cloud',
      peerName: `NAS 私有云盘 (${modeLabel})`,
      pushed: 0,
      pushedDeltas: 0,
      pulled: 0,
      pulledDeltas: 0,
      casUploaded: 0,
      casReused: 0,
      deletedRemote: 0,
      deletedLocal: 0,
      skipped: 0,
      errors: [],
    };

    onProgress({
      peerId: stats.peerId,
      peerName: stats.peerName,
      phase: 'diff',
      percent: 6,
      message: `正在比对 NAS 云盘清单 (${modeLabel})...`,
    });

    const localManifest = scanConversations(config.dataDir, scanOpts);
    const localMap = new Map(localManifest.map((c) => [c.conversationId, c]));
    const remote = await this.fetchCloudManifest(config, endpoint);
    const syncState = loadSyncState(config.dataDir, scopeKey);
    let stateDirty = false;
    let currentManifestVersion = remote.version;

    const plan = computeSyncPlan(
      localManifest,
      remote.manifestArray,
      config.conflictPolicy || 'newest',
      {
        syncState,
        remoteTombstones: remote.data.tombstones || {},
        syncDeletes: config.syncDeletes !== false,
      }
    );

    if (plan.massDeleteBlocked) {
      onLog(
        'warn',
        '[NAS] ⚠️ 触发防误删保护：检测到本机缺失过半已同步对话，已自动阻止批量删除云端并转为安全拉取。'
      );
    }

    // Lock in baseline for already-in-sync conversations
    for (const pair of plan.inSync) {
      const id = pair.conversationId;
      const localItem = pair.local;
      const remoteItem = pair.remote;
      if (!localItem || !remoteItem) continue;
      const prev = syncState[id];
      if (
        !prev ||
        prev.syncedBundleSha256 !== remoteItem.bundleSha256 ||
        prev.syncedLocalHash !== localItem.contentHash
      ) {
        syncState[id] = {
          syncedBundleSha256: remoteItem.bundleSha256 || '',
          syncedLocalHash: localItem.contentHash || '',
          syncedRemoteTs: remoteItem.lastModifiedMs || 0,
          syncedAt: Date.now(),
        };
        stateDirty = true;
      }
    }

    const totalTasks =
      plan.toPull.length +
      plan.toPush.length +
      plan.toDeleteRemote.length +
      plan.toDeleteLocal.length;
    stats.skipped = plan.inSync.length;

    if (totalTasks === 0) {
      if (stateDirty) saveSyncState(config.dataDir, scopeKey, syncState);
      const msg = `与 NAS 私有云盘 (${modeLabel}) 全部 ${stats.skipped} 个对话均已一致，无需传输`;
      onLog('info', msg);
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'done',
        percent: 100,
        message: msg,
      });
      return {
        stats,
        cloudCount: remote.manifestArray.length,
        endpointMode: endpoint.mode,
        vaultId: endpoint.vaultId,
        activeUrl: baseUrl,
      };
    }

    let completed = 0;
    const progressPct = (extra = 0) => Math.min(92, Math.round(10 + ((completed + extra) / totalTasks) * 82));

    // ==================== 1. Delete local conversations removed on another device ====================
    for (const item of plan.toDeleteLocal) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'delete_local',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在同步删除本机对话: ${item.title}`,
      });
      try {
        const delRes = deleteLocalConversation(config.dataDir, item.conversationId, { createBackup: true });
        delete syncState[item.conversationId];
        deleteConvSyncMeta(config.dataDir, item.conversationId, scopeKey);
        stateDirty = true;
        stats.deletedLocal += 1;
        onLog('info', `[NAS] 🗑️ 已同步删除本机对话: ${item.title}（原文件已备份至 .sync_backups）`);
        if (delRes.summaryWarning) {
          onLog('warn', `[NAS] 摘要库清理提示 (${item.title}): ${delRes.summaryWarning}`);
        }
      } catch (err) {
        stats.errors.push(`同步删除本机 ${item.title} 失败: ${err.message}`);
        onLog('error', `[NAS] 同步删除本机 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 2. Pull missing or newer conversations ====================
    const remoteBlobsMap = remote.data.blobs || {};

    const downloadEncryptedDescriptor = async (desc, label, onChunkDone = null) => {
      if (Array.isArray(desc.chunks) && desc.chunks.length > 0) {
        let doneCount = 0;
        const partBuffers = await runWithConcurrency(desc.chunks, this.downloadConcurrency, async (partKey, i) => {
          const partBuf = await this._withRetry(() => this._getObject(baseUrl, token, ns, partKey));
          if (!partBuf) {
            throw new Error(`NAS 缺少分片 ${i + 1}/${desc.chunks.length} (${label})`);
          }
          doneCount += 1;
          if (onChunkDone) onChunkDone(doneCount, desc.chunks.length);
          return partBuf;
        });
        const merged = Buffer.concat(partBuffers);
        if (desc.sha256 && sha256Buffer(merged) !== desc.sha256) {
          throw new Error(`NAS 加密数据包校验失败 (${label}: SHA-256 不匹配)`);
        }
        return merged;
      }

      const encBuf = await this._withRetry(() => this._getObject(baseUrl, token, ns, desc.path));
      if (!encBuf) {
        throw new Error(`NAS 找不到加密数据包 (${label})`);
      }
      if (desc.sha256 && sha256Buffer(encBuf) !== desc.sha256) {
        throw new Error(`NAS 加密数据包校验失败 (${label}: SHA-256 不匹配)`);
      }
      return encBuf;
    };

    const resolveMissingCasBlobsForBundle = async (rawBundleBuf, convId, title) => {
      const refs = inspectBundleCasRefs(rawBundleBuf);
      if (refs.length === 0) return new Map();

      const convBrainDir = path.join(config.dataDir, 'brain', convId);
      const missingHashes = new Set();
      let localHits = 0;

      for (const ref of refs) {
        const safeRel = path.normalize(ref.relPath).replace(/^(\.\.(\/|\\|$))+/, '');
        const localFile = path.join(convBrainDir, safeRel);
        if (localFile.startsWith(convBrainDir) && fs.existsSync(localFile)) {
          try {
            const st = fs.statSync(localFile);
            if ((!ref.size || st.size === ref.size) && sha256File(localFile) === ref.sha256) {
              localHits += 1;
              continue;
            }
          } catch {}
        }
        missingHashes.add(ref.sha256);
      }

      if (localHits > 0) stats.casReused += localHits;
      const missingList = [...missingHashes];
      if (missingList.length === 0) return new Map();

      const casBuffers = new Map();
      let fetchedCount = 0;
      await runWithConcurrency(missingList, this.downloadConcurrency, async (sha256) => {
        const meta = remoteBlobsMap[sha256];
        if (!meta) {
          throw new Error(`NAS 清单缺少 CAS 附件元数据 (${sha256.slice(0, 12)})`);
        }
        const desc = {
          path: meta.path || `blobs/${sha256}.agyenc`,
          chunks: meta.chunks || null,
          sha256: meta.encSha256 || null,
        };
        const encBlob = await downloadEncryptedDescriptor(desc, `附件 ${sha256.slice(0, 8)}`);
        const decBlob = decryptBuffer(encBlob, keys.aesKey);
        const plainBlob = decompressSelective(decBlob, meta.compression || 'none');
        if (sha256Buffer(plainBlob) !== sha256) {
          throw new Error(`CAS 附件解密校验失败 (${sha256.slice(0, 12)})`);
        }
        casBuffers.set(sha256, plainBlob);
        fetchedCount += 1;
        onProgress({
          peerId: stats.peerId,
          peerName: stats.peerName,
          phase: 'pull',
          percent: progressPct(0.5 + (fetchedCount / missingList.length) * 0.45),
          message: `(${completed + 1}/${totalTasks}) 并发拉取新附件 ${fetchedCount}/${missingList.length}: ${title}`,
        });
      });

      return casBuffers;
    };

    for (const item of plan.toPull) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'pull',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在从 NAS 拉取: ${item.title}`,
      });
      try {
        const id = item.conversationId;
        const deltas = Array.isArray(item.deltas) ? item.deltas : [];
        const localItem = localMap.get(id);
        const baseline = syncState[id];
        const localMeta = loadConvSyncMeta(config.dataDir, scopeKey, id);
        const localDbPath = path.join(config.dataDir, 'conversations', `${id}.db`);

        let canFastForwardDelta = false;
        let pendingDeltas = [];
        if (
          item.baseId &&
          deltas.length > 0 &&
          localMeta &&
          localMeta.baseId === item.baseId &&
          typeof localMeta.deltaSeq === 'number' &&
          localItem &&
          baseline &&
          baseline.syncedLocalHash &&
          localItem.contentHash === baseline.syncedLocalHash &&
          fs.existsSync(localDbPath)
        ) {
          const nextExpectedSeq = localMeta.deltaSeq + 1;
          pendingDeltas = deltas.filter((d) => d.seq >= nextExpectedSeq).sort((a, b) => a.seq - b.seq);
          const isContiguous =
            pendingDeltas.length > 0 &&
            pendingDeltas.every((d, idx) => d.seq === nextExpectedSeq + idx);
          if (isContiguous) {
            canFastForwardDelta = true;
          }
        }

        let usedDeltaPull = false;
        let totalPulledBytes = 0;
        let totalRepaired = 0;
        let lastSummaryWarning = null;

        if (canFastForwardDelta) {
          try {
            const encDeltas = await runWithConcurrency(pendingDeltas, this.downloadConcurrency, async (d) => {
              const enc = await downloadEncryptedDescriptor(
                {
                  path: d.path,
                  chunks: d.chunks || null,
                  sha256: d.sha256 || null,
                },
                `${item.title} 增量#${d.seq}`
              );
              totalPulledBytes += enc.length;
              return { d, enc };
            });

            for (let di = 0; di < encDeltas.length; di++) {
              const { enc } = encDeltas[di];
              const rawDelta = decryptBuffer(enc, keys.aesKey);
              const casBuffers = await resolveMissingCasBlobsForBundle(rawDelta, id, item.title);
              const impRes = importConversationBundle(config.dataDir, rawDelta, {
                createBackup: di === 0,
                targetMtimeMs: item.lastModifiedMs || null,
                casBuffers,
              });
              totalRepaired += impRes.repairedDbFields || 0;
              if (impRes.summaryWarning) lastSummaryWarning = impRes.summaryWarning;
            }
            usedDeltaPull = true;
            stats.pulledDeltas += 1;
          } catch (deltaErr) {
            if (deltaErr && deltaErr.isDeltaMismatch) {
              onLog(
                'warn',
                `[NAS] 增量快进条件不匹配 (${item.title}: ${deltaErr.message})，自动回退为完整基线拉取`
              );
              usedDeltaPull = false;
              totalPulledBytes = 0;
            } else {
              throw deltaErr;
            }
          }
        }

        if (!usedDeltaPull) {
          const baseDesc = {
            path: item.bundlePath || `bundles/${id}.agyenc`,
            chunks: item.bundleChunks || null,
            sha256: item.baseBundleSha256 || (deltas.length === 0 ? item.bundleSha256 : null),
          };

          const baseEnc = await downloadEncryptedDescriptor(baseDesc, item.title, (done, tot) => {
            onProgress({
              peerId: stats.peerId,
              peerName: stats.peerName,
              phase: 'pull',
              percent: progressPct((done / tot) * 0.5),
              message: `(${completed + 1}/${totalTasks}) 并发拉取分片 ${done}/${tot}: ${item.title}`,
            });
          });
          totalPulledBytes += baseEnc.length;

          const baseRaw = decryptBuffer(baseEnc, keys.aesKey);
          const baseCasBuffers = await resolveMissingCasBlobsForBundle(baseRaw, id, item.title);
          const baseImpRes = importConversationBundle(config.dataDir, baseRaw, {
            createBackup: true,
            targetMtimeMs: item.lastModifiedMs || null,
            casBuffers: baseCasBuffers,
          });
          totalRepaired += baseImpRes.repairedDbFields || 0;
          if (baseImpRes.summaryWarning) lastSummaryWarning = baseImpRes.summaryWarning;

          if (deltas.length > 0) {
            const orderedDeltas = [...deltas].sort((a, b) => a.seq - b.seq);
            const encDeltas = await runWithConcurrency(orderedDeltas, this.downloadConcurrency, async (d) => {
              const enc = await downloadEncryptedDescriptor(
                {
                  path: d.path,
                  chunks: d.chunks || null,
                  sha256: d.sha256 || null,
                },
                `${item.title} 增量#${d.seq}`
              );
              totalPulledBytes += enc.length;
              return { d, enc };
            });

            for (const { enc } of encDeltas) {
              const rawDelta = decryptBuffer(enc, keys.aesKey);
              const casBuffers = await resolveMissingCasBlobsForBundle(rawDelta, id, item.title);
              const dImpRes = importConversationBundle(config.dataDir, rawDelta, {
                createBackup: false,
                targetMtimeMs: item.lastModifiedMs || null,
                casBuffers,
              });
              totalRepaired += dImpRes.repairedDbFields || 0;
              if (dImpRes.summaryWarning) lastSummaryWarning = dImpRes.summaryWarning;
            }
          }
        }

        const freshLocal = scanSingleConversation(config.dataDir, id, scanOpts);
        const latestSeq = deltas.length > 0 ? deltas[deltas.length - 1].seq : 0;
        syncState[id] = {
          syncedBundleSha256: item.bundleSha256 || '',
          syncedLocalHash: freshLocal ? freshLocal.contentHash : '',
          syncedRemoteTs: item.lastModifiedMs || 0,
          syncedAt: Date.now(),
        };
        saveSyncState(config.dataDir, scopeKey, syncState);
        stateDirty = false;

        if (item.baseId) {
          const postDbRowState = fs.existsSync(localDbPath) ? computeDbRowState(localDbPath) : null;
          const postBrainHashes = computeBrainFileHashes(config.dataDir, id, scanOpts);
          saveConvSyncMeta(config.dataDir, scopeKey, id, {
            baseId: item.baseId,
            deltaSeq: latestSeq,
            dbRowState: postDbRowState,
            brainFileHashes: postBrainHashes,
          });
        } else {
          deleteConvSyncMeta(config.dataDir, id, scopeKey);
        }

        stats.pulled += 1;
        const modeTag = usedDeltaPull ? `⚡ 增量拉取 ${pendingDeltas.length} 步` : '拉取并合并';
        const healNote = totalRepaired > 0 ? `（已自动无损修复 ${totalRepaired} 处旧版 Protobuf 损坏）` : '';
        onLog('success', `[NAS] ← ${modeTag}成功: ${item.title} (${formatSizeShort(totalPulledBytes)})${healNote}`);
        if (lastSummaryWarning) {
          onLog(
            'warn',
            `[NAS] ⚠️ 摘要库写入受锁 (${item.title}): ${lastSummaryWarning}，建议重启 Antigravity 后再次同步以刷新列表`
          );
        }
      } catch (err) {
        stats.errors.push(`拉取 ${item.title} 失败: ${err.message}`);
        onLog('error', `[NAS] 拉取 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 3. Prepare remote mutations ====================
    const needRemoteMutations = plan.toPush.length > 0 || plan.toDeleteRemote.length > 0;
    let existingKeysSet = new Set();
    if (needRemoteMutations) {
      existingKeysSet = await this._listKeys(baseUrl, token, ns);
    }

    let updatedCloudMap = { ...remote.data.conversations };
    let updatedTombstones = { ...(remote.data.tombstones || {}) };
    let updatedBlobs = { ...(remote.data.blobs || {}) };
    const pushedInThisRun = new Set();
    const deletedInThisRun = new Set();
    const addedBlobsInThisRun = new Map();
    const pendingAddedKeys = new Set();
    const pendingDeletions = new Set();
    const pendingLocalCommits = [];

    let manifestDirty = false;
    let pendingUploadedBytes = 0;

    const uploadEncryptedPayload = async (
      basePrefixKey,
      encBuf,
      onChunkDone = null,
      stageAdded = pendingAddedKeys,
      stageDeletions = pendingDeletions
    ) => {
      if (encBuf.length <= this.chunkBytes) {
        const singleKey = `${basePrefixKey}.agyenc`;
        await this._withRetry(() => this._putObject(baseUrl, token, ns, singleKey, encBuf));
        stageAdded.add(singleKey);
        stageDeletions.delete(singleKey);
        return {
          path: singleKey,
          chunks: null,
          keepPaths: [singleKey],
        };
      }

      const totalChunks = Math.ceil(encBuf.length / this.chunkBytes);
      const chunkDefs = [];
      for (let i = 0; i < totalChunks; i++) {
        const start = i * this.chunkBytes;
        const end = Math.min(start + this.chunkBytes, encBuf.length);
        const partIdx = String(i).padStart(3, '0');
        chunkDefs.push({
          idx: i,
          key: `${basePrefixKey}.part${partIdx}.agyenc`,
          buf: encBuf.subarray(start, end),
        });
      }

      let doneCount = 0;
      await runWithConcurrency(chunkDefs, this.uploadConcurrency, async (chunk) => {
        await this._withRetry(() => this._putObject(baseUrl, token, ns, chunk.key, chunk.buf));
        stageAdded.add(chunk.key);
        stageDeletions.delete(chunk.key);
        doneCount += 1;
        if (onChunkDone) onChunkDone(doneCount, totalChunks);
      });

      const chunkKeys = chunkDefs.map((c) => c.key);
      return {
        path: null,
        chunks: chunkKeys,
        keepPaths: chunkKeys,
      };
    };

    const queueObsoleteConvFilesDeletion = (convId, keepPathsSet, stageAdded = pendingAddedKeys, stageDeletions = pendingDeletions) => {
      const prefix = `bundles/${convId}.`;
      for (const k of existingKeysSet) {
        if (!k.startsWith(prefix)) continue;
        if (keepPathsSet && keepPathsSet.has(k)) continue;
        stageAdded.delete(k);
        stageDeletions.add(k);
      }
    };

    const collectReferencedKeysAndCas = (convMap, blobsMap) => {
      const referencedCas = new Set();
      const referencedObjectKeys = new Set();
      for (const entry of Object.values(convMap)) {
        if (!entry) continue;
        if (entry.bundlePath) referencedObjectKeys.add(entry.bundlePath);
        if (Array.isArray(entry.bundleChunks)) {
          for (const p of entry.bundleChunks) referencedObjectKeys.add(p);
        }
        if (Array.isArray(entry.deltas)) {
          for (const d of entry.deltas) {
            if (d && d.path) referencedObjectKeys.add(d.path);
            if (d && Array.isArray(d.chunks)) {
              for (const p of d.chunks) referencedObjectKeys.add(p);
            }
          }
        }
        if (Array.isArray(entry.casBlobRefs)) {
          for (const h of entry.casBlobRefs) referencedCas.add(h);
        }
      }
      for (const [h, bmeta] of Object.entries(blobsMap || {})) {
        if (!referencedCas.has(h) || !bmeta) continue;
        if (bmeta.path) referencedObjectKeys.add(bmeta.path);
        if (Array.isArray(bmeta.chunks)) {
          for (const p of bmeta.chunks) referencedObjectKeys.add(p);
        }
      }
      return { referencedCas, referencedObjectKeys };
    };

    const flushPendingLocalState = () => {
      for (const rec of pendingLocalCommits) {
        if (rec.deleted) {
          delete syncState[rec.id];
          deleteConvSyncMeta(config.dataDir, rec.id, scopeKey);
        } else {
          if (rec.syncStateEntry) syncState[rec.id] = rec.syncStateEntry;
          if (rec.convSyncMeta) saveConvSyncMeta(config.dataDir, scopeKey, rec.id, rec.convSyncMeta);
        }
      }
      pendingLocalCommits.length = 0;
      saveSyncState(config.dataDir, scopeKey, syncState);
      stateDirty = false;
    };

    const commitCheckpoint = async (isFinal = false) => {
      if (!manifestDirty && pendingAddedKeys.size === 0 && pendingDeletions.size === 0) return;
      if (isFinal) {
        onProgress({
          peerId: stats.peerId,
          peerName: stats.peerName,
          phase: 'manifest',
          percent: 95,
          message: '正在原子提交 NAS 云盘清单...',
        });
      }

      const buildMergedManifestState = (baseMap, baseTombstones, baseBlobs) => {
        const merged = { ...baseMap };
        const mergedTombs = { ...(baseTombstones || {}) };
        const mergedBlobs = { ...(baseBlobs || {}) };
        const now = Date.now();

        for (const [h, bmeta] of addedBlobsInThisRun.entries()) {
          mergedBlobs[h] = bmeta;
        }
        for (const id of pushedInThisRun) {
          const entry = updatedCloudMap[id];
          if (entry) {
            merged[id] = entry;
            delete mergedTombs[id];
          }
        }
        for (const id of deletedInThisRun) {
          delete merged[id];
          if (updatedTombstones[id]) {
            mergedTombs[id] = updatedTombstones[id];
          }
        }
        for (const [tid, tinfo] of Object.entries(mergedTombs)) {
          if (tinfo && tinfo.deletedAt && now - tinfo.deletedAt > TOMBSTONE_RETENTION_MS) {
            delete mergedTombs[tid];
          }
        }

        const { referencedCas, referencedObjectKeys } = collectReferencedKeysAndCas(merged, mergedBlobs);
        const orphanBlobPaths = [];
        for (const [h, bmeta] of Object.entries(mergedBlobs)) {
          if (!referencedCas.has(h)) {
            delete mergedBlobs[h];
            if (bmeta && bmeta.path) orphanBlobPaths.push(bmeta.path);
            if (bmeta && Array.isArray(bmeta.chunks)) orphanBlobPaths.push(...bmeta.chunks);
          }
        }

        const deleteKeys = [];
        const deleteSeen = new Set();
        for (const k of [...pendingDeletions, ...orphanBlobPaths]) {
          if (pendingAddedKeys.has(k) || referencedObjectKeys.has(k) || deleteSeen.has(k)) continue;
          deleteSeen.add(k);
          deleteKeys.push(k);
        }

        const manifestObj = {
          version: 2,
          updatedAt: now,
          updatedByDevice: config.deviceName || 'device',
          conversations: merged,
          tombstones: mergedTombs,
          blobs: mergedBlobs,
        };
        return { manifestObj, deleteKeys, merged, mergedTombs, mergedBlobs };
      };

      let baseMap = remote.data.conversations;
      let baseTombs = remote.data.tombstones;
      let baseBlobs = remote.data.blobs;
      let expectedVersion = currentManifestVersion;

      let committed = false;
      for (let attempt = 0; attempt <= MAX_COMMIT_RETRIES; attempt++) {
        const { manifestObj, deleteKeys, merged, mergedTombs, mergedBlobs } = buildMergedManifestState(
          baseMap,
          baseTombs,
          baseBlobs
        );
        const encManifest = encryptBuffer(Buffer.from(JSON.stringify(manifestObj), 'utf8'), keys.aesKey);
        try {
          const res = await this._withRetry(() =>
            this._requestJson(baseUrl, token, 'POST', `/api/v1/vault/${encodeURIComponent(ns)}/manifest`, {
              expectedVersion,
              manifestBase64: encManifest.toString('base64'),
              deleteKeys,
            })
          );
          currentManifestVersion = Number(res && res.version) || expectedVersion + 1;
          for (const k of pendingAddedKeys) existingKeysSet.add(k);
          for (const k of deleteKeys) existingKeysSet.delete(k);

          remote.data.conversations = merged;
          remote.data.tombstones = mergedTombs;
          remote.data.blobs = mergedBlobs;
          updatedCloudMap = { ...merged };
          updatedTombstones = { ...mergedTombs };
          updatedBlobs = { ...mergedBlobs };
          committed = true;
          break;
        } catch (err) {
          if (err.status === 409 && attempt < MAX_COMMIT_RETRIES) {
            onLog('warn', '[NAS] 检测到另一终端同时提交清单，正在自动拉取最新清单并无损合并重试...');
            const latest = await this.fetchCloudManifest(config, endpoint);
            baseMap = latest.data.conversations;
            baseTombs = latest.data.tombstones;
            baseBlobs = latest.data.blobs;
            expectedVersion = latest.version;
            continue;
          }
          throw err;
        }
      }

      if (!committed) {
        throw new Error('NAS 清单并发冲突次数过多，请稍后重试');
      }

      pendingAddedKeys.clear();
      pendingDeletions.clear();
      pushedInThisRun.clear();
      deletedInThisRun.clear();
      addedBlobsInThisRun.clear();
      pendingUploadedBytes = 0;
      manifestDirty = false;
      flushPendingLocalState();
    };

    // ==================== 4. Mark remote deletions ====================
    for (const item of plan.toDeleteRemote) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'delete_remote',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在标记删除 NAS 对话: ${item.title}`,
      });
      try {
        queueObsoleteConvFilesDeletion(item.conversationId, null);
        delete updatedCloudMap[item.conversationId];
        updatedTombstones[item.conversationId] = {
          deletedAt: Date.now(),
          deletedBy: config.deviceName || 'device',
          title: item.title || '',
          previousLastModifiedMs: item.lastModifiedMs || 0,
          previousStepCount: item.stepCount || 0,
        };
        deletedInThisRun.add(item.conversationId);
        pushedInThisRun.delete(item.conversationId);
        pendingLocalCommits.push({ id: item.conversationId, deleted: true });
        manifestDirty = true;
        stats.deletedRemote += 1;
        onLog('info', `[NAS] 🗑️ 已标记从 NAS 云盘同步删除: ${item.title}`);
      } catch (err) {
        stats.errors.push(`删除 NAS ${item.title} 失败: ${err.message}`);
        onLog('error', `[NAS] 删除 NAS ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 5. Push missing or newer conversations ====================
    let pushesSinceCheckpoint = 0;
    for (const item of plan.toPush) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'push',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在分析并加密上传: ${item.title}`,
      });
      try {
        const id = item.conversationId;
        const remoteEntry = updatedCloudMap[id] || null;
        const localMeta = loadConvSyncMeta(config.dataDir, scopeKey, id);

        const existingDeltas = remoteEntry && Array.isArray(remoteEntry.deltas) ? remoteEntry.deltas : [];
        const remoteSeq = existingDeltas.length > 0 ? existingDeltas[existingDeltas.length - 1].seq : 0;
        const cumulativeDeltaBytes = existingDeltas.reduce((acc, d) => acc + (d.size || 0), 0);

        const canTryDelta = Boolean(
          remoteEntry &&
            remoteEntry.baseId &&
            remoteEntry.bundleFormat === 2 &&
            localMeta &&
            localMeta.baseId === remoteEntry.baseId &&
            localMeta.deltaSeq === remoteSeq &&
            localMeta.dbRowState &&
            existingDeltas.length < this.maxDeltasPerBase &&
            cumulativeDeltaBytes < this.maxCumulativeDeltaBytes
        );

        const exportRes = exportConversationBundleV2(config.dataDir, id, {
          ...scanOpts,
          useCas: true,
          ...(this.casMinBytes !== undefined ? { casMinBytes: this.casMinBytes } : {}),
          tryDelta: canTryDelta,
          baseConvMeta: canTryDelta ? localMeta : null,
        });

        const itemAddedKeys = new Set();
        const itemDeletions = new Set();
        const itemNewBlobs = new Map();
        let itemUploadedBytes = 0;

        // 5a. Deduplicate & upload missing CAS blobs in parallel
        const missingCas = [];
        for (const cand of exportRes.casCandidates) {
          const existingBlobMeta = updatedBlobs[cand.sha256];
          const isKeyAvailable = (k) => existingKeysSet.has(k) || pendingAddedKeys.has(k);
          const blobPresent =
            existingBlobMeta &&
            ((existingBlobMeta.path && isKeyAvailable(existingBlobMeta.path)) ||
              (Array.isArray(existingBlobMeta.chunks) &&
                existingBlobMeta.chunks.length > 0 &&
                existingBlobMeta.chunks.every((k) => isKeyAvailable(k))));
          if (blobPresent) {
            stats.casReused += 1;
            continue;
          }
          missingCas.push(cand);
        }

        if (missingCas.length > 0) {
          let casDone = 0;
          await runWithConcurrency(missingCas, this.uploadConcurrency, async (cand) => {
            const rawBuf = fs.readFileSync(cand.fullPath);
            const { buffer: compBuf, compression } = compressSelective(rawBuf, cand.relPath);
            const encBlob = encryptBuffer(compBuf, keys.aesKey);
            const encSha256 = sha256Buffer(encBlob);

            const upRes = await uploadEncryptedPayload(
              `blobs/${cand.sha256}`,
              encBlob,
              null,
              itemAddedKeys,
              itemDeletions
            );
            itemNewBlobs.set(cand.sha256, {
              size: cand.size,
              compression,
              encSha256,
              encSize: encBlob.length,
              path: upRes.path,
              chunks: upRes.chunks,
            });
            itemUploadedBytes += encBlob.length;
            casDone += 1;
            onProgress({
              peerId: stats.peerId,
              peerName: stats.peerName,
              phase: 'push',
              percent: progressPct((casDone / missingCas.length) * 0.4),
              message: `(${completed + 1}/${totalTasks}) 并发上传新附件 ${casDone}/${missingCas.length}: ${item.title}`,
            });
          });
        }

        // 5b. Encrypt & upload conversation payload (delta or full base)
        const encBuf = encryptBuffer(exportRes.bundleBuf, keys.aesKey);
        if (encBuf.length > this.maxSingleConversationBytes) {
          throw new Error(
            `加密包体积过大 (${(encBuf.length / 1024 / 1024).toFixed(1)} MB)，超过单对话上限`
          );
        }
        const encSha256 = sha256Buffer(encBuf);

        let newCloudEntry;
        let newConvMeta;

        if (exportRes.kind === 'delta' && canTryDelta) {
          const nextSeq = remoteSeq + 1;
          const seqStr = String(nextSeq).padStart(3, '0');
          const baseTag = remoteEntry.baseId.slice(0, 8);
          const upRes = await uploadEncryptedPayload(
            `bundles/${id}.delta.${baseTag}.${seqStr}`,
            encBuf,
            (done, tot) => {
              onProgress({
                peerId: stats.peerId,
                peerName: stats.peerName,
                phase: 'push',
                percent: progressPct(0.4 + (done / tot) * 0.55),
                message: `(${completed + 1}/${totalTasks}) 上传增量分片 ${done}/${tot}: ${item.title}`,
              });
            },
            itemAddedKeys,
            itemDeletions
          );
          itemUploadedBytes += encBuf.length;

          const newDeltaEntry = {
            seq: nextSeq,
            path: upRes.path,
            chunks: upRes.chunks,
            sha256: encSha256,
            size: encBuf.length,
            changedRows: exportRes.changedRowCount,
            deletedRows: exportRes.deletedRowCount,
            uploadedAt: Date.now(),
          };
          const newDeltas = [...existingDeltas, newDeltaEntry];
          const headSha = computeHeadVersionSha256(remoteEntry.baseId, remoteEntry.baseBundleSha256, newDeltas);

          const unionCasRefs = new Set([
            ...(Array.isArray(remoteEntry.casBlobRefs) ? remoteEntry.casBlobRefs : []),
            ...exportRes.allCasBlobRefs,
          ]);

          newCloudEntry = {
            ...remoteEntry,
            ...item,
            bundleFormat: 2,
            baseId: remoteEntry.baseId,
            bundlePath: remoteEntry.bundlePath,
            bundleChunks: remoteEntry.bundleChunks,
            baseBundleSha256: remoteEntry.baseBundleSha256,
            deltas: newDeltas,
            casBlobRefs: [...unionCasRefs],
            bundleSha256: headSha,
            bundleSize: (remoteEntry.bundleSize || 0) + encBuf.length,
            uploadedBy: config.deviceName || 'device',
            uploadedAt: Date.now(),
          };

          newConvMeta = {
            baseId: remoteEntry.baseId,
            deltaSeq: nextSeq,
            dbRowState: exportRes.dbRowState,
            brainFileHashes: exportRes.brainFileHashes,
          };

          stats.pushedDeltas += 1;
          const casNote = missingCas.length > 0 ? ` + ${missingCas.length} 个新附件` : '';
          onLog(
            'success',
            `[NAS] ⚡ 增量上传成功: ${item.title} (${formatSizeShort(encBuf.length)}, ${exportRes.changedRowCount} 行变更${casNote})`
          );
        } else {
          const newBaseId = crypto.randomUUID();
          const baseTag = newBaseId.slice(0, 8);
          const upRes = await uploadEncryptedPayload(
            `bundles/${id}.base.${baseTag}`,
            encBuf,
            (done, tot) => {
              onProgress({
                peerId: stats.peerId,
                peerName: stats.peerName,
                phase: 'push',
                percent: progressPct(0.4 + (done / tot) * 0.55),
                message: `(${completed + 1}/${totalTasks}) 并发上传分片 ${done}/${tot}: ${item.title}`,
              });
            },
            itemAddedKeys,
            itemDeletions
          );
          itemUploadedBytes += encBuf.length;

          queueObsoleteConvFilesDeletion(id, new Set(upRes.keepPaths), itemAddedKeys, itemDeletions);

          newCloudEntry = {
            ...item,
            bundleFormat: 2,
            baseId: newBaseId,
            bundlePath: upRes.path,
            bundleChunks: upRes.chunks,
            baseBundleSha256: encSha256,
            deltas: [],
            casBlobRefs: exportRes.allCasBlobRefs,
            bundleSha256: encSha256,
            bundleSize: encBuf.length,
            uploadedBy: config.deviceName || 'device',
            uploadedAt: Date.now(),
          };

          newConvMeta = {
            baseId: newBaseId,
            deltaSeq: 0,
            dbRowState: exportRes.dbRowState,
            brainFileHashes: exportRes.brainFileHashes,
          };

          const chunkNote = upRes.chunks ? `, ${upRes.chunks.length} 分片` : '';
          const casNote =
            exportRes.allCasBlobRefs.length > 0
              ? `, 附件 ${missingCas.length} 新传 / ${exportRes.allCasBlobRefs.length - missingCas.length} 秒复用`
              : '';
          onLog(
            'success',
            `[NAS] → 加密上传成功: ${item.title} (${formatSizeShort(encBuf.length)}${chunkNote}${casNote})`
          );
        }

        // Conversation succeeded -> merge staged mutations
        for (const k of itemAddedKeys) {
          pendingAddedKeys.add(k);
          pendingDeletions.delete(k);
        }
        for (const k of itemDeletions) {
          if (!pendingAddedKeys.has(k)) pendingDeletions.add(k);
        }
        for (const [bh, bmeta] of itemNewBlobs.entries()) {
          updatedBlobs[bh] = bmeta;
          addedBlobsInThisRun.set(bh, bmeta);
          stats.casUploaded += 1;
        }
        pendingUploadedBytes += itemUploadedBytes;

        updatedCloudMap[id] = newCloudEntry;
        delete updatedTombstones[id];
        pushedInThisRun.add(id);
        deletedInThisRun.delete(id);

        pendingLocalCommits.push({
          id,
          deleted: false,
          syncStateEntry: {
            syncedBundleSha256: newCloudEntry.bundleSha256,
            syncedLocalHash: item.contentHash || '',
            syncedRemoteTs: item.lastModifiedMs || 0,
            syncedAt: Date.now(),
          },
          convSyncMeta: newConvMeta,
        });

        manifestDirty = true;
        stats.pushed += 1;
        pushesSinceCheckpoint += 1;

        if (pushesSinceCheckpoint >= 5 || pendingUploadedBytes >= 32 * 1024 * 1024) {
          await commitCheckpoint(false);
          pushesSinceCheckpoint = 0;
        }
      } catch (err) {
        stats.errors.push(`上传 ${item.title} 失败: ${err.message}`);
        onLog('error', `[NAS] 上传 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 6. Final atomic commit ====================
    if (manifestDirty || pendingAddedKeys.size > 0 || pendingDeletions.size > 0) {
      await commitCheckpoint(true);
    } else if (pendingLocalCommits.length > 0) {
      flushPendingLocalState();
    } else if (stateDirty) {
      saveSyncState(config.dataDir, scopeKey, syncState);
    }

    const parts = [
      `拉取 ${stats.pulled} 个${stats.pulledDeltas > 0 ? `（含 ${stats.pulledDeltas} 次增量）` : ''}`,
      `推送 ${stats.pushed} 个${stats.pushedDeltas > 0 ? `（含 ${stats.pushedDeltas} 次增量）` : ''}`,
    ];
    if (stats.casReused > 0) parts.push(`复用附件 ${stats.casReused} 个`);
    if (stats.deletedRemote > 0) parts.push(`删云端 ${stats.deletedRemote} 个`);
    if (stats.deletedLocal > 0) parts.push(`删本机 ${stats.deletedLocal} 个`);
    parts.push(`一致 ${stats.skipped} 个`);
    if (stats.errors.length > 0) parts.push(`失败 ${stats.errors.length} 个`);

    const summaryMsg = `NAS 私有云盘同步完成 (${modeLabel})：${parts.join('，')}`;
    onLog(stats.errors.length ? 'warn' : 'success', summaryMsg);
    onProgress({
      peerId: stats.peerId,
      peerName: stats.peerName,
      phase: 'done',
      percent: 100,
      message: summaryMsg,
    });

    return {
      stats,
      cloudCount: Object.keys(remote.data.conversations).length,
      endpointMode: endpoint.mode,
      vaultId: endpoint.vaultId,
      activeUrl: baseUrl,
    };
  }
}

module.exports = {
  NasCloudSync,
  normalizeNasBaseUrl,
  isPrivateLanHost,
};
