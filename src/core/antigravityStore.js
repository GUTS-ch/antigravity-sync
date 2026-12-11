const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { sha256Buffer } = require('./crypto');
const {
  rewriteConversationDbPaths,
  rewriteBrainTextFiles,
  rewriteSummaryRecordsInPlace,
  createAntigravityPathTransformer,
} = require('./pathRewriter');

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

function collectFilesRecursive(rootDir, opts = {}) {
  const { skipLogs = true, maxFileBytes = 50 * 1024 * 1024 } = opts;
  const results = [];
  if (!fs.existsSync(rootDir)) return results;

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      if (
        skipLogs &&
        relPath.startsWith('.system_generated/logs/') &&
        !relPath.startsWith('.system_generated/logs/media/') &&
        (relPath.endsWith('.jsonl') || relPath.startsWith('.system_generated/logs/chunks/'))
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const st = safeStat(fullPath);
        if (st && st.size <= maxFileBytes) {
          results.push({ relPath, fullPath, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    }
  }

  walk(rootDir);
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
  const annBuf = annStat ? fs.readFileSync(annPath) : null;
  const annotationHash = computeNormalizedAnnotationHash(annBuf);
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

  const sumRes = deleteSummaryRecords(dataDir, conversationId);
  return {
    conversationId,
    deleted: true,
    summaryDeleted: sumRes.ok,
    summaryWarning: sumRes.ok ? null : sumRes.error,
  };
}

/**
 * Import and safely merge a compressed conversation bundle into dataDir.
 */
function importConversationBundle(dataDir, gzipBuf, options = {}) {
  const { createBackup = true, targetMtimeMs = null } = options;
  const jsonBuf = zlib.gunzipSync(gzipBuf);
  const bundle = JSON.parse(jsonBuf.toString('utf8'));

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
    restoredDb: Boolean(bundle.dbB64),
    restoredAnnotation: Boolean(bundle.annotationB64),
    restoredBrainFiles: Array.isArray(bundle.brainFiles) ? bundle.brainFiles.length : 0,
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
  exportConversationBundle,
  importConversationBundle,
  deleteLocalConversation,
  hasSqliteSupport: Boolean(DatabaseSync),
};
