const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { GitHubCloudSync } = require('../src/core/githubSync');
const { scanConversations, deleteLocalConversation } = require('../src/core/antigravityStore');

function createMockAntigravityDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-gh-test-${name}-`));
  fs.mkdirSync(path.join(dir, 'conversations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'annotations'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'brain'), { recursive: true });

  const sumDb = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL DEFAULT "",
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL DEFAULT "",
      group_id text NOT NULL DEFAULT ""
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  sumDb.close();
  return dir;
}

function addMockConversation(dataDir, { id, title, stepCount, lastModifiedTime, messageText, brainContent }) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE IF NOT EXISTS messages (idx INTEGER PRIMARY KEY, body TEXT);');
  db.prepare('INSERT OR REPLACE INTO messages (idx, body) VALUES (1, ?)').run(messageText);
  db.close();

  const targetDate = new Date(lastModifiedTime);
  try {
    fs.utimesSync(dbPath, targetDate, targetDate);
  } catch {}

  const annPath = path.join(dataDir, 'annotations', `${id}.pbtxt`);
  fs.writeFileSync(annPath, `pinned: true\n# ${title}\n`, 'utf8');
  try {
    fs.utimesSync(annPath, targetDate, targetDate);
  } catch {}

  if (brainContent) {
    const bDir = path.join(dataDir, 'brain', id);
    fs.mkdirSync(bDir, { recursive: true });
    const fPath = path.join(bDir, 'artifact.md');
    fs.writeFileSync(fPath, brainContent, 'utf8');
    try {
      fs.utimesSync(fPath, targetDate, targetDate);
    } catch {}
  }

  const sumDb = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'));
  sumDb
    .prepare(
      `INSERT OR REPLACE INTO conversation_summaries
       (conversation_id, title, preview, step_count, last_modified_time, last_user_input_time)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(id, title, messageText, stepCount, lastModifiedTime, lastModifiedTime);
  sumDb.close();
}

function readConversationBody(dataDir, id) {
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  if (!fs.existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const row = db.prepare('SELECT body FROM messages WHERE idx = 1').get();
  db.close();
  return row ? row.body : null;
}

/**
 * In-memory mock GitHub Contents API supporting GET/PUT/DELETE, directory listing, raw downloads, and 409 injection.
 */
function createMockGitHubApi() {
  const repos = new Map();
  let forceConflictOnce = false;
  let staleContentsRawMode = false;
  let blobHits = 0;

  const makeResponse = (status, body, isBinary = false) => ({
    ok: status >= 200 && status < 300,
    status,
    async text() {
      if (isBinary) return body.toString('utf8');
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async arrayBuffer() {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
  });

  const fetchImpl = async (urlStr, init = {}) => {
    const url = new URL(urlStr);
    const method = (init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    const auth = headers.Authorization || headers.authorization || '';
    if (auth !== 'Bearer valid-test-token') {
      return makeResponse(401, { message: 'Bad credentials' });
    }

    if (method === 'GET' && url.pathname === '/user') {
      return makeResponse(200, { login: 'tester', name: 'Test User' });
    }

    if (method === 'POST' && url.pathname === '/user/repos') {
      const payload = JSON.parse(init.body);
      const slug = `tester/${payload.name}`;
      if (repos.has(slug)) {
        return makeResponse(422, { message: 'Repository already exists' });
      }
      repos.set(slug, { private: Boolean(payload.private), default_branch: 'main', files: new Map(), blobs: new Map(), headSha: 'commit-init-0' });
      return makeResponse(201, { full_name: slug, private: Boolean(payload.private), default_branch: 'main' });
    }

    const refMatch = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/(.+)$/);
    if (method === 'GET' && refMatch) {
      const repo = repos.get(refMatch[1]);
      if (!repo) return makeResponse(404, { message: 'Not Found' });
      return makeResponse(200, { object: { sha: repo.headSha } });
    }

    const blobMatch = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs\/([^/]+)$/);
    if (method === 'GET' && blobMatch) {
      const repo = repos.get(blobMatch[1]);
      if (!repo) return makeResponse(404, { message: 'Not Found' });
      const b = repo.blobs.get(blobMatch[2]);
      if (!b) return makeResponse(404, { message: 'Blob Not Found' });
      blobHits += 1;
      return makeResponse(200, b, true);
    }

    const repoMatch = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)$/);
    if (method === 'GET' && repoMatch) {
      const repo = repos.get(repoMatch[1]);
      if (!repo) return makeResponse(404, { message: 'Not Found' });
      return makeResponse(200, { full_name: repoMatch[1], private: repo.private, default_branch: repo.default_branch });
    }

    const contentMatch = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/(.+)$/);
    if (contentMatch) {
      const slug = contentMatch[1];
      const filePath = contentMatch[2].split('/').map(decodeURIComponent).join('/');
      const repo = repos.get(slug);
      if (!repo) return makeResponse(404, { message: 'Repo Not Found' });

      if (method === 'GET') {
        const entry = repo.files.get(filePath);
        if (entry) {
          const accept = headers.Accept || headers.accept || '';
          if (accept.includes('application/vnd.github.raw')) {
            if (staleContentsRawMode) {
              return makeResponse(200, Buffer.from('STALE_CDN_CACHED_BYTES'), true);
            }
            return makeResponse(200, entry.buf, true);
          }
          return makeResponse(200, {
            type: 'file',
            name: path.posix.basename(filePath),
            path: filePath,
            sha: entry.sha,
            encoding: entry.buf.length <= 1024 * 1024 ? 'base64' : 'none',
            content: entry.buf.length <= 1024 * 1024 ? entry.buf.toString('base64') : '',
          });
        }
        // Directory listing
        const prefix = filePath.endsWith('/') ? filePath : `${filePath}/`;
        const dirItems = [];
        for (const [fp, fentry] of repo.files.entries()) {
          if (fp.startsWith(prefix)) {
            const rest = fp.slice(prefix.length);
            if (!rest.includes('/')) {
              dirItems.push({ type: 'file', name: rest, path: fp, sha: fentry.sha });
            }
          }
        }
        if (dirItems.length > 0) return makeResponse(200, dirItems);
        return makeResponse(404, { message: 'Not Found' });
      }

      if (method === 'PUT') {
        const payload = JSON.parse(init.body);
        const existing = repo.files.get(filePath);
        if (forceConflictOnce && filePath.endsWith('manifest.enc')) {
          forceConflictOnce = false;
          return makeResponse(409, { message: 'manifest sha mismatch' });
        }
        if (existing && payload.sha !== existing.sha) {
          return makeResponse(409, { message: 'sha mismatch' });
        }
        const buf = Buffer.from(payload.content, 'base64');
        const sha = crypto.createHash('sha1').update(buf).digest('hex');
        repo.files.set(filePath, { buf, sha });
        repo.blobs.set(sha, buf);
        repo.headSha = crypto.createHash('sha1').update(`${repo.headSha}:${sha}`).digest('hex');
        return makeResponse(existing ? 200 : 201, { content: { path: filePath, sha } });
      }

      if (method === 'DELETE') {
        const payload = JSON.parse(init.body);
        const existing = repo.files.get(filePath);
        if (!existing) return makeResponse(404, { message: 'Not Found' });
        if (payload.sha !== existing.sha) {
          return makeResponse(409, { message: 'sha mismatch' });
        }
        repo.files.delete(filePath);
        return makeResponse(200, { commit: { sha: 'deleted' } });
      }
    }

    return makeResponse(404, { message: `Unhandled route: ${method} ${url.pathname}` });
  };

  return {
    fetchImpl,
    repos,
    triggerConflictOnce() {
      forceConflictOnce = true;
    },
    setStaleContentsRawMode(val) {
      staleContentsRawMode = Boolean(val);
    },
    getBlobHits() {
      return blobHits;
    },
  };
}

async function runTests() {
  console.log('=== 测试：GitHub 私有仓库加密同步、防死循环基线与双向删除 ===');
  const mockApi = createMockGitHubApi();
  const gh = new GitHubCloudSync({ fetchImpl: mockApi.fetchImpl });

  const dirOffice = createMockAntigravityDir('office');
  const dirHome = createMockAntigravityDir('home');

  try {
    // 1. Create private vault + test connection
    const created = await gh.createPrivateVaultRepo('valid-test-token', 'antigravity-chat-vault');
    assert.equal(created.fullName, 'tester/antigravity-chat-vault');
    assert.equal(created.isPrivate, true);

    const conn = await gh.testConnection({
      githubToken: 'valid-test-token',
      githubRepo: 'tester/antigravity-chat-vault',
    });
    assert.equal(conn.login, 'tester');
    assert.equal(conn.repoExists, true);
    assert.equal(conn.isPrivate, true);
    console.log('  ✓ [1/7] 一键创建私有同步仓库与连接测试通过');

    const baseCfg = {
      accountId: 'ch17664018370@gmail.com',
      syncKey: 'MyStrongSyncKey!2026',
      githubEnabled: true,
      githubToken: 'valid-test-token',
      githubRepo: 'tester/antigravity-chat-vault',
      githubBranch: 'main',
      includeBrain: true,
      skipLogs: true,
      conflictPolicy: 'newest',
      syncDeletes: true,
    };

    const officeCfg = { ...baseCfg, deviceName: '公司电脑', dataDir: dirOffice };
    const homeCfg = { ...baseCfg, deviceName: '家里电脑', dataDir: dirHome };

    // 2. Office PC pushes 2 conversations (including one whose WAL mtime is newer than db mtime!)
    addMockConversation(dirOffice, {
      id: 'chat-a1',
      title: '公司电脑 PRD 方案',
      stepCount: 6,
      lastModifiedTime: '2026-12-09T02:00:00.000Z',
      messageText: '这是公司电脑的机密对话内容_PLAINTEXT_MARKER',
      brainContent: '# PRD\n路径引用: C:\\Users\\HEYTEA\\.gemini\\antigravity\\brain\\chat-a1\\artifact.md',
    });
    addMockConversation(dirOffice, {
      id: 'chat-shared',
      title: '跨端续聊项目',
      stepCount: 4,
      lastModifiedTime: '2026-12-09T01:00:00.000Z',
      messageText: '旧版本内容',
      brainContent: '# 旧计划',
    });

    const pushRes = await gh.syncWithCloud(officeCfg);
    assert.equal(pushRes.stats.pushed, 2);
    assert.equal(pushRes.stats.errors.length, 0);

    // Ensure repo only contains ciphertext
    const repoFiles = mockApi.repos.get('tester/antigravity-chat-vault').files;
    for (const [fp, entry] of repoFiles.entries()) {
      assert.ok(!entry.buf.toString('utf8').includes('PLAINTEXT_MARKER'), `仓库文件 ${fp} 不得包含明文`);
    }
    console.log('  ✓ [2/7] 离线加密上传成功，仓库内 100% 为密文');

    // 3. Home PC pulls + pushes its own newer chat + 409 manifest conflict retry
    addMockConversation(dirHome, {
      id: 'chat-b1',
      title: '家里电脑 Bug 排查',
      stepCount: 5,
      lastModifiedTime: '2026-12-09T12:00:00.000Z',
      messageText: '家里电脑新增对话',
      brainContent: '# Home Fix',
    });
    addMockConversation(dirHome, {
      id: 'chat-shared',
      title: '跨端续聊项目 (新版)',
      stepCount: 9,
      lastModifiedTime: '2026-12-09T13:00:00.000Z',
      messageText: '家里电脑最新内容',
      brainContent: '# 新计划',
    });

    mockApi.triggerConflictOnce();
    const homeRes = await gh.syncWithCloud(homeCfg);
    assert.equal(homeRes.stats.pulled, 1, '应拉取 chat-a1');
    assert.equal(homeRes.stats.pushed, 2, '应推送 chat-b1 和新版 chat-shared');
    assert.equal(homeRes.stats.errors.length, 0);
    assert.equal(readConversationBody(dirHome, 'chat-a1'), '这是公司电脑的机密对话内容_PLAINTEXT_MARKER');

    // Verify immediate re-sync on Home PC is 0 pull / 0 push (NO infinite re-pull loop even after path rewriting!)
    const homeRes2 = await gh.syncWithCloud(homeCfg);
    assert.equal(homeRes2.stats.pulled, 0, '二次同步绝不应重复拉取');
    assert.equal(homeRes2.stats.pushed, 0, '二次同步绝不应重复推送');
    assert.equal(homeRes2.stats.skipped, 3);
    console.log('  ✓ [3/7] 异步双向同步 + 409 冲突重试 + 零重复拉取基线校验通过');

    // Office PC pulls updates so both PCs are 100% in sync (3 chats)
    const officeRes2 = await gh.syncWithCloud(officeCfg);
    assert.equal(officeRes2.stats.pulled, 2);
    assert.equal(officeRes2.stats.pushed, 0);
    const officeRes3 = await gh.syncWithCloud(officeCfg);
    assert.equal(officeRes3.stats.pulled, 0);
    assert.equal(officeRes3.stats.pushed, 0);
    assert.equal(officeRes3.stats.skipped, 3);

    // 4. Test Local Delete -> Cloud Delete (physical bundle removal + tombstone) -> Home PC Sync Delete + Pre-delete Backup!
    deleteLocalConversation(dirOffice, 'chat-a1', { createBackup: false });
    const diffBeforeDel = await gh.previewCloudDiff(officeCfg);
    assert.equal(diffBeforeDel.summary.deleteRemoteCount, 1, '应检测到 1 个待删云端对话');

    const delSyncOffice = await gh.syncWithCloud(officeCfg);
    assert.equal(delSyncOffice.stats.deletedRemote, 1);
    assert.equal(delSyncOffice.cloudCount, 2);

    // Verify bundle file physically deleted from GitHub repo!
    const remainingChatA1Files = [...repoFiles.keys()].filter((k) => k.includes('chat-a1'));
    assert.equal(remainingChatA1Files.length, 0, '云端仓库必须物理删除 chat-a1 的加密文件');

    // Now Home PC syncs -> should delete chat-a1 locally AND back it up to .sync_backups/deleted_*!
    const delSyncHome = await gh.syncWithCloud(homeCfg);
    assert.equal(delSyncHome.stats.deletedLocal, 1);
    assert.equal(readConversationBody(dirHome, 'chat-a1'), null, '家里电脑应已同步删除 chat-a1');
    const homeBackups = fs.readdirSync(path.join(dirHome, '.sync_backups')).filter((d) => d.startsWith('deleted_'));
    assert.ok(homeBackups.length >= 1, '同步删除本机前必须自动创建 deleted_ 备份');
    console.log('  ✓ [4/7] 本地删除 -> 物理删除 GitHub 仓库文件 -> 另一终端同步删除并自动备份 通过');

    // 5. Test Resurrect-If-Edited-After-Delete: Office deletes chat-b1, Home keeps chatting AFTER delete -> Home resurrects it!
    deleteLocalConversation(dirOffice, 'chat-b1', { createBackup: false });
    const delB1Office = await gh.syncWithCloud(officeCfg);
    assert.equal(delB1Office.stats.deletedRemote, 1);

    // Home PC adds newer step to chat-b1 AFTER deletion timestamp
    const futureIso = new Date(Date.now() + 10000).toISOString();
    addMockConversation(dirHome, {
      id: 'chat-b1',
      title: '家里电脑 Bug 排查 (删除后继续聊)',
      stepCount: 12,
      lastModifiedTime: futureIso,
      messageText: '这是删除后产生的新消息，不应被误删',
      brainContent: '# Resurrected',
    });
    const resHomeResurrect = await gh.syncWithCloud(homeCfg);
    assert.equal(resHomeResurrect.stats.deletedLocal, 0, '删除后有新内容时绝不能误删本机');
    assert.equal(resHomeResurrect.stats.pushed, 1, '应将更新后的对话重新上传复活');
    assert.equal(readConversationBody(dirHome, 'chat-b1'), '这是删除后产生的新消息，不应被误删');
    console.log('  ✓ [5/7] 删除后对端有新聊天自动保留复活（防误删最新工作）通过');

    // 6. Test Multi-Chunk Large Conversation Upload + Orphan Chunk Cleanup when shrunk!
    const chunkedGh = new GitHubCloudSync({ fetchImpl: mockApi.fetchImpl, chunkBytes: 1024 });
    const hugeText = crypto.randomBytes(8 * 1024).toString('hex'); // ~16KB uncompressible
    addMockConversation(dirOffice, {
      id: 'chat-large',
      title: '超大附件分片测试',
      stepCount: 30,
      lastModifiedTime: new Date(Date.now() + 20000).toISOString(),
      messageText: '超大对话正文',
      brainContent: hugeText,
    });
    const bigPush = await chunkedGh.syncWithCloud(officeCfg);
    assert.equal(bigPush.stats.pushed, 1);
    const initialChunks = [...repoFiles.keys()].filter((k) => k.includes('chat-large') && k.includes('.part'));
    assert.ok(initialChunks.length >= 6, `应拆分为多个分片，实际 ${initialChunks.length}`);

    const bigPull = await chunkedGh.syncWithCloud(homeCfg);
    assert.equal(bigPull.stats.pulled, 1);
    assert.equal(fs.readFileSync(path.join(dirHome, 'brain', 'chat-large', 'artifact.md'), 'utf8'), hugeText);

    // Now shrink chat-large so it fits in 1 single file -> push -> verify ALL old .partNNN files are pruned!
    addMockConversation(dirOffice, {
      id: 'chat-large',
      title: '超大附件分片测试 (已精简)',
      stepCount: 31,
      lastModifiedTime: new Date(Date.now() + 30000).toISOString(),
      messageText: '精简后内容',
      brainContent: 'tiny',
    });
    const shrinkPush = await chunkedGh.syncWithCloud(officeCfg);
    assert.equal(shrinkPush.stats.pushed, 1);
    const leftoverParts = [...repoFiles.keys()].filter((k) => k.includes('chat-large') && k.includes('.part'));
    assert.equal(leftoverParts.length, 0, '缩小后旧分片必须全部自动清理');
    console.log(`  ✓ [6/7] 大对话多分片上传重组 (${initialChunks.length}片) + 更新后自动清理旧分片 通过`);

    // 7. Test Mass-Delete Safeguard: if 12 synced chats suddenly vanish locally, circuit breaker blocks cloud wipe!
    const dirGuard = createMockAntigravityDir('guard');
    const guardCfg = { ...baseCfg, deviceName: '熔断测试机', dataDir: dirGuard };
    for (let i = 0; i < 12; i++) {
      addMockConversation(dirGuard, {
        id: `guard-chat-${i}`,
        title: `防误删测试 ${i}`,
        stepCount: 2,
        lastModifiedTime: new Date(Date.now() + 40000 + i * 1000).toISOString(),
        messageText: `msg ${i}`,
        brainContent: null,
      });
    }
    const gPush = await gh.syncWithCloud(guardCfg);
    assert.equal(gPush.stats.errors.length, 0);

    // Simulate user accidentally deleting all 12 local files (while .agy_sync_state.json remains)
    for (let i = 0; i < 12; i++) {
      deleteLocalConversation(dirGuard, `guard-chat-${i}`, { createBackup: false });
    }
    const guardDiff = await gh.previewCloudDiff(guardCfg);
    assert.equal(guardDiff.massDeleteBlocked, true, '必须触发批量防误删熔断');
    assert.equal(guardDiff.summary.deleteRemoteCount, 0, '触发熔断后绝不能删除云端');
    assert.ok(guardDiff.summary.pullCount >= 12, '触发熔断后应自动转为安全拉取恢复');
    console.log('  ✓ [7/9] 批量防误删熔断保护测试通过');

    // 8. Test GitHub 60s CDN Stale Cache Bypass via immutable /git/blobs/{sha}
    mockApi.setStaleContentsRawMode(true);
    const hitsBefore = mockApi.getBlobHits();
    addMockConversation(dirOffice, {
      id: 'chat-cache-bust',
      title: '缓存穿透测试对话',
      stepCount: 7,
      lastModifiedTime: new Date(Date.now() + 60000).toISOString(),
      messageText: '刚推送1秒内立刻拉取的新鲜内容',
      brainContent: '# Fresh Blob Content',
    });
    const freshPush = await gh.syncWithCloud(officeCfg);
    assert.equal(freshPush.stats.pushed, 1);
    assert.equal(freshPush.stats.errors.length, 0);

    const freshPull = await gh.syncWithCloud(homeCfg);
    assert.ok(freshPull.stats.pulled >= 1, '即使 /contents 返回60秒旧缓存，也必须通过 Blob SHA 准确拉取');
    assert.equal(freshPull.stats.errors.length, 0);
    assert.ok(mockApi.getBlobHits() > hitsBefore, '应命中不可变 /git/blobs/{sha} 接口');
    assert.equal(readConversationBody(dirHome, 'chat-cache-bust'), '刚推送1秒内立刻拉取的新鲜内容');
    mockApi.setStaleContentsRawMode(false);
    console.log('  ✓ [8/9] GitHub 60秒缓存绕过（不可变 Git Blob SHA 精确拉取）测试通过');

    // 9. Test FTS5 full-text search index restore + empty-FTS fallback synthesis
    const { exportConversationBundle, importConversationBundle } = require('../src/core/antigravityStore');
    const dirFtsSrc = createMockAntigravityDir('fts-src');
    const dirFtsDst = createMockAntigravityDir('fts-dst');
    try {
      const ftsSchemaSql = `CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
        chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED,
        last_step_created_at UNINDEXED, archived UNINDEXED, user_step_byte_offsets UNINDEXED,
        agent_step_byte_offsets UNINDEXED, title, workspace, project, user_body, agent_body
      );`;
      for (const d of [dirFtsSrc, dirFtsDst]) {
        const sdb = new DatabaseSync(path.join(d, 'conversation_summaries.db'));
        sdb.exec(ftsSchemaSql);
        sdb.close();
      }
      addMockConversation(dirFtsSrc, {
        id: 'chat-fts-1',
        title: '侧边栏搜索索引验证',
        stepCount: 5,
        lastModifiedTime: '2026-12-10T06:00:00.000Z',
        messageText: '关键词搜索测试正文',
        brainContent: null,
      });
      // Case 9a: Source has NO FTS rows (like older cloud bundles) -> dst must synthesize fallback searchable FTS row!
      const gzNoFts = exportConversationBundle(dirFtsSrc, 'chat-fts-1', { includeBrain: false });
      importConversationBundle(dirFtsDst, gzNoFts, { createBackup: false });
      const checkDst1 = new DatabaseSync(path.join(dirFtsDst, 'conversation_summaries.db'), { readOnly: true, readBigInts: true });
      const synthCount = Number(checkDst1.prepare("SELECT count(*) as c FROM conversations_fts WHERE conversation_id = 'chat-fts-1'").get().c);
      checkDst1.close();
      assert.equal(synthCount, 1, '旧云端包缺少 FTS 时应自动合成基础搜索索引');

      // Case 9b: Source HAS explicit FTS rows -> dst must replace and restore exact FTS rows!
      const srcDb = new DatabaseSync(path.join(dirFtsSrc, 'conversation_summaries.db'));
      srcDb.prepare(`INSERT INTO conversations_fts (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body)
        VALUES ('chat-fts-1', 0, 0, 4, 1796880000000000000, 5, 1796880000000000000, 0, '', '', '侧边栏搜索索引验证', '', '', '精准全文检索词 ALPHA', '回复正文 BETA')`).run();
      srcDb.close();
      const gzWithFts = exportConversationBundle(dirFtsSrc, 'chat-fts-1', { includeBrain: false });
      importConversationBundle(dirFtsDst, gzWithFts, { createBackup: false });
      const checkDst2 = new DatabaseSync(path.join(dirFtsDst, 'conversation_summaries.db'), { readOnly: true, readBigInts: true });
      const ftsHit = checkDst2.prepare("SELECT title, user_body FROM conversations_fts WHERE conversations_fts MATCH 'ALPHA'").all();
      checkDst2.close();
      assert.equal(ftsHit.length, 1, '导入后应可直接通过 FTS5 MATCH 检索正文关键词');
      console.log('  ✓ [9/10] FTS5 全文搜索索引还原与旧包兜底索引合成测试通过');
    } finally {
      fs.rmSync(dirFtsSrc, { recursive: true, force: true });
      fs.rmSync(dirFtsDst, { recursive: true, force: true });
    }

    // 10. Test that merely VIEWING a conversation (last_user_view_time changed + .db mtime touched with 0-byte WAL)
    //     does NOT trigger a phantom re-push back to GitHub Cloud!
    const viewAnnPath = path.join(dirHome, 'annotations', 'chat-cache-bust.pbtxt');
    const viewDbPath = path.join(dirHome, 'conversations', 'chat-cache-bust.db');
    fs.writeFileSync(
      viewAnnPath,
      'title:"缓存穿透测试对话" last_user_view_time:{seconds:1796968586 nanos:819000000}\n',
      'utf8'
    );
    // Sync once to baseline the title annotation
    await gh.syncWithCloud(homeCfg);
    await gh.syncWithCloud(officeCfg);

    // Simulate user clicking the conversation on Home PC: updates last_user_view_time AND touches .db mtime + empty -wal
    const futureTouch = new Date(Date.now() + 120000);
    fs.writeFileSync(
      viewAnnPath,
      'title:"缓存穿透测试对话" last_user_view_time:{seconds:1796999999 nanos:123000000}\n',
      'utf8'
    );
    fs.utimesSync(viewAnnPath, futureTouch, futureTouch);
    fs.utimesSync(viewDbPath, futureTouch, futureTouch);
    fs.writeFileSync(`${viewDbPath}-wal`, Buffer.alloc(0));

    const afterViewSync = await gh.syncWithCloud(homeCfg);
    assert.equal(afterViewSync.stats.pushed, 0, '仅打开查看对话（修改 last_user_view_time 和 .db mtime）绝不应触发回推云端');
    assert.equal(afterViewSync.stats.pulled, 0, '仅打开查看对话也不应触发重复拉取');
    console.log('  ✓ [10/10] 仅查看对话（last_user_view_time / 空 WAL 触碰 mtime）防误回推云端测试通过');

    fs.rmSync(dirGuard, { recursive: true, force: true });
  } finally {
    fs.rmSync(dirOffice, { recursive: true, force: true });
    fs.rmSync(dirHome, { recursive: true, force: true });
  }

  console.log('\n🎉 所有 GitHub 云同步、防死循环与同步删除测试全部通过！');
}

runTests().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
