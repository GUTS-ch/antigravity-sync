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

const DEFAULT_API_BASE = 'https://api.github.com';
const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024; // 2 MB ciphertext (~2.67 MB base64 JSON), avoids GitHub edge slow-body 400/401 drops on slow uplinks
const MAX_SINGLE_CONVERSATION_BYTES = 300 * 1024 * 1024; // Up to 300 MB via automatic chunking
const DEFAULT_REQUEST_TIMEOUT_MS = 60000; // 60s timeout per request to avoid infinite hangs on flaky proxies
const DEFAULT_CONCURRENCY = 4; // Parallel downloads via Git Data API
const DEFAULT_UPLOAD_CONCURRENCY = 2; // Bounded upload concurrency preventing GitHub edge/secondary-rate-limit drops
const MAX_DELTAS_PER_BASE = 15; // Automatically compact into a fresh v2 base snapshot after 15 deltas
const MAX_CUMULATIVE_DELTA_BYTES = 15 * 1024 * 1024;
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
  const detail = rawMsg ? String(rawMsg).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
  if (status === 401) {
    return detail
      ? `GitHub 鉴权失败 (401: ${detail})，请检查 Personal Access Token 或稍后重试`
      : 'GitHub Token 无效或已过期 (401)，请重新检查 Personal Access Token';
  }
  if (status === 403) {
    if (/rate limit|abuse/i.test(detail)) {
      return `触发 GitHub API 速率限制 (403: ${detail})，请稍等几分钟再试`;
    }
    return `GitHub 权限不足 (403)：请确认 Token 已勾选 repo 权限 (${detail})`;
  }
  if (status === 404) {
    return `GitHub 仓库或文件不存在 (404)：${detail}`;
  }
  return `GitHub API 错误 (${status}): ${detail}`;
}

/**
 * Shared async semaphore limiting total in-flight operations across nested callers
 * (prevents CAS-file concurrency x chunk concurrency from multiplying in-flight HTTP requests).
 */
function createConcurrencyLimiter(limit) {
  const max = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];
  const drain = () => {
    while (active < max && queue.length > 0) {
      const { fn, resolve, reject } = queue.shift();
      active += 1;
      Promise.resolve()
        .then(fn)
        .then(
          (val) => {
            active -= 1;
            drain();
            resolve(val);
          },
          (err) => {
            active -= 1;
            drain();
            reject(err);
          }
        );
    }
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      drain();
    });
}

/**
 * Bounded concurrency worker pool preserving output order.
 */
async function runWithConcurrency(items, limit, workerFn) {
  const results = new Array(items.length);
  if (items.length === 0) return results;
  let nextIdx = 0;
  const workers = [];
  const count = Math.max(1, Math.min(limit, items.length));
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

function computeHeadVersionSha256(baseId, baseBundleSha256, deltas) {
  if (!Array.isArray(deltas) || deltas.length === 0) {
    return baseBundleSha256 || '';
  }
  const latest = deltas[deltas.length - 1];
  return sha256Buffer(Buffer.from(`${baseId || ''}:${baseBundleSha256 || ''}:${latest.seq}:${latest.sha256 || ''}`, 'utf8'));
}

function formatSizeShort(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * GitHub Private Repository E2EE Cloud Sync Engine (v1.3.0).
 * - Binary framed v2 bundles (`AGYB`) eliminating JSON+Base64 +33% bloat.
 * - Content-addressed storage (CAS) deduplication for large brain/ attachments (> 64 KB).
 * - SQLite row-level delta sync (`AGYD`) for sub-second incremental continuation sync.
 * - Git Data API parallel blob uploads (`POST /git/blobs`) + single atomic tree commit per checkpoint.
 * - 100% backward compatible with legacy v1.2.x cloud vaults and `/contents/` fallback.
 */
class GitHubCloudSync {
  constructor(options = {}) {
    this.apiBase = (options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '');
    this.fetchFn = options.fetchImpl || getDefaultFetch();
    this.chunkBytes = Number(options.chunkBytes) || DEFAULT_CHUNK_BYTES;
    this.requestTimeoutMs = Number(options.requestTimeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS;
    this.concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_CONCURRENCY);
    this.uploadConcurrency = Math.max(
      1,
      Number(options.uploadConcurrency) || Math.min(this.concurrency, DEFAULT_UPLOAD_CONCURRENCY)
    );
    this.downloadConcurrency = Math.max(1, Number(options.downloadConcurrency) || this.concurrency);
    this.retryBaseDelayMs = Number(options.retryBaseDelayMs) || 1500;
    this.maxDeltasPerBase = Number(options.maxDeltasPerBase) || MAX_DELTAS_PER_BASE;
    this.casMinBytes = options.casMinBytes !== undefined ? Number(options.casMinBytes) : undefined;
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
      'User-Agent': 'Antigravity-Sync/1.3.1',
      ...extra,
    };
  }

  async _fetchWithTimeout(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.requestTimeoutMs);
    try {
      return await this.fetchFn(url, {
        cache: 'no-store',
        credentials: 'omit',
        ...init,
        signal: controller.signal,
      });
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

  async _withRetry(fn, retries = 3, opts = {}) {
    const { retryTransient401 = false } = opts;
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        const isTransientHtml400 = err.status === 400 && Boolean(err.isHtmlEdgeError);
        const isSecondaryRate403 =
          err.status === 403 &&
          (Number(err.retryAfterSec) > 0 || /secondary rate limit|abuse detection/i.test(err.rawMessage || ''));
        const isTransient401 = err.status === 401 && retryTransient401;
        const retryable =
          err.isTimeout ||
          !err.status ||
          err.status >= 500 ||
          err.status === 429 ||
          err.status === 408 ||
          isTransientHtml400 ||
          isSecondaryRate403 ||
          isTransient401;
        if (!retryable || attempt === retries) throw err;
        const delayMs =
          Number(err.retryAfterSec) > 0
            ? Math.min(Number(err.retryAfterSec) * 1000, 30000)
            : Math.min(15000, this.retryBaseDelayMs * Math.pow(2, attempt));
        await new Promise((r) => setTimeout(r, delayMs));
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
    const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : '';
    const retryAfterRaw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    const retryAfterSec = retryAfterRaw && /^\d+$/.test(String(retryAfterRaw).trim()) ? Number(String(retryAfterRaw).trim()) : 0;
    const isHtmlEdgeError = /text\/html/i.test(contentType) || /^\s*(<!doctype|<html)/i.test(text.slice(0, 120));

    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        const titleMatch = text.match(/<title>([^<]+)<\/title>/i);
        json = { message: titleMatch ? titleMatch[1].trim() : text.slice(0, 300) };
      }
    }

    if (!res.ok) {
      const msg = (json && json.message) || `HTTP ${res.status}`;
      const err = new Error(formatFriendlyHttpError(res.status, msg));
      err.status = res.status;
      err.body = json;
      err.rawMessage = msg;
      err.isHtmlEdgeError = isHtmlEdgeError;
      err.retryAfterSec = retryAfterSec;
      throw err;
    }
    return json;
  }

  // ==================== Git Data API Helpers ====================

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
    } catch {}
    return null;
  }

  async _getCommitTreeSha(token, owner, repo, commitSha) {
    if (!commitSha) return null;
    try {
      const commit = await this._apiJson(
        token,
        'GET',
        `/repos/${owner}/${repo}/git/commits/${encodeURIComponent(commitSha)}`
      );
      if (commit && commit.tree && commit.tree.sha) {
        return String(commit.tree.sha);
      }
    } catch {}
    return null;
  }

  async _createGitBlob(token, owner, repo, buf) {
    const res = await this._apiJson(token, 'POST', `/repos/${owner}/${repo}/git/blobs`, {
      content: buf.toString('base64'),
      encoding: 'base64',
    });
    if (!res || !res.sha) {
      throw new Error('GitHub 创建 Git Blob 未返回有效 SHA');
    }
    return String(res.sha);
  }

  async _getGitTreePathsMap(token, owner, repo, treeSha, prefix) {
    if (!treeSha) return null;
    try {
      const res = await this._withRetry(() =>
        this._apiJson(token, 'GET', `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(treeSha)}?recursive=1`)
      );
      if (!res || !Array.isArray(res.tree) || res.truncated) {
        return null;
      }
      const map = new Map();
      const normPrefix = prefix ? `${prefix.replace(/\/+$/, '')}/` : '';
      for (const node of res.tree) {
        if (node && node.type === 'blob' && node.path && node.sha) {
          if (!normPrefix || node.path.startsWith(normPrefix)) {
            map.set(node.path, node.sha);
          }
        }
      }
      return map;
    } catch {
      return null;
    }
  }

  async _commitGitTreeAtomic(token, owner, repo, branch, parentCommitSha, baseTreeSha, additionsMap, deletionsSet, message) {
    const treeEntries = [];
    for (const [filePath, blobSha] of additionsMap.entries()) {
      treeEntries.push({
        path: filePath,
        mode: '100644',
        type: 'blob',
        sha: blobSha,
      });
    }
    for (const delPath of deletionsSet) {
      if (additionsMap.has(delPath)) continue;
      treeEntries.push({
        path: delPath,
        mode: '100644',
        type: 'blob',
        sha: null,
      });
    }
    if (treeEntries.length === 0) {
      return { commitSha: parentCommitSha, treeSha: baseTreeSha };
    }

    const newTree = await this._withRetry(
      () =>
        this._apiJson(token, 'POST', `/repos/${owner}/${repo}/git/trees`, {
          base_tree: baseTreeSha,
          tree: treeEntries,
        }),
      4,
      { retryTransient401: true }
    );

    const newCommit = await this._withRetry(
      () =>
        this._apiJson(token, 'POST', `/repos/${owner}/${repo}/git/commits`, {
          message,
          tree: newTree.sha,
          parents: [parentCommitSha],
        }),
      4,
      { retryTransient401: true }
    );

    await this._withRetry(
      () =>
        this._apiJson(
          token,
          'PATCH',
          `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`,
          { sha: newCommit.sha, force: false }
        ),
      3,
      { retryTransient401: true }
    );

    return { commitSha: newCommit.sha, treeSha: newTree.sha };
  }

  // ==================== Blob & Legacy Contents API Helpers ====================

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
      const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : '';
      const retryAfterRaw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
      const err = new Error(formatFriendlyHttpError(res.status, txt.slice(0, 200)));
      err.status = res.status;
      err.rawMessage = txt.slice(0, 200);
      err.isHtmlEdgeError = /text\/html/i.test(contentType) || /^\s*(<!doctype|<html)/i.test(txt.slice(0, 120));
      err.retryAfterSec = retryAfterRaw && /^\d+$/.test(String(retryAfterRaw).trim()) ? Number(String(retryAfterRaw).trim()) : 0;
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
      const contentType = res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : '';
      const retryAfterRaw = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
      const err = new Error(`下载云端文件失败 (${res.status}): ${txt.slice(0, 200)}`);
      err.status = res.status;
      err.rawMessage = txt.slice(0, 200);
      err.isHtmlEdgeError = /text\/html/i.test(contentType) || /^\s*(<!doctype|<html)/i.test(txt.slice(0, 120));
      err.retryAfterSec = retryAfterRaw && /^\d+$/.test(String(retryAfterRaw).trim()) ? Number(String(retryAfterRaw).trim()) : 0;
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
            map.set(`${dirPath}/${item.name}`, item.sha);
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
      if (!existing || !existing.sha) return false;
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

  // ==================== Public Connection & Manifest Methods ====================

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
    const blobsMap = (data && data.blobs) || {};
    const manifestArray = Object.values(conversationsMap).sort(
      (a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0)
    );

    return {
      sha: meta.sha || null,
      headCommitSha,
      data: {
        version: data.version || 1,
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
        casBlobCount: Object.keys(remote.data.blobs || {}).length,
      },
    };
  }

  // ==================== Full Bidirectional Incremental Cloud Sync ====================

  async syncWithCloud(config, callbacks = {}) {
    const onProgress = typeof callbacks.onProgress === 'function' ? callbacks.onProgress : () => {};
    const onLog = typeof callbacks.onLog === 'function' ? callbacks.onLog : () => {};

    const { owner, repo, fullName } = parseRepoSlug(config.githubRepo);
    const branch = (config.githubBranch || 'main').trim();
    const token = config.githubToken;
    const { keys, vaultDir } = this._getNamespace(config.accountId, config.syncKey);
    const scopeKey = this._getScopeKey(fullName, branch, vaultDir);
    const bundlesDir = `${vaultDir}/bundles`;
    const blobsDir = `${vaultDir}/blobs`;
    const manifestPath = `${vaultDir}/manifest.enc`;
    const scanOpts = {
      includeBrain: config.includeBrain !== false,
      skipLogs: config.skipLogs !== false,
    };

    const stats = {
      peerId: 'github-cloud',
      peerName: `GitHub 云端 (${fullName})`,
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
      percent: 5,
      message: `正在连接 GitHub (${fullName}) 比对云端清单...`,
    });

    const localManifest = scanConversations(config.dataDir, scanOpts);
    const localMap = new Map(localManifest.map((c) => [c.conversationId, c]));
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

    // Lock in baseline for all already-in-sync conversations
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

    // ==================== 2. Pull missing or newer conversations (Delta fast-forward + parallel CAS) ====================
    const effectivePullRef = remote.headCommitSha || branch;
    const remoteBlobsMap = remote.data.blobs || {};

    const downloadExact = async (filePath, gitBlobSha) => {
      if (gitBlobSha) {
        const viaBlob = await this._withRetry(() => this._getBlobRawBuffer(token, owner, repo, gitBlobSha), 4, {
          retryTransient401: true,
        });
        if (viaBlob) return viaBlob;
      }
      return await this._withRetry(
        () => this._getFileRawBuffer(token, owner, repo, effectivePullRef, filePath),
        4,
        { retryTransient401: true }
      );
    };

    const downloadEncryptedDescriptor = async (desc, label, forceFreshBlobLookup = false, onChunkDone = null) => {
      if (Array.isArray(desc.chunks) && desc.chunks.length > 0) {
        const chunkShas = Array.isArray(desc.chunkGitShas) ? desc.chunkGitShas : [];
        let doneCount = 0;
        const partBuffers = await runWithConcurrency(desc.chunks, this.downloadConcurrency, async (partPath, i) => {
          let blobSha = chunkShas[i] || null;
          if (forceFreshBlobLookup && !blobSha) {
            const meta = await this._withRetry(() =>
              this._getFileMeta(token, owner, repo, effectivePullRef, partPath)
            );
            blobSha = meta && meta.sha ? meta.sha : null;
          }
          const partBuf = await downloadExact(partPath, blobSha);
          if (!partBuf) {
            throw new Error(`云端缺少分片 ${i + 1}/${desc.chunks.length} (${label})`);
          }
          doneCount += 1;
          if (onChunkDone) onChunkDone(doneCount, desc.chunks.length);
          return partBuf;
        });
        return Buffer.concat(partBuffers);
      }

      const filePath = desc.path;
      let blobSha = desc.gitSha || null;
      if (forceFreshBlobLookup && !blobSha) {
        const meta = await this._withRetry(() =>
          this._getFileMeta(token, owner, repo, effectivePullRef, filePath)
        );
        blobSha = meta && meta.sha ? meta.sha : null;
      }
      const encBuf = await downloadExact(filePath, blobSha);
      if (!encBuf) {
        throw new Error(`云端找不到加密数据包 (${label})`);
      }
      return encBuf;
    };

    const downloadAndVerifyEncrypted = async (desc, label, onChunkDone = null) => {
      let encBuf = await downloadEncryptedDescriptor(desc, label, false, onChunkDone);
      if (desc.sha256 && sha256Buffer(encBuf) !== desc.sha256) {
        onLog('warn', `[GitHub] 检测到缓存校验不一致，正在通过 Blob SHA 重新拉取: ${label}`);
        encBuf = await downloadEncryptedDescriptor(desc, label, true, onChunkDone);
      }
      if (desc.sha256 && sha256Buffer(encBuf) !== desc.sha256) {
        throw new Error(`云端加密数据包校验失败 (${label}: SHA-256 不匹配)`);
      }
      return encBuf;
    };

    // Resolve any CAS blobs referenced by `rawBundleBuf` that are NOT already present on local disk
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
              continue; // Reuse existing local media file — 0 bytes downloaded!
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
          throw new Error(`云端清单缺少 CAS 附件元数据 (${sha256.slice(0, 12)})`);
        }
        const desc = {
          path: meta.path || `${blobsDir}/${sha256}.agyenc`,
          gitSha: meta.gitSha || null,
          chunks: meta.chunks || null,
          chunkGitShas: meta.chunkGitShas || null,
          sha256: meta.encSha256 || null,
        };
        const encBlob = await downloadAndVerifyEncrypted(desc, `附件 ${sha256.slice(0, 8)}`);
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
        message: `(${completed + 1}/${totalTasks}) 正在从 GitHub 拉取: ${item.title}`,
      });
      try {
        const id = item.conversationId;
        const deltas = Array.isArray(item.deltas) ? item.deltas : [];
        const localItem = localMap.get(id);
        const baseline = syncState[id];
        const localMeta = loadConvSyncMeta(config.dataDir, scopeKey, id);
        const localDbPath = path.join(config.dataDir, 'conversations', `${id}.db`);

        // Determine if we can fast-forward pull ONLY the missing deltas!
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
            // Download all missing deltas in parallel, then apply sequentially in strict seq order
            const encDeltas = await runWithConcurrency(pendingDeltas, this.downloadConcurrency, async (d) => {
              const enc = await downloadAndVerifyEncrypted(
                {
                  path: d.path,
                  gitSha: d.gitSha || null,
                  chunks: d.chunks || null,
                  chunkGitShas: d.chunkGitShas || null,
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
                `[GitHub] 增量快进条件不匹配 (${item.title}: ${deltaErr.message})，自动回退为完整基线拉取`
              );
              usedDeltaPull = false;
              totalPulledBytes = 0;
            } else {
              throw deltaErr;
            }
          }
        }

        if (!usedDeltaPull) {
          // Full Pull: download Base Snapshot (parallel chunks) + all Deltas (parallel), then apply in order
          const baseDesc = {
            path: item.bundlePath || `${bundlesDir}/${id}.agyenc`,
            gitSha: item.bundleGitSha || null,
            chunks: item.bundleChunks || null,
            chunkGitShas: item.bundleChunkGitShas || null,
            sha256: item.baseBundleSha256 || (deltas.length === 0 ? item.bundleSha256 : null),
          };

          const baseEnc = await downloadAndVerifyEncrypted(baseDesc, item.title, (done, tot) => {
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
              const enc = await downloadAndVerifyEncrypted(
                {
                  path: d.path,
                  gitSha: d.gitSha || null,
                  chunks: d.chunks || null,
                  chunkGitShas: d.chunkGitShas || null,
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

        // Persist post-import local hash + post-rewrite SQLite row digests & brain hashes!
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
          deleteConvSyncMeta(config.dataDir, id);
        }

        stats.pulled += 1;
        const modeTag = usedDeltaPull ? `⚡ 增量拉取 ${pendingDeltas.length} 步` : '拉取并合并';
        const healNote = totalRepaired > 0 ? `（已自动无损修复 ${totalRepaired} 处旧版 Protobuf 损坏）` : '';
        onLog('success', `[GitHub] ← ${modeTag}成功: ${item.title} (${formatSizeShort(totalPulledBytes)})${healNote}`);
        if (lastSummaryWarning) {
          onLog(
            'warn',
            `[GitHub] ⚠️ 摘要库写入受锁 (${item.title}): ${lastSummaryWarning}，建议重启 Antigravity 后再次同步以刷新列表`
          );
        }
      } catch (err) {
        stats.errors.push(`拉取 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 拉取 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 3. Prepare remote mutations (Git Data API atomic batching + fallback) ====================
    const needRemoteMutations = plan.toPush.length > 0 || plan.toDeleteRemote.length > 0;
    let currentHeadCommitSha = remote.headCommitSha || null;
    let currentBaseTreeSha = null;
    let useGitDataApi = false;

    if (needRemoteMutations && currentHeadCommitSha) {
      currentBaseTreeSha = await this._getCommitTreeSha(token, owner, repo, currentHeadCommitSha);
      if (currentBaseTreeSha) {
        useGitDataApi = true;
      }
    }

    // Discover existing remote files in vaultDir (1 single recursive tree API call in Git Data API mode!)
    let existingPathsMap = new Map();
    if (needRemoteMutations) {
      if (useGitDataApi) {
        const treeMap = await this._getGitTreePathsMap(token, owner, repo, currentBaseTreeSha, vaultDir);
        if (treeMap) {
          existingPathsMap = treeMap;
        } else {
          const bMap = await this._listDirectoryShaMap(token, owner, repo, branch, bundlesDir);
          const casMap = await this._listDirectoryShaMap(token, owner, repo, branch, blobsDir);
          existingPathsMap = new Map([...bMap.entries(), ...casMap.entries()]);
        }
      } else {
        const bMap = await this._listDirectoryShaMap(token, owner, repo, branch, bundlesDir);
        const casMap = await this._listDirectoryShaMap(token, owner, repo, branch, blobsDir);
        existingPathsMap = new Map([...bMap.entries(), ...casMap.entries()]);
      }
    }

    let updatedCloudMap = { ...remote.data.conversations };
    let updatedTombstones = { ...(remote.data.tombstones || {}) };
    let updatedBlobs = { ...(remote.data.blobs || {}) };
    const pushedInThisRun = new Set();
    const deletedInThisRun = new Set();
    const addedBlobsInThisRun = new Map(); // sha256 -> blobMeta

    // Pending atomic commit staging queues (flushed together at each checkpoint!)
    const pendingTreeAdditions = new Map(); // fullPath -> gitBlobSha
    const pendingTreeDeletions = new Set(); // fullPath
    const pendingLocalCommits = []; // { id, syncStateEntry, convSyncMeta, deleted }

    let currentManifestSha = remote.sha;
    let manifestDirty = false;
    let pendingUploadedBytes = 0;

    // Shared upload concurrency semaphore (prevents nested CAS x chunk concurrency explosion!)
    const uploadLimit = createConcurrencyLimiter(useGitDataApi ? this.uploadConcurrency : 1);

    // Upload a single buffer into a scoped staging map (so failed conversations NEVER pollute pendingTreeAdditions!)
    const uploadSingleObject = async (filePath, buf, commitMsg, stageAdditions = pendingTreeAdditions, stageDeletions = pendingTreeDeletions) => {
      return await uploadLimit(async () => {
        if (useGitDataApi) {
          const blobSha = await this._withRetry(() => this._createGitBlob(token, owner, repo, buf), 4, {
            retryTransient401: true,
          });
          stageAdditions.set(filePath, blobSha);
          stageDeletions.delete(filePath);
          return blobSha;
        }
        const existingSha = existingPathsMap.get(filePath) || null;
        const newSha = await this._withRetry(
          () => this._putFileBuffer(token, owner, repo, branch, filePath, buf, commitMsg, existingSha),
          4,
          { retryTransient401: true }
        );
        if (newSha) existingPathsMap.set(filePath, newSha);
        return newSha;
      });
    };

    // Upload an encrypted buffer (auto-chunking > 2 MB with bounded parallel workers!)
    const uploadEncryptedPayload = async (
      basePrefixPath,
      encBuf,
      label,
      onChunkDone = null,
      stageAdditions = pendingTreeAdditions,
      stageDeletions = pendingTreeDeletions
    ) => {
      if (encBuf.length <= this.chunkBytes) {
        const singlePath = `${basePrefixPath}.agyenc`;
        const gitSha = await uploadSingleObject(
          singlePath,
          encBuf,
          `sync: upload ${label} from ${config.deviceName || 'device'}`,
          stageAdditions,
          stageDeletions
        );
        return {
          path: singlePath,
          gitSha,
          chunks: null,
          chunkGitShas: null,
          keepPaths: [singlePath],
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
          path: `${basePrefixPath}.part${partIdx}.agyenc`,
          buf: encBuf.subarray(start, end),
        });
      }

      let doneCount = 0;
      const chunkShas = await runWithConcurrency(
        chunkDefs,
        useGitDataApi ? this.uploadConcurrency : 1,
        async (chunk) => {
          const sha = await uploadSingleObject(
            chunk.path,
            chunk.buf,
            `sync: upload ${label} part ${chunk.idx + 1}/${totalChunks} from ${config.deviceName || 'device'}`,
            stageAdditions,
            stageDeletions
          );
          doneCount += 1;
          if (onChunkDone) onChunkDone(doneCount, totalChunks);
          return sha;
        }
      );

      const chunkPaths = chunkDefs.map((c) => c.path);
      return {
        path: null,
        gitSha: null,
        chunks: chunkPaths,
        chunkGitShas: chunkShas,
        keepPaths: chunkPaths,
      };
    };

    // Queue deletion of obsolete bundle/delta files for a conversation
    const queueObsoleteConvFilesDeletion = async (
      convId,
      keepPathsSet,
      reasonLabel,
      stageAdditions = pendingTreeAdditions,
      stageDeletions = pendingTreeDeletions
    ) => {
      const prefix = `${bundlesDir}/${convId}.`;
      for (const [fullPath, sha] of [...existingPathsMap.entries()]) {
        if (!fullPath.startsWith(prefix)) continue;
        if (keepPathsSet && keepPathsSet.has(fullPath)) continue;
        if (useGitDataApi) {
          stageAdditions.delete(fullPath);
          stageDeletions.add(fullPath);
        } else {
          try {
            await this._withRetry(() =>
              this._deleteFile(
                token,
                owner,
                repo,
                branch,
                fullPath,
                `sync: ${reasonLabel} ${path.posix.basename(fullPath)} from ${config.deviceName || 'device'}`,
                sha
              )
            );
            existingPathsMap.delete(fullPath);
          } catch (err) {
            onLog('warn', `[GitHub] 清理旧文件 ${path.posix.basename(fullPath)} 时出错: ${err.message}`);
          }
        }
      }
    };

    // Compute unreferenced CAS blobs against a merged conversations map (safe GC!)
    const collectReferencedCasHashes = (convMap) => {
      const referenced = new Set();
      for (const entry of Object.values(convMap)) {
        if (entry && Array.isArray(entry.casBlobRefs)) {
          for (const h of entry.casBlobRefs) referenced.add(h);
        }
      }
      return referenced;
    };

    const flushPendingLocalState = () => {
      for (const rec of pendingLocalCommits) {
        if (rec.deleted) {
          delete syncState[rec.id];
          deleteConvSyncMeta(config.dataDir, rec.id);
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
      if (!manifestDirty && pendingTreeAdditions.size === 0 && pendingTreeDeletions.size === 0) return;
      if (isFinal) {
        onProgress({
          peerId: stats.peerId,
          peerName: stats.peerName,
          phase: 'manifest',
          percent: 95,
          message: '正在原子提交云端索引与变更...',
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

        // Safe CAS orphan garbage collection: ONLY delete blobs with refcount === 0 in the FINAL merged map
        const referenced = collectReferencedCasHashes(merged);
        const orphanBlobPaths = [];
        for (const [h, bmeta] of Object.entries(mergedBlobs)) {
          if (!referenced.has(h)) {
            delete mergedBlobs[h];
            if (bmeta && bmeta.path) orphanBlobPaths.push(bmeta.path);
            if (bmeta && Array.isArray(bmeta.chunks)) orphanBlobPaths.push(...bmeta.chunks);
          }
        }

        const manifestObj = {
          version: 2,
          updatedAt: now,
          updatedByDevice: config.deviceName || 'device',
          conversations: merged,
          tombstones: mergedTombs,
          blobs: mergedBlobs,
        };
        return { manifestObj, orphanBlobPaths, merged, mergedTombs, mergedBlobs };
      };

      if (useGitDataApi) {
        const runAtomicCommit = async (baseMap, baseTombstones, baseBlobs, parentSha, baseTreeSha, liveTreePaths) => {
          const { manifestObj, orphanBlobPaths, merged, mergedTombs, mergedBlobs } = buildMergedManifestState(
            baseMap,
            baseTombstones,
            baseBlobs
          );
          const encManifest = encryptBuffer(Buffer.from(JSON.stringify(manifestObj), 'utf8'), keys.aesKey);
          const manifestBlobSha = await this._withRetry(
            () => this._createGitBlob(token, owner, repo, encManifest),
            4,
            { retryTransient401: true }
          );

          const commitAdditions = new Map(pendingTreeAdditions);
          commitAdditions.set(manifestPath, manifestBlobSha);

          // Only emit sha: null deletions for paths that actually exist in `baseTreeSha` (prevents GitHub 422 errors!)
          const commitDeletions = new Set();
          for (const dp of pendingTreeDeletions) {
            if (!commitAdditions.has(dp) && (!liveTreePaths || liveTreePaths.has(dp))) {
              commitDeletions.add(dp);
            }
          }
          for (const op of orphanBlobPaths) {
            if (!commitAdditions.has(op) && (!liveTreePaths || liveTreePaths.has(op))) {
              commitDeletions.add(op);
            }
          }

          const commitRes = await this._commitGitTreeAtomic(
            token,
            owner,
            repo,
            branch,
            parentSha,
            baseTreeSha,
            commitAdditions,
            commitDeletions,
            `sync: update ${Object.keys(merged).length} chats (${stats.pushed}↑ ${stats.deletedRemote}🗑) from ${config.deviceName || 'device'}`
          );

          for (const dp of commitDeletions) existingPathsMap.delete(dp);
          for (const [ap, asha] of commitAdditions.entries()) existingPathsMap.set(ap, asha);
          return {
            commitSha: commitRes.commitSha,
            treeSha: commitRes.treeSha,
            manifestSha: manifestBlobSha,
            merged,
            mergedTombs,
            mergedBlobs,
          };
        };

        try {
          const res = await runAtomicCommit(
            remote.data.conversations,
            remote.data.tombstones,
            remote.data.blobs,
            currentHeadCommitSha,
            currentBaseTreeSha,
            existingPathsMap
          );
          currentHeadCommitSha = res.commitSha;
          currentBaseTreeSha = res.treeSha;
          currentManifestSha = res.manifestSha;
          remote.data.conversations = res.merged;
          remote.data.tombstones = res.mergedTombs;
          remote.data.blobs = res.mergedBlobs;
          updatedCloudMap = { ...res.merged };
          updatedTombstones = { ...res.mergedTombs };
          updatedBlobs = { ...res.mergedBlobs };
        } catch (err) {
          if (err.status === 409 || err.status === 422) {
            onLog('warn', '[GitHub] 检测到云端分支并发更新，正在自动合并树并重试提交（无需重传数据块）...');
            const latest = await this.fetchCloudManifest(config);
            const latestHead = latest.headCommitSha || (await this._getBranchHeadSha(token, owner, repo, branch));
            const latestTree = await this._getCommitTreeSha(token, owner, repo, latestHead);
            let latestTreePaths = await this._getGitTreePathsMap(token, owner, repo, latestTree, vaultDir);
            if (!latestTreePaths) {
              const bMap = await this._listDirectoryShaMap(token, owner, repo, branch, bundlesDir);
              const casMap = await this._listDirectoryShaMap(token, owner, repo, branch, blobsDir);
              latestTreePaths = new Map([...bMap.entries(), ...casMap.entries()]);
            }
            existingPathsMap = latestTreePaths;
            const res = await runAtomicCommit(
              latest.data.conversations,
              latest.data.tombstones,
              latest.data.blobs,
              latestHead,
              latestTree,
              latestTreePaths
            );
            currentHeadCommitSha = res.commitSha;
            currentBaseTreeSha = res.treeSha;
            currentManifestSha = res.manifestSha;
            remote.data.conversations = res.merged;
            remote.data.tombstones = res.mergedTombs;
            remote.data.blobs = res.mergedBlobs;
            updatedCloudMap = { ...res.merged };
            updatedTombstones = { ...res.mergedTombs };
            updatedBlobs = { ...res.mergedBlobs };
          } else {
            throw err;
          }
        }

        pendingTreeAdditions.clear();
        pendingTreeDeletions.clear();
        pushedInThisRun.clear();
        deletedInThisRun.clear();
        addedBlobsInThisRun.clear();
        pendingUploadedBytes = 0;
        manifestDirty = false;
        flushPendingLocalState();
        return;
      }

      // Legacy `/contents/` fallback commit path (e.g. brand-new empty repo or limited mock API)
      const writeManifestContents = async (baseMap, baseTombstones, baseBlobs, baseSha) => {
        const { manifestObj, orphanBlobPaths, merged, mergedTombs, mergedBlobs } = buildMergedManifestState(
          baseMap,
          baseTombstones,
          baseBlobs
        );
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
        for (const op of orphanBlobPaths) {
          const oSha = existingPathsMap.get(op) || null;
          if (!oSha) continue;
          try {
            await this._withRetry(() =>
              this._deleteFile(token, owner, repo, branch, op, `sync: gc orphan blob from ${config.deviceName || 'device'}`, oSha)
            );
            existingPathsMap.delete(op);
          } catch {}
        }
        return { newSha, merged, mergedTombs, mergedBlobs };
      };

      try {
        const res = await writeManifestContents(
          remote.data.conversations,
          remote.data.tombstones,
          remote.data.blobs,
          currentManifestSha
        );
        currentManifestSha = res.newSha;
        remote.data.conversations = res.merged;
        remote.data.tombstones = res.mergedTombs;
        remote.data.blobs = res.mergedBlobs;
        updatedCloudMap = { ...res.merged };
        updatedTombstones = { ...res.mergedTombs };
        updatedBlobs = { ...res.mergedBlobs };
      } catch (err) {
        if (err.status === 409) {
          onLog('warn', '[GitHub] 检测到云端清单并发更新，正在自动合并重试...');
          const latest = await this.fetchCloudManifest(config);
          const res = await writeManifestContents(
            latest.data.conversations,
            latest.data.tombstones,
            latest.data.blobs,
            latest.sha
          );
          currentManifestSha = res.newSha;
          remote.data.conversations = res.merged;
          remote.data.tombstones = res.mergedTombs;
          remote.data.blobs = res.mergedBlobs;
          updatedCloudMap = { ...res.merged };
          updatedTombstones = { ...res.mergedTombs };
          updatedBlobs = { ...res.mergedBlobs };
        } else {
          throw err;
        }
      }

      pushedInThisRun.clear();
      deletedInThisRun.clear();
      addedBlobsInThisRun.clear();
      pendingUploadedBytes = 0;
      manifestDirty = false;
      flushPendingLocalState();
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
        await queueObsoleteConvFilesDeletion(item.conversationId, null, 'delete bundle');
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
        onLog('info', `[GitHub] 🗑️ 已标记从云端同步删除: ${item.title}`);
      } catch (err) {
        stats.errors.push(`删除云端 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 删除云端 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 5. Push missing or newer conversations (CAS dedup + SQLite delta + parallel upload) ====================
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

        // Decide whether SQLite row-level Delta Push is strictly eligible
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
            cumulativeDeltaBytes < MAX_CUMULATIVE_DELTA_BYTES
        );

        const exportRes = exportConversationBundleV2(config.dataDir, id, {
          ...scanOpts,
          useCas: true,
          ...(this.casMinBytes !== undefined ? { casMinBytes: this.casMinBytes } : {}),
          tryDelta: canTryDelta,
          baseConvMeta: canTryDelta ? localMeta : null,
        });

        // Stage per-conversation uploads separately so a mid-upload failure never leaves partial blobs in pendingTreeAdditions
        const itemAdditions = new Map();
        const itemDeletions = new Set();
        const itemNewBlobs = new Map();
        let itemUploadedBytes = 0;

        // 5a. Deduplicate & upload missing CAS blobs (> 64 KB) in parallel!
        const missingCas = [];
        for (const cand of exportRes.casCandidates) {
          const existingBlobMeta = updatedBlobs[cand.sha256];
          const isPathAvailable = (p) => existingPathsMap.has(p) || pendingTreeAdditions.has(p);
          const blobPresentInTree =
            existingBlobMeta &&
            ((existingBlobMeta.path && isPathAvailable(existingBlobMeta.path)) ||
              (Array.isArray(existingBlobMeta.chunks) &&
                existingBlobMeta.chunks.length > 0 &&
                existingBlobMeta.chunks.every((p) => isPathAvailable(p))));
          if (blobPresentInTree) {
            stats.casReused += 1;
            continue;
          }
          missingCas.push(cand);
        }

        if (missingCas.length > 0) {
          let casDone = 0;
          await runWithConcurrency(
            missingCas,
            useGitDataApi ? this.uploadConcurrency : 1,
            async (cand) => {
              const rawBuf = fs.readFileSync(cand.fullPath);
              const { buffer: compBuf, compression } = compressSelective(rawBuf, cand.relPath);
              const encBlob = encryptBuffer(compBuf, keys.aesKey);
              const encSha256 = sha256Buffer(encBlob);

              const upRes = await uploadEncryptedPayload(
                `${blobsDir}/${cand.sha256}`,
                encBlob,
                `cas ${cand.sha256.slice(0, 8)}`,
                null,
                itemAdditions,
                itemDeletions
              );
              const blobMeta = {
                size: cand.size,
                compression,
                encSha256,
                encSize: encBlob.length,
                path: upRes.path,
                gitSha: upRes.gitSha,
                chunks: upRes.chunks,
                chunkGitShas: upRes.chunkGitShas,
              };
              itemNewBlobs.set(cand.sha256, blobMeta);
              itemUploadedBytes += encBlob.length;
              casDone += 1;
              onProgress({
                peerId: stats.peerId,
                peerName: stats.peerName,
                phase: 'push',
                percent: progressPct((casDone / missingCas.length) * 0.4),
                message: `(${completed + 1}/${totalTasks}) 并发上传新附件 ${casDone}/${missingCas.length}: ${item.title}`,
              });
            }
          );
        }

        // 5b. Encrypt & upload the conversation payload (either tiny Delta or v2 Full Base)
        const encBuf = encryptBuffer(exportRes.bundleBuf, keys.aesKey);
        if (encBuf.length > MAX_SINGLE_CONVERSATION_BYTES) {
          throw new Error(
            `加密包体积过大 (${(encBuf.length / 1024 / 1024).toFixed(1)} MB)，超过单对话上限 (300 MB)`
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
            `${bundlesDir}/${id}.delta.${baseTag}.${seqStr}`,
            encBuf,
            `delta ${id.slice(0, 8)} #${nextSeq}`,
            (done, tot) => {
              onProgress({
                peerId: stats.peerId,
                peerName: stats.peerName,
                phase: 'push',
                percent: progressPct(0.4 + (done / tot) * 0.55),
                message: `(${completed + 1}/${totalTasks}) 上传增量分片 ${done}/${tot}: ${item.title}`,
              });
            },
            itemAdditions,
            itemDeletions
          );
          itemUploadedBytes += encBuf.length;

          const newDeltaEntry = {
            seq: nextSeq,
            path: upRes.path,
            gitSha: upRes.gitSha,
            chunks: upRes.chunks,
            chunkGitShas: upRes.chunkGitShas,
            sha256: encSha256,
            size: encBuf.length,
            changedRows: exportRes.changedRowCount,
            deletedRows: exportRes.deletedRowCount,
            uploadedAt: Date.now(),
          };
          const newDeltas = [...existingDeltas, newDeltaEntry];
          const headSha = computeHeadVersionSha256(remoteEntry.baseId, remoteEntry.baseBundleSha256, newDeltas);

          // Union CAS refs across base + all deltas so fresh machines pulling base+deltas never hit GC'd blobs!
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
            bundleGitSha: remoteEntry.bundleGitSha,
            bundleChunks: remoteEntry.bundleChunks,
            bundleChunkGitShas: remoteEntry.bundleChunkGitShas,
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
            `[GitHub] ⚡ 增量上传成功: ${item.title} (${formatSizeShort(encBuf.length)}, ${exportRes.changedRowCount} 行变更${casNote})`
          );
        } else {
          // Full v2 Base Snapshot (fresh upload, upgrade from v1, conflict resolution, or periodic compaction!)
          const newBaseId = crypto.randomUUID();
          const baseTag = newBaseId.slice(0, 8);
          const upRes = await uploadEncryptedPayload(
            `${bundlesDir}/${id}.base.${baseTag}`,
            encBuf,
            `base ${id.slice(0, 8)}`,
            (done, tot) => {
              onProgress({
                peerId: stats.peerId,
                peerName: stats.peerName,
                phase: 'push',
                percent: progressPct(0.4 + (done / tot) * 0.55),
                message: `(${completed + 1}/${totalTasks}) 并发上传分片 ${done}/${tot}: ${item.title}`,
              });
            },
            itemAdditions,
            itemDeletions
          );
          itemUploadedBytes += encBuf.length;

          // Prune all old v1 bundles, old base snapshots, and rolled-up deltas for this conversation
          await queueObsoleteConvFilesDeletion(
            id,
            new Set(upRes.keepPaths),
            'prune obsolete bundle',
            itemAdditions,
            itemDeletions
          );

          newCloudEntry = {
            ...item,
            bundleFormat: 2,
            baseId: newBaseId,
            bundlePath: upRes.path,
            bundleGitSha: upRes.gitSha,
            bundleChunks: upRes.chunks,
            bundleChunkGitShas: upRes.chunkGitShas,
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
            `[GitHub] → 加密上传成功: ${item.title} (${formatSizeShort(encBuf.length)}${chunkNote}${casNote})`
          );
        }

        // All uploads for this conversation succeeded -> atomically merge staged additions/deletions/blobs!
        for (const [ap, asha] of itemAdditions.entries()) {
          pendingTreeAdditions.set(ap, asha);
          pendingTreeDeletions.delete(ap);
        }
        for (const dp of itemDeletions) {
          if (!pendingTreeAdditions.has(dp)) {
            pendingTreeDeletions.add(dp);
          }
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

        // Periodic atomic checkpoint commit so progress is never lost on huge initial syncs
        if (pushesSinceCheckpoint >= 5 || pendingUploadedBytes >= 16 * 1024 * 1024) {
          await commitCheckpoint(false);
          pushesSinceCheckpoint = 0;
        }
      } catch (err) {
        stats.errors.push(`上传 ${item.title} 失败: ${err.message}`);
        onLog('error', `[GitHub] 上传 ${item.title} 失败: ${err.message}`);
      }
      completed += 1;
    }

    // ==================== 6. Final atomic commit & state persist ====================
    if (manifestDirty || pendingTreeAdditions.size > 0 || pendingTreeDeletions.size > 0) {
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
      cloudCount: Object.keys(remote.data.conversations).length,
    };
  }
}

module.exports = {
  GitHubCloudSync,
  parseRepoSlug,
  runWithConcurrency,
};
