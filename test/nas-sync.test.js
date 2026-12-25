const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { createNasVaultServer } = require('../nas-server/server');
const { NasCloudSync, normalizeNasBaseUrl, isPrivateLanHost } = require('../src/core/nasSync');
const { deleteLocalConversation } = require('../src/core/antigravityStore');
const { isValidProtobufWire } = require('../src/core/pathRewriter');
const {
  loadConvSyncMeta,
  saveConvSyncMeta,
  deleteConvSyncMeta,
} = require('../src/core/rowDigestStore');
const { sha256Buffer } = require('../src/core/crypto');

// ==================== Protobuf & 7-Table Antigravity Mock Helpers ====================

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function pbStringField(fieldNum, str) {
  const tag = encodeVarint((BigInt(fieldNum) << 3n) | 2n);
  const data = Buffer.from(str, 'utf8');
  return Buffer.concat([tag, encodeVarint(data.length), data]);
}

function pbMessageField(fieldNum, innerBuf) {
  const tag = encodeVarint((BigInt(fieldNum) << 3n) | 2n);
  return Buffer.concat([tag, encodeVarint(innerBuf.length), innerBuf]);
}

function pbVarintField(fieldNum, num) {
  const tag = encodeVarint((BigInt(fieldNum) << 3n) | 0n);
  return Buffer.concat([tag, encodeVarint(num)]);
}

function makeNestedStepPayload(dataDir, convId, textLabel) {
  const winPath = path.join(dataDir, 'brain', convId, 'note.html');
  const uriPath = `file:///${winPath.replace(/\\/g, '/')}`;
  const innerMsg = Buffer.concat([
    pbStringField(1, `Open ${winPath}`),
    pbStringField(2, textLabel),
    pbVarintField(3, 1),
  ]);
  return Buffer.concat([pbMessageField(1, innerMsg), pbStringField(5, uriPath)]);
}

function createMockAntigravityDir(winUser) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-nas-test-${winUser}-`));
  const dir = path.join(root, 'Users', winUser, '.gemini', 'antigravity');
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'brain'), { recursive: true });

  const sumDb = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT "",
      preview TEXT NOT NULL DEFAULT "",
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT "",
      workspace_uris TEXT NOT NULL DEFAULT "",
      status TEXT NOT NULL DEFAULT "",
      source TEXT NOT NULL DEFAULT "",
      project_id TEXT NOT NULL DEFAULT "",
      agent_name TEXT NOT NULL DEFAULT "",
      parent_conversation_id TEXT NOT NULL DEFAULT "",
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      last_user_input_time TEXT NOT NULL DEFAULT "",
      group_id TEXT NOT NULL DEFAULT ""
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  sumDb.close();
  return { root, dir };
}

function initSevenTableDb(dbPath, dataDir, convId, stepTexts, mtimeIso) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER NOT NULL DEFAULT 1,
      metadata BLOB,
      error_details BLOB,
      permissions BLOB,
      task_details BLOB,
      render_info BLOB,
      step_payload BLOB
    );
    CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS battle_mode_infos (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE IF NOT EXISTS trajectory_meta (trajectory_id TEXT PRIMARY KEY, title TEXT);
    CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT OR REPLACE INTO trajectory_meta (trajectory_id, title) VALUES (?, ?)').run(
    convId,
    stepTexts[0] || 'test'
  );
  db.prepare('INSERT OR REPLACE INTO gen_metadata (idx, data) VALUES (0, ?)').run(Buffer.from('gen-meta-0'));
  for (let i = 0; i < stepTexts.length; i++) {
    const payload = makeNestedStepPayload(dataDir, convId, stepTexts[i]);
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, 1, ?)').run(i, payload);
  }
  db.close();
  const dt = new Date(mtimeIso);
  try {
    fs.utimesSync(dbPath, dt, dt);
  } catch {}
}

function createConv(dataDir, { id, title, stepTexts, mtimeIso, brainFiles = {} }) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  initSevenTableDb(dbPath, dataDir, id, stepTexts, mtimeIso);

  const annPath = path.join(dataDir, 'annotations', `${id}.pbtxt`);
  fs.writeFileSync(annPath, `pinned: true\n# ${title}\n`, 'utf8');
  const dt = new Date(mtimeIso);
  try {
    fs.utimesSync(annPath, dt, dt);
  } catch {}

  const bDir = path.join(dataDir, 'brain', id);
  fs.mkdirSync(bDir, { recursive: true });
  for (const [rel, content] of Object.entries(brainFiles)) {
    const full = path.join(bDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    try {
      fs.utimesSync(full, dt, dt);
    } catch {}
  }

  const sumDb = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'));
  sumDb
    .prepare(
      `INSERT OR REPLACE INTO conversation_summaries
       (conversation_id, title, preview, step_count, last_modified_time, last_user_input_time)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, title, stepTexts[stepTexts.length - 1] || '', stepTexts.length, mtimeIso, mtimeIso);
  sumDb.close();
}

function appendStepsToConv(dataDir, { id, title, newSteps, mtimeIso, modifiedStep0 = null }) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath);
  if (modifiedStep0 !== null) {
    db.prepare('UPDATE steps SET step_payload = ? WHERE idx = 0').run(
      makeNestedStepPayload(dataDir, id, modifiedStep0)
    );
  }
  const maxRow = db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps').get();
  let nextIdx = Number(maxRow.m) + 1;
  for (const t of newSteps) {
    db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, 1, ?)').run(
      nextIdx++,
      makeNestedStepPayload(dataDir, id, t)
    );
  }
  const totalRow = db.prepare('SELECT COUNT(*) AS c FROM steps').get();
  const totalSteps = Number(totalRow.c);
  db.close();

  const dt = new Date(mtimeIso);
  try {
    fs.utimesSync(dbPath, dt, dt);
  } catch {}
  const sumDb = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'));
  sumDb
    .prepare(
      'UPDATE conversation_summaries SET title = ?, step_count = ?, last_modified_time = ?, last_user_input_time = ? WHERE conversation_id = ?'
    )
    .run(title, totalSteps, mtimeIso, mtimeIso, id);
  sumDb.close();
  return totalSteps;
}

function readStepsDecoded(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT idx, step_payload FROM steps ORDER BY idx').all();
  db.close();
  const out = [];
  for (const r of rows) {
    const buf = Buffer.from(r.step_payload);
    assert.equal(isValidProtobufWire(buf), true, `Step ${r.idx} protobuf must be valid wire format`);
    out.push({ idx: Number(r.idx), text: buf.toString('utf8') });
  }
  return out;
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function getUnusedPort() {
  return new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function runTests() {
  console.log('=== 测试 v1.4.0 私有 NAS 云盘同步、双地址切换与多作用域隔离 ===');

  const tmpDirs = [];
  const servers = [];
  const trackDir = (d) => {
    tmpDirs.push(d);
    return d;
  };

  try {
    // Utility checks
    assert.equal(normalizeNasBaseUrl('192.168.31.2:19530/'), 'http://192.168.31.2:19530');
    assert.equal(normalizeNasBaseUrl('https://sync.fortheemperor.work///'), 'https://sync.fortheemperor.work');
    assert.equal(isPrivateLanHost('http://192.168.31.2:19530'), true);
    assert.equal(isPrivateLanHost('http://10.0.0.5:19530'), true);
    assert.equal(isPrivateLanHost('http://172.16.1.2:19530'), true);
    assert.equal(isPrivateLanHost('http://172.32.1.2:19530'), false);
    assert.equal(isPrivateLanHost('https://sync.fortheemperor.work'), false);

    // Start primary NAS Vault server
    const nasDataDir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nas-vault-')));
    const ACCESS_TOKEN = 'test-nas-secret-token-2026';
    const nasServer = createNasVaultServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: nasDataDir,
      accessToken: ACCESS_TOKEN,
      onLog: () => {},
    });
    servers.push(nasServer);
    const { port: nasPort, vaultId: serverVaultId } = await nasServer.start();
    const nasUrl = `http://127.0.0.1:${nasPort}`;

    // ==================== [1/8] Auth & Security checks ====================
    {
      const healthRes = await fetch(`${nasUrl}/health`);
      assert.equal(healthRes.status, 200);

      const noAuthRes = await fetch(`${nasUrl}/api/v1/ping`);
      assert.equal(noAuthRes.status, 401);

      const wrongAuthRes = await fetch(`${nasUrl}/api/v1/ping`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      assert.equal(wrongAuthRes.status, 401);

      const okPing = await fetch(`${nasUrl}/api/v1/ping`, {
        headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      assert.equal(okPing.status, 200);
      const pingJson = await okPing.json();
      assert.equal(pingJson.vaultId, serverVaultId);

      // Invalid namespace
      const badNs = await fetch(`${nasUrl}/api/v1/vault/bad-ns!/list`, {
        headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      assert.equal(badNs.status, 400);

      // Path traversal rejection (encoded & raw)
      const validNs = '0123456789abcdef';
      for (const badKey of ['bundles/..%2f..%2fsecret', 'blobs/..%2f.vault_id', 'other/file.bin', 'bundles/a..b.agyenc']) {
        const res = await fetch(`${nasUrl}/api/v1/vault/${validNs}/objects/${badKey}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
          body: Buffer.from('evil'),
        });
        assert.equal(res.status, 400, `Expected 400 for bad key: ${badKey}`);
      }

      // SHA-256 mismatch rejection
      const payload = Buffer.from('hello-nas');
      const mismatchRes = await fetch(`${nasUrl}/api/v1/vault/${validNs}/objects/bundles/test.agyenc`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ACCESS_TOKEN}`,
          'X-Content-Sha256': '0'.repeat(64),
        },
        body: payload,
      });
      assert.equal(mismatchRes.status, 400);
      const mismatchJson = await mismatchRes.json();
      assert.equal(mismatchJson.error, 'sha256_mismatch');

      // Valid PUT -> GET -> DELETE
      const realSha = sha256Buffer(payload);
      const putRes = await fetch(`${nasUrl}/api/v1/vault/${validNs}/objects/bundles/ok.agyenc`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${ACCESS_TOKEN}`,
          'X-Content-Sha256': realSha,
        },
        body: payload,
      });
      assert.equal(putRes.status, 200);
      const existsRes = await fetch(`${nasUrl}/api/v1/vault/${validNs}/exists`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ keys: ['bundles/ok.agyenc', 'bundles/missing.agyenc'] }),
      });
      assert.deepEqual((await existsRes.json()).existing, ['bundles/ok.agyenc']);
      const delRes = await fetch(`${nasUrl}/api/v1/vault/${validNs}/objects/bundles/ok.agyenc`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ACCESS_TOKEN}` },
      });
      assert.equal(delRes.status, 200);
      console.log('  ✓ [1/8] 服务端鉴权、路径穿越拦截、SHA-256 校验与基础对象 API 通过');
    }

    // ==================== [2/8] testConnection + LAN priority & WAN fallback ====================
    {
      const deadPort = await getUnusedPort();
      const client = new NasCloudSync({ lanProbeTimeoutMs: 400 });

      const bothRes = await client.testConnection({
        nasLanUrl: `http://127.0.0.1:${deadPort}`,
        nasWanUrl: nasUrl,
        nasToken: ACCESS_TOKEN,
      });
      assert.equal(bothRes.lan.ok, false);
      assert.equal(bothRes.wan.ok, true);
      assert.equal(bothRes.activeMode, 'wan');
      assert.equal(bothRes.vaultId, serverVaultId);

      // Fallback during resolveEndpoint
      const epFallback = await client.resolveEndpoint({
        nasLanUrl: `http://127.0.0.1:${deadPort}`,
        nasWanUrl: nasUrl,
        nasToken: ACCESS_TOKEN,
      });
      assert.equal(epFallback.mode, 'wan');
      assert.equal(epFallback.fallbackFromLan, true);
      assert.equal(epFallback.vaultId, serverVaultId);

      // LAN priority when both reachable
      const epLan = await client.resolveEndpoint({
        nasLanUrl: nasUrl,
        nasWanUrl: `http://127.0.0.1:${deadPort}`,
        nasToken: ACCESS_TOKEN,
      });
      assert.equal(epLan.mode, 'lan');
      assert.equal(epLan.fallbackFromLan, false);
      assert.equal(epLan.vaultId, serverVaultId);

      // 401 on LAN MUST NOT be masked by WAN fallback
      await assert.rejects(
        () =>
          client.resolveEndpoint({
            nasLanUrl: nasUrl,
            nasWanUrl: `http://127.0.0.1:${deadPort}`,
            nasToken: 'bad-token',
          }),
        /401/
      );
      console.log('  ✓ [2/8] 双地址连接测试、局域网优先、外网自动回退与 401 透传保护通过');
    }

    // Common mock devices & account
    const devA = createMockAntigravityDir('HEYTEA');
    const devB = createMockAntigravityDir('GUTS');
    trackDir(devA.root);
    trackDir(devB.root);

    const baseCfg = {
      accountId: 'chenhu@test.local',
      syncKey: 'strong-sync-key-123',
      nasToken: ACCESS_TOKEN,
      nasLanUrl: nasUrl,
      nasWanUrl: '',
      includeBrain: true,
      skipLogs: true,
      conflictPolicy: 'newest',
      syncDeletes: true,
    };
    const cfgA = { ...baseCfg, deviceName: 'OfficePC', dataDir: devA.dir };
    const cfgB = { ...baseCfg, deviceName: 'HomePC', dataDir: devB.dir };
    const nasClient = new NasCloudSync({ casMinBytes: 64 * 1024, chunkBytes: 8 * 1024 * 1024 });

    // ==================== [3/8] Full E2EE bidirectional sync + cross-user Protobuf rewrite ====================
    const conv1 = '11111111-1111-4111-8111-111111111111';
    const conv2 = '22222222-2222-4222-8222-222222222222';
    const SECRET_MARKER = 'TOP_SECRET_PLAIN_TEXT_SHOULD_BE_ENCRYPTED_987654';
    const sharedMedia = crypto.randomBytes(96 * 1024); // > 64KB -> triggers CAS
    const sharedMediaSha = sha256Buffer(sharedMedia);

    createConv(devA.dir, {
      id: conv1,
      title: 'NAS 跨机测试对话',
      stepTexts: [SECRET_MARKER, 'step-two-from-HEYTEA'],
      mtimeIso: '2026-12-24T10:00:00.000Z',
      brainFiles: {
        'note.html': `<a href="${path.join(devA.dir, 'brain', conv1, 'media.bin')}">link</a>`,
        'media.bin': sharedMedia,
      },
    });

    {
      const rA1 = await nasClient.syncWithCloud(cfgA);
      assert.equal(rA1.stats.pushed, 1);
      assert.equal(rA1.stats.casUploaded, 1);
      assert.equal(rA1.stats.errors.length, 0);

      // Verify zero plaintext leakage inside NAS data directory
      const vaultFiles = walkFiles(path.join(nasDataDir, 'vault'));
      assert.ok(vaultFiles.length >= 3, 'Expected manifest + bundle + CAS blob on disk');
      for (const f of vaultFiles) {
        if (f.endsWith('manifest.meta.json')) continue;
        const raw = fs.readFileSync(f);
        assert.equal(raw.includes(Buffer.from(SECRET_MARKER)), false, `Plaintext leaked in ${f}`);
        assert.equal(raw.includes(sharedMedia.subarray(0, 64)), false, `Raw media leaked in ${f}`);
      }

      // Device B pulls and verifies cross-username Protobuf + brain HTML rewriting
      const rB1 = await nasClient.syncWithCloud(cfgB);
      assert.equal(rB1.stats.pulled, 1);
      assert.equal(rB1.stats.errors.length, 0);

      const stepsB = readStepsDecoded(path.join(devB.dir, 'conversations', `${conv1}.db`));
      assert.equal(stepsB.length, 2);
      assert.ok(stepsB[0].text.includes(devB.dir), `Protobuf path should be rewritten to ${devB.dir}`);
      assert.ok(stepsB[0].text.includes(devB.dir.replace(/\\/g, '/')), 'URI path should be rewritten to devB');
      assert.equal(stepsB[0].text.includes(devA.dir), false, 'Old dataDir should be gone');

      const htmlB = fs.readFileSync(path.join(devB.dir, 'brain', conv1, 'note.html'), 'utf8');
      assert.ok(htmlB.includes(devB.dir), `HTML link should be rewritten to ${devB.dir}`);
      assert.equal(sha256Buffer(fs.readFileSync(path.join(devB.dir, 'brain', conv1, 'media.bin'))), sharedMediaSha);

      // Zero-loop check: second sync on both sides transfers nothing
      const rA2 = await nasClient.syncWithCloud(cfgA);
      const rB2 = await nasClient.syncWithCloud(cfgB);
      assert.equal(rA2.stats.pushed + rA2.stats.pulled, 0);
      assert.equal(rB2.stats.pushed + rB2.stats.pulled, 0);
      console.log('  ✓ [3/8] E2EE 密文落盘、跨用户名 Protobuf 路径重写与零死循环基线验证通过');
    }

    // ==================== [4/8] SQLite Row-Level Delta + CAS Dedup + Compaction + GC ====================
    {
      // Append step + modify step 0 on A -> delta push
      appendStepsToConv(devA.dir, {
        id: conv1,
        title: 'NAS 跨机测试对话 (已续聊)',
        modifiedStep0: 'MODIFIED_STEP_0_MARKER',
        newSteps: ['step-three-delta'],
        mtimeIso: '2026-12-24T10:05:00.000Z',
      });

      const rA3 = await nasClient.syncWithCloud(cfgA);
      assert.equal(rA3.stats.pushed, 1);
      assert.equal(rA3.stats.pushedDeltas, 1);
      assert.equal(rA3.stats.casUploaded, 0); // unchanged CAS attachment reused!

      // Device B fast-forward delta pull + local disk CAS reuse
      const rB3 = await nasClient.syncWithCloud(cfgB);
      assert.equal(rB3.stats.pulled, 1);
      assert.equal(rB3.stats.pulledDeltas, 1);
      const stepsB = readStepsDecoded(path.join(devB.dir, 'conversations', `${conv1}.db`));
      assert.equal(stepsB.length, 3);
      assert.ok(stepsB[0].text.includes('MODIFIED_STEP_0_MARKER'));
      assert.ok(stepsB[2].text.includes('step-three-delta'));

      // Push a second conversation sharing the EXACT SAME >64KB media -> CAS dedup (0 uploaded, 1 reused)
      createConv(devA.dir, {
        id: conv2,
        title: '共享大附件对话',
        stepTexts: ['uses-same-media'],
        mtimeIso: '2026-12-24T10:10:00.000Z',
        brainFiles: { 'dup_media.bin': sharedMedia },
      });
      const rA4 = await nasClient.syncWithCloud(cfgA);
      assert.equal(rA4.stats.pushed, 1);
      assert.equal(rA4.stats.casUploaded, 0);
      assert.equal(rA4.stats.casReused, 1);

      // Test compaction (maxDeltasPerBase: 2)
      const compactClient = new NasCloudSync({ casMinBytes: 64 * 1024, maxDeltasPerBase: 2 });
      appendStepsToConv(devA.dir, {
        id: conv1,
        title: 'NAS 跨机测试对话 (delta2)',
        newSteps: ['step-four-delta2'],
        mtimeIso: '2026-12-24T10:12:00.000Z',
      });
      const rComp1 = await compactClient.syncWithCloud(cfgA);
      assert.equal(rComp1.stats.pushedDeltas, 1);

      appendStepsToConv(devA.dir, {
        id: conv1,
        title: 'NAS 跨机测试对话 (compacted)',
        newSteps: ['step-five-compact'],
        mtimeIso: '2026-12-24T10:14:00.000Z',
      });
      const rComp2 = await compactClient.syncWithCloud(cfgA);
      assert.equal(rComp2.stats.pushed, 1);
      assert.equal(rComp2.stats.pushedDeltas, 0); // compacted to fresh base snapshot!

      // Sync B to confirm compacted state
      const rB4 = await nasClient.syncWithCloud(cfgB);
      assert.equal(rB4.stats.pulled, 2);
      assert.equal(readStepsDecoded(path.join(devB.dir, 'conversations', `${conv1}.db`)).length, 5);

      const { ns } = nasClient._getNamespace(cfgA.accountId, cfgA.syncKey);
      const blobDiskPath = path.join(nasDataDir, 'vault', ns, 'blobs', `${sharedMediaSha}.agyenc`);
      assert.equal(fs.existsSync(blobDiskPath), true);

      // Delete conv2 on A (conv1 still references sharedMedia) -> blob must survive
      deleteLocalConversation(devA.dir, conv2, { createBackup: false });
      const rDel1 = await nasClient.syncWithCloud(cfgA);
      assert.equal(rDel1.stats.deletedRemote, 1);
      assert.equal(fs.existsSync(blobDiskPath), true, 'CAS blob still referenced by conv1 must NOT be GCd');

      // Delete conv1 on A -> refcount hits 0 -> blob must be GCd
      deleteLocalConversation(devA.dir, conv1, { createBackup: false });
      const rDel2 = await nasClient.syncWithCloud(cfgA);
      assert.equal(rDel2.stats.deletedRemote, 1);
      assert.equal(fs.existsSync(blobDiskPath), false, 'Unreferenced CAS blob must be GCd');

      console.log('  ✓ [4/8] SQLite 行级增量、CAS 去重/复用、自动压实与引用计数 GC 通过');
    }

    // ==================== [5/8] Bidirectional delete, resurrection & mass-delete fuse ====================
    {
      // B still has conv1 & conv2 locally; sync B -> conv2 deleted locally with backup, conv1 resurrected if edited
      appendStepsToConv(devB.dir, {
        id: conv1,
        title: '复活测试对话',
        newSteps: ['new-message-after-delete'],
        mtimeIso: new Date(Date.now() + 10000).toISOString(),
      });
      const rBdel = await nasClient.syncWithCloud(cfgB);
      assert.equal(rBdel.stats.deletedLocal, 1); // conv2 deleted
      assert.equal(rBdel.stats.pushed, 1); // conv1 resurrected
      assert.equal(fs.existsSync(path.join(devB.dir, 'conversations', `${conv2}.db`)), false);
      assert.ok(fs.existsSync(path.join(devB.dir, '.sync_backups')));

      // Mass-delete fuse: push 10 conversations from B, then wipe local DBs on B (keeping syncState!)
      const massIds = [];
      for (let i = 0; i < 10; i++) {
        const cid = `99999999-0000-4000-8000-${String(i).padStart(12, '0')}`;
        massIds.push(cid);
        createConv(devB.dir, {
          id: cid,
          title: `Mass-${i}`,
          stepTexts: [`mass-step-${i}`],
          mtimeIso: '2026-12-24T11:00:00.000Z',
        });
      }
      const rPushMass = await nasClient.syncWithCloud(cfgB);
      assert.equal(rPushMass.stats.pushed, 10);

      for (const cid of massIds) {
        deleteLocalConversation(devB.dir, cid, { createBackup: false });
      }
      const diffCheck = await nasClient.previewCloudDiff(cfgB);
      assert.equal(diffCheck.massDeleteBlocked, true);
      const rFuse = await nasClient.syncWithCloud(cfgB);
      assert.equal(rFuse.stats.deletedRemote, 0);
      assert.equal(rFuse.stats.pulled, 10);
      console.log('  ✓ [5/8] 双向删除墓碑、删除后新消息复活与批量防误删熔断保护通过');
    }

    // ==================== [6/8] Optimistic lock 409 Conflict retry without re-uploading ====================
    {
      const convC1 = '33333333-3333-4333-8333-333333333333';
      const convC2 = '44444444-4444-4444-8444-444444444444';
      const devC = createMockAntigravityDir('USERC');
      const devD = createMockAntigravityDir('USERD');
      trackDir(devC.root);
      trackDir(devD.root);

      const nasConflictDir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nas-conflict-')));
      const cSrv = createNasVaultServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: nasConflictDir,
        accessToken: ACCESS_TOKEN,
        onLog: () => {},
      });
      servers.push(cSrv);
      const { port: cPort } = await cSrv.start();
      const cUrl = `http://127.0.0.1:${cPort}`;

      createConv(devC.dir, {
        id: convC1,
        title: '并发 C',
        stepTexts: ['from-C'],
        mtimeIso: '2026-12-24T12:00:00.000Z',
      });
      createConv(devD.dir, {
        id: convC2,
        title: '并发 D',
        stepTexts: ['from-D'],
        mtimeIso: '2026-12-24T12:00:00.000Z',
      });

      let putCallsForC1 = 0;
      let injectedConflict = false;
      const clientC = new NasCloudSync({
        fetchImpl: async (url, init) => {
          if (init && init.method === 'PUT' && String(url).includes(convC1)) {
            putCallsForC1 += 1;
          }
          // Just before C commits manifest for the first time, let D slip in a commit -> forces 409 on C!
          if (!injectedConflict && init && init.method === 'POST' && String(url).endsWith('/manifest')) {
            injectedConflict = true;
            const plainClientD = new NasCloudSync();
            await plainClientD.syncWithCloud({
              ...baseCfg,
              nasLanUrl: cUrl,
              deviceName: 'DevD',
              dataDir: devD.dir,
            });
          }
          return globalThis.fetch(url, init);
        },
      });

      const rC = await clientC.syncWithCloud({
        ...baseCfg,
        nasLanUrl: cUrl,
        deviceName: 'DevC',
        dataDir: devC.dir,
      });
      assert.equal(rC.stats.pushed, 1);
      assert.equal(rC.stats.errors.length, 0);
      assert.equal(putCallsForC1, 1, '409 conflict retry MUST NOT re-upload object bundles');

      // Both convC1 and convC2 must coexist in manifest
      const manifestCheck = await new NasCloudSync().fetchCloudManifest({
        ...baseCfg,
        nasLanUrl: cUrl,
        dataDir: devC.dir,
      });
      assert.ok(manifestCheck.data.conversations[convC1]);
      assert.ok(manifestCheck.data.conversations[convC2]);
      console.log('  ✓ [6/8] 409 乐观锁并发冲突自动无损合并重试（免重传数据块）通过');
    }

    // ==================== [7/8] Multi-part chunking & obsolete chunk cleanup ====================
    {
      const nasChunkDir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nas-chunk-')));
      const chSrv = createNasVaultServer({
        host: '127.0.0.1',
        port: 0,
        dataDir: nasChunkDir,
        accessToken: ACCESS_TOKEN,
        onLog: () => {},
      });
      servers.push(chSrv);
      const { port: chPort } = await chSrv.start();
      const chUrl = `http://127.0.0.1:${chPort}`;

      const devChA = createMockAntigravityDir('CH_A');
      const devChB = createMockAntigravityDir('CH_B');
      trackDir(devChA.root);
      trackDir(devChB.root);

      const chConv = '55555555-5555-4555-8555-555555555555';
      const bigText = crypto.randomBytes(120 * 1024).toString('base64');
      createConv(devChA.dir, {
        id: chConv,
        title: '分片大对话',
        stepTexts: [bigText],
        mtimeIso: '2026-12-24T13:00:00.000Z',
      });

      const smallChunkClient = new NasCloudSync({ chunkBytes: 24 * 1024, casMinBytes: 500 * 1024 });
      const rUp = await smallChunkClient.syncWithCloud({
        ...baseCfg,
        nasLanUrl: chUrl,
        deviceName: 'ChA',
        dataDir: devChA.dir,
      });
      assert.equal(rUp.stats.pushed, 1);
      const m1 = await smallChunkClient.fetchCloudManifest({ ...baseCfg, nasLanUrl: chUrl });
      const oldChunks = m1.data.conversations[chConv].bundleChunks;
      assert.ok(Array.isArray(oldChunks) && oldChunks.length >= 4, `Expected >=4 chunks, got ${oldChunks && oldChunks.length}`);

      // Pull & reassemble on B
      const rDown = await smallChunkClient.syncWithCloud({
        ...baseCfg,
        nasLanUrl: chUrl,
        deviceName: 'ChB',
        dataDir: devChB.dir,
      });
      assert.equal(rDown.stats.pulled, 1);
      const stepsChB = readStepsDecoded(path.join(devChB.dir, 'conversations', `${chConv}.db`));
      assert.ok(stepsChB[0].text.includes(bigText.slice(0, 128)));

      // Replace with smaller base snapshot (simulate non-delta full base push / compaction) -> old chunk files must be cleaned up atomically
      const dbP = path.join(devChA.dir, 'conversations', `${chConv}.db`);
      fs.unlinkSync(dbP);
      deleteConvSyncMeta(devChA.dir, chConv);
      createConv(devChA.dir, {
        id: chConv,
        title: '分片变小对话',
        stepTexts: ['tiny-now'],
        mtimeIso: '2026-12-24T13:05:00.000Z',
      });
      const rUp2 = await smallChunkClient.syncWithCloud({
        ...baseCfg,
        nasLanUrl: chUrl,
        deviceName: 'ChA',
        dataDir: devChA.dir,
      });
      assert.equal(rUp2.stats.pushed, 1);
      assert.equal(rUp2.stats.pushedDeltas, 0);
      const { ns } = smallChunkClient._getNamespace(baseCfg.accountId, baseCfg.syncKey);
      for (const ck of oldChunks) {
        assert.equal(fs.existsSync(path.join(nasChunkDir, 'vault', ns, ck)), false, `Old chunk should be removed: ${ck}`);
      }
      console.log(`  ✓ [7/8] 多分片并行上传重组 (${oldChunks.length} 分片) 与旧分片自动清理通过`);
    }

    // ==================== [8/8] Multi-scope rowDigestStore v2 isolation ====================
    {
      const isoDir = trackDir(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scope-iso-')));
      const convIso = '66666666-6666-4666-8666-666666666666';
      const scopeNas = 'nas:vault-1:vault/abc';
      const scopeGh = 'github:GUTS-ch/vault:main:vault/abc';

      // Legacy v1 file migration check
      const rowsDir = path.join(isoDir, '.agy_sync_rows');
      fs.mkdirSync(rowsDir, { recursive: true });
      fs.writeFileSync(
        path.join(rowsDir, `${convIso}.json`),
        JSON.stringify({ version: 1, scopeKey: scopeGh, conversationId: convIso, baseId: 'gh-base-1', deltaSeq: 3 }),
        'utf8'
      );
      assert.equal(loadConvSyncMeta(isoDir, scopeGh, convIso).baseId, 'gh-base-1');
      assert.equal(loadConvSyncMeta(isoDir, scopeNas, convIso), null);

      // Save NAS scope -> preserves legacy GitHub scope inside v2 map
      saveConvSyncMeta(isoDir, scopeNas, convIso, { baseId: 'nas-base-9', deltaSeq: 1 });
      assert.equal(loadConvSyncMeta(isoDir, scopeGh, convIso).baseId, 'gh-base-1');
      assert.equal(loadConvSyncMeta(isoDir, scopeGh, convIso).deltaSeq, 3);
      assert.equal(loadConvSyncMeta(isoDir, scopeNas, convIso).baseId, 'nas-base-9');
      assert.equal(loadConvSyncMeta(isoDir, scopeNas, convIso).deltaSeq, 1);

      // Deleting only NAS scope keeps GitHub scope intact
      deleteConvSyncMeta(isoDir, convIso, scopeNas);
      assert.equal(loadConvSyncMeta(isoDir, scopeNas, convIso), null);
      assert.equal(loadConvSyncMeta(isoDir, scopeGh, convIso).baseId, 'gh-base-1');

      // Deleting without scopeKey removes file completely (backward compatibility)
      deleteConvSyncMeta(isoDir, convIso);
      assert.equal(fs.existsSync(path.join(rowsDir, `${convIso}.json`)), false);
      console.log('  ✓ [8/8] rowDigestStore v2 多作用域隔离与旧版 v1 平滑迁移通过');
    }

    console.log('\n🎉 v1.4.0 私有 NAS 云盘全部 8 项测试验证通过！');
  } finally {
    for (const s of servers) {
      try {
        await s.stop();
      } catch {}
    }
    for (const d of tmpDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  }
}

runTests().catch((err) => {
  console.error('\n❌ 测试失败:', err);
  process.exit(1);
});
