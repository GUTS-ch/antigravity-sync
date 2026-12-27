const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { sha256Buffer, sha256File } = require('./crypto');
const {
  rewriteConversationDbPaths,
  rewriteBrainTextFiles,
  rewriteSummaryRecordsInPlace,
  createAntigravityPathTransformer,
} = require('./pathRewriter');
const {
  CAS_MIN_BYTES,
  compressSelective,
  decompressSelective,
  encodeV2Bundle,
  decodeBundleAnyVersion,
} = require('./bundleFormat');
const {
  DeltaMismatchError,
  computeDbRowState,
  exportSqliteDelta,
  applySqliteDeltaToDb,
  deleteConvSyncMeta,
} = require('./rowDigestStore');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const DEFAULT_DATA_DIR = path.join(os.homedir(), '.gemini', 'antigravity');

function getDefaultDataDir() {
  return DEFAULT_DATA_DIR;
}

function safeStat(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

// Dependency / VCS / cache directories inside brain/scratch that should never be synced
const SKIP_BRAIN_DIR_NAMES = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);

const annotationHashCache = new Map();

function getCachedAnnotationHash(annPath, annStat) {
  if (!annStat) return '';
  const prev = annotationHashCache.get(annPath);
  if (prev && prev.size === annStat.size && prev.mtimeMs === annStat.mtimeMs) {
    return prev.hash;
  }
  const annBuf = fs.readFileSync(annPath);
  const hash = computeNormalizedAnnotationHash(annBuf);
  if (annotationHashCache.size > 500) {
    annotationHashCache.clear();
  }
  annotationHashCache.set(annPath, { size: annStat.size, mtimeMs: annStat.mtimeMs, hash });
  return hash;
}

async function getCachedAnnotationHashAsync(annPath, annStat) {
  if (!annStat) return '';
  const prev = annotationHashCache.get(annPath);
  if (prev && prev.size === annStat.size && prev.mtimeMs === annStat.mtimeMs) {
    return prev.hash;
  }
  const annBuf = await fs.promises.readFile(annPath);
  const hash = computeNormalizedAnnotationHash(annBuf);
  if (annotationHashCache.size > 500) {
    annotationHashCache.clear();
  }
  annotationHashCache.set(annPath, { size: annStat.size, mtimeMs: annStat.mtimeMs, hash });
  return hash;
}

function shouldSkipBrainRelPath(relPath, isDir, skipLogs) {
  if (!skipLogs) return false;
  if (isDir) {
    return relPath === '.system_generated/logs/chunks';
  }
  if (
    relPath.startsWith('.system_generated/logs/') &&
    !relPath.startsWith('.system_generated/logs/media/') &&
    (relPath.endsWith('.jsonl') || relPath.startsWith('.system_generated/logs/chunks/'))
  ) {
    return true;
  }
  return false;
}

function collectFilesRecursive(rootDir, opts = {}) {
  const { skipLogs = true, maxFileBytes = 50 * 1024 * 1024 } = opts;
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  function walk(dir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const isDir = entry.isDirectory();
      if (isDir && SKIP_BRAIN_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (shouldSkipBrainRelPath(relPath, isDir, skipLogs)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (isDir) {
        walk(fullPath, relPath);
      } else if (entry.isFile()) {
        const st = safeStat(fullPath);
        if (st && st.size <= maxFileBytes) {
          results.push({ relPath, fullPath, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
  }

  walk(rootDir, '');
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

async function safeStatAsync(filePath) {
  try {
    return await fs.promises.stat(filePath);
  } catch {
    return null;
  }
}

async function collectFilesRecursiveAsync(rootDir, opts = {}) {
  const { skipLogs = true, maxFileBytes = 50 * 1024 * 1024 } = opts;
  const results = [];

  async function walk(dir, relPrefix) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const statTasks = [];
    for (const entry of entries) {
      const isDir = entry.isDirectory();
      if (isDir && SKIP_BRAIN_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (shouldSkipBrainRelPath(relPath, isDir, skipLogs)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (isDir) {
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        statTasks.push(
          safeStatAsync(fullPath).then((st) => {
            if (st && st.size <= maxFileBytes) {
              results.push({ relPath, fullPath, size: st.size, mtimeMs: st.mtimeMs });
            }
          })
        );
      }
    }
    if (statTasks.length > 0) {
      await Promise.all(statTasks);
    }
  }

  await walk(rootDir, '');
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

function computeBrainDigest(files) {
  if (!files || files.length === 0) return '';
  const hash = crypto.createHash('sha256');
  for (const f of files) {
    hash.update(`${f.relPath}:${f.size}:${Math.floor(f.mtimeMs / 1000)}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

/**
 * Compute a stable hash of an annotation `.pbtxt` file, stripping the volatile
 * `last_user_view_time:{...}` field so merely opening/reading a conversation
 * in Antigravity does not trigger unnecessary sync uploads.
 */
function computeNormalizedAnnotationHash(annBuf) {
  if (!annBuf) return '';
  const text = annBuf.toString('utf8');
  const normalized = text
    .replace(/\blast_user_view_time\s*:\s*\{[^}]*\}/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return sha256Buffer(Buffer.from(normalized, 'utf8')).slice(0, 16);
}

/**
 * Read conversation_summaries.db rows as a Map<conversationId, summaryMeta>.
 */
function readSummariesMap(dataDir) {
  const map = new Map();
  if (!DatabaseSync) return map;
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return map;

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, source, project_id, agent_name,
                parent_conversation_id, nesting_depth, last_user_input_time, group_id
         FROM conversation_summaries`
      )
      .all();

    for (const row of rows) {
      const lastModMs = row.last_modified_time ? Date.parse(String(row.last_modified_time)) : 0;
      map.set(String(row.conversation_id), {
        title: String(row.title || ''),
        preview: String(row.preview || ''),
        stepCount: Number(row.step_count || 0),
        lastModifiedTime: row.last_modified_time ? String(row.last_modified_time) : '',
        lastModifiedMs: Number.isNaN(lastModMs) ? 0 : lastModMs,
        workspaceUris: String(row.workspace_uris || ''),
        status: String(row.status || ''),
        source: String(row.source || ''),
        projectId: String(row.project_id || ''),
        agentName: String(row.agent_name || ''),
        parentConversationId: String(row.parent_conversation_id || ''),
        groupId: String(row.group_id || ''),
      });
    }
  } catch {
    // Summary DB may not exist or may be temporarily locked; fall back to file scanning
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
  return map;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

function renameSyncWithRetry(src, dest, maxAttempts = 5) {
  let lastErr;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && i < maxAttempts - 1) {
        sleepSync(250 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function unlinkSyncWithRetry(filePath, maxAttempts = 5) {
  if (!fs.existsSync(filePath)) return;
  let lastErr;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fs.unlinkSync(filePath);
      return;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      lastErr = err;
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') && i < maxAttempts - 1) {
        sleepSync(250 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Scan a single conversation by ID to build its manifest entry (fast O(1) rescan after import/push).
 */
function scanSingleConversation(dataDir = DEFAULT_DATA_DIR, id, options = {}, preloadedSummaries = null) {
  const { includeBrain = true, skipLogs = true } = options;
  const summaries = preloadedSummaries || readSummariesMap(dataDir);

  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const brainDir = path.join(dataDir, 'brain');

  const dbPath = path.join(convDir, `${id}.db`);
  const walPath = path.join(convDir, `${id}.db-wal`);
  const annPath = path.join(annDir, `${id}.pbtxt`);
  const convBrainDir = path.join(brainDir, id);

  const dbStat = safeStat(dbPath);
  const walStat = safeStat(walPath);
  const annStat = safeStat(annPath);
  if (!dbStat && !annStat) return null;

  const brainFiles = includeBrain ? collectFilesRecursive(convBrainDir, { skipLogs }) : [];

  const dbSize = (dbStat ? dbStat.size : 0) + (walStat ? walStat.size : 0);
  const annotationHash = getCachedAnnotationHash(annPath, annStat);
  const brainSize = brainFiles.reduce((acc, f) => acc + f.size, 0);
  const brainDigest = computeBrainDigest(brainFiles);

  const summary = summaries.get(id) || null;
  const brainMaxMtimeMs = brainFiles.length > 0 ? Math.max(...brainFiles.map((f) => f.mtimeMs)) : 0;
  const hasLiveWal = Boolean(walStat && walStat.size > 0);
  const summaryMs = summary && summary.lastModifiedMs ? summary.lastModifiedMs : 0;

  // When conversation_summaries.db has an authoritative timestamp, ignore pure mtime touches
  // on `.db` (SQLite WAL open/close on startup) and `.pbtxt` (`last_user_view_time` on view).
  const lastModifiedMs =
    summaryMs > 0
      ? Math.max(summaryMs, hasLiveWal ? Math.floor(walStat.mtimeMs) : 0, Math.floor(brainMaxMtimeMs))
      : Math.floor(
          Math.max(
            dbStat ? dbStat.mtimeMs : 0,
            walStat ? walStat.mtimeMs : 0,
            annStat ? annStat.mtimeMs : 0,
            brainMaxMtimeMs
          )
        );
  const stepCount = summary ? summary.stepCount : 0;

  const contentHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        id,
        dbSize,
        stepCount,
        annotationHash,
        brainDigest,
        lastModSec: Math.floor(lastModifiedMs / 1000),
      })
    )
    .digest('hex')
    .slice(0, 24);

  return {
    conversationId: id,
    title: (summary && summary.title) || `对话 ${id.slice(0, 8)}`,
    preview: (summary && summary.preview) || '',
    stepCount,
    lastModifiedMs,
    lastModifiedTime: (summary && summary.lastModifiedTime) || new Date(lastModifiedMs || Date.now()).toISOString(),
    dbSize,
    annotationHash,
    brainFileCount: brainFiles.length,
    brainSize,
    brainDigest,
    totalSize: dbSize + (annStat ? annStat.size : 0) + brainSize,
    contentHash,
    hasDb: Boolean(dbStat),
    hasAnnotation: Boolean(annStat),
    hasSummary: Boolean(summary),
  };
}

/**
 * Scan all conversations in an Antigravity data directory and return a manifest array.
 */
function scanConversations(dataDir = DEFAULT_DATA_DIR, options = {}) {
  const summaries = readSummariesMap(dataDir);

  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');

  const ids = new Set();

  if (fs.existsSync(convDir)) {
    for (const name of fs.readdirSync(convDir)) {
      if (name.endsWith('.db')) {
        ids.add(name.slice(0, -3));
      }
    }
  }

  if (fs.existsSync(annDir)) {
    for (const name of fs.readdirSync(annDir)) {
      if (name.endsWith('.pbtxt')) {
        ids.add(name.slice(0, -6));
      }
    }
  }

  for (const id of summaries.keys()) {
    if (ids.has(id)) continue;
    const hasDb = fs.existsSync(path.join(convDir, `${id}.db`));
    const hasAnn = fs.existsSync(path.join(annDir, `${id}.pbtxt`));
    if (hasDb || hasAnn) {
      ids.add(id);
    }
  }

  const manifest = [];
  for (const id of ids) {
    const entry = scanSingleConversation(dataDir, id, options, summaries);
    if (entry) manifest.push(entry);
  }

  manifest.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  return manifest;
}

/**
 * Ultra-fast metadata scan for instant UI startup (~10-15ms):
 * Skips recursive brain/ traversal and uses optional cached display sizes until async full scan completes.
 */
function scanConversationsFast(dataDir = DEFAULT_DATA_DIR, options = {}, cachedMetaMap = null) {
  const { includeBrain = true } = options;
  const summaries = readSummariesMap(dataDir);
  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const ids = new Set();

  if (fs.existsSync(convDir)) {
    for (const name of fs.readdirSync(convDir)) {
      if (name.endsWith('.db')) ids.add(name.slice(0, -3));
    }
  }
  if (fs.existsSync(annDir)) {
    for (const name of fs.readdirSync(annDir)) {
      if (name.endsWith('.pbtxt')) ids.add(name.slice(0, -6));
    }
  }

  const manifest = [];
  for (const id of ids) {
    const dbStat = safeStat(path.join(convDir, `${id}.db`));
    const walStat = safeStat(path.join(convDir, `${id}.db-wal`));
    const annStat = safeStat(path.join(annDir, `${id}.pbtxt`));
    if (!dbStat && !annStat) continue;

    const dbSize = (dbStat ? dbStat.size : 0) + (walStat ? walStat.size : 0);
    const annSize = annStat ? annStat.size : 0;
    const summary = summaries.get(id) || null;
    const cached = cachedMetaMap && cachedMetaMap[id] ? cachedMetaMap[id] : null;
    const brainSize = includeBrain && cached ? Number(cached.brainSize || 0) : 0;
    const brainFileCount = includeBrain && cached ? Number(cached.brainFileCount || 0) : 0;
    const brainDigest = includeBrain && cached ? String(cached.brainDigest || '') : '';
    const hasLiveWal = Boolean(walStat && walStat.size > 0);
    const summaryMs = summary && summary.lastModifiedMs ? summary.lastModifiedMs : 0;
    const cachedModMs = cached ? Number(cached.lastModifiedMs || 0) : 0;

    const lastModifiedMs =
      summaryMs > 0
        ? Math.max(summaryMs, hasLiveWal ? Math.floor(walStat.mtimeMs) : 0, cachedModMs)
        : Math.floor(
            Math.max(
              dbStat ? dbStat.mtimeMs : 0,
              walStat ? walStat.mtimeMs : 0,
              annStat ? annStat.mtimeMs : 0,
              cachedModMs
            )
          );
    const stepCount = summary ? summary.stepCount : 0;

    manifest.push({
      conversationId: id,
      title: (summary && summary.title) || `对话 ${id.slice(0, 8)}`,
      preview: (summary && summary.preview) || '',
      stepCount,
      lastModifiedMs,
      lastModifiedTime: (summary && summary.lastModifiedTime) || new Date(lastModifiedMs || Date.now()).toISOString(),
      dbSize,
      annotationHash: (cached && cached.annotationHash) || '',
      brainFileCount,
      brainSize,
      brainDigest,
      totalSize: dbSize + annSize + brainSize,
      contentHash: '',
      hasDb: Boolean(dbStat),
      hasAnnotation: Boolean(annStat),
      hasSummary: Boolean(summary),
      isQuickEstimate: true,
    });
  }

  manifest.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  return manifest;
}

async function scanSingleConversationAsync(dataDir, id, options, summaries) {
  const { includeBrain = true, skipLogs = true } = options;
  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const brainDir = path.join(dataDir, 'brain');

  const dbPath = path.join(convDir, `${id}.db`);
  const walPath = path.join(convDir, `${id}.db-wal`);
  const annPath = path.join(annDir, `${id}.pbtxt`);
  const convBrainDir = path.join(brainDir, id);

  const [dbStat, walStat, annStat] = await Promise.all([
    safeStatAsync(dbPath),
    safeStatAsync(walPath),
    safeStatAsync(annPath),
  ]);
  if (!dbStat && !annStat) return null;

  const [brainFiles, annotationHash] = await Promise.all([
    includeBrain ? collectFilesRecursiveAsync(convBrainDir, { skipLogs }) : Promise.resolve([]),
    getCachedAnnotationHashAsync(annPath, annStat),
  ]);

  const dbSize = (dbStat ? dbStat.size : 0) + (walStat ? walStat.size : 0);
  const brainSize = brainFiles.reduce((acc, f) => acc + f.size, 0);
  const brainDigest = computeBrainDigest(brainFiles);

  const summary = summaries.get(id) || null;
  const brainMaxMtimeMs = brainFiles.length > 0 ? Math.max(...brainFiles.map((f) => f.mtimeMs)) : 0;
  const hasLiveWal = Boolean(walStat && walStat.size > 0);
  const summaryMs = summary && summary.lastModifiedMs ? summary.lastModifiedMs : 0;

  const lastModifiedMs =
    summaryMs > 0
      ? Math.max(summaryMs, hasLiveWal ? Math.floor(walStat.mtimeMs) : 0, Math.floor(brainMaxMtimeMs))
      : Math.floor(
          Math.max(
            dbStat ? dbStat.mtimeMs : 0,
            walStat ? walStat.mtimeMs : 0,
            annStat ? annStat.mtimeMs : 0,
            brainMaxMtimeMs
          )
        );
  const stepCount = summary ? summary.stepCount : 0;

  const contentHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        id,
        dbSize,
        stepCount,
        annotationHash,
        brainDigest,
        lastModSec: Math.floor(lastModifiedMs / 1000),
      })
    )
    .digest('hex')
    .slice(0, 24);

  return {
    conversationId: id,
    title: (summary && summary.title) || `对话 ${id.slice(0, 8)}`,
    preview: (summary && summary.preview) || '',
    stepCount,
    lastModifiedMs,
    lastModifiedTime: (summary && summary.lastModifiedTime) || new Date(lastModifiedMs || Date.now()).toISOString(),
    dbSize,
    annotationHash,
    brainFileCount: brainFiles.length,
    brainSize,
    brainDigest,
    totalSize: dbSize + (annStat ? annStat.size : 0) + brainSize,
    contentHash,
    hasDb: Boolean(dbStat),
    hasAnnotation: Boolean(annStat),
    hasSummary: Boolean(summary),
  };
}

/**
 * Non-blocking full conversation scan using fs.promises with bounded concurrency.
 * Produces identical hashes and metadata to scanConversations() without freezing the Electron UI thread.
 */
async function scanConversationsAsync(dataDir = DEFAULT_DATA_DIR, options = {}) {
  const summaries = readSummariesMap(dataDir);
  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const ids = new Set();

  const [convNames, annNames] = await Promise.all([
    fs.promises.readdir(convDir).catch(() => []),
    fs.promises.readdir(annDir).catch(() => []),
  ]);

  for (const name of convNames) {
    if (name.endsWith('.db')) ids.add(name.slice(0, -3));
  }
  for (const name of annNames) {
    if (name.endsWith('.pbtxt')) ids.add(name.slice(0, -6));
  }

  const idList = [...ids];
  const manifest = [];
  const concurrency = 8;
  let cursor = 0;

  async function worker() {
    while (cursor < idList.length) {
      const idx = cursor;
      cursor += 1;
      const entry = await scanSingleConversationAsync(dataDir, idList[idx], options, summaries);
      if (entry) manifest.push(entry);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, idList.length) }, () => worker());
  await Promise.all(workers);

  manifest.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
  return manifest;
}

/**
 * Safely snapshot a SQLite DB (handles live WAL files cleanly via VACUUM INTO + temp WAL-copy fallback).
 */
function snapshotSqliteDb(dbPath) {
  if (!fs.existsSync(dbPath)) return null;

  if (DatabaseSync) {
    // Attempt 1: direct VACUUM INTO with retries
    for (let attempt = 0; attempt < 3; attempt++) {
      const tmpFile = path.join(os.tmpdir(), `agy-snap-${crypto.randomUUID()}.db`);
      let db;
      try {
        db = new DatabaseSync(dbPath);
        db.exec('PRAGMA busy_timeout = 5000;');
        const escaped = tmpFile.replace(/'/g, "''");
        db.exec(`VACUUM INTO '${escaped}';`);
        db.close();
        db = null;
        const buf = fs.readFileSync(tmpFile);
        try {
          fs.unlinkSync(tmpFile);
        } catch {}
        return buf;
      } catch {
        if (db) {
          try {
            db.close();
          } catch {}
        }
        try {
          if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
        } catch {}
        if (attempt < 2) sleepSync(300 * (attempt + 1));
      }
    }

    // Attempt 2: copy .db + .db-wal + .db-shm into isolated temp dir and checkpoint + VACUUM INTO
    const tmpDir = path.join(os.tmpdir(), `agy-walcopy-${crypto.randomUUID()}`);
    let db;
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const copiedDb = path.join(tmpDir, 'conv.db');
      fs.copyFileSync(dbPath, copiedDb);
      if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${copiedDb}-wal`);
      if (fs.existsSync(`${dbPath}-shm`)) fs.copyFileSync(`${dbPath}-shm`, `${copiedDb}-shm`);
      const outDb = path.join(tmpDir, 'out.db');
      db = new DatabaseSync(copiedDb);
      db.exec('PRAGMA busy_timeout = 4000;');
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {}
      db.exec(`VACUUM INTO '${outDb.replace(/'/g, "''")}';`);
      db.close();
      db = null;
      const buf = fs.readFileSync(outDb);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return buf;
    } catch {
      if (db) {
        try {
          db.close();
        } catch {}
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    }
  }

  // Last-resort fallback: direct read
  return fs.readFileSync(dbPath);
}

function serializeSqliteValue(val) {
  if (val === null || val === undefined) return { t: 'null', v: null };
  if (typeof val === 'bigint') return { t: 'bigint', v: val.toString() };
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return { t: 'blob', v: Buffer.from(val).toString('base64') };
  }
  return { t: typeof val, v: val };
}

function deserializeSqliteValue(cell) {
  if (!cell || cell.t === 'null') return null;
  if (cell.t === 'bigint') return BigInt(cell.v);
  if (cell.t === 'blob') return Buffer.from(cell.v, 'base64');
  return cell.v;
}

function serializeRow(row) {
  if (!row) return null;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = serializeSqliteValue(v);
  }
  return out;
}

function extractSummaryRecords(dataDir, conversationId) {
  if (!DatabaseSync) return null;
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return null;

  const readFromDbPath = (targetPath) => {
    let db;
    try {
      db = new DatabaseSync(targetPath, { readOnly: true, readBigInts: true });
      db.exec('PRAGMA busy_timeout = 5000;');

      const summaryRow = db
        .prepare('SELECT * FROM conversation_summaries WHERE conversation_id = ?')
        .get(conversationId);

      let parentRow = null;
      try {
        parentRow = db
          .prepare('SELECT * FROM conversation_parents WHERE conversation_id = ?')
          .get(conversationId);
      } catch {}

      let ftsRows = [];
      try {
        ftsRows = db
          .prepare('SELECT * FROM conversations_fts WHERE conversation_id = ?')
          .all(conversationId);
      } catch {}

      return {
        summary: serializeRow(summaryRow),
        parent: serializeRow(parentRow),
        fts: ftsRows.map(serializeRow),
      };
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return readFromDbPath(dbPath);
    } catch {
      if (attempt < 2) sleepSync(250 * (attempt + 1));
    }
  }

  // Fallback: copy summaries DB + WAL/SHM to isolated temp dir to read cleanly while Antigravity is busy
  const tmpDir = path.join(os.tmpdir(), `agy-sumread-${crypto.randomUUID()}`);
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const copied = path.join(tmpDir, 'conversation_summaries.db');
    fs.copyFileSync(dbPath, copied);
    if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${copied}-wal`);
    if (fs.existsSync(`${dbPath}-shm`)) fs.copyFileSync(`${dbPath}-shm`, `${copied}-shm`);
    return readFromDbPath(copied);
  } catch {
    return null;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

/**
 * Export a single conversation into a compressed gzip Buffer bundle.
 */
function exportConversationBundle(dataDir, conversationId, options = {}) {
  const { includeBrain = true, skipLogs = true } = options;

  const dbPath = path.join(dataDir, 'conversations', `${conversationId}.db`);
  const walPath = path.join(dataDir, 'conversations', `${conversationId}.db-wal`);
  const annPath = path.join(dataDir, 'annotations', `${conversationId}.pbtxt`);
  const convBrainDir = path.join(dataDir, 'brain', conversationId);

  const dbStat = safeStat(dbPath);
  const walStat = safeStat(walPath);
  const annStat = safeStat(annPath);
  const dbBuf = snapshotSqliteDb(dbPath);
  const annBuf = fs.existsSync(annPath) ? fs.readFileSync(annPath) : null;
  const brainFiles = includeBrain ? collectFilesRecursive(convBrainDir, { skipLogs }) : [];

  const brainPayload = brainFiles.map((f) => ({
    relPath: f.relPath,
    mtimeMs: f.mtimeMs,
    dataB64: fs.readFileSync(f.fullPath).toString('base64'),
  }));

  const summaryRecords = extractSummaryRecords(dataDir, conversationId);
  const summaryTs =
    summaryRecords && summaryRecords.summary && summaryRecords.summary.last_modified_time
      ? Date.parse(String(summaryRecords.summary.last_modified_time.v || '')) || 0
      : 0;
  const brainMaxMtimeMs = brainFiles.length > 0 ? Math.max(...brainFiles.map((f) => Math.floor(f.mtimeMs || 0))) : 0;
  const hasLiveWal = Boolean(walStat && walStat.size > 0);
  const effectiveLastModifiedMs =
    summaryTs > 0
      ? Math.max(summaryTs, hasLiveWal ? Math.floor(walStat.mtimeMs) : 0, brainMaxMtimeMs)
      : Math.max(
          dbStat ? Math.floor(dbStat.mtimeMs) : 0,
          walStat ? Math.floor(walStat.mtimeMs) : 0,
          annStat ? Math.floor(annStat.mtimeMs) : 0,
          brainMaxMtimeMs
        );

  const bundleObj = {
    version: 1,
    conversationId,
    sourceDataDir: path.resolve(dataDir),
    exportedAt: Date.now(),
    effectiveLastModifiedMs,
    dbMtimeMs: Math.max(dbStat ? dbStat.mtimeMs : 0, walStat ? walStat.mtimeMs : 0) || null,
    annMtimeMs: annStat ? annStat.mtimeMs : null,
    dbB64: dbBuf ? dbBuf.toString('base64') : null,
    dbSha256: dbBuf ? sha256Buffer(dbBuf) : null,
    annotationB64: annBuf ? annBuf.toString('base64') : null,
    brainFiles: brainPayload,
    summaryRecords,
  };

  const jsonBuf = Buffer.from(JSON.stringify(bundleObj), 'utf8');
  return zlib.gzipSync(jsonBuf, { level: 6 });
}

/**
 * Compute authoritative effectiveLastModifiedMs for a conversation.
 */
function computeEffectiveLastModifiedMs(summaryRecords, dbStat, walStat, annStat, brainFiles) {
  const summaryTs =
    summaryRecords && summaryRecords.summary && summaryRecords.summary.last_modified_time
      ? Date.parse(String(summaryRecords.summary.last_modified_time.v || '')) || 0
      : 0;
  const brainMaxMtimeMs = brainFiles.length > 0 ? Math.max(...brainFiles.map((f) => Math.floor(f.mtimeMs || 0))) : 0;
  const hasLiveWal = Boolean(walStat && walStat.size > 0);
  return summaryTs > 0
    ? Math.max(summaryTs, hasLiveWal ? Math.floor(walStat.mtimeMs) : 0, brainMaxMtimeMs)
    : Math.max(
        dbStat ? Math.floor(dbStat.mtimeMs) : 0,
        walStat ? Math.floor(walStat.mtimeMs) : 0,
        annStat ? Math.floor(annStat.mtimeMs) : 0,
        brainMaxMtimeMs
      );
}

/**
 * Export a conversation into a v2 binary framed bundle (`AGYB`), with:
 * - Zero Base64 bloat for SQLite DB and binary media
 * - Content-addressed storage (CAS) externalization for large brain/ files (> 64 KB)
 * - Optional SQLite row-level delta export (`kind: 'delta'`) + incremental brain/ diff
 */
function exportConversationBundleV2(dataDir, conversationId, options = {}) {
  const {
    includeBrain = true,
    skipLogs = true,
    useCas = true,
    casMinBytes = CAS_MIN_BYTES,
    tryDelta = false,
    baseConvMeta = null,
    maxDeltaBytes = 15 * 1024 * 1024,
  } = options;

  const dbPath = path.join(dataDir, 'conversations', `${conversationId}.db`);
  const walPath = path.join(dataDir, 'conversations', `${conversationId}.db-wal`);
  const annPath = path.join(dataDir, 'annotations', `${conversationId}.pbtxt`);
  const convBrainDir = path.join(dataDir, 'brain', conversationId);

  const dbStat = safeStat(dbPath);
  const walStat = safeStat(walPath);
  const annStat = safeStat(annPath);
  const annBuf = fs.existsSync(annPath) ? fs.readFileSync(annPath) : null;
  const brainFiles = includeBrain ? collectFilesRecursive(convBrainDir, { skipLogs }) : [];
  const summaryRecords = extractSummaryRecords(dataDir, conversationId);
  const effectiveLastModifiedMs = computeEffectiveLastModifiedMs(summaryRecords, dbStat, walStat, annStat, brainFiles);
  const dbMtimeMs = Math.max(dbStat ? dbStat.mtimeMs : 0, walStat ? walStat.mtimeMs : 0) || null;
  const annMtimeMs = annStat ? annStat.mtimeMs : null;

  // Hash all brain files for CAS deduplication & incremental brain diffs
  const brainFileHashes = {};
  const allCasBlobRefsSet = new Set();
  const brainWithHashes = brainFiles.map((f) => {
    const sha256 = sha256File(f.fullPath);
    brainFileHashes[f.relPath] = sha256;
    if (useCas && f.size > casMinBytes) {
      allCasBlobRefsSet.add(sha256);
    }
    return { ...f, sha256 };
  });
  const allCasBlobRefs = [...allCasBlobRefsSet];

  // Attempt SQLite row-level delta if caller requested it and we have a valid base row state
  if (tryDelta && baseConvMeta && baseConvMeta.dbRowState && fs.existsSync(dbPath)) {
    const deltaRes = exportSqliteDelta(dbPath, baseConvMeta.dbRowState, { maxDeltaBytes });
    if (deltaRes.eligible) {
      const prevBrainHashes = baseConvMeta.brainFileHashes || {};
      const changedBrainEntries = [];
      const casCandidatesMap = new Map();
      const bodySegments = [deltaRes.deltaPayloadBuf];
      if (annBuf) bodySegments.push(annBuf);

      for (const f of brainWithHashes) {
        if (prevBrainHashes[f.relPath] === f.sha256) {
          continue; // File unchanged since previous sync!
        }
        if (useCas && f.size > casMinBytes) {
          changedBrainEntries.push({
            relPath: f.relPath,
            mtimeMs: f.mtimeMs,
            size: f.size,
            sha256: f.sha256,
            storage: 'cas',
          });
          if (!casCandidatesMap.has(f.sha256)) {
            casCandidatesMap.set(f.sha256, { sha256: f.sha256, fullPath: f.fullPath, relPath: f.relPath, size: f.size });
          }
        } else {
          const rawFile = fs.readFileSync(f.fullPath);
          const { buffer: compBuf, compression } = compressSelective(rawFile, f.relPath);
          changedBrainEntries.push({
            relPath: f.relPath,
            mtimeMs: f.mtimeMs,
            size: f.size,
            sha256: f.sha256,
            storage: 'inline',
            compression,
            bodyLength: compBuf.length,
          });
          bodySegments.push(compBuf);
        }
      }

      const deletedBrainRelPaths = [];
      for (const oldRel of Object.keys(prevBrainHashes)) {
        if (!(oldRel in brainFileHashes)) {
          deletedBrainRelPaths.push(oldRel);
        }
      }

      const header = {
        kind: 'delta',
        conversationId,
        sourceDataDir: path.resolve(dataDir),
        exportedAt: Date.now(),
        effectiveLastModifiedMs,
        dbMtimeMs,
        annMtimeMs,
        annBodyLength: annBuf ? annBuf.length : 0,
        deltaMeta: deltaRes.deltaMeta,
        brainFiles: changedBrainEntries,
        deletedBrainRelPaths,
        summaryRecords,
      };

      const bundleBuf = encodeV2Bundle(header, bodySegments);
      return {
        kind: 'delta',
        bundleBuf,
        casCandidates: [...casCandidatesMap.values()],
        allCasBlobRefs,
        dbRowState: deltaRes.newRowState,
        brainFileHashes,
        effectiveLastModifiedMs,
        changedRowCount: deltaRes.changedRowCount,
        deletedRowCount: deltaRes.deletedRowCount,
      };
    }
  }

  // Full v2 binary snapshot (zero Base64 bloat + CAS externalization for large media)
  const dbBuf = snapshotSqliteDb(dbPath);
  const dbSha256 = dbBuf ? sha256Buffer(dbBuf) : null;
  let dbCompBuf = null;
  let dbCompression = 'none';
  if (dbBuf) {
    const level = dbBuf.length > 20 * 1024 * 1024 ? 4 : 6;
    dbCompBuf = zlib.gzipSync(dbBuf, { level });
    dbCompression = 'gzip';
  }

  const dbRowState = fs.existsSync(dbPath) ? computeDbRowState(dbPath) : null;

  const bodySegments = [];
  if (dbCompBuf) bodySegments.push(dbCompBuf);
  if (annBuf) bodySegments.push(annBuf);

  const brainEntries = [];
  const casCandidatesMap = new Map();
  for (const f of brainWithHashes) {
    if (useCas && f.size > casMinBytes) {
      brainEntries.push({
        relPath: f.relPath,
        mtimeMs: f.mtimeMs,
        size: f.size,
        sha256: f.sha256,
        storage: 'cas',
      });
      if (!casCandidatesMap.has(f.sha256)) {
        casCandidatesMap.set(f.sha256, { sha256: f.sha256, fullPath: f.fullPath, relPath: f.relPath, size: f.size });
      }
    } else {
      const rawFile = fs.readFileSync(f.fullPath);
      const { buffer: compBuf, compression } = compressSelective(rawFile, f.relPath);
      brainEntries.push({
        relPath: f.relPath,
        mtimeMs: f.mtimeMs,
        size: f.size,
        sha256: f.sha256,
        storage: 'inline',
        compression,
        bodyLength: compBuf.length,
      });
      bodySegments.push(compBuf);
    }
  }

  const header = {
    kind: 'full',
    conversationId,
    sourceDataDir: path.resolve(dataDir),
    exportedAt: Date.now(),
    effectiveLastModifiedMs,
    dbMtimeMs,
    annMtimeMs,
    dbSha256,
    dbCompression,
    dbBodyLength: dbCompBuf ? dbCompBuf.length : 0,
    annBodyLength: annBuf ? annBuf.length : 0,
    brainFiles: brainEntries,
    summaryRecords,
  };

  const bundleBuf = encodeV2Bundle(header, bodySegments);
  return {
    kind: 'full',
    bundleBuf,
    casCandidates: [...casCandidatesMap.values()],
    allCasBlobRefs,
    dbRowState,
    brainFileHashes,
    effectiveLastModifiedMs,
    changedRowCount: 0,
    deletedRowCount: 0,
  };
}

/**
 * Quickly inspect the external CAS blob references required by a v2 bundle buffer
 * (returns [] for legacy v1 bundles).
 */
function inspectBundleCasRefs(rawBuf) {
  const decoded = decodeBundleAnyVersion(rawBuf);
  if (decoded.formatVersion !== 2 || !decoded.header || !Array.isArray(decoded.header.brainFiles)) {
    return [];
  }
  return decoded.header.brainFiles
    .filter((bf) => bf && bf.storage === 'cas' && bf.sha256)
    .map((bf) => ({ relPath: bf.relPath, sha256: bf.sha256, size: bf.size || 0 }));
}

function backupExistingConversation(dataDir, conversationId, prefix = '') {
  const backupRoot = path.join(dataDir, '.sync_backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const tag = prefix ? `${prefix}_${stamp}_${conversationId.slice(0, 8)}` : `${stamp}_${conversationId.slice(0, 8)}`;
  const targetDir = path.join(backupRoot, tag);

  const dbPath = path.join(dataDir, 'conversations', `${conversationId}.db`);
  const annPath = path.join(dataDir, 'annotations', `${conversationId}.pbtxt`);

  let backedUp = false;
  if (fs.existsSync(dbPath)) {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(dbPath, path.join(targetDir, `${conversationId}.db`));
    backedUp = true;
  }
  if (fs.existsSync(annPath)) {
    fs.mkdirSync(targetDir, { recursive: true });
    fs.copyFileSync(annPath, path.join(targetDir, `${conversationId}.pbtxt`));
    backedUp = true;
  }

  // Keep only the most recent 30 backup folders to avoid unbounded disk usage
  if (backedUp && fs.existsSync(backupRoot)) {
    try {
      const dirs = fs
        .readdirSync(backupRoot)
        .map((name) => ({ name, p: path.join(backupRoot, name), st: safeStat(path.join(backupRoot, name)) }))
        .filter((x) => x.st && x.st.isDirectory())
        .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
      for (const old of dirs.slice(30)) {
        fs.rmSync(old.p, { recursive: true, force: true });
      }
    } catch {}
  }
}

function mergeSummaryRecords(dataDir, conversationId, summaryRecords) {
  if (!DatabaseSync || !summaryRecords) return;
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return;

  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE;');

    if (summaryRecords.summary) {
      const cols = Object.keys(summaryRecords.summary);
      // Verify columns exist in target schema (handles version differences gracefully)
      const targetCols = new Set(
        db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name)
      );
      const validCols = cols.filter((c) => targetCols.has(c));
      if (validCols.length > 0) {
        const placeholders = validCols.map(() => '?').join(', ');
        const quotedCols = validCols.map((c) => `"${c}"`).join(', ');
        const values = validCols.map((c) => deserializeSqliteValue(summaryRecords.summary[c]));
        db.prepare(`INSERT OR REPLACE INTO conversation_summaries (${quotedCols}) VALUES (${placeholders})`).run(
          ...values
        );
      }
    }

    if (summaryRecords.parent) {
      try {
        const p = summaryRecords.parent;
        db.prepare('INSERT OR REPLACE INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)').run(
          deserializeSqliteValue(p.conversation_id),
          deserializeSqliteValue(p.parent_id)
        );
      } catch {}
    }

    try {
      const hasFtsTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE name = 'conversations_fts'")
        .get();
      if (hasFtsTable) {
        const defaultFtsCols = [
          'conversation_id',
          'chunk_index',
          'chunk_first_step',
          'chunk_last_step',
          'last_modified_time',
          'step_count',
          'last_step_created_at',
          'archived',
          'user_step_byte_offsets',
          'agent_step_byte_offsets',
          'title',
          'workspace',
          'project',
          'user_body',
          'agent_body',
        ];
        const targetFtsCols = db
          .prepare('PRAGMA table_info(conversations_fts)')
          .all()
          .map((c) => c.name);
        const ftsCols = targetFtsCols.length > 0 ? targetFtsCols : defaultFtsCols;

        if (Array.isArray(summaryRecords.fts) && summaryRecords.fts.length > 0) {
          db.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(conversationId);
          const placeholders = ftsCols.map(() => '?').join(', ');
          const quotedCols = ftsCols.map((c) => `"${c}"`).join(', ');
          const insertStmt = db.prepare(
            `INSERT INTO conversations_fts (${quotedCols}) VALUES (${placeholders})`
          );
          for (const row of summaryRecords.fts) {
            const vals = ftsCols.map((c) => deserializeSqliteValue(row[c]));
            insertStmt.run(...vals);
          }
        } else if (summaryRecords.summary) {
          // If an older cloud bundle had empty fts[], synthesize a baseline searchable row if none exists locally
          const existingFts = db
            .prepare('SELECT 1 FROM conversations_fts WHERE conversation_id = ? LIMIT 1')
            .get(conversationId);
          if (!existingFts) {
            const s = summaryRecords.summary;
            const titleStr = String(deserializeSqliteValue(s.title) || '');
            const previewStr = String(deserializeSqliteValue(s.preview) || '');
            const stepCountVal = BigInt(Number(deserializeSqliteValue(s.step_count) || 0));
            const rawMod = deserializeSqliteValue(s.last_modified_time);
            const parsedMs = rawMod ? Date.parse(String(rawMod)) : Date.now();
            const modNs = BigInt(Number.isNaN(parsedMs) ? Date.now() : parsedMs) * 1000000n;
            const wsStr = String(deserializeSqliteValue(s.workspace_uris) || '');
            const projStr = String(deserializeSqliteValue(s.project_id) || '');

            const fallbackValues = {
              conversation_id: conversationId,
              chunk_index: 0n,
              chunk_first_step: 0n,
              chunk_last_step: stepCountVal > 0n ? stepCountVal - 1n : 0n,
              last_modified_time: modNs,
              step_count: stepCountVal,
              last_step_created_at: modNs,
              archived: 0n,
              user_step_byte_offsets: '',
              agent_step_byte_offsets: '',
              title: titleStr,
              workspace: wsStr,
              project: projStr,
              user_body: previewStr,
              agent_body: '',
            };
            const placeholders = ftsCols.map(() => '?').join(', ');
            const quotedCols = ftsCols.map((c) => `"${c}"`).join(', ');
            db.prepare(`INSERT INTO conversations_fts (${quotedCols}) VALUES (${placeholders})`).run(
              ...ftsCols.map((c) => (c in fallbackValues ? fallbackValues[c] : ''))
            );
          }
        }
      }
    } catch {}

    db.exec('COMMIT;');
  } catch (err) {
    if (db) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
    }
    throw err;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

function mergeSummaryRecordsWithRetry(dataDir, conversationId, summaryRecords, maxAttempts = 5) {
  let lastErr;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      mergeSummaryRecords(dataDir, conversationId, summaryRecords);
      return { ok: true, error: null };
    } catch (err) {
      lastErr = err;
      const msg = String(err && err.message || '');
      if (/busy|locked/i.test(msg) && attempt < maxAttempts - 1) {
        sleepSync(350 * (attempt + 1));
        continue;
      }
      return { ok: false, error: msg || '摘要库写入失败' };
    }
  }
  return { ok: false, error: (lastErr && lastErr.message) || '摘要库写入超时' };
}

function deleteSummaryRecords(dataDir, conversationId) {
  if (!DatabaseSync) return { ok: true, error: null };
  const dbPath = path.join(dataDir, 'conversation_summaries.db');
  if (!fs.existsSync(dbPath)) return { ok: true, error: null };

  for (let attempt = 0; attempt < 5; attempt++) {
    let db;
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 5000;');
      db.exec('BEGIN IMMEDIATE;');
      db.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run(conversationId);
      try {
        db.prepare('DELETE FROM conversation_parents WHERE conversation_id = ?').run(conversationId);
      } catch {}
      try {
        db.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run(conversationId);
      } catch {}
      db.exec('COMMIT;');
      db.close();
      return { ok: true, error: null };
    } catch (err) {
      if (db) {
        try {
          db.exec('ROLLBACK;');
        } catch {}
        try {
          db.close();
        } catch {}
      }
      const msg = String(err && err.message || '');
      if (/busy|locked/i.test(msg) && attempt < 4) {
        sleepSync(350 * (attempt + 1));
        continue;
      }
      return { ok: false, error: msg || '摘要库删除失败' };
    }
  }
  return { ok: false, error: '摘要库删除超时' };
}

/**
 * Safely delete a local conversation (with automatic pre-delete backup to `.sync_backups/`).
 */
function deleteLocalConversation(dataDir, conversationId, options = {}) {
  const { createBackup = true } = options;
  if (!conversationId || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
    throw new Error(`非法的 conversationId: ${conversationId}`);
  }

  if (createBackup) {
    backupExistingConversation(dataDir, conversationId, 'deleted');
  }

  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const brainDir = path.join(dataDir, 'brain', conversationId);

  const dbPath = path.join(convDir, `${conversationId}.db`);
  const annPath = path.join(annDir, `${conversationId}.pbtxt`);

  try {
    unlinkSyncWithRetry(`${dbPath}-wal`);
    unlinkSyncWithRetry(`${dbPath}-shm`);
    unlinkSyncWithRetry(dbPath);
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
      throw new Error(`对话 ${conversationId.slice(0, 8)} 正在被 Antigravity 占用，无法删除，请先切到其他对话或关闭 Antigravity 后重试`);
    }
    throw err;
  }

  try {
    unlinkSyncWithRetry(annPath);
  } catch {}

  if (fs.existsSync(brainDir)) {
    try {
      fs.rmSync(brainDir, { recursive: true, force: true });
    } catch {}
  }

  deleteConvSyncMeta(dataDir, conversationId);

  const sumRes = deleteSummaryRecords(dataDir, conversationId);
  return {
    conversationId,
    deleted: true,
    summaryDeleted: sumRes.ok,
    summaryWarning: sumRes.ok ? null : sumRes.error,
  };
}

/**
 * Helper: compute SHA-256 of every brain file currently on disk for `conversationId`.
 */
function computeBrainFileHashes(dataDir, conversationId, options = {}) {
  const { includeBrain = true, skipLogs = true } = options;
  if (!includeBrain) return {};
  const convBrainDir = path.join(dataDir, 'brain', conversationId);
  const files = collectFilesRecursive(convBrainDir, { skipLogs });
  const map = {};
  for (const f of files) {
    try {
      map[f.relPath] = sha256File(f.fullPath);
    } catch {}
  }
  return map;
}

/**
 * Import and safely merge a conversation bundle into dataDir.
 * Transparently supports:
 * - Legacy v1 gzipped JSON bundles
 * - v2 binary framed full snapshots (`AGYB`, with inline + CAS brain files)
 * - v2 binary framed SQLite row-level deltas (`AGYB` + `AGYD`, with incremental brain files)
 */
function importConversationBundle(dataDir, rawBuf, options = {}) {
  const { createBackup = true, targetMtimeMs = null, casBuffers = null } = options;
  const decoded = decodeBundleAnyVersion(rawBuf);

  if (decoded.formatVersion === 2) {
    return importConversationBundleV2(dataDir, decoded.header, decoded.body, {
      createBackup,
      targetMtimeMs,
      casBuffers,
    });
  }

  const bundle = decoded.bundle;
  if (!bundle || bundle.version !== 1 || !bundle.conversationId) {
    throw new Error('无效的同步数据包格式');
  }

  const id = bundle.conversationId;
  // Prevent path traversal
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`非法的 conversationId: ${id}`);
  }

  if (createBackup) {
    backupExistingConversation(dataDir, id);
  }

  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const brainDir = path.join(dataDir, 'brain', id);

  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });

  const sourceDataDir = bundle.sourceDataDir || null;
  const pathTransform = createAntigravityPathTransformer(dataDir, sourceDataDir);

  // 1. Write conversation SQLite DB atomically, self-heal/remap embedded paths & compact freelist
  let remappedDbFields = 0;
  let repairedDbFields = 0;
  if (bundle.dbB64) {
    const dbBuf = Buffer.from(bundle.dbB64, 'base64');
    if (bundle.dbSha256 && sha256Buffer(dbBuf) !== bundle.dbSha256) {
      throw new Error(`对话 ${id} 数据校验失败 (SHA-256 不匹配)`);
    }
    const dbPath = path.join(convDir, `${id}.db`);
    const tmpPath = `${dbPath}.sync.tmp`;
    fs.writeFileSync(tmpPath, dbBuf);

    // Self-heal any legacy v1.2.3 corrupted protobufs & remap source machine paths before swapping into place
    try {
      const rwRes = rewriteConversationDbPaths(tmpPath, dataDir, sourceDataDir, { compact: true });
      remappedDbFields = rwRes.modifiedFields;
      repairedDbFields = rwRes.repairedFields || 0;
    } catch {
      // Keep original snapshot if rewrite fails for any unexpected schema
    }

    // Clean stale WAL/SHM files before replacing main DB
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          unlinkSyncWithRetry(sidecar, 3);
        } catch {}
      }
    }
    try {
      renameSyncWithRetry(tmpPath, dbPath, 5);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        throw new Error(`对话 ${id.slice(0, 8)} 正在被 Antigravity 占用，无法写入，请切到其他对话或稍后重试`);
      }
      throw err;
    }

    const desiredDbMtime = Math.max(
      Number(targetMtimeMs) || 0,
      Number(bundle.effectiveLastModifiedMs) || 0,
      Number(bundle.dbMtimeMs) || 0
    );
    if (desiredDbMtime > 0) {
      const t = new Date(desiredDbMtime);
      try {
        fs.utimesSync(dbPath, t, t);
      } catch {}
    }
  }

  // 2. Write annotation pbtxt (with path remapping)
  if (bundle.annotationB64) {
    const annText = Buffer.from(bundle.annotationB64, 'base64').toString('utf8');
    const remappedAnn = pathTransform(annText);
    const annDest = path.join(annDir, `${id}.pbtxt`);
    fs.writeFileSync(annDest, remappedAnn, 'utf8');
    if (bundle.annMtimeMs) {
      const t = new Date(bundle.annMtimeMs);
      try {
        fs.utimesSync(annDest, t, t);
      } catch {}
    }
  }

  // 3. Restore brain/ files & remap paths inside text/HTML/Markdown artifacts (preserving mtimes)
  if (Array.isArray(bundle.brainFiles) && bundle.brainFiles.length > 0) {
    fs.mkdirSync(brainDir, { recursive: true });
    for (const bf of bundle.brainFiles) {
      const safeRel = path.normalize(bf.relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const destPath = path.join(brainDir, safeRel);
      if (!destPath.startsWith(brainDir)) continue;
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.writeFileSync(destPath, Buffer.from(bf.dataB64, 'base64'));
      if (bf.mtimeMs) {
        const t = new Date(bf.mtimeMs);
        try {
          fs.utimesSync(destPath, t, t);
        } catch {}
      }
    }
    try {
      rewriteBrainTextFiles(brainDir, dataDir, sourceDataDir);
    } catch {}
  }

  // 4. Merge conversation_summaries.db row-by-row (with path remapping + lock retries)
  let summaryMerged = true;
  let summaryWarning = null;
  if (bundle.summaryRecords) {
    rewriteSummaryRecordsInPlace(bundle.summaryRecords, dataDir, sourceDataDir);
    const mergeRes = mergeSummaryRecordsWithRetry(dataDir, id, bundle.summaryRecords, 5);
    summaryMerged = mergeRes.ok;
    summaryWarning = mergeRes.error;
  }

  return {
    conversationId: id,
    kind: 'full',
    restoredDb: Boolean(bundle.dbB64),
    restoredAnnotation: Boolean(bundle.annotationB64),
    restoredBrainFiles: Array.isArray(bundle.brainFiles) ? bundle.brainFiles.length : 0,
    remappedDbFields,
    repairedDbFields,
    summaryMerged,
    summaryWarning,
  };
}

function importConversationBundleV2(dataDir, header, body, options = {}) {
  const { createBackup = true, targetMtimeMs = null, casBuffers = null } = options;
  if (!header || header.version !== 2 || !header.conversationId) {
    throw new Error('无效的 v2 同步数据包头部');
  }

  const id = header.conversationId;
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`非法的 conversationId: ${id}`);
  }

  const kind = header.kind === 'delta' ? 'delta' : 'full';
  const convDir = path.join(dataDir, 'conversations');
  const annDir = path.join(dataDir, 'annotations');
  const brainDir = path.join(dataDir, 'brain', id);
  const dbPath = path.join(convDir, `${id}.db`);

  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });

  const sourceDataDir = header.sourceDataDir || null;
  const pathTransform = createAntigravityPathTransformer(dataDir, sourceDataDir);

  let offset = 0;
  const sliceBody = (len) => {
    const n = Number(len) || 0;
    if (n < 0 || offset + n > body.length) {
      throw new Error(`v2 同步数据包体长度越界 (offset=${offset}, len=${n}, total=${body.length})`);
    }
    const s = body.subarray(offset, offset + n);
    offset += n;
    return s;
  };

  // Pre-slice primary DB/delta + annotation + inline brain segments before mutating disk
  let dbBodySlice = null;
  let deltaBodySlice = null;
  if (kind === 'delta') {
    const deltaLen = header.deltaMeta ? Number(header.deltaMeta.deltaBodyLength) || 0 : 0;
    if (deltaLen > 0) deltaBodySlice = sliceBody(deltaLen);
  } else {
    const dbLen = Number(header.dbBodyLength) || 0;
    if (dbLen > 0) dbBodySlice = sliceBody(dbLen);
  }

  const annLen = Number(header.annBodyLength) || 0;
  const annSlice = annLen > 0 ? sliceBody(annLen) : null;

  const brainFileSpecs = Array.isArray(header.brainFiles) ? header.brainFiles : [];
  const resolvedBrainPayloads = [];
  for (const bf of brainFileSpecs) {
    if (bf.storage === 'inline') {
      const compSlice = sliceBody(bf.bodyLength || 0);
      resolvedBrainPayloads.push({ ...bf, compSlice });
    } else if (bf.storage === 'cas') {
      resolvedBrainPayloads.push({ ...bf, compSlice: null });
    }
  }

  // Backup existing conversation before mutating live files
  if (createBackup) {
    backupExistingConversation(dataDir, id);
  }

  // 1. Apply SQLite DB (Full replace OR Row-Level Delta)
  let remappedDbFields = 0;
  let repairedDbFields = 0;
  let restoredDb = false;

  if (kind === 'delta') {
    if (deltaBodySlice) {
      const deltaRes = applySqliteDeltaToDb(dbPath, deltaBodySlice, header.deltaMeta, dataDir, sourceDataDir, {
        renameWithRetry: renameSyncWithRetry,
        unlinkWithRetry: unlinkSyncWithRetry,
      });
      remappedDbFields = deltaRes.modifiedFields || 0;
      repairedDbFields = deltaRes.repairedFields || 0;
      restoredDb = !deltaRes.dbUnchanged;
    }
  } else if (dbBodySlice) {
    const dbBuf = decompressSelective(dbBodySlice, header.dbCompression || 'gzip');
    if (header.dbSha256 && sha256Buffer(dbBuf) !== header.dbSha256) {
      throw new Error(`对话 ${id} 数据校验失败 (SHA-256 不匹配)`);
    }
    const tmpPath = `${dbPath}.sync.tmp`;
    fs.writeFileSync(tmpPath, dbBuf);

    try {
      const rwRes = rewriteConversationDbPaths(tmpPath, dataDir, sourceDataDir, { compact: true });
      remappedDbFields = rwRes.modifiedFields;
      repairedDbFields = rwRes.repairedFields || 0;
    } catch {}

    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          unlinkSyncWithRetry(sidecar, 3);
        } catch {}
      }
    }
    try {
      renameSyncWithRetry(tmpPath, dbPath, 5);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {}
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        throw new Error(`对话 ${id.slice(0, 8)} 正在被 Antigravity 占用，无法写入，请切到其他对话或稍后重试`);
      }
      throw err;
    }
    restoredDb = true;
  }

  if (restoredDb && fs.existsSync(dbPath)) {
    const desiredDbMtime = Math.max(
      Number(targetMtimeMs) || 0,
      Number(header.effectiveLastModifiedMs) || 0,
      Number(header.dbMtimeMs) || 0
    );
    if (desiredDbMtime > 0) {
      const t = new Date(desiredDbMtime);
      try {
        fs.utimesSync(dbPath, t, t);
      } catch {}
    }
  }

  // 2. Write annotation pbtxt (with path remapping)
  if (annSlice) {
    const annText = annSlice.toString('utf8');
    const remappedAnn = pathTransform(annText);
    const annDest = path.join(annDir, `${id}.pbtxt`);
    fs.writeFileSync(annDest, remappedAnn, 'utf8');
    if (header.annMtimeMs) {
      const t = new Date(header.annMtimeMs);
      try {
        fs.utimesSync(annDest, t, t);
      } catch {}
    }
  }

  // 3. Restore brain/ files (inline + CAS blobs + delta deletions) & remap text paths
  let restoredBrainCount = 0;
  if (resolvedBrainPayloads.length > 0) {
    fs.mkdirSync(brainDir, { recursive: true });
    for (const bf of resolvedBrainPayloads) {
      const safeRel = path.normalize(bf.relPath).replace(/^(\.\.(\/|\\|$))+/, '');
      const destPath = path.join(brainDir, safeRel);
      if (!destPath.startsWith(brainDir)) continue;
      fs.mkdirSync(path.dirname(destPath), { recursive: true });

      if (bf.storage === 'inline') {
        const plainBuf = decompressSelective(bf.compSlice, bf.compression || 'none');
        if (bf.sha256 && sha256Buffer(plainBuf) !== bf.sha256) {
          throw new Error(`附件 ${bf.relPath} 校验失败 (SHA-256 不匹配)`);
        }
        fs.writeFileSync(destPath, plainBuf);
        restoredBrainCount += 1;
      } else if (bf.storage === 'cas') {
        const fetchedBuf = casBuffers && casBuffers.get ? casBuffers.get(bf.sha256) : null;
        if (fetchedBuf) {
          if (bf.sha256 && sha256Buffer(fetchedBuf) !== bf.sha256) {
            throw new Error(`CAS 附件 ${bf.relPath} 校验失败 (SHA-256 不匹配)`);
          }
          fs.writeFileSync(destPath, fetchedBuf);
          restoredBrainCount += 1;
        } else {
          // Reuse existing local file ONLY if its SHA-256 matches exact expected hash!
          const existingMatch = fs.existsSync(destPath) && sha256File(destPath) === bf.sha256;
          if (!existingMatch) {
            throw new Error(`缺少 CAS 附件对象 (${bf.relPath}, ${String(bf.sha256 || '').slice(0, 12)})`);
          }
          restoredBrainCount += 1;
        }
      }

      if (bf.mtimeMs) {
        const t = new Date(bf.mtimeMs);
        try {
          fs.utimesSync(destPath, t, t);
        } catch {}
      }
    }

    try {
      rewriteBrainTextFiles(brainDir, dataDir, sourceDataDir);
    } catch {}
  }

  // Handle deleted brain files in delta mode safely
  if (kind === 'delta' && Array.isArray(header.deletedBrainRelPaths) && header.deletedBrainRelPaths.length > 0) {
    for (const rel of header.deletedBrainRelPaths) {
      const safeRel = path.normalize(rel).replace(/^(\.\.(\/|\\|$))+/, '');
      const target = path.join(brainDir, safeRel);
      if (!target.startsWith(brainDir)) continue;
      try {
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          fs.unlinkSync(target);
        }
      } catch {}
    }
  }

  // 4. Merge conversation_summaries.db row-by-row
  let summaryMerged = true;
  let summaryWarning = null;
  if (header.summaryRecords) {
    rewriteSummaryRecordsInPlace(header.summaryRecords, dataDir, sourceDataDir);
    const mergeRes = mergeSummaryRecordsWithRetry(dataDir, id, header.summaryRecords, 5);
    summaryMerged = mergeRes.ok;
    summaryWarning = mergeRes.error;
  }

  return {
    conversationId: id,
    kind,
    restoredDb,
    restoredAnnotation: Boolean(annSlice),
    restoredBrainFiles: restoredBrainCount,
    remappedDbFields,
    repairedDbFields,
    summaryMerged,
    summaryWarning,
  };
}

module.exports = {
  getDefaultDataDir,
  scanSingleConversation,
  scanConversations,
  scanConversationsFast,
  scanConversationsAsync,
  exportConversationBundle,
  exportConversationBundleV2,
  inspectBundleCasRefs,
  computeBrainFileHashes,
  importConversationBundle,
  deleteLocalConversation,
  DeltaMismatchError,
  hasSqliteSupport: Boolean(DatabaseSync),
};
