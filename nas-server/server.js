const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SERVICE_NAME = 'antigravity-nas-vault';
const SERVICE_VERSION = '1.4.0';
const NS_RE = /^[a-f0-9]{16,64}$/;
const KEY_RE = /^(bundles|blobs)\/[a-zA-Z0-9._-]+$/;

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function safeTokenEquals(provided, expected) {
  const a = crypto.createHash('sha256').update(String(provided || ''), 'utf8').digest();
  const b = crypto.createHash('sha256').update(String(expected || ''), 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, status, obj, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error('payload_too_large');
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        const err = new Error('invalid_json');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', (err) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
    req.on('aborted', () => {
      if (aborted) return;
      aborted = true;
      const err = new Error('request_aborted');
      err.status = 400;
      reject(err);
    });
  });
}

function getDiskStats(dirPath) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const s = fs.statfsSync(dirPath);
      return {
        diskFreeBytes: Number(s.bavail) * Number(s.bsize),
        diskTotalBytes: Number(s.blocks) * Number(s.bsize),
      };
    }
  } catch {}
  return { diskFreeBytes: null, diskTotalBytes: null };
}

function ensureVaultId(dataDir) {
  const idPath = path.join(dataDir, '.vault_id');
  try {
    if (fs.existsSync(idPath)) {
      const existing = fs.readFileSync(idPath, 'utf8').trim();
      if (existing) return existing;
    }
  } catch {}
  const newId = crypto.randomUUID();
  const tmpPath = `${idPath}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, `${newId}\n`, 'utf8');
  fs.renameSync(tmpPath, idPath);
  return newId;
}

function ensureCliAccessToken(dataDir) {
  const envToken = String(process.env.ACCESS_TOKEN || '').trim();
  if (envToken) return envToken;

  const tokenFile = path.join(dataDir, '.access_token');
  try {
    if (fs.existsSync(tokenFile)) {
      const existing = fs.readFileSync(tokenFile, 'utf8').trim();
      if (existing) return existing;
    }
  } catch {}
  const generated = crypto.randomBytes(16).toString('hex');
  const tmpPath = `${tokenFile}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, `${generated}\n`, 'utf8');
  fs.renameSync(tmpPath, tokenFile);
  return generated;
}

function validateNamespace(ns) {
  const s = String(ns || '');
  return NS_RE.test(s) ? s : null;
}

function resolveSafeObjectPath(nsDir, rawKey) {
  const key = String(rawKey || '');
  if (!KEY_RE.test(key)) return null;
  const parts = key.split('/');
  if (parts.length !== 2) return null;
  const fileName = parts[1];
  if (!fileName || fileName === '.' || fileName === '..' || fileName.includes('..')) {
    return null;
  }
  const baseDir = path.resolve(nsDir);
  const resolved = path.resolve(baseDir, parts[0], fileName);
  if (!resolved.startsWith(baseDir + path.sep)) return null;
  return { key, filePath: resolved };
}

function readManifestMeta(nsDir) {
  const manifestPath = path.join(nsDir, 'manifest.enc');
  const metaPath = path.join(nsDir, 'manifest.meta.json');
  const exists = fs.existsSync(manifestPath);
  if (!exists) {
    return { exists: false, version: 0, sha256: '', manifestPath, metaPath };
  }
  try {
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const version = Number(meta && meta.version) || 1;
      const sha256 = (meta && meta.sha256) || '';
      return { exists: true, version, sha256, manifestPath, metaPath };
    }
  } catch {}
  // Fallback if manifest.enc exists without meta file
  try {
    const buf = fs.readFileSync(manifestPath);
    return { exists: true, version: 1, sha256: sha256Hex(buf), manifestPath, metaPath };
  } catch {
    return { exists: false, version: 0, sha256: '', manifestPath, metaPath };
  }
}

function listNamespaceKeys(nsDir) {
  const keys = [];
  for (const sub of ['bundles', 'blobs']) {
    const subDir = path.join(nsDir, sub);
    if (!fs.existsSync(subDir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(subDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const candidate = `${sub}/${entry.name}`;
      if (KEY_RE.test(candidate)) {
        keys.push(candidate);
      }
    }
  }
  keys.sort();
  return keys;
}

function unlinkQuiet(filePath) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {}
}

/**
 * Zero-dependency Antigravity Private NAS Vault HTTP Server.
 * - Stores ONLY client-side AES-256-GCM encrypted ciphertext (`manifest.enc`, `bundles/*`, `blobs/*`).
 * - Streams binary objects directly to disk via temp file + atomic `fs.renameSync` to stay within 128MB RAM.
 * - Serializes manifest updates per namespace with optimistic locking (`expectedVersion` -> 409 Conflict).
 */
function createNasVaultServer(options = {}) {
  const port =
    options.port !== undefined && options.port !== null
      ? Number(options.port)
      : Number(process.env.PORT || 19530);
  const host = options.host || process.env.HOST || '0.0.0.0';
  const dataDir = path.resolve(options.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const accessToken = String(options.accessToken !== undefined ? options.accessToken : process.env.ACCESS_TOKEN || '').trim();
  const maxObjectBytes = Number(options.maxObjectBytes || process.env.MAX_OBJECT_BYTES || 32 * 1024 * 1024);
  const maxManifestJsonBytes = Number(options.maxManifestJsonBytes || 16 * 1024 * 1024);
  const onLog =
    typeof options.onLog === 'function' ? options.onLog : (msg) => console.log(`[NAS-Vault] ${msg}`);

  const tmpRoot = path.join(dataDir, '.tmp');
  const vaultsRoot = path.join(dataDir, 'vault');
  fs.mkdirSync(tmpRoot, { recursive: true });
  fs.mkdirSync(vaultsRoot, { recursive: true });

  const vaultId = ensureVaultId(dataDir);

  // Per-namespace async mutex for strictly serialized manifest commits
  const nsLocks = new Map();
  function withNamespaceLock(ns, fn) {
    const prev = nsLocks.get(ns) || Promise.resolve();
    const run = prev.then(fn, fn);
    nsLocks.set(
      ns,
      run.then(
        () => {},
        () => {}
      )
    );
    return run;
  }

  function checkAuth(req) {
    if (!accessToken) return true;
    const authHeader = String(req.headers.authorization || '');
    const m = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    return safeTokenEquals(m[1].trim(), accessToken);
  }

  function getNsDir(ns) {
    return path.join(vaultsRoot, ns);
  }

  function handlePutObject(req, res, nsDir, objectKey) {
    const safeObj = resolveSafeObjectPath(nsDir, objectKey);
    if (!safeObj) {
      return sendJson(res, 400, { error: 'invalid_object_key' });
    }

    const expectedShaHeader = String(req.headers['x-content-sha256'] || '')
      .trim()
      .toLowerCase();
    if (expectedShaHeader && !/^[a-f0-9]{64}$/.test(expectedShaHeader)) {
      return sendJson(res, 400, { error: 'invalid_sha256_header' });
    }

    fs.mkdirSync(tmpRoot, { recursive: true });
    const tmpPath = path.join(tmpRoot, `${crypto.randomUUID()}.tmp`);
    const ws = fs.createWriteStream(tmpPath);
    const hash = crypto.createHash('sha256');
    let receivedBytes = 0;
    let settled = false;

    const fail = (status, errObj) => {
      if (settled) return;
      settled = true;
      try {
        ws.destroy();
      } catch {}
      unlinkQuiet(tmpPath);
      sendJson(res, status, errObj);
    };

    ws.on('error', (err) => {
      fail(500, { error: 'disk_write_failed', detail: err.message });
    });

    req.on('aborted', () => {
      fail(400, { error: 'upload_aborted' });
    });

    req.on('error', (err) => {
      fail(400, { error: 'upload_stream_error', detail: err.message });
    });

    req.on('data', (chunk) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxObjectBytes) {
        fail(413, { error: 'object_too_large', maxObjectBytes });
        req.resume();
        return;
      }
      hash.update(chunk);
      if (!ws.write(chunk)) {
        req.pause();
        ws.once('drain', () => {
          if (!settled) req.resume();
        });
      }
    });

    req.on('end', () => {
      if (settled) return;
      ws.end(() => {
        if (settled) return;
        const actualSha256 = hash.digest('hex');
        if (expectedShaHeader && actualSha256 !== expectedShaHeader) {
          unlinkQuiet(tmpPath);
          settled = true;
          return sendJson(res, 400, {
            error: 'sha256_mismatch',
            expected: expectedShaHeader,
            actual: actualSha256,
          });
        }
        try {
          fs.mkdirSync(path.dirname(safeObj.filePath), { recursive: true });
          fs.renameSync(tmpPath, safeObj.filePath);
          settled = true;
          return sendJson(res, 200, {
            ok: true,
            key: safeObj.key,
            size: receivedBytes,
            sha256: actualSha256,
          });
        } catch (err) {
          unlinkQuiet(tmpPath);
          settled = true;
          return sendJson(res, 500, { error: 'commit_failed', detail: err.message });
        }
      });
    });
  }

  function handleGetObject(res, nsDir, objectKey) {
    const safeObj = resolveSafeObjectPath(nsDir, objectKey);
    if (!safeObj) {
      return sendJson(res, 400, { error: 'invalid_object_key' });
    }
    let st;
    try {
      st = fs.statSync(safeObj.filePath);
      if (!st.isFile()) return sendJson(res, 404, { error: 'not_found' });
    } catch {
      return sendJson(res, 404, { error: 'not_found' });
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
    });
    const rs = fs.createReadStream(safeObj.filePath);
    rs.on('error', () => {
      if (!res.headersSent) sendJson(res, 500, { error: 'read_failed' });
      else res.destroy();
    });
    rs.pipe(res);
  }

  function handleDeleteObject(res, nsDir, objectKey) {
    const safeObj = resolveSafeObjectPath(nsDir, objectKey);
    if (!safeObj) {
      return sendJson(res, 400, { error: 'invalid_object_key' });
    }
    try {
      fs.unlinkSync(safeObj.filePath);
      return sendJson(res, 200, { ok: true, deleted: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return sendJson(res, 200, { ok: true, deleted: false });
      }
      return sendJson(res, 500, { error: 'delete_failed', detail: err.message });
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const rawPath = parsedUrl.pathname || '/';
      const method = String(req.method || 'GET').toUpperCase();

      // Reject suspicious raw path characters early
      if (rawPath.includes('\0') || rawPath.includes('\\')) {
        return sendJson(res, 400, { error: 'invalid_path' });
      }

      // Unauthenticated health probe (for Docker HEALTHCHECK)
      if (method === 'GET' && rawPath === '/health') {
        return sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          uptime: process.uptime(),
        });
      }

      // Enforce Bearer authentication on all /api/v1/* endpoints
      if (rawPath.startsWith('/api/v1/')) {
        if (!checkAuth(req)) {
          return sendJson(res, 401, { error: 'unauthorized' });
        }
      }

      if (method === 'GET' && rawPath === '/api/v1/ping') {
        const disk = getDiskStats(dataDir);
        return sendJson(res, 200, {
          ok: true,
          service: SERVICE_NAME,
          version: SERVICE_VERSION,
          serverTime: Date.now(),
          vaultId,
          diskFreeBytes: disk.diskFreeBytes,
          diskTotalBytes: disk.diskTotalBytes,
        });
      }

      // Vault routes: /api/v1/vault/:ns/...
      const vaultMatch = rawPath.match(/^\/api\/v1\/vault\/([^/]+)\/(.+)$/);
      if (vaultMatch) {
        let nsRaw;
        let tailRaw;
        try {
          nsRaw = decodeURIComponent(vaultMatch[1]);
          tailRaw = vaultMatch[2]
            .split('/')
            .map((seg) => decodeURIComponent(seg))
            .join('/');
        } catch {
          return sendJson(res, 400, { error: 'invalid_url_encoding' });
        }

        const ns = validateNamespace(nsRaw);
        if (!ns) {
          return sendJson(res, 400, { error: 'invalid_namespace' });
        }
        const nsDir = getNsDir(ns);

        if (tailRaw === 'manifest' && method === 'GET') {
          const info = readManifestMeta(nsDir);
          if (!info.exists) {
            return sendJson(res, 404, { exists: false, version: 0, vaultId });
          }
          let st;
          try {
            st = fs.statSync(info.manifestPath);
          } catch {
            return sendJson(res, 404, { exists: false, version: 0, vaultId });
          }
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': st.size,
            'X-Manifest-Version': String(info.version),
            'X-Manifest-Sha256': info.sha256,
            'X-Vault-Id': vaultId,
            'Cache-Control': 'no-store',
          });
          const rs = fs.createReadStream(info.manifestPath);
          rs.on('error', () => {
            if (!res.headersSent) sendJson(res, 500, { error: 'read_failed' });
            else res.destroy();
          });
          rs.pipe(res);
          return;
        }

        if (tailRaw === 'manifest' && method === 'POST') {
          let body;
          try {
            body = await readJsonBody(req, maxManifestJsonBytes);
          } catch (err) {
            return sendJson(res, err.status || 400, { error: err.message });
          }

          const expectedVersion = Number(body && body.expectedVersion);
          const manifestBase64 = body && typeof body.manifestBase64 === 'string' ? body.manifestBase64 : '';
          const deleteKeys = Array.isArray(body && body.deleteKeys) ? body.deleteKeys : [];

          if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
            return sendJson(res, 400, { error: 'invalid_expected_version' });
          }
          if (!manifestBase64) {
            return sendJson(res, 400, { error: 'missing_manifest_base64' });
          }

          const manifestBuf = Buffer.from(manifestBase64, 'base64');
          const sha256 = sha256Hex(manifestBuf);

          return await withNamespaceLock(ns, async () => {
            const info = readManifestMeta(nsDir);
            if (expectedVersion !== info.version) {
              return sendJson(res, 409, {
                error: 'manifest_version_conflict',
                currentVersion: info.version,
                vaultId,
              });
            }

            fs.mkdirSync(nsDir, { recursive: true });
            fs.mkdirSync(tmpRoot, { recursive: true });

            const newVersion = info.version + 1;
            const manifestTmp = path.join(tmpRoot, `.manifest.enc.${crypto.randomUUID()}.tmp`);
            const metaTmp = path.join(tmpRoot, `.manifest.meta.${crypto.randomUUID()}.tmp`);
            try {
              fs.writeFileSync(manifestTmp, manifestBuf);
              fs.renameSync(manifestTmp, info.manifestPath);

              const metaObj = {
                version: newVersion,
                sha256,
                size: manifestBuf.length,
                updatedAt: Date.now(),
              };
              fs.writeFileSync(metaTmp, JSON.stringify(metaObj), 'utf8');
              fs.renameSync(metaTmp, info.metaPath);
            } catch (err) {
              unlinkQuiet(manifestTmp);
              unlinkQuiet(metaTmp);
              return sendJson(res, 500, { error: 'manifest_commit_failed', detail: err.message });
            }

            let deleted = 0;
            for (const dk of deleteKeys) {
              const safeObj = resolveSafeObjectPath(nsDir, dk);
              if (!safeObj) continue;
              try {
                fs.unlinkSync(safeObj.filePath);
                deleted += 1;
              } catch {}
            }

            return sendJson(res, 200, {
              ok: true,
              version: newVersion,
              sha256,
              vaultId,
              deleted,
            });
          });
        }

        if (tailRaw === 'list' && method === 'GET') {
          return sendJson(res, 200, { keys: listNamespaceKeys(nsDir), vaultId });
        }

        if (tailRaw === 'exists' && method === 'POST') {
          let body;
          try {
            body = await readJsonBody(req, 4 * 1024 * 1024);
          } catch (err) {
            return sendJson(res, err.status || 400, { error: err.message });
          }
          const reqKeys = Array.isArray(body && body.keys) ? body.keys : [];
          const existing = [];
          for (const k of reqKeys) {
            const safeObj = resolveSafeObjectPath(nsDir, k);
            if (!safeObj) continue;
            if (fs.existsSync(safeObj.filePath)) existing.push(safeObj.key);
          }
          return sendJson(res, 200, { existing });
        }

        if (tailRaw.startsWith('objects/')) {
          const objectKey = tailRaw.slice('objects/'.length);
          if (method === 'PUT') return handlePutObject(req, res, nsDir, objectKey);
          if (method === 'GET') return handleGetObject(res, nsDir, objectKey);
          if (method === 'DELETE') return handleDeleteObject(res, nsDir, objectKey);
        }

        return sendJson(res, 404, { error: 'not_found' });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      onLog(`请求异常: ${err.message}`);
      return sendJson(res, 500, { error: 'internal_error', detail: err.message });
    }
  });

  // Allow long slow-uplink uploads without premature header timeout
  server.requestTimeout = 5 * 60 * 1000;
  server.headersTimeout = 60 * 1000;

  return {
    vaultId,
    dataDir,
    accessToken,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          onLog(
            `NAS 私有云盘服务已启动: http://${host}:${addr.port} | 数据目录: ${dataDir} | VaultID: ${vaultId.slice(0, 8)}...`
          );
          resolve({ port: addr.port, host, vaultId });
        });
      });
    },
    stop() {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

if (require.main === module) {
  const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
  fs.mkdirSync(dataDir, { recursive: true });
  const envProvided = Boolean(String(process.env.ACCESS_TOKEN || '').trim());
  const token = ensureCliAccessToken(dataDir);
  if (!envProvided) {
    console.log(`[NAS-Vault] 未检测到 ACCESS_TOKEN 环境变量，已自动生成并保存至 ${path.join(dataDir, '.access_token')}`);
    console.log(`[NAS-Vault] 当前访问令牌 (ACCESS_TOKEN): ${token}`);
  }
  const srv = createNasVaultServer({ dataDir, accessToken: token });
  srv.start().catch((err) => {
    console.error('[NAS-Vault] 启动失败:', err);
    process.exit(1);
  });
}

module.exports = {
  createNasVaultServer,
  resolveSafeObjectPath,
  validateNamespace,
};
