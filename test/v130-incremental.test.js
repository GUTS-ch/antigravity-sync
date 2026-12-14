const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { GitHubCloudSync } = require('../src/core/githubSync');
const {
  exportConversationBundle,
  exportConversationBundleV2,
  importConversationBundle,
  deleteLocalConversation,
  scanSingleConversation,
} = require('../src/core/antigravityStore');
const { decodeBundleAnyVersion, compressSelective } = require('../src/core/bundleFormat');
const { isValidProtobufWire } = require('../src/core/pathRewriter');
const { deriveAccountKeys, encryptBuffer, sha256Buffer } = require('../src/core/crypto');
const { loadConvSyncMeta } = require('../src/core/rowDigestStore');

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

function createMockAntigravityDir(customSubPath) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v130-'));
  const dir = customSubPath ? path.join(root, customSubPath) : root;
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'brain'), { recursive: true });

  const sumDb = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      last_user_input_time TEXT,
      group_id TEXT
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT
    );
  `);
  sumDb.close();
  return { root, dir };
}

function initRealAntigravityConvSchema(db) {
  db.exec(`
    CREATE TABLE \`battle_mode_infos\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
    CREATE TABLE \`executor_metadata\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
    CREATE TABLE \`gen_metadata\` (\`idx\` integer,\`data\` blob,\`size\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
    CREATE TABLE \`parent_references\` (\`idx\` integer,\`data\` blob,PRIMARY KEY (\`idx\`));
    CREATE TABLE \`steps\` (\`idx\` integer,\`step_type\` integer NOT NULL DEFAULT 0,\`status\` integer NOT NULL DEFAULT 0,\`has_subtrajectory\` numeric NOT NULL DEFAULT false,\`metadata\` blob,\`error_details\` blob,\`permissions\` blob,\`task_details\` blob,\`render_info\` blob,\`step_payload\` blob,\`step_format\` integer NOT NULL DEFAULT 0,PRIMARY KEY (\`idx\`));
    CREATE TABLE \`trajectory_meta\` (\`trajectory_id\` text,\`cascade_id\` text,\`trajectory_type\` integer,\`source\` integer,PRIMARY KEY (\`trajectory_id\`));
    CREATE TABLE \`trajectory_metadata_blob\` (\`id\` text DEFAULT "main",\`data\` blob,PRIMARY KEY (\`id\`));
  `);
}

function updateSummaryRow(dataDir, { id, title, stepCount, lastModifiedTime, preview = 'preview' }) {
  const sumDb = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'));
  sumDb
    .prepare(
      `INSERT OR REPLACE INTO conversation_summaries
       (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source)
       VALUES (?, ?, ?, ?, ?, '', 'idle', 'desktop')`
    )
    .run(id, title, preview, stepCount, lastModifiedTime);
  sumDb.close();
}

function createRealSchemaConversation(dataDir, { id, title, stepCount, lastModifiedTime, stepsData, brainFiles = {} }) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath);
  initRealAntigravityConvSchema(db);
  db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 1, 1)').run(
    id,
    id
  );
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
    'main',
    pbStringField(1, `meta:${title}`)
  );

  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (?, 1, ?, 0, ?, ?, 1)'
  );
  const insertGen = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');

  for (const s of stepsData) {
    const payload = Buffer.isBuffer(s.payload) ? s.payload : pbStringField(1, String(s.payload));
    const meta = s.metadata ? s.metadata : pbVarintField(1, s.idx);
    insertStep.run(s.idx, s.status ?? 3, meta, payload);
    if (s.genData) {
      insertGen.run(s.idx, s.genData, s.genData.length);
    }
  }
  db.close();

  const ts = new Date(lastModifiedTime);
  fs.utimesSync(dbPath, ts, ts);
  fs.writeFileSync(path.join(dataDir, 'annotations', `${id}.pbtxt`), `title: "${title}"\n`, 'utf8');

  const brainDir = path.join(dataDir, 'brain', id);
  for (const [rel, content] of Object.entries(brainFiles)) {
    const full = path.join(brainDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    fs.utimesSync(full, ts, ts);
  }

  updateSummaryRow(dataDir, { id, title, stepCount, lastModifiedTime });
}

function readStepsMap(dataDir, id) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare('SELECT idx, status, step_payload FROM steps ORDER BY idx').all();
  const integrity = db.prepare('PRAGMA integrity_check;').get();
  db.close();
  assert.equal(integrity.integrity_check, 'ok', `数据库 ${id} integrity_check 必须为 ok`);
  return new Map(rows.map((r) => [r.idx, { status: r.status, payload: Buffer.from(r.step_payload) }]));
}

// ==================== Full GitHub Git Data API Mock Server ====================

function createGitDataMockApi() {
  const blobs = new Map(); // sha -> Buffer
  const trees = new Map(); // treeSha -> Map<path, blobSha>
  const commits = new Map(); // commitSha -> { treeSha, parents, message }
  const refs = new Map(); // branch -> commitSha
  let repoCreated = false;
  let seqNum = 1;

  const metrics = {
    commitCount: 0,
    blobCreateCount: 0,
    blobGetCount: 0,
    contentsPutCount: 0,
    treeCreateCount: 0,
    inFlightBlobCreates: 0,
    maxConcurrentBlobCreates: 0,
    uploadedBlobBytes: 0,
    downloadedBlobBytes: 0,
    blobCreateDelayMs: 0,
  };

  let beforeNextRefPatchHook = null;
  const injectedBlobErrors = [];
  let rejectUserAuthOnce = false;

  function makeSha(tag, contentBuf) {
    return crypto.createHash('sha1').update(`${tag}:${seqNum++}:`).update(contentBuf || Buffer.alloc(0)).digest('hex');
  }

  function createRepoWithInitCommit() {
    repoCreated = true;
    const readmeBuf = Buffer.from('# Antigravity Sync Vault\n', 'utf8');
    const readmeSha = makeSha('blob', readmeBuf);
    blobs.set(readmeSha, readmeBuf);
    const initTree = new Map([['README.md', readmeSha]]);
    const initTreeSha = makeSha('tree', Buffer.from('init'));
    trees.set(initTreeSha, initTree);
    const initCommitSha = makeSha('commit', Buffer.from('init'));
    commits.set(initCommitSha, { treeSha: initTreeSha, parents: [], message: 'Initial commit' });
    refs.set('main', initCommitSha);
  }

  function getHeadTreeMap(branch = 'main') {
    const headSha = refs.get(branch);
    if (!headSha) return new Map();
    const c = commits.get(headSha);
    return c ? trees.get(c.treeSha) || new Map() : new Map();
  }

  function injectDirectCommit(branch, mutatorFn, message = 'concurrent commit') {
    const parentSha = refs.get(branch);
    const baseTree = new Map(getHeadTreeMap(branch));
    mutatorFn(baseTree, (buf) => {
      const sha = makeSha('blob', buf);
      blobs.set(sha, buf);
      return sha;
    });
    const newTreeSha = makeSha('tree', Buffer.from(message));
    trees.set(newTreeSha, baseTree);
    const newCommitSha = makeSha('commit', Buffer.from(message));
    commits.set(newCommitSha, { treeSha: newTreeSha, parents: parentSha ? [parentSha] : [], message });
    refs.set(branch, newCommitSha);
    return newCommitSha;
  }

  function jsonRes(status, obj, hdrObj = {}) {
    const body = JSON.stringify(obj);
    const hdrMap = new Map(Object.entries({ 'content-type': 'application/json; charset=utf-8', ...hdrObj }).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => hdrMap.get(String(k).toLowerCase()) || null },
      text: async () => body,
      arrayBuffer: async () => Buffer.from(body, 'utf8'),
    };
  }

  function htmlRes(status, html) {
    const hdrMap = new Map([['content-type', 'text/html; charset=utf-8']]);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => hdrMap.get(String(k).toLowerCase()) || null },
      text: async () => html,
      arrayBuffer: async () => Buffer.from(html, 'utf8'),
    };
  }

  function binRes(status, buf) {
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => buf.toString('utf8'),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    };
  }

  async function fetchImpl(urlStr, init = {}) {
    const url = new URL(urlStr);
    const method = (init.method || 'GET').toUpperCase();
    const pathname = url.pathname;
    const headers = init.headers || {};
    const accept = headers.Accept || headers.accept || '';
    const bodyObj = init.body ? JSON.parse(init.body) : null;

    if (pathname === '/user' && method === 'GET') {
      if (rejectUserAuthOnce) {
        rejectUserAuthOnce = false;
        return jsonRes(401, { message: 'Bad credentials' });
      }
      return jsonRes(200, { login: 'testuser', name: 'Test User' });
    }

    if (pathname === '/user/repos' && method === 'POST') {
      if (repoCreated) return jsonRes(422, { message: 'Repository already exists' });
      createRepoWithInitCommit();
      return jsonRes(201, { full_name: `testuser/${bodyObj.name}`, default_branch: 'main', private: true });
    }

    if (/^\/repos\/[^/]+\/[^/]+$/.test(pathname) && method === 'GET') {
      if (!repoCreated) return jsonRes(404, { message: 'Not Found' });
      return jsonRes(200, { full_name: 'testuser/vault', default_branch: 'main', private: true });
    }

    // GET /repos/:o/:r/git/ref/heads/:branch
    const refGetMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/ref\/heads\/(.+)$/);
    if (refGetMatch && method === 'GET') {
      const branch = decodeURIComponent(refGetMatch[1]);
      const sha = refs.get(branch);
      if (!sha) return jsonRes(404, { message: 'Ref not found' });
      return jsonRes(200, { ref: `refs/heads/${branch}`, object: { sha, type: 'commit' } });
    }

    // PATCH /repos/:o/:r/git/refs/heads/:branch
    const refPatchMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/refs\/heads\/(.+)$/);
    if (refPatchMatch && method === 'PATCH') {
      const branch = decodeURIComponent(refPatchMatch[1]);
      if (beforeNextRefPatchHook) {
        const hook = beforeNextRefPatchHook;
        beforeNextRefPatchHook = null;
        hook();
      }
      const targetCommit = commits.get(bodyObj.sha);
      if (!targetCommit) return jsonRes(422, { message: 'Commit not found' });
      const curHead = refs.get(branch);
      if (!bodyObj.force && curHead && !targetCommit.parents.includes(curHead)) {
        return jsonRes(422, { message: 'Update is not a fast forward' });
      }
      refs.set(branch, bodyObj.sha);
      metrics.commitCount += 1;
      return jsonRes(200, { ref: `refs/heads/${branch}`, object: { sha: bodyObj.sha, type: 'commit' } });
    }

    // GET /repos/:o/:r/git/commits/:sha
    const commitGetMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/commits\/([^/]+)$/);
    if (commitGetMatch && method === 'GET') {
      const sha = decodeURIComponent(commitGetMatch[1]);
      const c = commits.get(sha);
      if (!c) return jsonRes(404, { message: 'Commit not found' });
      return jsonRes(200, { sha, tree: { sha: c.treeSha }, parents: c.parents.map((p) => ({ sha: p })) });
    }

    // POST /repos/:o/:r/git/commits
    if (/^\/repos\/[^/]+\/[^/]+\/git\/commits$/.test(pathname) && method === 'POST') {
      const newSha = makeSha('commit', Buffer.from(bodyObj.message || ''));
      commits.set(newSha, { treeSha: bodyObj.tree, parents: bodyObj.parents || [], message: bodyObj.message || '' });
      return jsonRes(201, { sha: newSha, tree: { sha: bodyObj.tree } });
    }

    // GET /repos/:o/:r/git/trees/:sha
    const treeGetMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/trees\/([^/]+)$/);
    if (treeGetMatch && method === 'GET') {
      const sha = decodeURIComponent(treeGetMatch[1]);
      const t = trees.get(sha);
      if (!t) return jsonRes(404, { message: 'Tree not found' });
      const list = [];
      for (const [p, bsha] of t.entries()) {
        list.push({ path: p, mode: '100644', type: 'blob', sha: bsha });
      }
      return jsonRes(200, { sha, truncated: false, tree: list });
    }

    // POST /repos/:o/:r/git/trees (STRICT GitHub check: sha:null on non-existent path -> 422!)
    if (/^\/repos\/[^/]+\/[^/]+\/git\/trees$/.test(pathname) && method === 'POST') {
      const base = bodyObj.base_tree ? trees.get(bodyObj.base_tree) : new Map();
      if (bodyObj.base_tree && !base) return jsonRes(404, { message: 'Base tree not found' });
      const nextTree = new Map(base);
      for (const entry of bodyObj.tree || []) {
        if (entry.sha === null) {
          if (!nextTree.has(entry.path)) {
            return jsonRes(422, { message: `Cannot delete non-existent path: ${entry.path}` });
          }
          nextTree.delete(entry.path);
        } else {
          if (!blobs.has(entry.sha)) {
            return jsonRes(422, { message: `Unknown blob sha: ${entry.sha}` });
          }
          nextTree.set(entry.path, entry.sha);
        }
      }
      const newTreeSha = makeSha('tree', Buffer.from(String(nextTree.size)));
      trees.set(newTreeSha, nextTree);
      metrics.treeCreateCount += 1;
      return jsonRes(201, { sha: newTreeSha });
    }

    // POST /repos/:o/:r/git/blobs
    if (/^\/repos\/[^/]+\/[^/]+\/git\/blobs$/.test(pathname) && method === 'POST') {
      metrics.inFlightBlobCreates += 1;
      if (metrics.inFlightBlobCreates > metrics.maxConcurrentBlobCreates) {
        metrics.maxConcurrentBlobCreates = metrics.inFlightBlobCreates;
      }
      if (metrics.blobCreateDelayMs > 0) {
        await new Promise((r) => setTimeout(r, metrics.blobCreateDelayMs));
      }
      if (injectedBlobErrors.length > 0) {
        const nextErr = injectedBlobErrors.shift();
        metrics.inFlightBlobCreates -= 1;
        if (nextErr.type === 'html400') {
          return htmlRes(400, '<html><head><title>Bad request · GitHub</title></head><body>slow body</body></html>');
        }
        return jsonRes(nextErr.status, { message: nextErr.message }, nextErr.headers || {});
      }
      const buf = Buffer.from(bodyObj.content, bodyObj.encoding === 'base64' ? 'base64' : 'utf8');
      const sha = makeSha('blob', buf);
      blobs.set(sha, buf);
      metrics.blobCreateCount += 1;
      metrics.uploadedBlobBytes += buf.length;
      metrics.inFlightBlobCreates -= 1;
      return jsonRes(201, { sha });
    }

    // GET /repos/:o/:r/git/blobs/:sha
    const blobGetMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/git\/blobs\/([^/]+)$/);
    if (blobGetMatch && method === 'GET') {
      const sha = decodeURIComponent(blobGetMatch[1]);
      const buf = blobs.get(sha);
      if (!buf) return jsonRes(404, { message: 'Blob not found' });
      metrics.blobGetCount += 1;
      metrics.downloadedBlobBytes += buf.length;
      return binRes(200, buf);
    }

    // /repos/:o/:r/contents/:path
    const contentsMatch = pathname.match(/^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/);
    if (contentsMatch) {
      const filePath = contentsMatch[1].split('/').map(decodeURIComponent).join('/');
      const refParam = url.searchParams.get('ref') || 'main';
      let treeMap;
      if (commits.has(refParam)) {
        treeMap = trees.get(commits.get(refParam).treeSha) || new Map();
      } else {
        treeMap = getHeadTreeMap(refParam);
      }

      if (method === 'GET') {
        if (treeMap.has(filePath)) {
          const bsha = treeMap.get(filePath);
          const buf = blobs.get(bsha);
          if (accept.includes('raw')) return binRes(200, buf);
          return jsonRes(200, {
            type: 'file',
            path: filePath,
            name: path.posix.basename(filePath),
            sha: bsha,
            encoding: 'base64',
            content: buf.toString('base64'),
          });
        }
        const prefix = `${filePath}/`;
        const dirEntries = [];
        for (const [k, v] of treeMap.entries()) {
          if (k.startsWith(prefix)) {
            const rest = k.slice(prefix.length);
            if (!rest.includes('/')) {
              dirEntries.push({ type: 'file', name: rest, path: k, sha: v });
            }
          }
        }
        if (dirEntries.length > 0) return jsonRes(200, dirEntries);
        return jsonRes(404, { message: 'Not Found' });
      }

      if (method === 'PUT') {
        metrics.contentsPutCount += 1;
        const buf = Buffer.from(bodyObj.content, 'base64');
        const newSha = makeSha('blob', buf);
        blobs.set(newSha, buf);
        injectDirectCommit(bodyObj.branch || 'main', (t) => t.set(filePath, newSha), bodyObj.message || 'put');
        return jsonRes(200, { content: { sha: newSha, path: filePath } });
      }
    }

    return jsonRes(404, { message: `Unhandled mock route: ${method} ${pathname}` });
  }

  return {
    fetchImpl,
    metrics,
    getHeadTreeMap,
    injectDirectCommit,
    setBeforeNextRefPatchHook: (fn) => {
      beforeNextRefPatchHook = fn;
    },
    pushBlobTransientErrors: (errs) => {
      injectedBlobErrors.push(...errs);
    },
    setRejectUserAuthOnce: (v) => {
      rejectUserAuthOnce = Boolean(v);
    },
    resetMetrics: () => {
      metrics.commitCount = 0;
      metrics.blobCreateCount = 0;
      metrics.blobGetCount = 0;
      metrics.contentsPutCount = 0;
      metrics.treeCreateCount = 0;
      metrics.maxConcurrentBlobCreates = 0;
      metrics.uploadedBlobBytes = 0;
      metrics.downloadedBlobBytes = 0;
    },
  };
}

// ==================== Main Test Suite ====================

async function runTests() {
  console.log('=== 测试 v1.3.0 三大云同步加速优化（CAS 去重 + 二进制 v2 + Git Data API + SQLite 行级增量） ===');
  const mockApi = createGitDataMockApi();
  const gh = new GitHubCloudSync({
    fetchImpl: mockApi.fetchImpl,
    chunkBytes: 128 * 1024, // 128 KB chunks to exercise chunking on medium blobs too
    concurrency: 4,
    uploadConcurrency: 2,
    retryBaseDelayMs: 10,
    maxDeltasPerBase: 3, // Small threshold to test automatic compaction cleanly
  });

  const created = await gh.createPrivateVaultRepo('ghp_v130_test', 'vault');
  assert.equal(created.fullName, 'testuser/vault');

  const baseCfg = {
    accountId: 'v130-acct',
    syncKey: 'v130-strong-secret-key',
    githubToken: 'ghp_v130_test',
    githubRepo: 'testuser/vault',
    githubBranch: 'main',
    conflictPolicy: 'newest',
    includeBrain: true,
    skipLogs: true,
    syncDeletes: true,
  };

  // Create 3 isolated mock machines: Shinji (Chinese username!), PeerAscii (distinct from host username!), and FreshMachineC
  const machShinji = createMockAntigravityDir(path.join('Users', '碇真嗣', '.gemini', 'antigravity'));
  const machHeytea = createMockAntigravityDir(path.join('Users', 'PEER_ASCII_USER', '.gemini', 'antigravity'));
  const machC = createMockAntigravityDir(path.join('Users', 'MachineC', '.gemini', 'antigravity'));

  const cfgShinji = { ...baseCfg, deviceName: '家里电脑(碇真嗣)', dataDir: machShinji.dir };
  const cfgHeytea = { ...baseCfg, deviceName: '公司电脑(HEYTEA)', dataDir: machHeytea.dir };
  const cfgC = { ...baseCfg, deviceName: '新电脑C', dataDir: machC.dir };

  try {
    // -------------------------------------------------------------------------
    // [1/10] Binary v2 (`AGYB`) efficiency + selective compression + noise dir filtering
    // -------------------------------------------------------------------------
    {
      const mediaBuf = crypto.randomBytes(100 * 1024); // 100 KB incompressible .mp4 (> 64 KB CAS threshold)
      const smallPng = crypto.randomBytes(32 * 1024); // 32 KB incompressible .png (inline)
      const compMp4 = compressSelective(mediaBuf, 'demo.mp4');
      assert.equal(compMp4.compression, 'none', '.mp4 应跳过 gzip 压缩');
      const compPng = compressSelective(smallPng, 'shot.png');
      assert.equal(compPng.compression, 'none', '.png 应跳过 gzip 压缩');
      const compText = compressSelective(Buffer.from('hello world '.repeat(200), 'utf8'), 'notes.md');
      assert.equal(compText.compression, 'gzip', '.md 文本应启用 gzip 压缩');

      createRealSchemaConversation(machShinji.dir, {
        id: 'conv-1',
        title: 'Akira 项目同步测试',
        stepCount: 3,
        lastModifiedTime: '2026-12-12T08:00:00.000Z',
        stepsData: [
          { idx: 0, payload: pbStringField(1, 'init step 0') },
          { idx: 1, payload: pbStringField(1, 'daemon step 1 running') },
          {
            idx: 2,
            payload: pbMessageField(
              2,
              pbStringField(1, `file:///c%3A/Users/%E7%A2%87%E7%9C%9F%E5%97%A3/.gemini/antigravity/brain/conv-1/plan.md`)
            ),
          },
        ],
        brainFiles: {
          'plan.md': Buffer.from(`# Plan\nPath: ${machShinji.dir}\\brain\\conv-1\\demo.mp4\n`, 'utf8'),
          'shot.png': smallPng,
          'demo.mp4': mediaBuf,
          'large_chunked.glb': crypto.randomBytes(200 * 1024), // 200 KB (> 128 KB chunkBytes -> chunked CAS!)
          // Noise directories that MUST be filtered out!
          'scratch/node_modules/pkg/index.js': Buffer.from('module.exports = 1;', 'utf8'),
          'scratch/.git/objects/aa/bb': Buffer.from('gitobj', 'utf8'),
          'scratch/__pycache__/a.pyc': Buffer.from('pyc', 'utf8'),
          'scratch/.venv/bin/python': Buffer.from('py', 'utf8'),
        },
      });

      const v1Buf = exportConversationBundle(machShinji.dir, 'conv-1');
      const v2Exp = exportConversationBundleV2(machShinji.dir, 'conv-1', { useCas: true });
      assert.equal(v2Exp.kind, 'full');
      assert.equal(v2Exp.casCandidates.length, 2, 'demo.mp4 (100KB) 和 large_chunked.glb (200KB) 应走 CAS 外置');
      assert.ok(v2Exp.bundleBuf.length < v1Buf.length * 0.25, '外置大附件后的 v2 主包体积应远小于 v1');
      const decoded = decodeBundleAnyVersion(v2Exp.bundleBuf);
      assert.equal(decoded.formatVersion, 2);
      const brainRelPaths = decoded.header.brainFiles.map((f) => f.relPath);
      assert.ok(!brainRelPaths.some((p) => p.includes('node_modules')), 'node_modules 必须被过滤');
      assert.ok(!brainRelPaths.some((p) => p.includes('.git')), '.git 必须被过滤');
      assert.ok(!brainRelPaths.some((p) => p.includes('__pycache__')), '__pycache__ 必须被过滤');
      assert.ok(!brainRelPaths.some((p) => p.includes('.venv')), '.venv 必须被过滤');
      console.log('  ✓ [1/10] 二进制 v2 封装、免重复压缩 (.mp4/.png) 与 brain 噪声目录过滤通过');
    }

    // -------------------------------------------------------------------------
    // [2/10] Git Data API single atomic commit + parallel uploads + chunked CAS + local CAS reuse
    // -------------------------------------------------------------------------
    {
      mockApi.resetMetrics();
      mockApi.metrics.blobCreateDelayMs = 20; // Enable concurrency detection
      const pushRes = await gh.syncWithCloud(cfgShinji);
      mockApi.metrics.blobCreateDelayMs = 0;

      assert.equal(pushRes.stats.errors.length, 0, `首推不应报错: ${pushRes.stats.errors.join('; ')}`);
      assert.equal(pushRes.stats.pushed, 1);
      assert.equal(pushRes.stats.casUploaded, 2, '应上传 2 个 CAS 大附件');
      assert.equal(mockApi.metrics.commitCount, 1, 'Git Data API 应将主包+分片CAS+manifest 合并为 1 次原子提交');
      assert.equal(mockApi.metrics.contentsPutCount, 0, 'Git Data API 模式下不应调用 /contents PUT');
      assert.ok(mockApi.metrics.maxConcurrentBlobCreates >= 2, `应并发上传 blob，实际最大并发 ${mockApi.metrics.maxConcurrentBlobCreates}`);

      // Verify chunked CAS blob exists in Git tree
      const treeKeys = [...mockApi.getHeadTreeMap().keys()];
      assert.ok(
        treeKeys.some((k) => k.includes('/blobs/') && k.includes('.part000.agyenc')),
        '超大 CAS 附件 (> chunkBytes) 应自动分片存储'
      );

      // Machine Heytea pulls conv-1 for the first time
      const pullRes = await gh.syncWithCloud(cfgHeytea);
      assert.equal(pullRes.stats.errors.length, 0, `拉取不应报错: ${pullRes.stats.errors.join('; ')}`);
      assert.equal(pullRes.stats.pulled, 1);
      assert.equal(
        fs.readFileSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'demo.mp4')).equals(
          fs.readFileSync(path.join(machShinji.dir, 'brain', 'conv-1', 'demo.mp4'))
        ),
        true,
        '拉取后的 demo.mp4 必须逐字节一致'
      );
      assert.equal(
        fs.readFileSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'large_chunked.glb')).equals(
          fs.readFileSync(path.join(machShinji.dir, 'brain', 'conv-1', 'large_chunked.glb'))
        ),
        true,
        '分片 CAS 附件 large_chunked.glb 重组必须逐字节一致'
      );

      // Verify immediate re-sync on both machines is 0 push / 0 pull
      const noop1 = await gh.syncWithCloud(cfgShinji);
      const noop2 = await gh.syncWithCloud(cfgHeytea);
      assert.equal(noop1.stats.pushed + noop1.stats.pulled, 0);
      assert.equal(noop2.stats.pushed + noop2.stats.pulled, 0);
      console.log(`  ✓ [2/10] Git Data API 单次原子提交 + 并发上传 (并发=${mockApi.metrics.maxConcurrentBlobCreates}) + 分片 CAS 通过`);
    }

    // -------------------------------------------------------------------------
    // [3/10] SQLite Row-Level Delta: append + mutate historical step + delete step + brain diff + 0-row brain-only delta
    // -------------------------------------------------------------------------
    {
      const dbPath = path.join(machShinji.dir, 'conversations', 'conv-1.db');
      const db = new DatabaseSync(dbPath);
      // 1) Delete historical step 0
      db.prepare('DELETE FROM steps WHERE idx = 0').run();
      // 2) Mutate historical step 1 (like background daemon command getting canceled later!)
      db.prepare('UPDATE steps SET status = 5, step_payload = ? WHERE idx = 1').run(
        pbStringField(1, 'daemon step 1 CANCELED_LATER')
      );
      // 3) Append new step 3
      db.prepare(
        'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (3, 1, 3, 0, ?, ?, 1)'
      ).run(pbVarintField(1, 3), pbStringField(1, 'brand new step 3'));
      // 4) Insert gen_metadata row
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (3, ?, 12)').run(Buffer.from('gen-meta-003'));
      db.close();

      // Also modify plan.md, delete shot.png, keep demo.mp4 & large_chunked.glb untouched!
      const t1 = '2026-12-12T08:05:00.000Z';
      const ts1 = new Date(t1);
      fs.writeFileSync(path.join(machShinji.dir, 'brain', 'conv-1', 'plan.md'), '# Plan v2 updated\n', 'utf8');
      fs.utimesSync(path.join(machShinji.dir, 'brain', 'conv-1', 'plan.md'), ts1, ts1);
      fs.unlinkSync(path.join(machShinji.dir, 'brain', 'conv-1', 'shot.png'));
      updateSummaryRow(machShinji.dir, { id: 'conv-1', title: 'Akira 项目同步测试', stepCount: 3, lastModifiedTime: t1 });

      mockApi.resetMetrics();
      const deltaPush = await gh.syncWithCloud(cfgShinji);
      assert.equal(deltaPush.stats.errors.length, 0);
      assert.equal(deltaPush.stats.pushed, 1);
      assert.equal(deltaPush.stats.pushedDeltas, 1, '继续对话必须走 SQLite 行级增量上传！');
      assert.equal(deltaPush.stats.casUploaded, 0, '未变更的 CAS 大附件绝不能重复上传！');
      assert.equal(mockApi.metrics.commitCount, 1, '增量上传应只产生 1 次原子提交');
      assert.ok(mockApi.metrics.uploadedBlobBytes < 8 * 1024, `增量上传总字节应 < 8KB，实际 ${mockApi.metrics.uploadedBlobBytes}B`);

      // Heytea fast-forward pulls ONLY Delta #1!
      mockApi.resetMetrics();
      const deltaPull = await gh.syncWithCloud(cfgHeytea);
      assert.equal(deltaPull.stats.errors.length, 0, `增量拉取不应报错: ${deltaPull.stats.errors.join('; ')}`);
      assert.equal(deltaPull.stats.pulled, 1);
      assert.equal(deltaPull.stats.pulledDeltas, 1, '对端必须命中增量快进拉取！');
      assert.ok(mockApi.metrics.downloadedBlobBytes < 8 * 1024, `增量拉取下载量应 < 8KB，实际 ${mockApi.metrics.downloadedBlobBytes}B`);

      const heyteaSteps = readStepsMap(machHeytea.dir, 'conv-1');
      assert.equal(heyteaSteps.has(0), false, '删除的 idx=0 行必须在对端同步删除');
      assert.equal(heyteaSteps.get(1).status, 5, '历史修改的 idx=1 行 status 必须同步更新');
      assert.ok(heyteaSteps.get(1).payload.toString('utf8').includes('CANCELED_LATER'));
      assert.ok(heyteaSteps.get(3).payload.toString('utf8').includes('brand new step 3'));
      assert.equal(fs.existsSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'shot.png')), false, '删除的 shot.png 必须在对端同步删除');
      assert.equal(fs.readFileSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'plan.md'), 'utf8'), '# Plan v2 updated\n');

      // Sub-case 3b: Brain-only change (0 SQLite rows changed) -> Delta #2 must NOT rewrite live .db on receiver!
      const t2 = '2026-12-12T08:06:00.000Z';
      const ts2 = new Date(t2);
      fs.writeFileSync(path.join(machShinji.dir, 'brain', 'conv-1', 'notes_only.md'), 'only brain changed\n', 'utf8');
      fs.utimesSync(path.join(machShinji.dir, 'brain', 'conv-1', 'notes_only.md'), ts2, ts2);
      updateSummaryRow(machShinji.dir, { id: 'conv-1', title: 'Akira 项目同步测试', stepCount: 3, lastModifiedTime: t2 });

      const pushBrainOnly = await gh.syncWithCloud(cfgShinji);
      assert.equal(pushBrainOnly.stats.pushedDeltas, 1);

      const heyteaDbStatBefore = fs.statSync(path.join(machHeytea.dir, 'conversations', 'conv-1.db'));
      const pullBrainOnly = await gh.syncWithCloud(cfgHeytea);
      assert.equal(pullBrainOnly.stats.pulledDeltas, 1);
      const heyteaDbStatAfter = fs.statSync(path.join(machHeytea.dir, 'conversations', 'conv-1.db'));
      assert.equal(heyteaDbStatAfter.ino, heyteaDbStatBefore.ino, '0 行 SQLite 变更的增量拉取不应无谓重写替换 live .db 文件');
      assert.equal(fs.readFileSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'notes_only.md'), 'utf8'), 'only brain changed\n');
      console.log('  ✓ [3/10] SQLite 行级增量 (新增/历史修改/删除/brain 增删/0行免重写.db) 全部精确通过');
    }

    // -------------------------------------------------------------------------
    // [4/10] Cross-Username Delta Round-Trip (HEYTEA -> 碇真嗣 with nested 0x0A/0x2A Protobuf + c%3A URI + CAS HTML)
    // -------------------------------------------------------------------------
    {
      // Verify Step 2 on Heytea was ALREADY rewritten to machHeytea.dir!
      const encodeUriPctColon = (p) =>
        path
          .resolve(p)
          .replace(/\\/g, '/')
          .split('/')
          .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? `${seg[0].toLowerCase()}%3A` : encodeURIComponent(seg)))
          .join('/');
      const heyteaUriPrefix = `file:///${encodeUriPctColon(machHeytea.dir)}`;
      const shinjiUriPrefix = `file:///${encodeUriPctColon(machShinji.dir)}`;

      const heyteaStep2 = readStepsMap(machHeytea.dir, 'conv-1').get(2).payload;
      assert.equal(isValidProtobufWire(heyteaStep2), true);
      assert.ok(
        heyteaStep2.toString('utf8').includes(`${heyteaUriPrefix}/brain/conv-1/plan.md`),
        `Step 2 应已重映射到 HEYTEA 路径，实际: ${heyteaStep2.toString('utf8')}`
      );

      // Now HEYTEA continues the conversation with nested printable 0x0A/0x2A Protobuf containing HEYTEA paths + large >64KB HTML CAS!
      const heyteaDb = new DatabaseSync(path.join(machHeytea.dir, 'conversations', 'conv-1.db'));
      const nestedCmdHeytea = pbMessageField(
        2,
        Buffer.concat([
          pbStringField(5, 'powershell'),
          pbStringField(6, `Get-Item "${machHeytea.dir}\\brain\\conv-1\\report.html"`),
          pbMessageField(
            3,
            pbStringField(1, `file:///c%3A/Users/PEER_ASCII_USER/.gemini/antigravity/brain/conv-1/report.html`)
          ),
        ])
      );
      heyteaDb
        .prepare(
          'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (4, 2, 3, 0, ?, ?, 1)'
        )
        .run(pbVarintField(1, 4), nestedCmdHeytea);
      heyteaDb.close();

      const bigHtmlHeytea = `<html><body>${'<!-- pad -->'.repeat(6000)}<a href="file:///C:/Users/PEER_ASCII_USER/.gemini/antigravity/brain/conv-1/demo.mp4">vid</a></body></html>`;
      assert.ok(Buffer.byteLength(bigHtmlHeytea, 'utf8') > 64 * 1024);
      const t3 = '2026-12-12T08:10:00.000Z';
      const ts3 = new Date(t3);
      fs.writeFileSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'report.html'), bigHtmlHeytea, 'utf8');
      fs.utimesSync(path.join(machHeytea.dir, 'brain', 'conv-1', 'report.html'), ts3, ts3);
      updateSummaryRow(machHeytea.dir, { id: 'conv-1', title: 'Akira 项目同步测试', stepCount: 4, lastModifiedTime: t3 });

      const pushFromHeytea = await gh.syncWithCloud(cfgHeytea);
      assert.equal(pushFromHeytea.stats.errors.length, 0);
      assert.equal(pushFromHeytea.stats.pushedDeltas, 1, '跨用户名对端 HEYTEA 续写后必须命中行级增量推送 (Delta #3)！');
      assert.equal(pushFromHeytea.stats.casUploaded, 1, '仅新增加的 report.html 应上传为 CAS');

      // Shinji fast-forward pulls Delta #3 and rewrites paths in-memory to 碇真嗣!
      const pullToShinji = await gh.syncWithCloud(cfgShinji);
      assert.equal(pullToShinji.stats.errors.length, 0);
      assert.equal(pullToShinji.stats.pulledDeltas, 1, '碇真嗣端必须命中增量快进拉取！');

      const shinjiStep4 = readStepsMap(machShinji.dir, 'conv-1').get(4).payload;
      assert.equal(isValidProtobufWire(shinjiStep4), true, '跨用户名增量重写后的嵌套 Protobuf 必须 100% 合法');
      const step4Utf8 = shinjiStep4.toString('utf8');
      assert.ok(!step4Utf8.includes('PEER_ASCII_USER'), '增量重写后不应残留源端用户名 PEER_ASCII_USER');
      assert.ok(step4Utf8.includes(`${machShinji.dir}\\brain\\conv-1\\report.html`));
      assert.ok(
        step4Utf8.includes(`${shinjiUriPrefix}/brain/conv-1/report.html`),
        `Step 4 URI 应已重映射到碇真嗣路径，实际: ${step4Utf8}`
      );

      const shinjiHtml = fs.readFileSync(path.join(machShinji.dir, 'brain', 'conv-1', 'report.html'), 'utf8');
      assert.ok(!shinjiHtml.includes('PEER_ASCII_USER'), 'CAS 文本 HTML 附件内路径也应重写为本机用户名');
      assert.ok(shinjiHtml.includes('%E7%A2%87%E7%9C%9F%E5%97%A3'));

      // Verify zero phantom re-push on BOTH machines after cross-username delta sync!
      const postSyncS = await gh.syncWithCloud(cfgShinji);
      const postSyncH = await gh.syncWithCloud(cfgHeytea);
      assert.equal(postSyncS.stats.pushed + postSyncS.stats.pulled, 0);
      assert.equal(postSyncH.stats.pushed + postSyncH.stats.pulled, 0);
      console.log('  ✓ [4/10] 跨用户名 (HEYTEA ↔ 碇真嗣) 嵌套 Protobuf + CAS HTML 双向行级增量零损坏通过');
    }

    // -------------------------------------------------------------------------
    // [5/10] Fresh Machine C pulls Base + 3 Deltas cleanly & matches final state 100%
    // -------------------------------------------------------------------------
    {
      const pullC = await gh.syncWithCloud(cfgC);
      assert.equal(pullC.stats.errors.length, 0, `新机器 C 拉取 Base+3Deltas 不应报错: ${pullC.stats.errors.join('; ')}`);
      assert.equal(pullC.stats.pulled, 1);
      const cSteps = readStepsMap(machC.dir, 'conv-1');
      assert.deepEqual([...cSteps.keys()], [1, 2, 3, 4], '新机器 C 合并 Base+3Deltas 后的步骤索引必须完全一致');
      assert.equal(cSteps.get(1).status, 5);
      assert.equal(isValidProtobufWire(cSteps.get(4).payload), true);
      assert.ok(cSteps.get(4).payload.toString('utf8').includes('MachineC'));
      assert.equal(fs.existsSync(path.join(machC.dir, 'brain', 'conv-1', 'shot.png')), false, 'Delta 删除的文件在新机器 C 也不应存在');
      assert.equal(fs.readFileSync(path.join(machC.dir, 'brain', 'conv-1', 'notes_only.md'), 'utf8'), 'only brain changed\n');
      console.log('  ✓ [5/10] 全新终端 C 拉取 Base + 3 个连续增量包并完美还原最终状态通过');
    }

    // -------------------------------------------------------------------------
    // [6/10] Automatic Periodic Compaction when deltas.length >= maxDeltasPerBase (3)
    // -------------------------------------------------------------------------
    {
      // Right now conv-1 has 3 deltas (maxDeltasPerBase = 3). Next push MUST trigger automatic compaction!
      const treeBeforeCompact = [...mockApi.getHeadTreeMap().keys()];
      const oldDeltaFiles = treeBeforeCompact.filter((k) => k.includes('conv-1.delta.'));
      assert.equal(oldDeltaFiles.length, 3, '压实前云端应有 3 个增量文件');

      const t4 = '2026-12-12T08:15:00.000Z';
      const dbS = new DatabaseSync(path.join(machShinji.dir, 'conversations', 'conv-1.db'));
      dbS
        .prepare(
          'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (5, 1, 3, 0, ?, ?, 1)'
        )
        .run(pbVarintField(1, 5), pbStringField(1, 'step 5 triggers compaction'));
      dbS.close();
      updateSummaryRow(machShinji.dir, { id: 'conv-1', title: 'Akira 项目同步测试', stepCount: 5, lastModifiedTime: t4 });

      mockApi.resetMetrics();
      const compactPush = await gh.syncWithCloud(cfgShinji);
      assert.equal(compactPush.stats.errors.length, 0);
      assert.equal(compactPush.stats.pushed, 1);
      assert.equal(compactPush.stats.pushedDeltas, 0, '达到上限后第 4 次更新应自动压实为新 Full Base');
      // demo.mp4 + large_chunked.glb (binary) are 100% reused (casReused=2); report.html was path-rewritten on Shinji so its new hash is uploaded (casUploaded=1) and old HEYTEA copy is GC'd!
      assert.equal(compactPush.stats.casReused, 2, '压实期间 2 个未变二进制大附件 (mp4/glb) 必须 100% 秒复用');
      assert.equal(compactPush.stats.casUploaded, 1, '仅被跨端路径重写过的 report.html 需更新 1 个 CAS 对象');
      assert.equal(mockApi.metrics.commitCount, 1, '新 Base + 删除旧 Base 与旧 Delta + GC 旧 CAS 应在 1 次原子提交完成');

      const treeAfterCompact = [...mockApi.getHeadTreeMap().keys()];
      assert.equal(
        treeAfterCompact.filter((k) => k.includes('conv-1.delta.')).length,
        0,
        '压实后所有旧增量文件必须从 Git 仓库清理干净'
      );
      assert.equal(
        treeAfterCompact.filter((k) => k.includes('conv-1.base.')).length,
        1,
        '压实后云端应仅保留 1 份新基线文件'
      );

      // Heytea pulls the compacted base — AND should reuse local demo.mp4 & large_chunked.glb from disk (0 CAS download for unchanged media!)
      mockApi.resetMetrics();
      const compactPullH = await gh.syncWithCloud(cfgHeytea);
      assert.equal(compactPullH.stats.errors.length, 0);
      assert.equal(compactPullH.stats.pulled, 1);
      assert.ok(compactPullH.stats.casReused >= 2, '拉取压实后的新 Base 时，本机磁盘已有的未变大附件应直接复用！');
      assert.ok(readStepsMap(machHeytea.dir, 'conv-1').has(5));
      console.log('  ✓ [6/10] 增量达阈值自动压实 + 原子清理旧增量 + 本地磁盘 CAS 免下载复用通过');
    }

    // -------------------------------------------------------------------------
    // [7/10] Diverged/Tampered DB Auto-Healing (`DeltaMismatchError` -> automatic full fallback!)
    // -------------------------------------------------------------------------
    {
      // Shinji pushes Delta #1 on top of the compacted base
      const t5 = '2026-12-12T08:20:00.000Z';
      const dbS = new DatabaseSync(path.join(machShinji.dir, 'conversations', 'conv-1.db'));
      dbS
        .prepare(
          'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (6, 1, 3, 0, ?, ?, 1)'
        )
        .run(pbVarintField(1, 6), pbStringField(1, 'step 6 for tamper heal test'));
      dbS.close();
      updateSummaryRow(machShinji.dir, { id: 'conv-1', title: 'Akira 项目同步测试', stepCount: 6, lastModifiedTime: t5 });

      const push6 = await gh.syncWithCloud(cfgShinji);
      assert.equal(push6.stats.pushedDeltas, 1);

      // Secretly corrupt/diverge Machine Heytea's local DB (delete step 3 WITHOUT updating summary/syncState hash!)
      // So Heytea THINKS it's eligible for fast-forward delta, tries applySqliteDeltaToDb, hits targetRowCounts mismatch -> DeltaMismatchError -> auto full heal!
      const heyteaDbPath = path.join(machHeytea.dir, 'conversations', 'conv-1.db');
      const prevStat = fs.statSync(heyteaDbPath);
      const hDb = new DatabaseSync(heyteaDbPath);
      hDb.prepare('DELETE FROM steps WHERE idx = 3').run();
      hDb.close();
      // Restore exact mtime & size is slightly unchanged (SQLite pages unchanged after single DELETE!) so contentHash matches syncedLocalHash
      fs.utimesSync(heyteaDbPath, prevStat.atime, prevStat.mtime);

      const warnLogs = [];
      const healPull = await gh.syncWithCloud(cfgHeytea, {
        onLog: (level, msg) => {
          if (level === 'warn') warnLogs.push(msg);
        },
      });
      assert.equal(healPull.stats.errors.length, 0, 'DeltaMismatchError 必须被自动兜底，不应报错失败');
      assert.equal(healPull.stats.pulled, 1);
      assert.ok(
        warnLogs.some((m) => m.includes('自动回退为完整基线拉取')),
        '检测到行数偏差时必须记录回退日志并切换完整基线拉取'
      );
      const healedSteps = readStepsMap(machHeytea.dir, 'conv-1');
      assert.ok(healedSteps.has(3), '回退全量拉取后被篡改丢失的 idx=3 必须完整自愈');
      assert.ok(healedSteps.has(6), '且最新的 idx=6 必须完整合并到位');
      console.log('  ✓ [7/10] 本地 DB 偏差自动触发 DeltaMismatchError 并无感回退全量自愈通过');
    }

    // -------------------------------------------------------------------------
    // [8/10] 422 Non-Fast-Forward Concurrent Conflict Retry (NO blob re-upload!) + Safe CAS Refcount GC
    // -------------------------------------------------------------------------
    {
      const sharedMedia = crypto.randomBytes(96 * 1024); // 96 KB shared between two chats!
      const sharedSha = sha256Buffer(sharedMedia);
      const t6 = '2026-12-12T08:25:00.000Z';

      createRealSchemaConversation(machShinji.dir, {
        id: 'conv-shared-a',
        title: '共享附件对话 A',
        stepCount: 1,
        lastModifiedTime: t6,
        stepsData: [{ idx: 0, payload: pbStringField(1, 'shared A') }],
        brainFiles: { 'shared.mp4': sharedMedia },
      });
      createRealSchemaConversation(machShinji.dir, {
        id: 'conv-shared-b',
        title: '共享附件对话 B',
        stepCount: 1,
        lastModifiedTime: t6,
        stepsData: [{ idx: 0, payload: pbStringField(1, 'shared B') }],
        brainFiles: { 'same_copy.mp4': sharedMedia },
      });

      // Inject a concurrent commit on GitHub right before PATCH /refs/heads/main -> forces 422!
      mockApi.setBeforeNextRefPatchHook(() => {
        mockApi.injectDirectCommit(
          'main',
          (tree, addBlob) => {
            tree.set('unrelated_concurrent_file.txt', addBlob(Buffer.from('concurrent device commit', 'utf8')));
          },
          'concurrent remote change'
        );
      });

      mockApi.resetMetrics();
      const conflictLogs = [];
      const sharedPush = await gh.syncWithCloud(cfgShinji, {
        onLog: (lvl, msg) => {
          if (lvl === 'warn') conflictLogs.push(msg);
        },
      });
      assert.equal(sharedPush.stats.errors.length, 0, `422 冲突重试不应报错: ${sharedPush.stats.errors.join('; ')}`);
      assert.equal(sharedPush.stats.pushed, 2);
      assert.equal(sharedPush.stats.casUploaded, 1, '两个对话共享同一 96KB 视频，CAS 应仅上传 1 次！');
      assert.equal(sharedPush.stats.casReused, 1, '第二个对话应直接秒复用第一个对话刚暂存的 CAS！');
      assert.ok(
        conflictLogs.some((m) => m.includes('无需重传数据块')),
        '422 非快进冲突应触发树合并重试且不重传数据块'
      );
      // Blobs created: 1 shared CAS + 2 bundles + 2 manifests (initial + retry) = 5 (NOT 8!)
      assert.equal(mockApi.metrics.blobCreateCount, 5, `422 重试只应重传 manifest，不应重传对话 blob (实际 ${mockApi.metrics.blobCreateCount})`);
      assert.ok(mockApi.getHeadTreeMap().has('unrelated_concurrent_file.txt'), '并发提交的其他文件必须完整保留');

      // Delete conv-shared-a -> shared CAS refcount goes 2 -> 1 -> MUST NOT be GC'd!
      deleteLocalConversation(machShinji.dir, 'conv-shared-a', { createBackup: false });
      const delA = await gh.syncWithCloud(cfgShinji);
      assert.equal(delA.stats.deletedRemote, 1);
      assert.equal(delA.stats.errors.length, 0);
      assert.ok(
        [...mockApi.getHeadTreeMap().keys()].some((k) => k.includes(sharedSha)),
        '仍有 conv-shared-b 引用时，共享 CAS 附件绝不能被误 GC！'
      );

      // Delete conv-shared-b -> shared CAS refcount goes 1 -> 0 -> MUST BE ATOMICALLY GC'd!
      deleteLocalConversation(machShinji.dir, 'conv-shared-b', { createBackup: false });
      const delB = await gh.syncWithCloud(cfgShinji);
      assert.equal(delB.stats.deletedRemote, 1);
      assert.equal(delB.stats.errors.length, 0);
      assert.equal(
        [...mockApi.getHeadTreeMap().keys()].some((k) => k.includes(sharedSha)),
        false,
        '最后一个引用删除后，孤立 CAS 附件必须被原子垃圾回收！'
      );
      console.log('  ✓ [8/10] 422 并发冲突免重传树合并 + 引用计数 CAS 安全垃圾回收通过');
    }

    // -------------------------------------------------------------------------
    // [9/10] Seamless Upgrade from Legacy v1.2.4 Cloud Vault (v1 gzipped JSON -> v1.3.0 v2 + delta)
    // -------------------------------------------------------------------------
    {
      const machLegacy = createMockAntigravityDir(path.join('Users', 'LegacyUser', '.gemini', 'antigravity'));
      try {
        const legacyId = 'conv-legacy-v124';
        const tLegacy = '2026-12-11T10:00:00.000Z';
        createRealSchemaConversation(machLegacy.dir, {
          id: legacyId,
          title: 'v1.2.4 遗留云端对话',
          stepCount: 2,
          lastModifiedTime: tLegacy,
          stepsData: [
            { idx: 0, payload: pbStringField(1, 'legacy v1 step 0') },
            { idx: 1, payload: pbStringField(1, 'legacy v1 step 1') },
          ],
          brainFiles: { 'legacy_note.md': Buffer.from('from v1.2.4', 'utf8') },
        });

        // Manually inject a genuine v1.2.4 bundle & v1 manifest entry directly into GitHub repo!
        const keys = deriveAccountKeys(baseCfg.accountId, baseCfg.syncKey);
        const vaultDir = `vault/${keys.accountToken.slice(0, 16)}`;
        const legacyGz = exportConversationBundle(machLegacy.dir, legacyId);
        const legacyEnc = encryptBuffer(legacyGz, keys.aesKey);
        const legacyEncSha = sha256Buffer(legacyEnc);
        const legacyPath = `${vaultDir}/bundles/${legacyId}.agyenc`;
        const legacyItem = scanSingleConversation(machLegacy.dir, legacyId);

        const curManifest = await gh.fetchCloudManifest(cfgShinji);
        const patchedManifestObj = {
          version: 1, // Legacy v1 manifest format
          updatedAt: Date.now(),
          updatedByDevice: 'Old-v1.2.4-Client',
          conversations: {
            ...curManifest.data.conversations,
            [legacyId]: {
              ...legacyItem,
              bundlePath: legacyPath,
              bundleSha256: legacyEncSha,
              bundleSize: legacyEnc.length,
              uploadedBy: 'Old-v1.2.4-Client',
              uploadedAt: Date.now(),
            },
          },
          tombstones: curManifest.data.tombstones,
          blobs: curManifest.data.blobs,
        };
        const encPatchedManifest = encryptBuffer(Buffer.from(JSON.stringify(patchedManifestObj), 'utf8'), keys.aesKey);

        mockApi.injectDirectCommit(
          'main',
          (tree, addBlob) => {
            const bSha = addBlob(legacyEnc);
            patchedManifestObj.conversations[legacyId].bundleGitSha = bSha;
            tree.set(legacyPath, bSha);
            const encM2 = encryptBuffer(Buffer.from(JSON.stringify(patchedManifestObj), 'utf8'), keys.aesKey);
            tree.set(`${vaultDir}/manifest.enc`, addBlob(encM2));
          },
          'inject legacy v1.2.4 conversation'
        );

        // v1.3.0 Shinji pulls legacy v1.2.4 conversation seamlessly!
        const pullLegacy = await gh.syncWithCloud(cfgShinji);
        assert.equal(pullLegacy.stats.errors.length, 0);
        assert.equal(pullLegacy.stats.pulled, 1);
        assert.equal(readStepsMap(machShinji.dir, legacyId).size, 2);

        // Re-sync immediately: MUST NOT force re-upload unchanged legacy v1 conversation!
        const noopLegacy = await gh.syncWithCloud(cfgShinji);
        assert.equal(noopLegacy.stats.pushed, 0, '未修改的旧版 v1 对话不应被强制重传');

        // Edit the upgraded conversation once -> upgrades cleanly to v2 Base (and deletes old legacy .agyenc)
        const tUp1 = '2026-12-12T09:00:00.000Z';
        const dbL = new DatabaseSync(path.join(machShinji.dir, 'conversations', `${legacyId}.db`));
        dbL
          .prepare(
            'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (2, 1, 3, 0, ?, ?, 1)'
          )
          .run(pbVarintField(1, 2), pbStringField(1, 'upgraded to v2 base'));
        dbL.close();
        updateSummaryRow(machShinji.dir, { id: legacyId, title: 'v1.2.4 遗留云端对话', stepCount: 3, lastModifiedTime: tUp1 });

        const upgradePush = await gh.syncWithCloud(cfgShinji);
        assert.equal(upgradePush.stats.pushed, 1);
        assert.equal(upgradePush.stats.pushedDeltas, 0, 'v1 首次升级应生成 v2 Base');
        assert.equal(mockApi.getHeadTreeMap().has(legacyPath), false, '升级为 v2 Base 后旧版 v1 文件应自动清理');

        // Edit a second time -> NOW uses tiny v2 Delta!
        const tUp2 = '2026-12-12T09:05:00.000Z';
        const dbL2 = new DatabaseSync(path.join(machShinji.dir, 'conversations', `${legacyId}.db`));
        dbL2
          .prepare(
            'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (3, 1, 3, 0, ?, ?, 1)'
          )
          .run(pbVarintField(1, 3), pbStringField(1, 'now running on v2 delta!'));
        dbL2.close();
        updateSummaryRow(machShinji.dir, { id: legacyId, title: 'v1.2.4 遗留云端对话', stepCount: 4, lastModifiedTime: tUp2 });

        const postUpgradeDelta = await gh.syncWithCloud(cfgShinji);
        assert.equal(postUpgradeDelta.stats.pushedDeltas, 1, '升级后的后续编辑应无缝切入 v2 行级增量');
        console.log('  ✓ [9/10] 兼容旧版 v1.2.4 云端数据包 & 无缝平滑升级至 v2 + 行级增量通过');
      } finally {
        fs.rmSync(machLegacy.root, { recursive: true, force: true });
      }
    }

    // -------------------------------------------------------------------------
    // [10/10] Real Local Antigravity DB Dry-Run: Full Export -> Append 1 Step -> Delta Size Check & Apply!
    // -------------------------------------------------------------------------
    {
      const realConvDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
      if (fs.existsSync(realConvDir)) {
        const candidates = fs
          .readdirSync(realConvDir)
          .filter((f) => f.endsWith('.db'))
          .map((f) => ({ name: f, size: fs.statSync(path.join(realConvDir, f)).size }))
          .filter((x) => x.size >= 512 * 1024 && x.size <= 35 * 1024 * 1024)
          .sort((a, b) => b.size - a.size);

        if (candidates.length > 0) {
          const picked = candidates[0];
          const realId = picked.name.replace(/\.db$/, '');
          const tmpA = createMockAntigravityDir('real-a');
          const tmpB = createMockAntigravityDir('real-b');
          try {
            const copyA = path.join(tmpA.dir, 'conversations', picked.name);
            fs.copyFileSync(path.join(realConvDir, picked.name), copyA);

            // 1. Export v2 full base from real DB copy
            const fullExp = exportConversationBundleV2(tmpA.dir, realId, { includeBrain: false, useCas: true });
            assert.equal(fullExp.kind, 'full');
            assert.ok(fullExp.dbRowState, '真实 Antigravity DB 必须生成有效 dbRowState');

            // 2. Import full base into Peer B
            importConversationBundle(tmpB.dir, fullExp.bundleBuf, { createBackup: false });

            // 3. Simulate continuing the real conversation on A: append 1 step + mutate 1 existing step
            const dbA = new DatabaseSync(copyA);
            const maxRow = dbA.prepare('SELECT MAX(idx) as m FROM steps').get();
            const nextIdx = Number(maxRow && maxRow.m !== null ? maxRow.m : 0) + 1;
            dbA
              .prepare(
                'INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (?, 1, 3, 0, ?, ?, 1)'
              )
              .run(nextIdx, pbVarintField(1, nextIdx), pbStringField(1, 'real-db-v130-incremental-step'));
            dbA.close();

            // 4. Export v2 Delta!
            const deltaExp = exportConversationBundleV2(tmpA.dir, realId, {
              includeBrain: false,
              useCas: true,
              tryDelta: true,
              baseConvMeta: { dbRowState: fullExp.dbRowState, brainFileHashes: {} },
            });
            assert.equal(deltaExp.kind, 'delta', '真实大型 DB 追加 1 步必须命中行级增量');
            assert.equal(deltaExp.changedRowCount, 1);
            assert.ok(
              deltaExp.bundleBuf.length < 32 * 1024 && deltaExp.bundleBuf.length < fullExp.bundleBuf.length * 0.05,
              `增量包应极小 (${deltaExp.bundleBuf.length}B vs 全量 ${fullExp.bundleBuf.length}B)`
            );

            // 5. Apply Delta onto Peer B and verify integrity + exact step!
            importConversationBundle(tmpB.dir, deltaExp.bundleBuf, { createBackup: false });
            const dbB = new DatabaseSync(path.join(tmpB.dir, 'conversations', picked.name), { readOnly: true });
            const newStep = dbB.prepare('SELECT step_payload FROM steps WHERE idx = ?').get(nextIdx);
            const ic = dbB.prepare('PRAGMA integrity_check;').get();
            dbB.close();
            assert.equal(ic.integrity_check, 'ok');
            assert.ok(Buffer.from(newStep.step_payload).toString('utf8').includes('real-db-v130-incremental-step'));

            const ratioPct = ((deltaExp.bundleBuf.length / fullExp.bundleBuf.length) * 100).toFixed(2);
            console.log(
              `  ✓ [10/10] 真实本地对话 (${realId.slice(0, 8)}, ${(picked.size / 1024 / 1024).toFixed(2)} MB) 续聊增量仅 ${(deltaExp.bundleBuf.length / 1024).toFixed(2)} KB (占全量包 ${ratioPct}%), integrity_check = ok`
            );
          } finally {
            fs.rmSync(tmpA.root, { recursive: true, force: true });
            fs.rmSync(tmpB.root, { recursive: true, force: true });
          }
        } else {
          console.log('  (跳过 [10/10]：本机无 >512KB 对话库)');
        }
      } else {
        console.log('  (跳过 [10/10]：无本机数据目录)');
      }
    }
    // -------------------------------------------------------------------------
    // [11/11] v1.3.1 Upload Semaphore Bound (No CAS x Chunk Explosion!) + Transient 401/HTML-400/403 Retry + Raw 401 Detail
    // -------------------------------------------------------------------------
    {
      // 11a. Verify genuine 401 on testConnection fails immediately & preserves raw GitHub message ("Bad credentials")
      mockApi.setRejectUserAuthOnce(true);
      let caught401 = null;
      try {
        await gh.testConnection(cfgShinji);
      } catch (e) {
        caught401 = e;
      }
      assert.ok(caught401, '无效 Token 调用 testConnection 应报错');
      assert.equal(caught401.status, 401);
      assert.ok(
        caught401.message.includes('Bad credentials'),
        `401 错误提示必须保留 GitHub 原始 message，实际: ${caught401.message}`
      );

      // 11b. Create a conversation with 4 multi-chunk CAS files (> 260KB each -> 3 chunks each = 12 chunks!)
      //      AND inject transient mid-upload 401 + GitHub edge HTML 400 + 403 secondary rate limit!
      const t11 = '2026-12-14T09:00:00.000Z';
      createRealSchemaConversation(machShinji.dir, {
        id: 'conv-v131-resilience',
        title: 'v1.3.1 并发限流与瞬态重试测试',
        stepCount: 2,
        lastModifiedTime: t11,
        stepsData: [
          { idx: 0, payload: pbStringField(1, 'resilience step 0') },
          { idx: 1, payload: pbStringField(1, 'resilience step 1') },
        ],
        brainFiles: {
          'vid1.mp4': crypto.randomBytes(280 * 1024),
          'vid2.mp4': crypto.randomBytes(280 * 1024),
          'vid3.mp4': crypto.randomBytes(280 * 1024),
          'vid4.mp4': crypto.randomBytes(280 * 1024),
        },
      });

      mockApi.resetMetrics();
      mockApi.metrics.blobCreateDelayMs = 15;
      mockApi.pushBlobTransientErrors([
        { status: 401, message: 'Transient gateway auth reset' },
        { type: 'html400' },
        { status: 403, message: 'You have exceeded a secondary rate limit', headers: { 'retry-after': '0' } },
      ]);

      const res11 = await gh.syncWithCloud(cfgShinji);
      mockApi.metrics.blobCreateDelayMs = 0;

      assert.equal(res11.stats.errors.length, 0, `瞬态 401 / HTML 400 / 403 次级限流均应自动重试自愈，实际错误: ${res11.stats.errors.join('; ')}`);
      assert.equal(res11.stats.pushed, 1);
      assert.equal(res11.stats.casUploaded, 4);
      assert.equal(
        mockApi.metrics.maxConcurrentBlobCreates,
        2,
        `即使 4 个多分片大附件并发上传，全局并发信号量必须严格限制在 uploadConcurrency=2，实际 ${mockApi.metrics.maxConcurrentBlobCreates}`
      );
      console.log('  ✓ [11/11] v1.3.1 全局上传并发信号量 (严格<=2) + 瞬态 401 / HTML-400 / 403 限流自动重试 + 原始 401 诊断保留通过');
    }
  } finally {
    fs.rmSync(machShinji.root, { recursive: true, force: true });
    fs.rmSync(machHeytea.root, { recursive: true, force: true });
    fs.rmSync(machC.root, { recursive: true, force: true });
  }

  console.log('\n🎉 v1.3.1 全部 11 项增量同步、CAS 去重、并发限流与瞬态重试验证通过！');
}

runTests().catch((err) => {
  console.error('❌ v1.3.0 测试失败:', err);
  process.exit(1);
});
