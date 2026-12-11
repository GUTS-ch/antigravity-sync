const { deriveAccountKeys, encryptBuffer, decryptBuffer, sha256Buffer } = require('./crypto');
const {
  scanSingleConversation,
  scanConversations,
  exportConversationBundle,
  importConversationBundle,
  deleteLocalConversation,
} = require('./antigravityStore');
const { computeSyncPlan } = require('./diffEngine');
const { loadSyncState, saveSyncState } = require('./syncStateStore');

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB ciphertext (~5.3 MB base64 JSON), safely below GitHub's edge HTTP body limit
const MAX_SINGLE_CONVERSATION_BYTES = 300 * 1024 * 1024; // Up to 300 MB via automatic chunking
const DEFAULT_REQUEST_TIMEOUT_MS = 60000; // 60s timeout per request to avoid infinite hangs on flaky proxies
const TOMBSTONE_RETENTION_MS = 180 * 24 * 60 * 60 * 1000; // Keep tombstones for 180 days

function getDefaultFetch() {
  // Inside Electron main process, net.fetch automatically respects Windows system proxy (e.g. FlClash)
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch {}
  return globalThis.fetch.bind(globalThis);
}

function parseRepoSlug(repoStr) {
  const cleaned = String(repoStr || '')
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('GitHub 仓库格式无效，请填写 "用户名/仓库名"，例如 GUTS-ch/antigravity-chat-vault');
  }
  return { owner: parts[0], repo: parts[1], fullName: `${parts[0]}/${parts[1]}` };
}

function encodeGitHubPath(filePath) {
  return String(filePath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function formatFriendlyHttpError(status, rawMsg) {
  if (status === 401) {
    return 'GitHub Token 无效或已过期 (401)，请重新检查 Personal Access Token';
  }
  if (status === 403) {
    if (/rate limit/i.test(rawMsg || '')) {
      return '触发 GitHub API 速率限制 (403)，请稍等几分钟再试';
    }
    return `GitHub 权限不足 (403)：请确认 Token 已勾选 repo 权限 (${rawMsg})`;
  }
  if (status === 404) {
    return `GitHub 仓库或文件不存在 (404)：${rawMsg}`;
  }
  return `GitHub API 错误 (${status}): ${rawMsg}`;
}

/**
 * GitHub Private Repository E2EE Cloud Sync Engine (v1.2.2).
 * - Zero `git` CLI dependency (pure GitHub REST API over HTTPS).
 * - Automatically uses Electron's `net.fetch` so system proxies (FlClash, etc.) work out of the box.
 * - Cryptographic sync baseline (`.agy_sync_state.json`) prevents repeated re-pull loops.
 * - Supports bidirectional delete sync via tombstones + automatic orphan chunk cleanup + pre-delete backup.
 * - All manifests and conversation bundles are AES-256-GCM encrypted before leaving the local machine.
 */
class GitHubCloudSync {
  constructor(options = {}) {
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl || getDefaultFetch();
    this.chunkBytes = Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
  }

  _buildHeaders(token, extra = {}) {
    if (!token || !String(token).trim()) {
      throw new Error('请先填写 GitHub Personal Access Token');
    }
    return {
      Authorization: `Bearer ${String(token).trim()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
      'User-Agent': 'Antigravity-Sync/1.2.4',
      ...extra,
    };
  }

  async _fetchWithTimeout(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      return await this.fetchFn(url, { cache: 'no-store', ...init, signal: controller.signal });
    } catch (err) {
      if (err && (err.name === 'AbortError' || /aborted|timeout/i.test(err.message || ''))) {
        const timeoutErr = new Error(`网络请求超时 (${Math.round(this.requestTimeoutMs / 1000)}s)，请检查代理或网络状况`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async _withRetry(fn, retries = 3) {
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const retryable =
          err.isTimeout || !err.status || err.status >= 500 || err.status === 429 || err.status === 408;
        if (!retryable || attempt === retries) throw err;
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  async _apiJson(token, method, apiPath, bodyObj = null) {
    const url = `${this.apiBase}${apiPath}`;
    const headers = this._buildHeaders(
      token,
      bodyObj ? { 'Content-Type': 'application/json' } : {}
    );
    const res = await this._fetchWithTimeout(url, {
      method,
      headers,
      body: bodyObj ? JSON.stringify(bodyObj) : undefined,
    });

    const text = await res.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = { message: text.slice(0, 300) };
      }
    }

    if (!res.ok) {
      const msg = (json && json.message) || `HTTP ${res.status}`;
      const err = new Error(formatFriendlyHttpError(res.status, msg));
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  async _getBranchHeadSha(token, owner, repo, branch) {
    try {
      const ref = await this._apiJson(
        token,
        'GET',
        `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(branch)}`
      );
      if (ref && ref.object && ref.object.sha) {
        return String(ref.object.sha);
      }
    } catch {
      // Fallback gracefully if branch is empty or server does not implement /git/ref
    }
    return null;
  }

  async _getBlobRawBuffer(token, owner, repo, blobSha) {
    if (!blobSha) return null;
    const url = `${this.apiBase}/repos/${owner}/${repo}/git/blobs/${encodeURIComponent(blobSha)}`;
    const res = await this._fetchWithTimeout(url, {
      method: 'GET',
      headers: this._buildHeaders(token, { Accept: 'application/vnd.github.raw+json' }),
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(formatFriendlyHttpError(res.status, txt.slice(0, 200)));
      err.status = res.status;
      throw err;
    }
    const arrBuf = await res.arrayBuffer();
    return Buffer.from(arrBuf);
  }

  async _getFileMeta(token, owner, repo, branch, filePath) {
    const encoded = encodeGitHubPath(filePath);
    try {
      return await this._apiJson(
        token,
        'GET',
        `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`
      );
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async _getFileRawBuffer(token, owner, repo, branch, filePath) {
    const encoded = encodeGitHubPath(filePath);
    const url = `${this.apiBase}/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`;
    const res = await this._fetchWithTimeout(url, {
      method: 'GET',
      headers: this._buildHeaders(token, { Accept: 'application/vnd.github.raw+json' }),
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      const err = new Error(`下载云端文件失败 (${res.status}): ${txt.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    const arrBuf = await res.arrayBuffer();
    return Buffer.from(arrBuf);
  }

  async _listDirectoryShaMap(token, owner, repo, branch, dirPath) {
    const encoded = encodeGitHubPath(dirPath);
    try {
      const items = await this._withRetry(() =>
        this._apiJson(
          token,
          'GET',
          `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`
        )
      );
      const map = new Map();
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item && item.type === 'file' && item.name && item.sha) {
            map.set(item.name, item.sha);
          }
        }
      }
      return map;
    } catch (err) {
      if (err.status === 404) return new Map();
      throw err;
    }
  }

  async _putFileBuffer(token, owner, repo, branch, filePath, buf, message, existingSha = null) {
    const encoded = encodeGitHubPath(filePath);
    let sha = existingSha;
    if (!sha) {
      const existing = await this._getFileMeta(token, owner, repo, branch, filePath);
      if (existing && existing.sha) sha = existing.sha;
    }

    const doPut = async (useSha) => {
      const payload = {
        message,
        content: buf.toString('base64'),
        branch,
        ...(useSha ? { sha: useSha } : {}),
      };
      return await this._apiJson(token, 'PUT', `/repos/${owner}/${repo}/contents/${encoded}`, payload);
    };

    try {
      const res = await doPut(sha);
      return res && res.content ? res.content.sha : null;
    } catch (err) {
      // Handle stale SHA (409 Conflict / 422 sha mismatch) cleanly by re-fetching latest SHA once
      if (err.status === 409 || err.status === 422) {
        const latest = await this._getFileMeta(token, owner, repo, branch, filePath);
        const retryRes = await doPut(latest && latest.sha ? latest.sha : null);
        return retryRes && retryRes.content ? retryRes.content.sha : null;
      }
      throw err;
    }
  }

  async _deleteFile(token, owner, repo, branch, filePath, message, existingSha = null) {
    const encoded = encodeGitHubPath(filePath);
    let sha = existingSha;
    if (!sha) {
      const existing = await this._getFileMeta(token, owner, repo, branch, filePath);
      if (!existing || !existing.sha) return false; // Already gone
      sha = existing.sha;
    }

    const doDel = async (useSha) => {
      await this._apiJson(token, 'DELETE', `/repos/${owner}/${repo}/contents/${encoded}`, {
        message,
        sha: useSha,
        branch,
      });
    };

    try {
      await doDel(sha);
      return true;
    } catch (err) {
      if (err.status === 404) return false;
      if (err.status === 409 || err.status === 422) {
        const latest = await this._getFileMeta(token, owner, repo, branch, filePath);
        if (!latest || !latest.sha) return false;
        await doDel(latest.sha);
        return true;
      }
      throw err;
    }
  }

  _getNamespace(accountId, syncKey) {
    const keys = deriveAccountKeys(accountId, syncKey);
    return {
      keys,
      vaultDir: `vault/${keys.accountToken.slice(0, 16)}`,
    };
  }

  _getScopeKey(fullName, branch, vaultDir) {
    return `github:${fullName}:${branch}:${vaultDir}`;
  }

  /**
   * Verify GitHub PAT and repository status.
   */
  async testConnection(config) {
    const token = config.githubToken;
    const user = await this._withRetry(() => this._apiJson(token, 'GET', '/user'), 1);
    const result = {
      login: user.login,
      userName: user.name || user.login,
      repoExists: false,
      repoFullName: '',
      isPrivate: false,
      defaultBranch: 'main',
    };

    if (config.githubRepo && config.githubRepo.trim()) {
      const { owner, repo, fullName } = parseRepoSlug(config.githubRepo);
      result.repoFullName = fullName;
      try {
        const repoInfo = await this._withRetry(() => this._apiJson(token, 'GET', `/repos/${owner}/${repo}`), 1);
        result.repoExists = true;
        result.isPrivate = Boolean(repoInfo.private);
        result.defaultBranch = repoInfo.default_branch || 'main';
      } catch (err) {
        if (err.status !== 404) throw err;
      }
    }

    return result;
  }

  /**
   * One-click create a private GitHub repository for encrypted chat sync.
   */
  async createPrivateVaultRepo(token, repoName = 'antigravity-chat-vault') {
    const cleanName = String(repoName || 'antigravity-chat-vault')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '-');
    const user = await this._apiJson(token, 'GET', '/user');
    try {
      const created = await this._apiJson(token, 'POST', '/user/repos', {
        name: cleanName,
        description: 'Encrypted chat sync vault for Antigravity Sync (AES-256-GCM)',
        private: true,
        auto_init: true,
      });
      return {
        fullName: created.full_name,
        defaultBranch: created.default_branch || 'main',
        isPrivate: Boolean(created.private),
        alreadyExisted: false,
      };
    } catch (err) {
      if (err.status === 422) {
        const existing = await this._apiJson(token, 'GET', `/repos/${user.login}/${cleanName}`);
        return {
          fullName: existing.full_name,
          defaultBranch: existing.default_branch || 'main',
          isPrivate: Boolean(existing.private),
          alreadyExisted: true,
        };
      }
      throw err;
    }
  }

  /**
   * Fetch and decrypt the remote cloud manifest (including tombstones) from GitHub.
   * Uses immutable branch HEAD commit SHA + cache: 'no-store' to avoid GitHub's 60s CDN cache.
   */
  async fetchCloudManifest(config) {
    const { owner, repo } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const { keys, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const manifestPath = `${vaultDir}/manifest.enc`;

    const headCommitSha = await this._getBranchHeadSha(config.githubToken, owner, repo, branch);
    const effectiveRef = headCommitSha || branch;

    const meta = await this._withRetry(() =>
      this._getFileMeta(config.githubToken, owner, repo, effectiveRef, manifestPath)
    );
    if (!meta) {
      return {
        sha: null,
        headCommitSha,
        data: {
          version: 1,
          updatedAt: 0,
          updatedByDevice: '',
          conversations: {},
          tombstones: {},
        },
        manifestArray: [],
      };
    }

    let encBuf;
    if (meta.content && meta.encoding === 'base64') {
      encBuf = Buffer.from(meta.content.replace(/\n/g, ''), 'base64');
    } else if (meta.sha) {
      encBuf = await this._withRetry(() =>
        this._getBlobRawBuffer(config.githubToken, owner, repo, meta.sha)
      );
      if (!encBuf) {
        encBuf = await this._withRetry(() =>
          this._getFileRawBuffer(config.githubToken, owner, repo, effectiveRef, manifestPath)
        );
      }
    } else {
      encBuf = await this._withRetry(() =>
        this._getFileRawBuffer(config.githubToken, owner, repo, effectiveRef, manifestPath)
      );
    }

    let plainBuf;
    try {
      plainBuf = decryptBuffer(encBuf, keys.aesKey);
    } catch {
      throw new Error('云端清单解密失败：请确认本机「同步账号」和「同步密钥」与其他终端完全一致');
    }

    const data = JSON.parse(plainBuf.toString('utf8'));
    const conversationsMap = (data && data.conversations) || {};
    const tombstonesMap = (data && data.tombstones) || {};
    const manifestArray = Object.values(conversationsMap).sort(
      (a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
    );

    return {
      sha: meta.sha || null,
      headCommitSha,
      data: {
        version: 1,
        updatedAt: data.updatedAt || 0,
        updatedByDevice: data.updatedByDevice || '',
        conversations: conversationsMap,
        tombstones: tombstonesMap,
      },
      manifestArray,
    };
  }

  /**
   * Preview bidirectional sync diff between local Antigravity store and GitHub Cloud.
   */
  async previewCloudDiff(config) {
    const { fullName } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const { vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const scopeKey = this._getScopeKey(fullName, branch, vaultDir);

    const localManifest = scanConversations(config.dataDir, {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    });
    const remote = await this.fetchCloudManifest(config);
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
      },
    };
  }

  /**
   * Perform full bidirectional encrypted incremental sync (including delete propagation) with GitHub private repo.
   */
  async syncWithCloud(config, callbacks = {}) {
    const onProgress = typeof callbacks.onProgress === 'function' ? callbacks.onProgress : () => {};
    const onLog = typeof callbacks.onLog === 'function' ? callbacks.onLog : () => {};

    const { owner, repo, fullName } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const token = config.githubToken;
    const { keys, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const scopeKey = this._getScopeKey(fullName, branch, vaultDir);
    const bundlesDir = `${vaultDir}/bundles`;
    const manifestPath = `${vaultDir}/manifest.enc`;
    const scanOpts = {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    };

    const stats = {
      peerId: 'github-cloud',
      peerName: `GitHub 云端 (${fullName})`,
      pushed: 0,
      pulled: 0,
      deletedRemote: 0,
      deletedLocal: 0,
      skipped: 0,
      errors: [],
    };

    onProgress({
      peerId: stats.peerId,
      peerName: stats.peerName,
      phase: 'diff',
      percent: 5,
      message: `正在连接 GitHub (${fullName}) 比对云端清单...`,
    });

    const localManifest = scanConversations(config.dataDir, scanOpts);
    const remote = await this.fetchCloudManifest(config);
    const syncState = loadSyncState(config.dataDir, scopeKey);
    let stateDirty = false;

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
        '[GitHub] ⚠️ 触发防误删保护：检测到本机缺失过半已同步对话，已自动阻止批量删除云端并转为安全拉取。'
      );
    }

    // Lock in baseline for all already-in-sync conversations (smooth upgrade from v1.2.1!)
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
      const msg = `与 GitHub 云端全部 ${stats.skipped} 个对话均已一致，无需传输`;
      onLog('info', msg);
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'done',
        percent: 100,
        message: msg,
      });
      return { stats, cloudCount: remote.manifestArray.length };
    }

    let completed = 0;
    const progressPct = (extra = 0) => Math.min(92, Math.round(10 + ((completed + extra) / totalTasks) * 82));

    // ==================== 1. Delete locally removed-on-other-device conversations ====================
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
        stateDirty = true;
        stats.deletedLocal += 1;
        onLog('info', `[GitHub] 🗑️ 已同步删除本机对话: ${item.title}（原文件已备份至 .sync_backups）`);
        if (delRes.summaryWarning) {
          onLog('warn', `[GitHub] 摘要库清理提示 (${item.title}): ${delRes.summaryWarning}`);
        }
      } catch (err) {
        stats.errors.push(`同步删除本机 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 同步删除本机 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 2. Pull missing or newer conversations from GitHub Cloud ====================
    const effectivePullRef = remote.headCommitSha || branch;

    const downloadBundleExact = async (filePath, gitBlobSha) => {
      // Preferred: content-addressed immutable Git Blob API (100% immune to 60s CDN cache)
      if (gitBlobSha) {
        const viaBlob = await this._withRetry(() =>
          this._getBlobRawBuffer(token, owner, repo, gitBlobSha)
        );
        if (viaBlob) return viaBlob;
      }
      // Fallback: raw contents API pinned to immutable HEAD commit SHA
      return await this._withRetry(() =>
        this._getFileRawBuffer(token, owner, repo, effectivePullRef, filePath)
      );
    };

    const downloadItemEncryptedBuffer = async (item, forceFreshBlobLookup = false) => {
      if (Array.isArray(item.bundleChunks) && item.bundleChunks.length > 0) {
        const partBuffers = [];
        const chunkShas = Array.isArray(item.bundleChunkGitShas) ? item.bundleChunkGitShas : [];
        for (let i = 0; i < item.bundleChunks.length; i++) {
          const partPath = item.bundleChunks[i];
          onProgress({
            peerId: stats.peerId,
            peerName: stats.peerName,
            phase: 'pull',
            percent: progressPct(i / item.bundleChunks.length),
            message: `(${completed + 1}/${totalTasks}) 拉取分片 ${i + 1}/${item.bundleChunks.length}: ${item.title}`,
          });
          let blobSha = chunkShas[i] || null;
          if (forceFreshBlobLookup && !blobSha) {
            const meta = await this._withRetry(() =>
              this._getFileMeta(token, owner, repo, effectivePullRef, partPath)
            );
            blobSha = meta && meta.sha ? meta.sha : null;
          }
          const partBuf = await downloadBundleExact(partPath, blobSha);
          if (!partBuf) {
            throw new Error(`云端缺少分片 ${i + 1}/${item.bundleChunks.length}`);
          }
          partBuffers.push(partBuf);
        }
        return Buffer.concat(partBuffers);
      }

      const bundlePath = item.bundlePath || `${bundlesDir}/${item.conversationId}.agyenc`;
      let blobSha = item.bundleGitSha || null;
      if (forceFreshBlobLookup && !blobSha) {
        const meta = await this._withRetry(() =>
          this._getFileMeta(token, owner, repo, effectivePullRef, bundlePath)
        );
        blobSha = meta && meta.sha ? meta.sha : null;
      }
      const encBuf = await downloadBundleExact(bundlePath, blobSha);
      if (!encBuf) {
        throw new Error('云端找不到该对话的加密数据包');
      }
      return encBuf;
    };

    for (const item of plan.toPull) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'pull',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在从 GitHub 拉取: ${item.title}`,
      });
      try {
        let encBuf = await downloadItemEncryptedBuffer(item, false);

        // Auto-recovery if an older manifest (without bundleGitSha) hit a stale mutable-ref cache
        if (item.bundleSha256 && sha256Buffer(encBuf) !== item.bundleSha256) {
          onLog('warn', `[GitHub] 检测到缓存校验不一致，正在通过 Blob SHA 重新拉取: ${item.title}`);
          encBuf = await downloadItemEncryptedBuffer(item, true);
        }

        if (item.bundleSha256 && sha256Buffer(encBuf) !== item.bundleSha256) {
          throw new Error('云端加密数据包校验失败 (SHA-256 不匹配)');
        }
        const gzipBuf = decryptBuffer(encBuf, keys.aesKey);
        const impRes = importConversationBundle(config.dataDir, gzipBuf, {
          createBackup: true,
          targetMtimeMs: item.lastModifiedMs || null,
        });

        // Immediately record exact post-import local hash in syncState so it NEVER re-pulls!
        const freshLocal = scanSingleConversation(config.dataDir, item.conversationId, scanOpts);
        syncState[item.conversationId] = {
          syncedBundleSha256: item.bundleSha256 || sha256Buffer(encBuf),
          syncedLocalHash: freshLocal ? freshLocal.contentHash : '',
          syncedRemoteTs: item.lastModifiedMs || 0,
          syncedAt: Date.now(),
        };
        saveSyncState(config.dataDir, scopeKey, syncState);
        stateDirty = false;

        stats.pulled += 1;
        const healNote = impRes.repairedDbFields > 0 ? `（已自动无损修复 ${impRes.repairedDbFields} 处旧版 Protobuf 损坏）` : '';
        onLog('success', `[GitHub] ← 拉取并合并成功: ${item.title}${healNote}`);
        if (impRes.summaryWarning) {
          onLog('warn', `[GitHub] ⚠️ 摘要库写入受锁 (${item.title}): ${impRes.summaryWarning}，建议重启 Antigravity 后再次同步以刷新列表`);
        }
      } catch (err) {
        stats.errors.push(`拉取 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 拉取 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 3. Prepare remote mutations (push + delete_remote) ====================
    const updatedCloudMap = { ...remote.data.conversations };
    const updatedTombstones = { ...(remote.data.tombstones || {}) };
    const pushedInThisRun = new Set();
    const deletedInThisRun = new Set();
    let currentManifestSha = remote.sha;
    let manifestDirty = false;

    const commitManifestCheckpoint = async (isFinal = false) => {
      if (!manifestDirty) return;
      if (isFinal) {
        onProgress({
          peerId: stats.peerId,
          peerName: stats.peerName,
          phase: 'manifest',
          percent: 95,
          message: '正在更新云端加密索引清单...',
        });
      }

      const writeManifest = async (baseMap, baseTombstones, baseSha) => {
        const merged = { ...baseMap };
        const mergedTombs = { ...(baseTombstones || {}) };
        const now = Date.now();

        // Apply pushes from this run
        for (const id of pushedInThisRun) {
          const entry = updatedCloudMap[id];
          if (entry) {
            merged[id] = entry;
            delete mergedTombs[id];
          }
        }

        // Apply remote deletions from this run
        for (const id of deletedInThisRun) {
          delete merged[id];
          if (updatedTombstones[id]) {
            mergedTombs[id] = updatedTombstones[id];
          }
        }

        // Prune tombstones older than retention period
        for (const [tid, tinfo] of Object.entries(mergedTombs)) {
          if (tinfo && tinfo.deletedAt && now - tinfo.deletedAt > TOMBSTONE_RETENTION_MS) {
            delete mergedTombs[tid];
          }
        }

        const manifestObj = {
          version: 1,
          updatedAt: now,
          updatedByDevice: config.deviceName || 'device',
          conversations: merged,
          tombstones: mergedTombs,
        };
        const encManifest = encryptBuffer(Buffer.from(JSON.stringify(manifestObj), 'utf8'), keys.aesKey);
        const newSha = await this._withRetry(() =>
          this._putFileBuffer(
            token,
            owner,
            repo,
            branch,
            manifestPath,
            encManifest,
            `sync: update manifest (${Object.keys(merged).length} chats) from ${config.deviceName || 'device'}`,
            baseSha
          )
        );
        return { newSha, count: Object.keys(merged).length };
      };

      try {
        const res = await writeManifest(remote.data.conversations, remote.data.tombstones, currentManifestSha);
        currentManifestSha = res.newSha;
        manifestDirty = false;
      } catch (err) {
        if (err.status === 409) {
          onLog('warn', '[GitHub] 检测到云端清单并发更新，正在自动合并重试...');
          const latest = await this.fetchCloudManifest(config);
          const res = await writeManifest(latest.data.conversations, latest.data.tombstones, latest.sha);
          currentManifestSha = res.newSha;
          manifestDirty = false;
        } else {
          throw err;
        }
      }
    };

    const needBundleShaMap = plan.toPush.length > 0 || plan.toDeleteRemote.length > 0;
    const bundleShaMap = needBundleShaMap
      ? await this._listDirectoryShaMap(token, owner, repo, branch, bundlesDir)
      : new Map();

    // Helper: delete obsolete/orphan files for a conversation in bundlesDir
    const cleanupBundleFiles = async (convId, keepFileNamesSet, reasonLabel) => {
      const prefixPart = `${convId}.part`;
      const singleName = `${convId}.agyenc`;
      for (const [fileName, sha] of [...bundleShaMap.entries()]) {
        const belongsToConv = fileName === singleName || (fileName.startsWith(prefixPart) && fileName.endsWith('.agyenc'));
        if (!belongsToConv) continue;
        if (keepFileNamesSet && keepFileNamesSet.has(fileName)) continue;
        try {
          await this._withRetry(() =>
            this._deleteFile(
              token,
              owner,
              repo,
              branch,
              `${bundlesDir}/${fileName}`,
              `sync: ${reasonLabel} ${fileName} from ${config.deviceName || 'device'}`,
              sha
            )
          );
          bundleShaMap.delete(fileName);
        } catch (err) {
          onLog('warn', `[GitHub] 清理旧分片 ${fileName} 时出错（不影响数据）: ${err.message}`);
        }
      }
    };

    // ==================== 4. Delete from GitHub Cloud conversations deleted locally ====================
    for (const item of plan.toDeleteRemote) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'delete_remote',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在同步删除云端对话: ${item.title}`,
      });
      try {
        await cleanupBundleFiles(item.conversationId, null, 'delete bundle');
        delete updatedCloudMap[item.conversationId];
        updatedTombstones[item.conversationId] = {
          deletedAt: Date.now(),
          deletedBy: config.deviceName || 'device',
          title: item.title || '',
          previousLastModifiedMs: item.lastModifiedMs || 0,
          previousStepCount: item.stepCount || 0,
        };
        deletedInThisRun.add(item.conversationId);
        delete syncState[item.conversationId];
        saveSyncState(config.dataDir, scopeKey, syncState);
        stateDirty = false;

        manifestDirty = true;
        stats.deletedRemote += 1;
        onLog('info', `[GitHub] 🗑️ 已从云端同步删除: ${item.title}`);
      } catch (err) {
        stats.errors.push(`删除云端 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 删除云端 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 5. Push missing or newer conversations to GitHub Cloud ====================
    let pushesSinceCheckpoint = 0;
    for (const item of plan.toPush) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'push',
        percent: progressPct(),
        message: `(${completed + 1}/${totalTasks}) 正在加密上传到 GitHub: ${item.title}`,
      });
      try {
        const gzipBuf = exportConversationBundle(config.dataDir, item.conversationId, scanOpts);
        const encBuf = encryptBuffer(gzipBuf, keys.aesKey);
        if (encBuf.length > MAX_SINGLE_CONVERSATION_BYTES) {
          throw new Error(
            `加密包体积过大 (${(encBuf.length / 1024 / 1024).toFixed(1)} MB)，超过单对话上限 (300 MB)`
          );
        }

        let bundlePath = null;
        let bundleGitSha = null;
        let bundleChunks = null;
        let bundleChunkGitShas = null;
        const keepNames = new Set();

        if (encBuf.length <= this.chunkBytes) {
          const fileName = `${item.conversationId}.agyenc`;
          bundlePath = `${bundlesDir}/${fileName}`;
          keepNames.add(fileName);
          const existingSha = bundleShaMap.get(fileName) || null;

          const newSha = await this._withRetry(() =>
            this._putFileBuffer(
              token,
              owner,
              repo,
              branch,
              bundlePath,
              encBuf,
              `sync: update encrypted bundle ${item.conversationId.slice(0, 8)} from ${config.deviceName || 'device'}`,
              existingSha
            )
          );
          if (newSha) {
            bundleShaMap.set(fileName, newSha);
            bundleGitSha = newSha;
          }
        } else {
          const totalChunks = Math.ceil(encBuf.length / this.chunkBytes);
          bundleChunks = [];
          bundleChunkGitShas = [];
          for (let i = 0; i < totalChunks; i++) {
            const start = i * this.chunkBytes;
            const end = Math.min(start + this.chunkBytes, encBuf.length);
            const sliceBuf = encBuf.subarray(start, end);
            const partIdx = String(i).padStart(3, '0');
            const partName = `${item.conversationId}.part${partIdx}.agyenc`;
            const partPath = `${bundlesDir}/${partName}`;
            keepNames.add(partName);
            const existingSha = bundleShaMap.get(partName) || null;

            onProgress({
              peerId: stats.peerId,
              peerName: stats.peerName,
              phase: 'push',
              percent: progressPct(i / totalChunks),
              message: `(${completed + 1}/${totalTasks}) 分片上传 ${i + 1}/${totalChunks}: ${item.title}`,
            });

            const newSha = await this._withRetry(() =>
              this._putFileBuffer(
                token,
                owner,
                repo,
                branch,
                partPath,
                sliceBuf,
                `sync: update bundle ${item.conversationId.slice(0, 8)} part ${i + 1}/${totalChunks} from ${config.deviceName || 'device'}`,
                existingSha
              )
            );
            if (newSha) bundleShaMap.set(partName, newSha);
            bundleChunks.push(partPath);
            bundleChunkGitShas.push(newSha || null);
          }
        }

        // Remove any stale/excess chunks left over from previous uploads of this conversation
        await cleanupBundleFiles(item.conversationId, keepNames, 'prune obsolete chunk');

        const bundleSha256 = sha256Buffer(encBuf);
        updatedCloudMap[item.conversationId] = {
          ...item,
          bundlePath,
          bundleGitSha,
          bundleChunks,
          bundleChunkGitShas,
          bundleSha256,
          bundleSize: encBuf.length,
          uploadedBy: config.deviceName || 'device',
          uploadedAt: Date.now(),
        };
        delete updatedTombstones[item.conversationId];
        pushedInThisRun.add(item.conversationId);
        deletedInThisRun.delete(item.conversationId);

        // Record baseline in local syncState
        syncState[item.conversationId] = {
          syncedBundleSha256: bundleSha256,
          syncedLocalHash: item.contentHash || '',
          syncedRemoteTs: item.lastModifiedMs || 0,
          syncedAt: Date.now(),
        };
        saveSyncState(config.dataDir, scopeKey, syncState);
        stateDirty = false;

        manifestDirty = true;
        stats.pushed += 1;
        pushesSinceCheckpoint += 1;
        const chunkNote = bundleChunks ? ` (${bundleChunks.length} 分片)` : '';
        onLog(
          'success',
          `[GitHub] → 加密上传成功: ${item.title} (${(encBuf.length / 1024).toFixed(1)} KB${chunkNote})`
        );

        // Periodic checkpoint commit so progress isn't lost if a long sync is interrupted
        if (pushesSinceCheckpoint >= 5 || encBuf.length >= 8 * 1024 * 1024) {
          await commitManifestCheckpoint(false);
          pushesSinceCheckpoint = 0;
        }
      } catch (err) {
        stats.errors.push(`上传 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 上传 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 6. Final manifest commit & state persist ====================
    if (manifestDirty) {
      await commitManifestCheckpoint(true);
    }
    if (stateDirty) {
      saveSyncState(config.dataDir, scopeKey, syncState);
    }

    const parts = [
      `拉取 ${stats.pulled} 个`,
      `推送 ${stats.pushed} 个`,
    ];
    if (stats.deletedRemote > 0) parts.push(`删云端 ${stats.deletedRemote} 个`);
    if (stats.deletedLocal > 0) parts.push(`删本机 ${stats.deletedLocal} 个`);
    parts.push(`一致 ${stats.skipped} 个`);
    if (stats.errors.length > 0) parts.push(`失败 ${stats.errors.length} 个`);

    const summaryMsg = `GitHub 云端同步完成：${parts.join('，')}`;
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
      cloudCount: Object.keys(updatedCloudMap).length,
    };
  }
}

module.exports = {
  GitHubCloudSync,
  parseRepoSlug,
};
