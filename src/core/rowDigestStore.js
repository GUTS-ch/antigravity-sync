const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { encodeDeltaPayload, decodeDeltaPayload } = require('./bundleFormat');
const {
  tryDecodeCleanUtf8,
  createAntigravityPathTransformer,
  repairCorruptedProtobufBytes,
  rewriteProtobufBytes,
} = require('./pathRewriter');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const ROW_STATE_DIRNAME = '.agy_sync_rows';

// Known Antigravity conversation SQLite tables and their primary keys
const KNOWN_TABLES = [
  { table: 'steps', pk: 'idx', blobCols: new Set(['metadata', 'error_details', 'permissions', 'task_details', 'render_info', 'step_payload']) },
  { table: 'gen_metadata', pk: 'idx', blobCols: new Set(['data']) },
  { table: 'executor_metadata', pk: 'idx', blobCols: new Set(['data']) },
  { table: 'parent_references', pk: 'idx', blobCols: new Set(['data']) },
  { table: 'battle_mode_infos', pk: 'idx', blobCols: new Set(['data']) },
  { table: 'trajectory_meta', pk: 'trajectory_id', blobCols: new Set() },
  { table: 'trajectory_metadata_blob', pk: 'id', blobCols: new Set(['data']) },
];

const KNOWN_TABLE_MAP = new Map(KNOWN_TABLES.map((t) => [t.table, t]));

class DeltaMismatchError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DeltaMismatchError';
    this.isDeltaMismatch = true;
  }
}

function getRowStateFilePath(dataDir, conversationId) {
  return path.join(dataDir, ROW_STATE_DIRNAME, `${conversationId}.json`);
}

function loadConvSyncMeta(dataDir, scopeKey, conversationId) {
  if (!dataDir || !conversationId) return null;
  const p = getRowStateFilePath(dataDir, conversationId);
  try {
    if (!fs.existsSync(p)) return null;
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version === 2 && parsed.scopes && typeof parsed.scopes === 'object') {
      const entry = parsed.scopes[scopeKey];
      return entry && typeof entry === 'object' ? entry : null;
    }
    // Backward compatibility with legacy v1 single-scope format
    if (parsed.scopeKey !== scopeKey) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveConvSyncMeta(dataDir, scopeKey, conversationId, meta) {
  if (!dataDir || !conversationId) return;
  const dir = path.join(dataDir, ROW_STATE_DIRNAME);
  fs.mkdirSync(dir, { recursive: true });
  const p = getRowStateFilePath(dataDir, conversationId);
  const tmp = `${p}.tmp`;

  let scopes = {};
  try {
    if (fs.existsSync(p)) {
      const existing = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (existing && typeof existing === 'object') {
        if (existing.version === 2 && existing.scopes && typeof existing.scopes === 'object') {
          scopes = { ...existing.scopes };
        } else if (existing.scopeKey) {
          // Migrate legacy v1 entry into scopes map so both scopes coexist
          scopes[existing.scopeKey] = existing;
        }
      }
    }
  } catch {}

  scopes[scopeKey] = {
    version: 1,
    scopeKey,
    conversationId,
    updatedAt: Date.now(),
    ...meta,
  };

  const payload = {
    version: 2,
    conversationId,
    updatedAt: Date.now(),
    scopes,
  };
  fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmp, p);
}

function deleteConvSyncMeta(dataDir, conversationId, scopeKey = null) {
  if (!dataDir || !conversationId) return;
  const p = getRowStateFilePath(dataDir, conversationId);
  try {
    if (!fs.existsSync(p)) return;
    if (scopeKey) {
      const existing = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (existing && existing.version === 2 && existing.scopes && typeof existing.scopes === 'object') {
        if (!(scopeKey in existing.scopes)) return;
        delete existing.scopes[scopeKey];
        if (Object.keys(existing.scopes).length > 0) {
          const tmp = `${p}.tmp`;
          existing.updatedAt = Date.now();
          fs.writeFileSync(tmp, JSON.stringify(existing), 'utf8');
          fs.renameSync(tmp, p);
          return;
        }
      } else if (existing && existing.scopeKey && existing.scopeKey !== scopeKey) {
        return;
      }
    }
    fs.unlinkSync(p);
  } catch {}
}

/**
 * Compute a deterministic 12-hex-char SHA-256 digest of a single SQLite row across all columns.
 */
function hashSqliteRow(columns, rowObj) {
  const h = crypto.createHash('sha256');
  for (let i = 0; i < columns.length; i++) {
    const col = columns[i];
    const v = rowObj[col];
    h.update(`\0${col}=`);
    if (v === null || v === undefined) {
      h.update('N');
    } else if (typeof v === 'bigint') {
      h.update(`I:${v.toString()}`);
    } else if (typeof v === 'number') {
      h.update(`F:${v}`);
    } else if (typeof v === 'string') {
      h.update(`S:${Buffer.byteLength(v, 'utf8')}:`);
      h.update(v, 'utf8');
    } else if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
      const buf = Buffer.isBuffer(v) ? v : Buffer.from(v.buffer, v.byteOffset, v.byteLength);
      h.update(`B:${buf.length}:`);
      h.update(buf);
    } else {
      h.update(`O:${String(v)}`);
    }
  }
  return h.digest('hex').slice(0, 12);
}

/**
 * Open a SQLite DB safely in read-only mode (with isolated WAL-copy fallback if locked).
 * Invokes `fn(db)` and cleans up automatically.
 */
function withReadableSqliteCopy(dbPath, fn) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    throw new Error(`数据库文件不存在或缺少 SQLite 支持: ${dbPath}`);
  }

  // Fast path: if no non-empty WAL exists, open read-only directly; otherwise copy .db + -wal + -shm to temp dir
  const walPath = `${dbPath}-wal`;
  const hasActiveWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;

  if (!hasActiveWal) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, readBigInts: true });
      db.exec('PRAGMA busy_timeout = 4000;');
      return fn(db);
    } catch {
      if (db) {
        try {
          db.close();
        } catch {}
      }
      // Fall through to isolated temp copy
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }

  const tmpDir = path.join(os.tmpdir(), `agy-rowcopy-${crypto.randomUUID()}`);
  let db;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const copied = path.join(tmpDir, 'conv.db');
    fs.copyFileSync(dbPath, copied);
    if (fs.existsSync(walPath)) fs.copyFileSync(walPath, `${copied}-wal`);
    if (fs.existsSync(`${dbPath}-shm`)) fs.copyFileSync(`${dbPath}-shm`, `${copied}-shm`);
    db = new DatabaseSync(copied, { readBigInts: true });
    db.exec('PRAGMA busy_timeout = 4000;');
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE);');
    } catch {}
    return fn(db);
  } finally {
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

/**
 * Inspect all tables in a conversation SQLite DB and compute per-row digests + schema fingerprint.
 * Returns null if the DB does not have the standard Antigravity tables (e.g. mock test DBs with custom tables).
 */
function computeDbRowState(dbPath) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) return null;
  try {
    return withReadableSqliteCopy(dbPath, (db) => {
      const allTables = db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      const tableNames = allTables.map((t) => t.name);

      // Every table in the DB must be in our known Antigravity schema set to guarantee 100% complete delta coverage
      if (!tableNames.includes('steps')) return null;
      for (const name of tableNames) {
        if (!KNOWN_TABLE_MAP.has(name)) return null;
      }

      const schemaHash = crypto
        .createHash('sha256')
        .update(allTables.map((t) => `${t.name}:${t.sql}`).join('\n'))
        .digest('hex')
        .slice(0, 16);

      const tables = {};
      const rowCounts = {};
      let totalRows = 0;

      for (const name of tableNames) {
        const spec = KNOWN_TABLE_MAP.get(name);
        const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
        if (!cols.includes(spec.pk)) return null;

        const quoted = cols.map((c) => `"${c}"`).join(', ');
        const rows = db.prepare(`SELECT ${quoted} FROM "${name}"`).all();
        const digests = {};
        for (const row of rows) {
          const pkKey = String(row[spec.pk]);
          digests[pkKey] = hashSqliteRow(cols, row);
        }
        tables[name] = { pk: spec.pk, columns: cols, digests };
        rowCounts[name] = rows.length;
        totalRows += rows.length;
      }

      return {
        schemaHash,
        tableNames,
        rowCounts,
        totalRows,
        tables,
      };
    });
  } catch {
    return null;
  }
}

/**
 * Compute an exact SQLite row-level delta between `baseRowState` and current `dbPath`.
 * Catches EVERY new row, EVERY mutated historical row (e.g., background task canceled later),
 * and EVERY deleted row across all 7 Antigravity tables.
 *
 * Returns:
 * - { eligible: false, reason, newRowState } if full snapshot should be used instead
 * - { eligible: true, deltaPayloadBuf, deltaMeta, newRowState, changedRowCount, deletedRowCount }
 */
function exportSqliteDelta(dbPath, baseRowState, options = {}) {
  const { maxChangedRatio = 0.45, maxDeltaBytes = 15 * 1024 * 1024 } = options;
  if (!baseRowState || !baseRowState.tables || !baseRowState.schemaHash) {
    return { eligible: false, reason: 'no_base_row_state', newRowState: null };
  }

  return withReadableSqliteCopy(dbPath, (db) => {
    const allTables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const tableNames = allTables.map((t) => t.name);

    if (!tableNames.includes('steps')) {
      return { eligible: false, reason: 'non_standard_schema', newRowState: null };
    }
    for (const name of tableNames) {
      if (!KNOWN_TABLE_MAP.has(name)) {
        return { eligible: false, reason: `unknown_table_${name}`, newRowState: null };
      }
    }

    const schemaHash = crypto
      .createHash('sha256')
      .update(allTables.map((t) => `${t.name}:${t.sql}`).join('\n'))
      .digest('hex')
      .slice(0, 16);

    if (schemaHash !== baseRowState.schemaHash) {
      return { eligible: false, reason: 'schema_changed', newRowState: null };
    }

    const newTablesState = {};
    const newRowCounts = {};
    const deltaTables = [];
    let totalRows = 0;
    let changedRowCount = 0;
    let deletedRowCount = 0;

    for (const name of tableNames) {
      const spec = KNOWN_TABLE_MAP.get(name);
      const baseTable = baseRowState.tables[name];
      if (!baseTable) {
        return { eligible: false, reason: `missing_base_table_${name}`, newRowState: null };
      }
      const cols = db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
      const quoted = cols.map((c) => `"${c}"`).join(', ');
      const rows = db.prepare(`SELECT ${quoted} FROM "${name}"`).all();

      const newDigests = {};
      const changedRows = [];

      for (const row of rows) {
        const pkKey = String(row[spec.pk]);
        const digest = hashSqliteRow(cols, row);
        newDigests[pkKey] = digest;
        if (baseTable.digests[pkKey] !== digest) {
          changedRows.push(cols.map((c) => row[c]));
          changedRowCount += 1;
        }
      }

      const deletedPks = [];
      for (const oldPk of Object.keys(baseTable.digests)) {
        if (!(oldPk in newDigests)) {
          // Preserve integer PKs as BigInt/Number strings; apply converts using table schema
          deletedPks.push(oldPk);
          deletedRowCount += 1;
        }
      }

      if (changedRows.length > 0 || deletedPks.length > 0) {
        deltaTables.push({
          table: name,
          pk: spec.pk,
          columns: cols,
          rows: changedRows,
          deletedPks,
        });
      }

      newTablesState[name] = { pk: spec.pk, columns: cols, digests: newDigests };
      newRowCounts[name] = rows.length;
      totalRows += rows.length;
    }

    const newRowState = {
      schemaHash,
      tableNames,
      rowCounts: newRowCounts,
      totalRows,
      tables: newTablesState,
    };

    const denominator = Math.max(1, baseRowState.totalRows || totalRows);
    if ((changedRowCount + deletedRowCount) / denominator > maxChangedRatio && changedRowCount + deletedRowCount > 25) {
      return { eligible: false, reason: 'too_many_changed_rows', newRowState };
    }

    const deltaPayloadBuf = encodeDeltaPayload(deltaTables);
    if (deltaPayloadBuf.length > maxDeltaBytes) {
      return { eligible: false, reason: 'delta_too_large', newRowState };
    }

    const dbStatSize = fs.statSync(dbPath).size + (fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0);
    if (dbStatSize > 0 && deltaPayloadBuf.length >= dbStatSize * 0.6 && deltaPayloadBuf.length > 512 * 1024) {
      return { eligible: false, reason: 'delta_not_smaller_than_full', newRowState };
    }

    const deltaMeta = {
      schemaHash,
      expectedBaseRowCounts: baseRowState.rowCounts || null,
      targetRowCounts: newRowCounts,
      changedRowCount,
      deletedRowCount,
      deltaBodyLength: deltaPayloadBuf.length,
    };

    return {
      eligible: true,
      deltaPayloadBuf,
      deltaMeta,
      newRowState,
      changedRowCount,
      deletedRowCount,
    };
  });
}

/**
 * Rewrite cross-username `.gemini/antigravity` paths on delta rows IN MEMORY
 * (using v1.2.4 nested-Protobuf-safe pathRewriter) before inserting into SQLite.
 */
function transformDeltaRowsInMemory(deltaTables, targetDataDir, sourceDataDir) {
  const transformStr = createAntigravityPathTransformer(targetDataDir, sourceDataDir);
  let modifiedFields = 0;
  let repairedFields = 0;

  for (const t of deltaTables) {
    for (const rowArr of t.rows) {
      for (let ci = 0; ci < t.columns.length; ci++) {
        const val = rowArr[ci];
        if (val === null || val === undefined) continue;

        if (typeof val === 'string') {
          const rw = transformStr(val);
          if (rw !== val) {
            rowArr[ci] = rw;
            modifiedFields += 1;
          }
        } else if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
          let buf = Buffer.isBuffer(val) ? val : Buffer.from(val);
          if (!buf.includes(Buffer.from('antigravity'))) continue;

          let changed = false;
          const rep = repairCorruptedProtobufBytes(buf);
          if (rep.valid && rep.repaired) {
            buf = rep.buffer;
            repairedFields += rep.repairedCount;
            changed = true;
          }

          const pbRes = rewriteProtobufBytes(buf, transformStr);
          if (pbRes.valid && pbRes.changed) {
            buf = pbRes.buffer;
            changed = true;
          } else if (!pbRes.valid && !changed) {
            const asText = tryDecodeCleanUtf8(buf);
            if (asText !== null) {
              const rewritten = transformStr(asText);
              if (rewritten !== asText) {
                buf = Buffer.from(rewritten, 'utf8');
                changed = true;
              }
            }
          }
          if (changed) {
            rowArr[ci] = buf;
            modifiedFields += 1;
          }
        }
      }
    }
  }

  return { modifiedFields, repairedFields };
}

/**
 * Atomically apply a SQLite row-level delta onto `dbPath` via a staged copy,
 * verifying schema, row counts, and SQLite quick_check BEFORE swapping into place!
 * Throws `DeltaMismatchError` if the local DB doesn't match the delta's preconditions
 * (caller automatically falls back to a full base+delta download).
 */
function applySqliteDeltaToDb(dbPath, deltaPayloadBuf, deltaMeta, targetDataDir, sourceDataDir, helpers = {}) {
  const { renameWithRetry, unlinkWithRetry } = helpers;
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    throw new DeltaMismatchError('本机缺少基础对话数据库，需要全量拉取');
  }

  const deltaTables = decodeDeltaPayload(deltaPayloadBuf);

  // Fast path: 0 SQLite row changes (only brain/ or annotation changed) -> verify read-only without rewriting live .db!
  if (deltaTables.length === 0) {
    withReadableSqliteCopy(dbPath, (roDb) => {
      const existingTables = roDb
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all();
      const localSchemaHash = crypto
        .createHash('sha256')
        .update(existingTables.map((t) => `${t.name}:${t.sql}`).join('\n'))
        .digest('hex')
        .slice(0, 16);

      if (deltaMeta && deltaMeta.schemaHash && localSchemaHash !== deltaMeta.schemaHash) {
        throw new DeltaMismatchError('本机数据库表结构与云端增量基线不一致');
      }
      if (deltaMeta && deltaMeta.targetRowCounts) {
        for (const [tableName, expectedCount] of Object.entries(deltaMeta.targetRowCounts)) {
          const actual = Number(roDb.prepare(`SELECT COUNT(*) as c FROM "${tableName}"`).get().c);
          if (actual !== Number(expectedCount)) {
            throw new DeltaMismatchError(
              `增量校验表 ${tableName} 行数不一致 (本机 ${actual} vs 预期 ${expectedCount})`
            );
          }
        }
      }
    });
    return {
      appliedTables: 0,
      modifiedFields: 0,
      repairedFields: 0,
      dbUnchanged: true,
    };
  }

  const rwStats = transformDeltaRowsInMemory(deltaTables, targetDataDir, sourceDataDir);

  const tmpDir = path.join(os.tmpdir(), `agy-delta-apply-${crypto.randomUUID()}`);
  const stagedPath = path.join(tmpDir, 'staged.db');
  const swapTmpPath = `${dbPath}.sync.tmp`;

  let db;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.copyFileSync(dbPath, stagedPath);
    if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, `${stagedPath}-wal`);
    if (fs.existsSync(`${dbPath}-shm`)) fs.copyFileSync(`${dbPath}-shm`, `${stagedPath}-shm`);

    db = new DatabaseSync(stagedPath, { readBigInts: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}

    // 1. Verify schema hash matches delta preconditions
    const existingTables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const localSchemaHash = crypto
      .createHash('sha256')
      .update(existingTables.map((t) => `${t.name}:${t.sql}`).join('\n'))
      .digest('hex')
      .slice(0, 16);

    if (deltaMeta && deltaMeta.schemaHash && localSchemaHash !== deltaMeta.schemaHash) {
      throw new DeltaMismatchError('本机数据库表结构与云端增量基线不一致');
    }

    // 2. Apply all upserts and deletes inside a single ACID transaction
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const t of deltaTables) {
        if (!KNOWN_TABLE_MAP.has(t.table)) {
          throw new DeltaMismatchError(`增量包包含未知表: ${t.table}`);
        }
        const targetColInfos = db.prepare(`PRAGMA table_info("${t.table}")`).all();
        const targetCols = targetColInfos.map((c) => c.name);
        const targetColSet = new Set(targetCols);
        const pkInfo = targetColInfos.find((c) => c.name === t.pk);
        const isNumericPk = pkInfo ? /int/i.test(String(pkInfo.type || '')) : t.pk === 'idx';
        for (const c of t.columns) {
          if (!targetColSet.has(c)) {
            throw new DeltaMismatchError(`本机表 ${t.table} 缺少列 ${c}`);
          }
        }

        if (t.deletedPks && t.deletedPks.length > 0) {
          const delStmt = db.prepare(`DELETE FROM "${t.table}" WHERE "${t.pk}" = ?`);
          for (const pkStr of t.deletedPks) {
            delStmt.run(isNumericPk ? BigInt(pkStr) : pkStr);
          }
        }

        if (t.rows && t.rows.length > 0) {
          const quotedCols = t.columns.map((c) => `"${c}"`).join(', ');
          const placeholders = t.columns.map(() => '?').join(', ');
          const upsertStmt = db.prepare(`INSERT OR REPLACE INTO "${t.table}" (${quotedCols}) VALUES (${placeholders})`);
          for (const rowArr of t.rows) {
            upsertStmt.run(...rowArr);
          }
        }
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {}
      throw err;
    }

    // 3. Verify post-apply row counts match targetRowCounts exactly!
    if (deltaMeta && deltaMeta.targetRowCounts) {
      for (const [tableName, expectedCount] of Object.entries(deltaMeta.targetRowCounts)) {
        const actual = Number(db.prepare(`SELECT COUNT(*) as c FROM "${tableName}"`).get().c);
        if (actual !== Number(expectedCount)) {
          throw new DeltaMismatchError(
            `增量合并后表 ${tableName} 行数校验不一致 (本机 ${actual} vs 预期 ${expectedCount})`
          );
        }
      }
    }

    // 4. Verify SQLite structural health before swapping into live dataDir
    const qc = db.prepare('PRAGMA quick_check;').get();
    if (!qc || qc.quick_check !== 'ok') {
      throw new DeltaMismatchError('增量合并后数据库 quick_check 异常');
    }

    // Produce a clean standalone copy (flushes WAL so swapTmpPath has zero sidecar dependency)
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    try {
      if (fs.existsSync(swapTmpPath)) fs.unlinkSync(swapTmpPath);
    } catch {}
    db.exec(`VACUUM INTO '${swapTmpPath.replace(/'/g, "''")}';`);
    db.close();
    db = null;

    // 5. Atomic swap into live dbPath
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      if (fs.existsSync(sidecar)) {
        try {
          if (unlinkWithRetry) unlinkWithRetry(sidecar, 3);
          else fs.unlinkSync(sidecar);
        } catch {}
      }
    }
    try {
      if (renameWithRetry) renameWithRetry(swapTmpPath, dbPath, 5);
      else fs.renameSync(swapTmpPath, dbPath);
    } catch (err) {
      try {
        if (fs.existsSync(swapTmpPath)) fs.unlinkSync(swapTmpPath);
      } catch {}
      if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        throw new Error(`对话正在被 Antigravity 占用，无法写入增量更新，请切到其他对话或关闭 Antigravity 后重试`);
      }
      throw err;
    }

    return {
      appliedTables: deltaTables.length,
      modifiedFields: rwStats.modifiedFields,
      repairedFields: rwStats.repairedFields,
    };
  } finally {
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

module.exports = {
  KNOWN_TABLES,
  DeltaMismatchError,
  loadConvSyncMeta,
  saveConvSyncMeta,
  deleteConvSyncMeta,
  computeDbRowState,
  exportSqliteDelta,
  applySqliteDeltaToDb,
};
