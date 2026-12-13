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
 * Strictly validate that a Buffer is a structurally valid Protobuf wire-format message
 * (at least 1 valid field, valid wire types 0/1/2/5, exact length bounds reaching EOF).
 */
function isValidProtobufWire(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  let offset = 0;
  let fieldCount = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return false;
    const tag = tagRes.value;
    const wireType = Number(tag & 7n);
    const fieldNumber = tag >> 3n;
    if (fieldNumber < 1n || fieldNumber > 536870911n) return false;
    offset = tagRes.nextOffset;
    fieldCount += 1;

    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes) return false;
      offset = valRes.nextOffset;
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return false;
      offset += 8;
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return false;
      offset += 4;
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes) return false;
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenRes.nextOffset + len > buf.length) return false;
      offset = lenRes.nextOffset + len;
    } else {
      return false;
    }
  }
  return fieldCount > 0 && offset === buf.length;
}

/**
 * Attempt lossless self-healing of a single nested Protobuf slice that was previously
 * corrupted by Antigravity Sync <= v1.2.3 (which rewrote paths inside raw protobuf wire bytes
 * without updating inner length varints).
 * Returns repaired Buffer if unambiguously recoverable, or null otherwise.
 */
function tryRepairCorruptedNestedSlice(slice) {
  if (!Buffer.isBuffer(slice) || slice.length < 4) return null;
  if (!slice.includes(Buffer.from('antigravity'))) return null;
  if (isValidProtobufWire(slice)) return null;
  // v1.2.3 only corrupted slices that passed tryDecodeCleanUtf8
  if (tryDecodeCleanUtf8(slice) === null) return null;

  // Pattern A & B: nested message starting with field 1 wireType 2 (tag 0x0a) + 1-byte printable ASCII length
  if (slice[0] === 0x0a && slice[1] >= 0x20 && slice[1] <= 0x7f) {
    const claimedLen = slice[1];
    const rest = slice.subarray(2);
    const restStr = rest.toString('utf8');

    // Pattern A: single-field URI/path message { f1: "file:///..." | "C:\..." }
    if (
      claimedLen !== rest.length &&
      Math.abs(claimedLen - rest.length) <= 64 &&
      (restStr.startsWith('file:///') || /^[A-Za-z]:[\\/]Users[\\/]/i.test(restStr))
    ) {
      const cand = Buffer.concat([Buffer.from([0x0a]), encodeVarint(rest.length), rest]);
      if (isValidProtobufWire(cand)) return cand;
    }

    // Pattern B: multi-field terminal/task message { f1: "<cmd with path>", f4: "<output>", ... }
    const candidates = [];
    const minLen = Math.max(1, claimedLen - 64);
    const maxLen = Math.min(rest.length - 2, claimedLen + 64);
    for (let newLen = minLen; newLen <= maxLen; newLen++) {
      if (newLen === claimedLen) continue;
      const f1Buf = rest.subarray(0, newLen);
      const tailBuf = rest.subarray(newLen);
      if (!f1Buf.includes(Buffer.from('.gemini')) || !f1Buf.includes(Buffer.from('antigravity'))) continue;
      if (tailBuf.length < 2 || !isValidProtobufWire(tailBuf)) continue;
      const cand = Buffer.concat([Buffer.from([0x0a]), encodeVarint(newLen), rest]);
      if (isValidProtobufWire(cand)) {
        candidates.push(cand);
      }
    }
    if (candidates.length === 1) {
      return candidates[0];
    }
  }

  // Pattern C: RunCommand Any payload { f5 (0x2a): "<shell>", f6 (0x32): "<cmd with path>" }
  if (slice[0] === 0x2a) {
    const shellLenRes = readVarint(slice, 1);
    if (shellLenRes) {
      const shellLen = Number(shellLenRes.value);
      const f6TagPos = shellLenRes.nextOffset + shellLen;
      if (
        shellLen >= 2 &&
        shellLen <= 32 &&
        f6TagPos + 2 < slice.length &&
        slice[f6TagPos] === 0x32 &&
        slice[f6TagPos + 1] >= 0x20 &&
        slice[f6TagPos + 1] <= 0x7f
      ) {
        const shellStr = slice.subarray(shellLenRes.nextOffset, f6TagPos).toString('utf8');
        if (/^[a-zA-Z0-9._-]+$/.test(shellStr)) {
          const staleLen = slice[f6TagPos + 1];
          const cmdBuf = slice.subarray(f6TagPos + 2);
          if (
            staleLen !== cmdBuf.length &&
            Math.abs(staleLen - cmdBuf.length) <= 64 &&
            cmdBuf.includes(Buffer.from('.gemini')) &&
            cmdBuf.includes(Buffer.from('antigravity'))
          ) {
            const prefix = slice.subarray(0, f6TagPos + 1); // 0x2a <shellLen> <shell> 0x32
            const cand = Buffer.concat([prefix, encodeVarint(cmdBuf.length), cmdBuf]);
            if (isValidProtobufWire(cand)) return cand;
          }
        }
      }
    }
  }

  return null;
}

/**
 * Recursively scan a valid outer Protobuf binary message and losslessly repair any
 * nested submessages previously corrupted by Antigravity Sync <= v1.2.3.
 * Returns { valid: boolean, repaired: boolean, repairedCount: number, buffer: Buffer }.
 */
function repairCorruptedProtobufBytes(buf, depth = 0) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || depth > 32) {
    return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
  }

  let offset = 0;
  let fieldCount = 0;
  let repairedCount = 0;
  const parts = [];

  while (offset < buf.length) {
    const fieldStart = offset;
    const tagRes = readVarint(buf, offset);
    if (!tagRes) return { valid: false, repaired: false, repairedCount: 0, buffer: buf };

    const tag = tagRes.value;
    const wireType = Number(tag & 7n);
    const fieldNumber = tag >> 3n;
    if (fieldNumber < 1n || fieldNumber > 536870911n) {
      return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
    }

    offset = tagRes.nextOffset;
    fieldCount += 1;

    if (wireType === 0) {
      const valRes = readVarint(buf, offset);
      if (!valRes) return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
      offset = valRes.nextOffset;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 1) {
      if (offset + 8 > buf.length) return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
      offset += 8;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 5) {
      if (offset + 4 > buf.length) return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
      offset += 4;
      parts.push(buf.subarray(fieldStart, offset));
    } else if (wireType === 2) {
      const lenRes = readVarint(buf, offset);
      if (!lenRes) return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
      const len = Number(lenRes.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenRes.nextOffset + len > buf.length) {
        return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
      }

      const slice = buf.subarray(lenRes.nextOffset, lenRes.nextOffset + len);
      offset = lenRes.nextOffset + len;

      let replacedSlice = null;
      if (slice.length >= 4 && slice.includes(Buffer.from('antigravity'))) {
        if (isValidProtobufWire(slice)) {
          const nested = repairCorruptedProtobufBytes(slice, depth + 1);
          if (nested.valid && nested.repaired) {
            replacedSlice = nested.buffer;
            repairedCount += nested.repairedCount;
          }
        } else {
          const fixed = tryRepairCorruptedNestedSlice(slice);
          if (fixed) {
            replacedSlice = fixed;
            repairedCount += 1;
          }
        }
      }

      if (replacedSlice !== null) {
        const tagBuf = buf.subarray(fieldStart, tagRes.nextOffset);
        const lenBuf = encodeVarint(replacedSlice.length);
        parts.push(tagBuf, lenBuf, replacedSlice);
      } else {
        parts.push(buf.subarray(fieldStart, offset));
      }
    } else {
      return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
    }
  }

  if (fieldCount === 0 || offset !== buf.length) {
    return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
  }

  if (repairedCount > 0) {
    const outBuf = Buffer.concat(parts);
    if (!isValidProtobufWire(outBuf)) {
      return { valid: false, repaired: false, repairedCount: 0, buffer: buf };
    }
    return { valid: true, repaired: true, repairedCount, buffer: outBuf };
  }

  return { valid: true, repaired: false, repairedCount: 0, buffer: buf };
}

/**
 * Recursively parse a Protobuf binary message, rewrite matching UTF-8 string fields
 * using transformStr(str), and re-encode exact varint length prefixes at every level.
 *
 * CRITICAL: Always attempt nested Protobuf parsing BEFORE plain UTF-8 string matching!
 * In Protobuf wire format, Field 1 WireType 2 has tag 0x0A ('\n') and lengths 32..127 are
 * printable ASCII — so a nested message containing only a short path string passes
 * tryDecodeCleanUtf8(). Rewriting it as a flat string without updating its inner length
 * varint corrupts the protobuf wire format.
 *
 * Returns { valid: boolean, changed: boolean, buffer: Buffer }.
 */
function rewriteProtobufBytes(buf, transformStr, depth = 0) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || depth > 32) {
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

      // 1. Try recursively parsing/rewriting as a nested protobuf message FIRST
      let isNestedMessage = false;
      if (slice.length >= 2) {
        const nested = rewriteProtobufBytes(slice, transformStr, depth + 1);
        if (nested.valid) {
          isNestedMessage = true;
          if (nested.changed && isValidProtobufWire(nested.buffer)) {
            replacedSlice = nested.buffer;
          }
        }
      }

      // 2. Only treat as a leaf UTF-8 string if it is NOT a valid nested protobuf message
      if (!isNestedMessage) {
        const asStr = tryDecodeCleanUtf8(slice);
        if (asStr !== null) {
          const rewritten = transformStr(asStr);
          if (rewritten !== asStr) {
            replacedSlice = Buffer.from(rewritten, 'utf8');
          }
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

  if (anyChanged) {
    const outBuf = Buffer.concat(parts);
    if (depth === 0 && !isValidProtobufWire(outBuf)) {
      return { valid: false, changed: false, buffer: buf };
    }
    return {
      valid: true,
      changed: true,
      buffer: outBuf,
    };
  }

  return {
    valid: true,
    changed: false,
    buffer: buf,
  };
}

// ==================== Path Remapping Rules ====================

function encodePathForUri(p, encodeColon = false) {
  return p
    .replace(/\\/g, '/')
    .split('/')
    .map((seg, i) => {
      if (i === 0 && /^[A-Za-z]:$/.test(seg)) {
        return encodeColon ? `${seg[0].toLowerCase()}%3A` : seg;
      }
      return encodeURIComponent(seg);
    })
    .join('/');
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Create a string transformer that remaps Antigravity dataDir paths (and any other
 * Windows user's `.gemini/antigravity` path) to `targetDataDir`, preserving separator style
 * (raw `\`, JSON `\\`, forward `/`, `file:///C:/...`, and VS Code `file:///c%3A/...` URI encoding).
 */
function createAntigravityPathTransformer(targetDataDir, sourceDataDir = null) {
  const normTarget = path.resolve(targetDataDir);
  const targetBackslash = normTarget.replace(/\//g, '\\');
  const targetDoubleBackslash = targetBackslash.replace(/\\/g, '\\\\');
  const targetForward = normTarget.replace(/\\/g, '/');
  const targetUriEncoded = encodePathForUri(targetForward, false);
  const targetUriPctColon = encodePathForUri(targetForward, true);
  const targetUriPctColonUpper = targetUriPctColon.replace(/^[a-z](?=%3A)/, (c) => c.toUpperCase());

  // Explicit sourceDataDir patterns (if provided and different from targetDataDir)
  const explicitRules = [];
  if (sourceDataDir) {
    const normSrc = path.resolve(sourceDataDir);
    if (normSrc.toLowerCase() !== normTarget.toLowerCase()) {
      const srcBack = normSrc.replace(/\//g, '\\');
      const srcDouble = srcBack.replace(/\\/g, '\\\\');
      const srcFwd = normSrc.replace(/\\/g, '/');
      const srcUri = encodePathForUri(srcFwd, false);
      const srcUriPctColon = encodePathForUri(srcFwd, true);

      explicitRules.push(
        { re: new RegExp(escapeRegExp(srcDouble), 'gi'), rep: targetDoubleBackslash },
        { re: new RegExp(escapeRegExp(srcBack), 'gi'), rep: targetBackslash },
        { re: new RegExp(escapeRegExp(srcUriPctColon), 'gi'), rep: targetUriPctColon },
        { re: new RegExp(escapeRegExp(srcUri), 'gi'), rep: targetUriEncoded },
        { re: new RegExp(escapeRegExp(srcFwd), 'gi'), rep: targetForward }
      );
    }
  }

  // Generic Windows `.gemini/antigravity` matcher across different Windows usernames
  // Matches: C:\Users\<ANY>\.gemini\antigravity, C:\\Users\\<ANY>\\.gemini\\antigravity,
  //          C:/Users/<ANY>/.gemini/antigravity, C:/Users/%XX/.gemini/antigravity,
  //          c%3A/Users/%XX/.gemini/antigravity (VS Code / Antigravity URI format)
  const genericDoubleRe = /[A-Za-z]:\\\\Users\\\\[^\\/"'\r\n<>|\s]+\\\\\.gemini\\\\antigravity/gi;
  const genericBackRe = /[A-Za-z]:\\Users\\[^\\/"'\r\n<>|\s]+\\\.gemini\\antigravity/gi;
  const genericPctColonRe = /[A-Za-z]%3A\/Users\/[^\\/"'\r\n<>|\s]+\/\.gemini\/antigravity/gi;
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
    out = out.replace(genericPctColonRe, (m) => {
      const desired = /^[A-Z]/.test(m) ? targetUriPctColonUpper : targetUriPctColon;
      return m.toLowerCase() === desired.toLowerCase() ? m : desired;
    });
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
 * Safely repair any v1.2.3-corrupted nested protobufs and rewrite all embedded
 * `.gemini/antigravity` paths inside a conversation SQLite DB.
 * Returns { modifiedRows, modifiedFields, repairedFields }.
 */
function rewriteConversationDbPaths(dbPath, targetDataDir, sourceDataDir = null, options = {}) {
  if (!DatabaseSync || !fs.existsSync(dbPath)) {
    return { modifiedRows: 0, modifiedFields: 0, repairedFields: 0 };
  }

  const { compact = false } = options;
  const transformStr = createAntigravityPathTransformer(targetDataDir, sourceDataDir);
  let modifiedRows = 0;
  let modifiedFields = 0;
  let repairedFields = 0;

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
            let buf = Buffer.from(val);
            // Quick pre-check before protobuf parsing
            if (!buf.includes(Buffer.from('antigravity'))) continue;

            let fieldChanged = false;

            // Step 1: Self-heal any nested protobuf previously corrupted by <= v1.2.3
            const repairRes = repairCorruptedProtobufBytes(buf);
            if (repairRes.valid && repairRes.repaired) {
              buf = repairRes.buffer;
              repairedFields += repairRes.repairedCount;
              fieldChanged = true;
            }

            // Step 2: Protobuf-safe path rewrite (nested messages prioritized over flat strings)
            const pbRes = rewriteProtobufBytes(buf, transformStr);
            if (pbRes.valid && pbRes.changed) {
              buf = pbRes.buffer;
              fieldChanged = true;
            } else if (!pbRes.valid && !fieldChanged) {
              // Fallback: if the blob is actually plain UTF-8 text (e.g. JSON)
              const asText = tryDecodeCleanUtf8(buf);
              if (asText !== null) {
                const rewritten = transformStr(asText);
                if (rewritten !== asText) {
                  buf = Buffer.from(rewritten, 'utf8');
                  fieldChanged = true;
                }
              }
            }

            if (fieldChanged) {
              updates.push(`"${col}" = ?`);
              values.push(buf);
              modifiedFields += 1;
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

    if (compact && modifiedRows > 0) {
      try {
        db.exec('VACUUM;');
      } catch {}
    }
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

  return { modifiedRows, modifiedFields, repairedFields };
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
        if (
          ent.name === 'node_modules' ||
          ent.name === '.git' ||
          ent.name === '__pycache__' ||
          ent.name === '.venv' ||
          ent.name === 'venv'
        ) {
          continue;
        }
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
    repairedProtobufFields: 0,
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

    // Quick scan: check if DB contains antigravity references (may need path remap OR v1.2.3 protobuf self-heal)
    let needsDbCheck = false;
    try {
      const raw = fs.readFileSync(dbPath);
      if (raw.includes(Buffer.from('antigravity'))) {
        needsDbCheck = true;
      }
    } catch {}

    let dbChanged = false;
    if (needsDbCheck) {
      const origDbStat = fs.statSync(dbPath);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = path.join(dataDir, '.sync_backups', `pathfix_${stamp}_${id.slice(0, 8)}`);
      let backupCreated = false;

      // Back up before modifying (remove backup if no changes end up being needed)
      if (createBackup) {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.copyFileSync(dbPath, path.join(backupDir, file));
        if (fs.existsSync(`${dbPath}-wal`)) fs.copyFileSync(`${dbPath}-wal`, path.join(backupDir, `${file}-wal`));
        if (fs.existsSync(`${dbPath}-shm`)) fs.copyFileSync(`${dbPath}-shm`, path.join(backupDir, `${file}-shm`));
        backupCreated = true;
      }

      const res = rewriteConversationDbPaths(dbPath, dataDir, null, { compact: true });
      if (res.modifiedFields > 0 || res.repairedFields > 0) {
        dbChanged = true;
        report.modifiedDbFields += res.modifiedFields;
        report.repairedProtobufFields += res.repairedFields;
      } else if (backupCreated) {
        try {
          fs.rmSync(backupDir, { recursive: true, force: true });
        } catch {}
      }

      if (dbChanged) {
        try {
          fs.utimesSync(dbPath, origDbStat.atime, origDbStat.mtime);
        } catch {}
      }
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
  tryDecodeCleanUtf8,
  isValidProtobufWire,
  tryRepairCorruptedNestedSlice,
  repairCorruptedProtobufBytes,
  rewriteProtobufBytes,
  createAntigravityPathTransformer,
  rewriteConversationDbPaths,
  rewriteBrainTextFiles,
  rewriteSummaryRecordsInPlace,
  repairLocalDataDirPaths,
};
