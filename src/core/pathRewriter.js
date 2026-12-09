const fs = require('node:fs');
const path = require('node:path');

let DatabaseSync = null;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  DatabaseSync = null;
}

// ==================== Protobuf Wire-Format Safe Rewriter ====================

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length && shift <= 63n) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7n;
  }
  return null;
}

function encodeVarint(val) {
  let n = BigInt(val);
  if (n < 0n) throw new Error('Negative varint');
  const bytes = [];
  do {
    let byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (n > 0n);
  return Buffer.from(bytes);
}

/**
 * Check if a Buffer is valid UTF-8 text (no NUL or non-text control bytes)
 * that round-trips cleanly.
 */
function tryDecodeCleanUtf8(buf) {
  if (buf.length === 0) return null;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    // Disallow NUL and ASCII control chars except \t(9), \n(10), \r(13)
    if (b < 0x20 && b !== 9 && b !== 10 && b !== 13) {
      return null;
    }
  }
  const str = buf.toString('utf8');
  if (str.includes('\uFFFD')) return null;
  if (!Buffer.from(str, 'utf8').equals(buf)) return null;
  return str;
}

/**
 * Recursively parse a Protobuf binary message, rewrite matching UTF-8 string fields
 * using transformStr(str), and re-encode exact varint length prefixes at every level.
 * Returns { valid: boolean, changed: boolean, buffer: Buffer }.
 */
function rewriteProtobufBytes(buf, transformStr, depth = 0) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || depth > 20) {
    return { valid: false, changed: false, buffer: buf };
  }

  let offset = 0;
  let fieldCount = 0;
  let anyChanged = false;
  const parts = [];

  while (offset < buf.length) {
    const fieldStart = offset;
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return { valid: false, changed: false, buffer: buf };

    const tag = tagRes.value;
    const wireType = Number(tag & 7n);
    const fieldNumber = tag >> 3n;

    if (fieldNumber < 1n || fieldNumber > 536870911n) {
      return { valid: false, changed: false, buffer: buf };
    }

    offset = tagRes.nextOffset;
    fieldCount += 1;

    if (wireType === 0) {
      // Varint
      const valRes = readVarint(buf, offset);
      if (!valRes) return { valid: false, changed: false, buffer: buf };
      offset = valRes.nextOffset;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 1) {
      // 64-bit fixed
      if (offset + 8 > buf.length) return { valid: false, changed: false, buffer: buf };
      offset += 8;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 5) {
      // 32-bit fixed
      if (offset + 4 > buf.length) return { valid: false, changed: false, buffer: buf };
      offset += 4;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 2) {
      // Length-delimited (string, bytes, or nested message)
      const lenRes = readVarint(buf, offset);
      if (!lenRes) return { valid: false, changed: false, buffer: buf };
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenRes.nextOffset + len > buf.length) {
        return { valid: false, changed: false, buffer: buf };
      }

      const slice = buf.subarray(lenRes.nextOffset, lenRes.nextOffset + len);
      offset = lenRes.nextOffset + len;

      let replacedSlice = null;

      // 1. Check if this field is a clean UTF-8 string that needs path rewriting
      const asStr = tryDecodeCleanUtf8(slice);
      if (asStr !== null) {
        const rewritten = transformStr(asStr);
        if (rewritten !== asStr) {
          replacedSlice = Buffer.from(rewritten, 'utf8');
        }
      }

      // 2. Otherwise, try recursively rewriting as a nested protobuf message
      if (replacedSlice === null && slice.length >= 2) {
        const nested = rewriteProtobufBytes(slice, transformStr, depth + 1);
        if (nested.valid && nested.changed) {
          replacedSlice = nested.buffer;
        }
      }

      if (replacedSlice !== null) {
        anyChanged = true;
        const tagBuf = buf.subarray(fieldStart, tagRes.nextOffset);
        const lenBuf = encodeVarint(replacedSlice.length);
        parts.push(tagBuf, lenBuf, replacedSlice);
      } else {
        parts.push(buf.subarray(fieldStart, offset));
      }
    } else {
      // Unsupported/deprecated wire types (3, 4, 6, 7) -> treat as non-protobuf binary
      return { valid: false, changed: false, buffer: buf };
    }
  }

  if (fieldCount === 0 || offset !== buf.length) {
    return { valid: false, changed: false, buffer: buf };
  }

  return {
    valid: true,
    changed: anyChanged,
    buffer: anyChanged ? Buffer.concat(parts) : buf,
  };
}

// ==================== Path Remapping Rules ====================

function encodePathForUri(p) {
  return p
    .replace(/\\/g, '/')
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Create a string transformer that remaps Antigravity dataDir paths (and any other
 * Windows user's `.gemini/antigravity` path) to `targetDataDir`, preserving separator style
 * (raw `\`, JSON `\\`, forward `/`, and `file:///` URI encoding).
 */
function createAntigravityPathTransformer(targetDataDir, sourceDataDir = null) {
  const normTarget = path.resolve(targetDataDir);
  const targetBackslash = normTarget.replace(/\//g, '\\');
  const targetDoubleBackslash = targetBackslash.replace(/\\/g, '\\\\');
  const targetForward = normTarget.replace(/\\/g, '/');
  const targetUriEncoded = encodePathForUri(targetForward);

  // Explicit sourceDataDir patterns (if provided and different from targetDataDir)
  const explicitRules = [];
  if (sourceDataDir) {
    const normSrc = path.resolve(sourceDataDir);
    if (normSrc.toLowerCase() !== normTarget.toLowerCase()) {
      const srcBack = normSrc.replace(/\//g, '\\');
      const srcDouble = srcBack.replace(/\\/g, '\\\\');
      const srcFwd = normSrc.replace(/\\/g, '/');
      const srcUri = encodePathForUri(srcFwd);

      explicitRules.push(
        { re: new RegExp(escapeRegExp(srcDouble), 'gi'), rep: targetDoubleBackslash },
        { re: new RegExp(escapeRegExp(srcBack), 'gi'), rep: targetBackslash },
        { re: new RegExp(escapeRegExp(srcUri), 'gi'), rep: targetUriEncoded },
        { re: new RegExp(escapeRegExp(srcFwd), 'gi'), rep: targetForward }
      );
    }
  }

  // Generic Windows `.gemini/antigravity` matcher across different Windows usernames
  // Matches: C:\Users\<ANY>\.gemini\antigravity, C:\\Users\\<ANY>\\.gemini\\antigravity,
  //          C:/Users/<ANY>/.gemini/antigravity, C:/Users/%XX/.gemini/antigravity
  const genericDoubleRe = /[A-Za-z]:\\\\Users\\\\[^\\/"'\r\n<>|\s]+\\\\\.gemini\\\\antigravity/gi;
  const genericBackRe = /[A-Za-z]:\\Users\\[^\\/"'\r\n<>|\s]+\\\.gemini\\antigravity/gi;
  const genericFwdRe = /[A-Za-z]:\/Users\/[^\\/"'\r\n<>|\s]+\/\.gemini\/antigravity/gi;

  return function transformString(str) {
    if (typeof str !== 'string' || !str.includes('antigravity')) {
      return str;
    }

    let out = str;

    // 1. Apply explicit sourceDataDir -> targetDataDir rules first
    for (const rule of explicitRules) {
      out = out.replace(rule.re, rule.rep);
    }

    // 2. Apply generic cross-user Windows `.gemini/antigravity` rules
    out = out.replace(genericDoubleRe, (m) =>
      m.toLowerCase() === targetDoubleBackslash.toLowerCase() ? m : targetDoubleBackslash
    );
    out = out.replace(genericBackRe, (m) =>
      m.toLowerCase() === targetBackslash.toLowerCase() ? m : targetBackslash
    );
    out = out.replace(genericFwdRe, (m, offset, full) => {
      // Check if preceded by file:/// or contains percent-encoding
      const prefix = full.slice(Math.max(0, offset - 8), offset).toLowerCase();
      const isUri = prefix.endsWith('file:///') || m.includes('%');
      const desired = isUri ? targetUriEncoded : targetForward;
      return m.toLowerCase() === desired.toLowerCase() ? m : desired;
    });

    return out;
  };
}

// ==================== SQLite Conversation DB Rewriter ====================

const BLOB_TABLES = [
  { table: 'steps', pk: 'idx', cols: ['metadata', 'error_details', 'permissions', 'task_details', 'render_info', 'step_payload'] },
  { table: 'gen_metadata', pk: 'idx', cols: ['data'] },
  { table: 'executor_metadata', pk: 'idx', cols: ['data'] },
  { table: 'parent_references', pk: 'idx', cols: ['data'] },
  { table: 'trajectory_metadata_blob', pk: 'id', cols: ['data'] },
  { table: 'battle_mode_infos', pk: 'idx', cols: ['data'] },
];

/**
 * Safely rewrite all embedded `.gemini/antigravity` paths inside a conversation SQLite DB.
 * Returns { modifiedRows, modifiedFields }.
 */
function rewriteConversationDbPaths(dbPath, targetDataDir, sourceDataDir = null) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    return { modifiedRows: 0, modifiedFields: 0 };
  }

  const transformStr = createAntigravityPathTransformer(targetDataDir, sourceDataDir);
  let modifiedRows = 0;
  let modifiedFields = 0;

  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000;');

    const existingTables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
    );

    db.exec('BEGIN IMMEDIATE;');

    for (const spec of BLOB_TABLES) {
      if (!existingTables.has(spec.table)) continue;

      const existingCols = new Set(
        db.prepare(`PRAGMA table_info("${spec.table}")`).all().map((c) => c.name)
      );
      const colsToCheck = spec.cols.filter((c) => existingCols.has(c));
      if (!existingCols.has(spec.pk) || colsToCheck.length === 0) continue;

      const selectCols = [spec.pk, ...colsToCheck].map((c) => `"${c}"`).join(', ');
      const rows = db.prepare(`SELECT ${selectCols} FROM "${spec.table}"`).all();

      for (const row of rows) {
        const updates = [];
        const values = [];

        for (const col of colsToCheck) {
          const val = row[col];
          if (!val) continue;

          if (typeof val === 'string') {
            const rewritten = transformStr(val);
            if (rewritten !== val) {
              updates.push(`"${col}" = ?`);
              values.push(rewritten);
              modifiedFields += 1;
            }
          } else if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
            const buf = Buffer.from(val);
            // Quick pre-check before protobuf parsing
            if (!buf.includes(Buffer.from('antigravity'))) continue;

            // Try protobuf-safe rewrite first
            const pbRes = rewriteProtobufBytes(buf, transformStr);
            if (pbRes.valid && pbRes.changed) {
              updates.push(`"${col}" = ?`);
              values.push(pbRes.buffer);
              modifiedFields += 1;
            } else if (!pbRes.valid) {
              // Fallback: if the blob is actually plain UTF-8 text (e.g. JSON)
              const asText = tryDecodeCleanUtf8(buf);
              if (asText !== null) {
                const rewritten = transformStr(asText);
                if (rewritten !== asText) {
                  updates.push(`"${col}" = ?`);
                  values.push(Buffer.from(rewritten, 'utf8'));
                  modifiedFields += 1;
                }
              }
            }
          }
        }

        if (updates.length > 0) {
          values.push(row[spec.pk]);
          db.prepare(`UPDATE "${spec.table}" SET ${updates.join(', ')} WHERE "${spec.pk}" = ?`).run(...values);
          modifiedRows += 1;
        }
      }
    }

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

  return { modifiedRows, modifiedFields };
}

// ==================== Brain Text Files & Summary DB Rewriter ====================

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.html',
  '.htm',
  '.json',
  '.jsonl',
  '.txt',
  '.pbtxt',
  '.css',
  '.js',
  '.ts',
  '.svg',
  '.xml',
  '.yaml',
  '.yml',
]);

function rewriteBrainTextFiles(brainConvDir, targetDataDir, sourceDataDir = null) {
  if (!fs.existsSync(brainConvDir)) return 0;
  const transformStr = createAntigravityPathTransformer(targetDataDir, sourceDataDir);
  let modifiedFiles = 0;

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext)) continue;
        try {
          const st = fs.statSync(full);
          if (st.size > 20 * 1024 * 1024) continue;
          const content = fs.readFileSync(full, 'utf8');
          const rewritten = transformStr(content);
          if (rewritten !== content) {
            fs.writeFileSync(full, rewritten, 'utf8');
            try {
              fs.utimesSync(full, st.atime, st.mtime);
            } catch {}
            modifiedFiles += 1;
          }
        } catch {}
      }
    }
  }

  walk(brainConvDir);
  return modifiedFiles;
}

function rewriteSummaryRecordsInPlace(summaryRecords, targetDataDir, sourceDataDir = null) {
  if (!summaryRecords) return summaryRecords;
  const transformStr = createAntigravityPathTransformer(targetDataDir, sourceDataDir);

  function transformSerializedRow(row) {
    if (!row) return;
    for (const [k, cell] of Object.entries(row)) {
      if (!cell) continue;
      if (cell.t === 'string' && typeof cell.v === 'string') {
        cell.v = transformStr(cell.v);
      } else if (cell.t === 'blob' && typeof cell.v === 'string') {
        const buf = Buffer.from(cell.v, 'base64');
        if (buf.includes(Buffer.from('antigravity'))) {
          const res = rewriteProtobufBytes(buf, transformStr);
          if (res.valid && res.changed) {
            cell.v = res.buffer.toString('base64');
          }
        }
      }
    }
  }

  transformSerializedRow(summaryRecords.summary);
  if (Array.isArray(summaryRecords.fts)) {
    for (const ftsRow of summaryRecords.fts) {
      transformSerializedRow(ftsRow);
    }
  }
  return summaryRecords;
}

/**
 * Repair all already-synced conversations in `dataDir` that still reference another Windows user's
 * `.gemini/antigravity` directory. Automatically backs up any modified `.db` before rewriting.
 */
function repairLocalDataDirPaths(dataDir, options = {}) {
  const { createBackup = true, onProgress = null } = options;
  const convDir = path.join(dataDir, 'conversations');
  const brainRoot = path.join(dataDir, 'brain');
  const annDir = path.join(dataDir, 'annotations');
  const transformStr = createAntigravityPathTransformer(dataDir, null);

  const report = {
    scannedConversations: 0,
    repairedConversations: 0,
    modifiedDbFields: 0,
    modifiedBrainFiles: 0,
    repairedIds: [],
  };

  if (!fs.existsSync(convDir)) return report;

  const dbFiles = fs.readdirSync(convDir).filter((f) => f.endsWith('.db'));
  report.scannedConversations = dbFiles.length;

  for (let i = 0; i < dbFiles.length; i++) {
    const file = dbFiles[i];
    const id = file.slice(0, -3);
    const dbPath = path.join(convDir, file);
    if (onProgress) onProgress({ index: i + 1, total: dbFiles.length, conversationId: id });

    // Quick scan to avoid touching conversations that already match this machine
    let needsDbCheck = false;
    try {
      const raw = fs.readFileSync(dbPath);
      const rawStr = raw.toString('utf8');
      if (transformStr(rawStr) !== rawStr) {
        needsDbCheck = true;
      }
    } catch {}

    let dbChanged = false;
    if (needsDbCheck) {
      const origDbStat = fs.statSync(dbPath);
      if (createBackup) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupDir = path.join(dataDir, '.sync_backups', `pathfix_${stamp}_${id.slice(0, 8)}`);
        fs.mkdirSync(backupDir, { recursive: true });
        fs.copyFileSync(dbPath, path.join(backupDir, file));
      }
      const res = rewriteConversationDbPaths(dbPath, dataDir, null);
      if (res.modifiedFields > 0) {
        dbChanged = true;
        report.modifiedDbFields += res.modifiedFields;
      }
      try {
        fs.utimesSync(dbPath, origDbStat.atime, origDbStat.mtime);
      } catch {}
    }

    // Rewrite brain text files
    const brainModified = rewriteBrainTextFiles(path.join(brainRoot, id), dataDir, null);
    report.modifiedBrainFiles += brainModified;

    // Rewrite annotation pbtxt if needed
    const annPath = path.join(annDir, `${id}.pbtxt`);
    let annChanged = false;
    if (fs.existsSync(annPath)) {
      try {
        const origAnnStat = fs.statSync(annPath);
        const annStr = fs.readFileSync(annPath, 'utf8');
        const newAnn = transformStr(annStr);
        if (newAnn !== annStr) {
          fs.writeFileSync(annPath, newAnn, 'utf8');
          try {
            fs.utimesSync(annPath, origAnnStat.atime, origAnnStat.mtime);
          } catch {}
          annChanged = true;
        }
      } catch {}
    }

    if (dbChanged || brainModified > 0 || annChanged) {
      report.repairedConversations += 1;
      report.repairedIds.push(id);
    }
  }

  return report;
}

module.exports = {
  rewriteProtobufBytes,
  createAntigravityPathTransformer,
  rewriteConversationDbPaths,
  rewriteBrainTextFiles,
  rewriteSummaryRecordsInPlace,
  repairLocalDataDirPaths,
};
