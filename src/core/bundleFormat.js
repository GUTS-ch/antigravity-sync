const path = require('node:path');
const zlib = require('node:zlib');

const MAGIC_BUNDLE = Buffer.from('AGYB', 'ascii');
const MAGIC_DELTA = Buffer.from('AGYD', 'ascii');
const FORMAT_VERSION_V2 = 2;
const FLAG_HEADER_GZIP = 1;

// Files > 64 KB are eligible for content-addressed external blob storage (CAS) on GitHub Cloud
const CAS_MIN_BYTES = 64 * 1024;

// Extensions that are already compressed — skipping gzip saves CPU and avoids size bloat
const INCOMPRESSIBLE_EXTS = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.avi',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.glb',
  '.gz',
  '.gzip',
  '.zip',
  '.7z',
  '.rar',
  '.zst',
  '.bz2',
  '.xz',
  '.mp3',
  '.m4a',
  '.aac',
  '.ogg',
  '.opus',
  '.woff2',
  '.pdf',
]);

function isCompressiblePath(relPath) {
  const ext = path.extname(String(relPath || '')).toLowerCase();
  return !INCOMPRESSIBLE_EXTS.has(ext);
}

/**
 * Compress buffer selectively; skips gzip on already-compressed extensions or when gzip doesn't save space.
 * Returns { buffer: Buffer, compression: 'gzip' | 'none' }.
 */
function compressSelective(buf, relPath = '', level = 5) {
  if (!Buffer.isBuffer(buf) || buf.length < 128 || !isCompressiblePath(relPath)) {
    return { buffer: buf, compression: 'none' };
  }
  const gz = zlib.gzipSync(buf, { level });
  if (gz.length < buf.length * 0.97) {
    return { buffer: gz, compression: 'gzip' };
  }
  return { buffer: buf, compression: 'none' };
}

function decompressSelective(buf, compression) {
  if (!Buffer.isBuffer(buf)) return Buffer.alloc(0);
  if (compression === 'gzip') {
    return zlib.gunzipSync(buf);
  }
  if (!compression || compression === 'none') {
    return buf;
  }
  throw new Error(`不支持的压缩格式: ${compression}`);
}

/**
 * Encode a v2 binary framed bundle (`AGYB`).
 * Eliminates JSON+Base64 +33% bloat by concatenating binary body segments directly after a small UTF-8 JSON header.
 */
function encodeV2Bundle(headerObj, bodySegments = []) {
  const header = { ...headerObj, version: FORMAT_VERSION_V2 };
  const rawHeaderBuf = Buffer.from(JSON.stringify(header), 'utf8');
  let headerBuf = rawHeaderBuf;
  let flags = 0;
  if (rawHeaderBuf.length >= 128) {
    const gz = zlib.gzipSync(rawHeaderBuf, { level: 5 });
    if (gz.length < rawHeaderBuf.length * 0.95) {
      headerBuf = gz;
      flags |= FLAG_HEADER_GZIP;
    }
  }
  const prefix = Buffer.alloc(10);
  MAGIC_BUNDLE.copy(prefix, 0);
  prefix[4] = FORMAT_VERSION_V2;
  prefix[5] = flags;
  prefix.writeUInt32BE(headerBuf.length, 6);
  return Buffer.concat([prefix, headerBuf, ...bodySegments]);
}

function isV2BundleBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 10 && buf.subarray(0, 4).equals(MAGIC_BUNDLE);
}

/**
 * Decode either a v2 binary framed bundle (`AGYB`) or a legacy v1 gzipped JSON bundle.
 * Returns:
 * - For v1: { formatVersion: 1, bundle: <v1 JSON obj> }
 * - For v2: { formatVersion: 2, header: <v2 header obj>, body: <Buffer slice starting at body offset> }
 */
function decodeBundleAnyVersion(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length < 10) {
    throw new Error('无效的同步数据包（体积过小）');
  }

  // Direct v2 binary frame
  if (isV2BundleBuffer(rawBuf)) {
    const version = rawBuf[4];
    if (version !== FORMAT_VERSION_V2) {
      throw new Error(`不支持的同步数据包版本: v${version}，请升级 Antigravity Sync`);
    }
    const flags = rawBuf[5];
    const headerLen = rawBuf.readUInt32BE(6);
    if (10 + headerLen > rawBuf.length) {
      throw new Error('同步数据包头部长度越界（数据损坏）');
    }
    const headerSlice = rawBuf.subarray(10, 10 + headerLen);
    const headerJsonBuf = flags & FLAG_HEADER_GZIP ? zlib.gunzipSync(headerSlice) : headerSlice;
    const header = JSON.parse(headerJsonBuf.toString('utf8'));
    const body = rawBuf.subarray(10 + headerLen);
    return { formatVersion: 2, header, body };
  }

  // Legacy v1 (or gzipped v2)
  const inflated = zlib.gunzipSync(rawBuf);
  if (isV2BundleBuffer(inflated)) {
    return decodeBundleAnyVersion(inflated);
  }

  const bundle = JSON.parse(inflated.toString('utf8'));
  if (!bundle || bundle.version !== 1 || !bundle.conversationId) {
    throw new Error('无效的同步数据包格式');
  }
  return { formatVersion: 1, bundle };
}

/**
 * Encode SQLite row-level delta payload into a compact binary frame (`AGYD`) + gzip.
 * Zero Base64 overhead for SQLite BLOB columns (e.g. steps.step_payload, gen_metadata.data).
 *
 * Input `deltaTables`: Array of { table, pk, columns, rows: Array<Array<rawSqliteVal>>, deletedPks: Array<string|number> }
 */
function encodeDeltaPayload(deltaTables) {
  const blobChunks = [];
  let blobOffset = 0;

  const encodedTables = deltaTables.map((t) => {
    const encodedRows = t.rows.map((rowArr) =>
      rowArr.map((val) => {
        if (val === null || val === undefined) return { t: 'null' };
        if (typeof val === 'bigint') return { t: 'bigint', v: val.toString() };
        if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
          const buf = Buffer.isBuffer(val) ? val : Buffer.from(val.buffer, val.byteOffset, val.byteLength);
          const ref = { t: 'blob', o: blobOffset, l: buf.length };
          blobChunks.push(buf);
          blobOffset += buf.length;
          return ref;
        }
        return { t: typeof val, v: val };
      })
    );
    return {
      table: t.table,
      pk: t.pk,
      columns: t.columns,
      rows: encodedRows,
      deletedPks: t.deletedPks || [],
    };
  });

  const metaBuf = Buffer.from(JSON.stringify({ version: 1, tables: encodedTables }), 'utf8');
  const prefix = Buffer.alloc(8);
  MAGIC_DELTA.copy(prefix, 0);
  prefix.writeUInt32BE(metaBuf.length, 4);

  const rawFrame = Buffer.concat([prefix, metaBuf, ...blobChunks]);
  return zlib.gzipSync(rawFrame, { level: 5 });
}

/**
 * Decode a gzipped `AGYD` SQLite delta payload back into JS tables with raw Buffer BLOBs.
 */
function decodeDeltaPayload(gzBuf) {
  const rawFrame = zlib.gunzipSync(gzBuf);
  if (rawFrame.length < 8 || !rawFrame.subarray(0, 4).equals(MAGIC_DELTA)) {
    throw new Error('无效的 SQLite 增量数据包');
  }
  const metaLen = rawFrame.readUInt32BE(4);
  if (8 + metaLen > rawFrame.length) {
    throw new Error('SQLite 增量数据包头部越界');
  }
  const meta = JSON.parse(rawFrame.subarray(8, 8 + metaLen).toString('utf8'));
  const blobPool = rawFrame.subarray(8 + metaLen);

  const tables = (meta.tables || []).map((t) => {
    const rows = (t.rows || []).map((rowArr) =>
      rowArr.map((cell) => {
        if (!cell || cell.t === 'null') return null;
        if (cell.t === 'bigint') return BigInt(cell.v);
        if (cell.t === 'blob') {
          if (cell.o < 0 || cell.l < 0 || cell.o + cell.l > blobPool.length) {
            throw new Error('SQLite 增量 BLOB 偏移越界');
          }
          return Buffer.from(blobPool.subarray(cell.o, cell.o + cell.l));
        }
        return cell.v;
      })
    );
    return {
      table: t.table,
      pk: t.pk,
      columns: t.columns,
      rows,
      deletedPks: t.deletedPks || [],
    };
  });

  return tables;
}

module.exports = {
  MAGIC_BUNDLE,
  MAGIC_DELTA,
  FORMAT_VERSION_V2,
  CAS_MIN_BYTES,
  INCOMPRESSIBLE_EXTS,
  isCompressiblePath,
  compressSelective,
  decompressSelective,
  encodeV2Bundle,
  isV2BundleBuffer,
  decodeBundleAnyVersion,
  encodeDeltaPayload,
  decodeDeltaPayload,
};
