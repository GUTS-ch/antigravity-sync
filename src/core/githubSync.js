const crypto = require('node:crypto');
const { deriveAccountKeys, encryptBuffer, decryptBuffer, sha256Buffer } = require('./crypto');
const {
  scanConversations,
  exportConversationBundle,
  importConversationBundle,
} = require('./antigravityStore');
const { computeSyncPlan } = require('./diffEngine');

const DEFAULT_API_BASE = 'https://api.github.com';
const MAX_SINGLE_BUNDLE_BYTES = 70 * 1024 * 1024; // Keep well below GitHub's 100MB hard limit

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

/**
 * GitHub Private Repository E2EE Cloud Sync Engine.
 * - Zero `git` CLI dependency (pure GitHub REST API over HTTPS).
 * - Automatically uses Electron's `net.fetch` so system proxies (FlClash, etc.) work out of the box.
 * - All manifests and conversation bundles are AES-256-GCM encrypted before leaving the local machine.
 */
class GitHubCloudSync {
  constructor(options = {}) {
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl || getDefaultFetch();
  }

  _buildHeaders(token, extra = {}) {
    if (!token || !String(token).trim()) {
      throw new Error('请先填写 GitHub Personal Access Token');
    }
    return {
      Authorization: `Bearer ${String(token).trim()}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Antigravity-Sync/1.2.0',
      ...extra,
    };
  }

  async _apiJson(token, method, apiPath, bodyObj = null) {
    const url = `${this.apiBase}${apiPath}`;
    const headers = this._buildHeaders(
      token,
      bodyObj ? { 'Content-Type': 'application/json' } : {}
    );
    const res = await this.fetchFn(url, {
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
      const err = new Error(`GitHub API 错误 (${res.status}): ${msg}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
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
    const res = await this.fetchFn(url, {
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
      const items = await this._apiJson(
        token,
        'GET',
        `/repos/${owner}/${repo}/contents/${encoded}?ref=${encodeURIComponent(branch)}`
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

    const payload = {
      message,
      content: buf.toString('base64'),
      branch,
      ...(sha ? { sha } : {}),
    };

    const res = await this._apiJson(token, 'PUT', `/repos/${owner}/${repo}/contents/${encoded}`, payload);
    return res && res.content ? res.content.sha : null;
  }

  _getNamespace(accountId, syncKey) {
    const keys = deriveAccountKeys(accountId, syncKey);
    return {
      keys,
      vaultDir: `vault/${keys.accountToken.slice(0, 16)}`,
    };
  }

  /**
   * Verify GitHub PAT and repository status.
   */
  async testConnection(config) {
    const token = config.githubToken;
    const user = await this._apiJson(token, 'GET', '/user');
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
        const repoInfo = await this._apiJson(token, 'GET', `/repos/${owner}/${repo}`);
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
      // If repo already exists under this user, verify and reuse it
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
   * Fetch and decrypt the remote cloud manifest from GitHub.
   */
  async fetchCloudManifest(config) {
    const { owner, repo } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const { keys, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const manifestPath = `${vaultDir}/manifest.enc`;

    const meta = await this._getFileMeta(config.githubToken, owner, repo, branch, manifestPath);
    if (!meta) {
      return {
        sha: null,
        data: {
          version: 1,
          updatedAt: 0,
          updatedByDevice: '',
          conversations: {},
        },
        manifestArray: [],
      };
    }

    let encBuf;
    if (meta.content && meta.encoding === 'base64') {
      encBuf = Buffer.from(meta.content.replace(/\n/g, ''), 'base64');
    } else {
      encBuf = await this._getFileRawBuffer(config.githubToken, owner, repo, branch, manifestPath);
    }

    let plainBuf;
    try {
      plainBuf = decryptBuffer(encBuf, keys.aesKey);
    } catch {
      throw new Error('云端清单解密失败：请确认本机「同步账号」和「同步密钥」与其他终端完全一致');
    }

    const data = JSON.parse(plainBuf.toString('utf8'));
    const conversationsMap = (data && data.conversations) || {};
    const manifestArray = Object.values(conversationsMap).sort(
      (a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
    );

    return {
      sha: meta.sha || null,
      data: {
        version: 1,
        updatedAt: data.updatedAt || 0,
        updatedByDevice: data.updatedByDevice || '',
        conversations: conversationsMap,
      },
      manifestArray,
    };
  }

  /**
   * Preview bidirectional sync diff between local Antigravity store and GitHub Cloud.
   */
  async previewCloudDiff(config) {
    const localManifest = scanConversations(config.dataDir, {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    });
    const remote = await this.fetchCloudManifest(config);
    const plan = computeSyncPlan(
      localManifest,
      remote.manifestArray,
      config.conflictPolicy || 'newest'
    );
    return {
      ...plan,
      cloudMeta: {
        updatedAt: remote.data.updatedAt,
        updatedByDevice: remote.data.updatedByDevice,
        cloudCount: remote.manifestArray.length,
      },
    };
  }

  /**
   * Perform full bidirectional encrypted incremental sync with GitHub private repo.
   */
  async syncWithCloud(config, callbacks = {}) {
    const onProgress = typeof callbacks.onProgress === 'function' ? callbacks.onProgress : () => {};
    const onLog = typeof callbacks.onLog === 'function' ? callbacks.onLog : () => {};

    const { owner, repo, fullName } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const token = config.githubToken;
    const { keys, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const bundlesDir = `${vaultDir}/bundles`;
    const manifestPath = `${vaultDir}/manifest.enc`;

    const stats = {
      peerId: 'github-cloud',
      peerName: `GitHub 云端 (${fullName})`,
      pushed: 0,
      pulled: 0,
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

    const localManifest = scanConversations(config.dataDir, {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    });
    const remote = await this.fetchCloudManifest(config);
    const plan = computeSyncPlan(
      localManifest,
      remote.manifestArray,
      config.conflictPolicy || 'newest'
    );

    const totalTasks = plan.toPull.length + plan.toPush.length;
    stats.skipped = plan.inSync.length;

    if (totalTasks === 0) {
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

    // 1. Pull missing or newer conversations from GitHub Cloud
    for (const item of plan.toPull) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'pull',
        percent: Math.round(10 + (completed / totalTasks) * 80),
        message: `正在从 GitHub 拉取: ${item.title}`,
      });
      try {
        const bundlePath = item.bundlePath || `${bundlesDir}/${item.conversationId}.agyenc`;
        const encBuf = await this._getFileRawBuffer(token, owner, repo, branch, bundlePath);
        if (!encBuf) {
          throw new Error('云端找不到该对话的加密数据包');
        }
        const gzipBuf = decryptBuffer(encBuf, keys.aesKey);
        importConversationBundle(config.dataDir, gzipBuf, { createBackup: true });
        stats.pulled += 1;
        onLog('success', `[GitHub] ← 拉取并合并成功: ${item.title}`);
      } catch (err) {
        stats.errors.push(`拉取 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 拉取 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // 2. Push missing or newer conversations to GitHub Cloud
    const updatedCloudMap = { ...remote.data.conversations };
    let manifestDirty = false;

    if (plan.toPush.length > 0) {
      const bundleShaMap = await this._listDirectoryShaMap(token, owner, repo, branch, bundlesDir);

      for (const item of plan.toPush) {
        onProgress({
          peerId: stats.peerId,
          peerName: stats.peerName,
          phase: 'push',
          percent: Math.round(10 + (completed / totalTasks) * 80),
          message: `正在加密上传到 GitHub: ${item.title}`,
        });
        try {
          const gzipBuf = exportConversationBundle(config.dataDir, item.conversationId, {
            includeBrain: config.includeBrain !== false,
            skipLogs: config.skipLogs !== false,
          });
          const encBuf = encryptBuffer(gzipBuf, keys.aesKey);
          if (encBuf.length > MAX_SINGLE_BUNDLE_BYTES) {
            throw new Error(
              `加密包体积过大 (${(encBuf.length / 1024 / 1024).toFixed(1)} MB)，超过单文件安全限制 (70 MB)`
            );
          }

          const fileName = `${item.conversationId}.agyenc`;
          const bundlePath = `${bundlesDir}/${fileName}`;
          const existingSha = bundleShaMap.get(fileName) || null;

          const newSha = await this._putFileBuffer(
            token,
            owner,
            repo,
            branch,
            bundlePath,
            encBuf,
            `sync: update encrypted bundle ${item.conversationId.slice(0, 8)} from ${config.deviceName || 'device'}`,
            existingSha
          );
          if (newSha) bundleShaMap.set(fileName, newSha);

          updatedCloudMap[item.conversationId] = {
            ...item,
            bundlePath,
            bundleSha256: sha256Buffer(encBuf),
            bundleSize: encBuf.length,
            uploadedBy: config.deviceName || 'device',
            uploadedAt: Date.now(),
          };
          manifestDirty = true;
          stats.pushed += 1;
          onLog('success', `[GitHub] → 加密上传成功: ${item.title} (${(encBuf.length / 1024).toFixed(1)} KB)`);
        } catch (err) {
          stats.errors.push(`上传 ${item.title} 失败: ${err.message}`);
          onLog('error', `[GitHub] 上传 ${item.title} 失败: ${err.message}`);
        }
        completed += 1;
      }
    }

    // 3. Commit updated encrypted manifest (with 409 conflict retry)
    if (manifestDirty) {
      onProgress({
        peerId: stats.peerId,
        peerName: stats.peerName,
        phase: 'manifest',
        percent: 94,
        message: '正在更新云端加密索引清单...',
      });

      const writeManifest = async (baseMap, baseSha) => {
        const merged = { ...baseMap };
        for (const [id, entry] of Object.entries(updatedCloudMap)) {
          const prev = merged[id];
          if (!prev || (entry.lastModifiedMs || 0) >= (prev.lastModifiedMs || 0)) {
            merged[id] = entry;
          }
        }
        const manifestObj = {
          version: 1,
          updatedAt: Date.now(),
          updatedByDevice: config.deviceName || 'device',
          conversations: merged,
        };
        const encManifest = encryptBuffer(Buffer.from(JSON.stringify(manifestObj), 'utf8'), keys.aesKey);
        await this._putFileBuffer(
          token,
          owner,
          repo,
          branch,
          manifestPath,
          encManifest,
          `sync: update manifest (${Object.keys(merged).length} chats) from ${config.deviceName || 'device'}`,
          baseSha
        );
        return Object.keys(merged).length;
      };

      try {
        await writeManifest(remote.data.conversations, remote.sha);
      } catch (err) {
        if (err.status === 409) {
          onLog('warn', '[GitHub] 检测到云端清单并发更新，正在自动合并重试...');
          const latest = await this.fetchCloudManifest(config);
          await writeManifest(latest.data.conversations, latest.sha);
        } else {
          throw err;
        }
      }
    }

    const summaryMsg = `GitHub 云端同步完成：拉取 ${stats.pulled} 个，推送 ${stats.pushed} 个，一致 ${stats.skipped} 个`;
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
