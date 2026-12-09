const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { GitHubCloudSync } = require('../src/core/githubSync');
const { scanConversations } = require('../src/core/antigravityStore');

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

  fs.writeFileSync(path.join(dataDir, 'annotations', `${id}.pbtxt`), `pinned: true\n# ${title}\n`, 'utf8');

  if (brainContent) {
    const bDir = path.join(dataDir, 'brain', id);
    fs.mkdirSync(bDir, { recursive: true });
    fs.writeFileSync(path.join(bDir, 'notes.md'), brainContent, 'utf8');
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
  const db = new DatabaseSync(path.join(dataDir, 'conversations', `${id}.db`), { readOnly: true });
  const row = db.prepare('SELECT body FROM messages WHERE idx = 1').get();
  db.close();
  return row ? row.body : null;
}

/**
 * In-memory mock GitHub REST API server supporting:
 * - GET /user
 * - POST /user/repos
 * - GET /repos/:owner/:repo
 * - GET /repos/:owner/:repo/contents/:path (JSON + raw + directory listing)
 * - PUT /repos/:owner/:repo/contents/:path (with SHA 409 conflict validation)
 */
function createMockGitHubServer(validToken) {
  const repos = new Map(); // "owner/repo" -> { private: true, default_branch: 'main', files: Map<path, { buf, sha }> }
  let failNextManifestPutWith409 = false;

  function computeSha(buf) {
    return crypto.createHash('sha1').update(buf).digest('hex');
  }

  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${validToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Bad credentials' }));
      return;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const bodyJson = bodyStr ? JSON.parse(bodyStr) : null;

      if (req.method === 'GET' && pathname === '/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ login: 'mock-user', name: 'Mock User' }));
        return;
      }

      if (req.method === 'POST' && pathname === '/user/repos') {
        const fullName = `mock-user/${bodyJson.name}`;
        if (repos.has(fullName)) {
          res.writeHead(422, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Repository creation failed: name already exists' }));
          return;
        }
        repos.set(fullName, {
          private: Boolean(bodyJson.private),
          default_branch: 'main',
          files: new Map(),
        });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            full_name: fullName,
            private: Boolean(bodyJson.private),
            default_branch: 'main',
          })
        );
        return;
      }

      const repoMatch = pathname.match(/^\/repos\/([^/]+)\/([^/]+)$/);
      if (req.method === 'GET' && repoMatch) {
        const key = `${repoMatch[1]}/${repoMatch[2]}`;
        const repoObj = repos.get(key);
        if (!repoObj) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            full_name: key,
            private: repoObj.private,
            default_branch: repoObj.default_branch,
          })
        );
        return;
      }

      const contentMatch = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/);
      if (contentMatch) {
        const key = `${contentMatch[1]}/${contentMatch[2]}`;
        const filePath = contentMatch[3]
          .split('/')
          .map((s) => decodeURIComponent(s))
          .join('/');
        const repoObj = repos.get(key);
        if (!repoObj) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Repo Not Found' }));
          return;
        }

        if (req.method === 'GET') {
          const exact = repoObj.files.get(filePath);
          if (exact) {
            if ((req.headers.accept || '').includes('vnd.github.raw')) {
              res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
              res.end(exact.buf);
            } else {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  type: 'file',
                  name: path.basename(filePath),
                  path: filePath,
                  sha: exact.sha,
                  encoding: 'base64',
                  content: exact.buf.toString('base64'),
                })
              );
            }
            return;
          }

          // Directory listing
          const prefix = `${filePath}/`;
          const dirEntries = [];
          for (const [p, entry] of repoObj.files.entries()) {
            if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
              dirEntries.push({
                type: 'file',
                name: p.slice(prefix.length),
                path: p,
                sha: entry.sha,
                size: entry.buf.length,
              });
            }
          }
          if (dirEntries.length > 0) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(dirEntries));
            return;
          }

          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }

        if (req.method === 'PUT') {
          if (failNextManifestPutWith409 && filePath.endsWith('manifest.enc')) {
            failNextManifestPutWith409 = false;
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'Simulated 409 SHA conflict' }));
            return;
          }
          const existing = repoObj.files.get(filePath);
          if (existing && bodyJson.sha !== existing.sha) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'SHA mismatch' }));
            return;
          }
          const buf = Buffer.from(bodyJson.content, 'base64');
          const sha = computeSha(buf);
          repoObj.files.set(filePath, { buf, sha });
          res.writeHead(existing ? 200 : 201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ content: { path: filePath, sha } }));
          return;
        }
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unhandled mock route' }));
    });
  });

  return {
    repos,
    setFailNextManifest409(v) {
      failNextManifestPutWith409 = v;
    },
    start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve({ port: server.address().port });
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function runTests() {
  console.log('=== 测试：GitHub 私有仓库端到端加密异步云同步 ===');
  const token = 'ghp_mock_secret_token_12345';
  const mockGh = createMockGitHubServer(token);
  const { port } = await mockGh.start();
  const ghSync = new GitHubCloudSync({ apiBase: `http://127.0.0.1:${port}`, fetchImpl: globalThis.fetch });

  const dirOffice = createMockAntigravityDir('office');
  const dirHome = createMockAntigravityDir('home');

  try {
    // 1. One-click create private vault repository
    const created = await ghSync.createPrivateVaultRepo(token, 'antigravity-chat-vault');
    assert.equal(created.fullName, 'mock-user/antigravity-chat-vault');
    assert.equal(created.isPrivate, true);
    assert.equal(created.alreadyExisted, false);

    // 2. Test connection
    const conn = await ghSync.testConnection({
      githubToken: token,
      githubRepo: created.fullName,
    });
    assert.equal(conn.login, 'mock-user');
    assert.equal(conn.repoExists, true);
    assert.equal(conn.isPrivate, true);
    console.log('  ✓ 一键创建私有同步仓库与连接测试通过');

    // 3. Office PC creates 2 chats & pushes to GitHub while Home PC is OFF
    addMockConversation(dirOffice, {
      id: 'chat-office-1',
      title: '公司电脑方案设计',
      stepCount: 6,
      lastModifiedTime: '2026-12-09T10:00:00.000Z',
      messageText: '这是公司电脑上写的方案',
      brainContent: '# 方案初稿\n在公司完成',
    });
    addMockConversation(dirOffice, {
      id: 'chat-shared-gh',
      title: '跨端续聊项目',
      stepCount: 4,
      lastModifiedTime: '2026-12-09T11:00:00.000Z',
      messageText: '公司电脑版本 (4步)',
      brainContent: '# V1 进度',
    });

    const baseCfg = {
      accountId: 'ch17664018370@gmail.com',
      syncKey: 'MyStrongSyncKey!2026',
      githubEnabled: true,
      githubToken: token,
      githubRepo: created.fullName,
      githubBranch: 'main',
      includeBrain: true,
      skipLogs: true,
      conflictPolicy: 'newest',
    };

    const officeRes = await ghSync.syncWithCloud({
      ...baseCfg,
      deviceName: 'szlpc3715-office',
      dataDir: dirOffice,
    });
    assert.equal(officeRes.stats.pushed, 2);
    assert.equal(officeRes.stats.pulled, 0);
    assert.equal(officeRes.stats.errors.length, 0);

    // Verify stored files in GitHub repo are actually encrypted ciphertext (plaintext title must NOT appear!)
    const repoFiles = mockGh.repos.get(created.fullName).files;
    assert.ok(repoFiles.size >= 3, '应包含 manifest.enc 和 2 个加密对话包');
    for (const [p, entry] of repoFiles.entries()) {
      const asText = entry.buf.toString('utf8');
      assert.ok(!asText.includes('公司电脑方案设计'), `仓库文件 ${p} 不得包含明文标题`);
      assert.ok(!asText.includes('这是公司电脑上写的方案'), `仓库文件 ${p} 不得包含明文消息`);
    }
    console.log('  ✓ 公司电脑离线推送至 GitHub 私有仓库成功，且仓库内全为 AES-256-GCM 密文');

    // 4. Home PC boots up later (with its own chat + newer version of chat-shared-gh) and syncs with GitHub!
    addMockConversation(dirHome, {
      id: 'chat-home-1',
      title: '家里台式机夜间调试',
      stepCount: 3,
      lastModifiedTime: '2026-12-09T21:00:00.000Z',
      messageText: '这是家里电脑独有的调试记录',
      brainContent: '# 家里调试笔记',
    });
    addMockConversation(dirHome, {
      id: 'chat-shared-gh',
      title: '跨端续聊项目 (家里更新)',
      stepCount: 9,
      lastModifiedTime: '2026-12-09T22:00:00.000Z',
      messageText: '家里电脑续聊新版 (9步)',
      brainContent: '# V2 最新进度',
    });

    // Also test 409 manifest conflict auto-retry!
    mockGh.setFailNextManifest409(true);

    const homeRes = await ghSync.syncWithCloud({
      ...baseCfg,
      deviceName: 'home-pc',
      dataDir: dirHome,
    });
    assert.equal(homeRes.stats.pulled, 1, '家里电脑应拉取 chat-office-1');
    assert.equal(homeRes.stats.pushed, 2, '家里电脑应推送 chat-home-1 与新版 chat-shared-gh');
    assert.equal(homeRes.stats.errors.length, 0);
    assert.equal(readConversationBody(dirHome, 'chat-office-1'), '这是公司电脑上写的方案');
    assert.equal(
      fs.readFileSync(path.join(dirHome, 'brain', 'chat-office-1', 'notes.md'), 'utf8'),
      '# 方案初稿\n在公司完成'
    );
    console.log('  ✓ 家里电脑异步双向同步 + 409 清单并发冲突自动重试通过');

    // 5. Next morning, Office PC opens app and pulls latest from GitHub!
    const officeRes2 = await ghSync.syncWithCloud({
      ...baseCfg,
      deviceName: 'szlpc3715-office',
      dataDir: dirOffice,
    });
    assert.equal(officeRes2.stats.pulled, 2, '次日公司电脑应拉取 chat-home-1 和新版 chat-shared-gh');
    assert.equal(officeRes2.stats.pushed, 0);
    assert.equal(readConversationBody(dirOffice, 'chat-home-1'), '这是家里电脑独有的调试记录');
    assert.equal(readConversationBody(dirOffice, 'chat-shared-gh'), '家里电脑续聊新版 (9步)');
    assert.equal(scanConversations(dirOffice).length, 3);
    assert.equal(scanConversations(dirHome).length, 3);
    console.log('  ✓ 次日公司电脑拉取合并完成，两端 3 个对话 100% 一致');

    // 6. Wrong syncKey cannot decrypt manifest or overwrite namespace
    const wrongDiff = await ghSync.previewCloudDiff({
      ...baseCfg,
      syncKey: 'WrongKey123',
      dataDir: dirOffice,
    });
    assert.equal(wrongDiff.cloudMeta.cloudCount, 0, '错误密钥隔离在不同密文命名空间，无法读取他人云端清单');
    console.log('  ✓ 错误同步密钥严格隔离校验通过');

    // 7. Large bundle automatic multi-chunk upload & reassembly verification
    const chunkedSync = new GitHubCloudSync({
      apiBase: `http://127.0.0.1:${port}`,
      fetchImpl: globalThis.fetch,
      chunkBytes: 1500, // Force splitting into multiple .partNNN.agyenc chunks
    });
    const bigArtifact = crypto.randomBytes(8000).toString('base64');
    addMockConversation(dirOffice, {
      id: 'chat-large-chunked',
      title: '超大附件分片同步测试',
      stepCount: 15,
      lastModifiedTime: '2026-12-09T23:00:00.000Z',
      messageText: '包含大体积二进制附件的对话',
      brainContent: bigArtifact,
    });

    const pushChunkRes = await chunkedSync.syncWithCloud({
      ...baseCfg,
      deviceName: 'szlpc3715-office',
      dataDir: dirOffice,
    });
    assert.equal(pushChunkRes.stats.pushed, 1);
    assert.equal(pushChunkRes.stats.errors.length, 0);

    // Verify multiple .partNNN.agyenc files were uploaded
    const partFiles = [...repoFiles.keys()].filter((p) => p.includes('chat-large-chunked.part'));
    assert.ok(partFiles.length >= 3, `大对话应自动切分为多个分片，实际分片数: ${partFiles.length}`);

    // Pull on Home PC and verify exact reassembly & SHA-256 match
    const pullChunkRes = await chunkedSync.syncWithCloud({
      ...baseCfg,
      deviceName: 'home-pc',
      dataDir: dirHome,
    });
    assert.equal(pullChunkRes.stats.pulled, 1);
    assert.equal(pullChunkRes.stats.errors.length, 0);
    assert.equal(
      fs.readFileSync(path.join(dirHome, 'brain', 'chat-large-chunked', 'notes.md'), 'utf8'),
      bigArtifact
    );
    console.log(`  ✓ 超大对话自动分片上传与重组校验通过（共 ${partFiles.length} 个分片）`);
  } finally {
    await mockGh.stop();
    fs.rmSync(dirOffice, { recursive: true, force: true });
    fs.rmSync(dirHome, { recursive: true, force: true });
  }

  console.log('\n🎉 GitHub 私有仓库加密云同步测试全部通过！');
}

runTests().catch((err) => {
  console.error('❌ GitHub 云同步测试失败:', err);
  process.exit(1);
});
