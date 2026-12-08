const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { SyncNode } = require('../src/core/syncNode');
const { scanConversations } = require('../src/core/antigravityStore');
const { createRelayServer } = require('../relay-server/server');

function createMockAntigravityDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-test-${name}-`));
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
  // 1. Conversation SQLite DB (in WAL mode like real Antigravity!)
  const dbPath = path.join(dataDir, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE IF NOT EXISTS messages (idx INTEGER PRIMARY KEY, body TEXT);');
  db.prepare('INSERT OR REPLACE INTO messages (idx, body) VALUES (1, ?)').run(messageText);
  db.close();

  // 2. Annotation file
  fs.writeFileSync(path.join(dataDir, 'annotations', `${id}.pbtxt`), `pinned: true\n# ${title}\n`, 'utf8');

  // 3. Brain artifact
  if (brainContent) {
    const bDir = path.join(dataDir, 'brain', id);
    fs.mkdirSync(bDir, { recursive: true });
    fs.writeFileSync(path.join(bDir, 'plan.md'), brainContent, 'utf8');
  }

  // 4. Summary row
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

function readSummaryTitles(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'conversation_summaries.db'), { readOnly: true });
  const rows = db.prepare('SELECT conversation_id, title, step_count FROM conversation_summaries').all();
  db.close();
  return new Map(rows.map((r) => [r.conversation_id, { title: r.title, stepCount: r.step_count }]));
}

async function waitFor(fn, timeoutMs = 8000, intervalMs = 150) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('等待超时');
}

async function runTests() {
  console.log('=== [1/2] 测试：中继模式同账号在线发现 + WorkBuddy 自动/一键双向加密同步 ===');

  const dirA = createMockAntigravityDir('A');
  const dirB = createMockAntigravityDir('B');
  const dirC = createMockAntigravityDir('C'); // Different account, must NOT see A or B

  // Terminal A has: chat-a1 (only on A) + chat-shared (older, 3 steps)
  addMockConversation(dirA, {
    id: 'chat-a1',
    title: '办公室电脑上的架构讨论',
    stepCount: 5,
    lastModifiedTime: '2026-12-03T10:00:00.000Z',
    messageText: '这是终端 A 独有的对话内容',
    brainContent: '# 架构文档\n由终端 A 生成',
  });
  addMockConversation(dirA, {
    id: 'chat-shared',
    title: '跨终端继续聊的项目',
    stepCount: 3,
    lastModifiedTime: '2026-12-03T09:00:00.000Z',
    messageText: '旧版本消息 (3步)',
    brainContent: '# 旧版本计划',
  });

  // Terminal B has: chat-b1 (only on B) + chat-shared (newer, 8 steps!)
  addMockConversation(dirB, {
    id: 'chat-b1',
    title: '家里电脑的 Bug 排查',
    stepCount: 4,
    lastModifiedTime: '2026-12-03T11:00:00.000Z',
    messageText: '这是终端 B 独有的对话内容',
    brainContent: '# 排查记录\n由终端 B 生成',
  });
  addMockConversation(dirB, {
    id: 'chat-shared',
    title: '跨终端继续聊的项目 (已更新)',
    stepCount: 8,
    lastModifiedTime: '2026-12-03T12:30:00.000Z',
    messageText: '最新消息 (8步)',
    brainContent: '# 最新版本计划',
  });

  // Start embedded relay server on random port
  const relay = createRelayServer({ port: 0, onLog: () => {} });
  const { port: relayPort } = await relay.start();
  const relayUrl = `ws://127.0.0.1:${relayPort}`;

  const nodeA = new SyncNode({
    accountId: 'user@antigravity.dev',
    syncKey: 'SuperSecretKey#2026',
    deviceId: 'device-aaa',
    deviceName: '办公室电脑',
    dataDir: dirA,
    listenPort: 0,
    enableLanDiscovery: false,
    relayUrl,
    autoSyncOnOnline: false, // First test manual one-click sync
  });

  const nodeB = new SyncNode({
    accountId: 'user@antigravity.dev',
    syncKey: 'SuperSecretKey#2026',
    deviceId: 'device-bbb',
    deviceName: '家里台式机',
    dataDir: dirB,
    listenPort: 0,
    enableLanDiscovery: false,
    relayUrl,
    autoSyncOnOnline: false,
  });

  const nodeC = new SyncNode({
    accountId: 'other-user@antigravity.dev',
    syncKey: 'OtherSecret',
    deviceId: 'device-ccc',
    deviceName: '其他人的电脑',
    dataDir: dirC,
    listenPort: 0,
    enableLanDiscovery: false,
    relayUrl,
    autoSyncOnOnline: false,
  });

  try {
    await nodeA.start();
    await nodeB.start();
    await nodeC.start();

    // Wait for A and B to detect each other online via Relay
    await waitFor(() => nodeA.getOnlinePeers().length === 1 && nodeB.getOnlinePeers().length === 1);
    assert.equal(nodeA.getOnlinePeers()[0].deviceName, '家里台式机');
    assert.equal(nodeB.getOnlinePeers()[0].deviceName, '办公室电脑');
    assert.equal(nodeC.getOnlinePeers().length, 0, '不同账号之间必须完全隔离');
    console.log('  ✓ 同账号终端互相检测在线成功，且不同账号完全隔离');

    // One-click bidirectional sync from A -> B
    const stats = await nodeA.syncWithPeer('device-bbb');
    assert.equal(stats.pulled, 2, 'A 应从 B 拉取 chat-b1 和新版 chat-shared');
    assert.equal(stats.pushed, 1, 'A 应向 B 推送 chat-a1');
    assert.equal(stats.errors.length, 0);

    // Verify Terminal A now has all 3 chats with newest chat-shared
    assert.equal(readConversationBody(dirA, 'chat-a1'), '这是终端 A 独有的对话内容');
    assert.equal(readConversationBody(dirA, 'chat-b1'), '这是终端 B 独有的对话内容');
    assert.equal(readConversationBody(dirA, 'chat-shared'), '最新消息 (8步)');
    assert.equal(fs.readFileSync(path.join(dirA, 'brain', 'chat-b1', 'plan.md'), 'utf8'), '# 排查记录\n由终端 B 生成');

    // Verify Terminal B also has all 3 chats
    assert.equal(readConversationBody(dirB, 'chat-a1'), '这是终端 A 独有的对话内容');
    assert.equal(readConversationBody(dirB, 'chat-b1'), '这是终端 B 独有的对话内容');
    assert.equal(readConversationBody(dirB, 'chat-shared'), '最新消息 (8步)');
    assert.equal(fs.readFileSync(path.join(dirB, 'brain', 'chat-a1', 'plan.md'), 'utf8'), '# 架构文档\n由终端 A 生成');

    // Verify conversation_summaries.db row-level merge on BOTH terminals
    const titlesA = readSummaryTitles(dirA);
    const titlesB = readSummaryTitles(dirB);
    assert.equal(titlesA.size, 3);
    assert.equal(titlesB.size, 3);
    assert.equal(titlesA.get('chat-shared').stepCount, 8);
    assert.equal(titlesB.get('chat-a1').title, '办公室电脑上的架构讨论');
    console.log('  ✓ 双向增量加密同步、brain 产物还原与 SQLite 摘要合并全部通过');

    // Verify automatic backup was created on A before overwriting chat-shared
    const backupsA = fs.readdirSync(path.join(dirA, '.sync_backups'));
    assert.ok(backupsA.length >= 1, '覆盖前应自动创建安全备份');
    console.log('  ✓ 覆盖前自动安全备份机制通过');

    // Re-sync should now be 0 push, 0 pull, 3 skipped
    const stats2 = await nodeA.syncWithPeer('device-bbb');
    assert.equal(stats2.pulled, 0);
    assert.equal(stats2.pushed, 0);
    assert.equal(stats2.skipped, 3);
    console.log('  ✓ 二次同步零冗余校验通过');

    console.log('\n=== [2/2] 测试：WorkBuddy 风格「检测到对端上线自动连天同步」 ===');
    // Stop B, add a brand new chat on B, then turn on autoSyncOnOnline and bring B back online!
    await nodeB.stop();
    addMockConversation(dirB, {
      id: 'chat-b2-auto',
      title: '自动连天同步测试对话',
      stepCount: 2,
      lastModifiedTime: '2026-12-03T13:00:00.000Z',
      messageText: '检测到上线后自动同步过来的消息',
      brainContent: '# Auto Sync OK',
    });

    nodeA.config.autoSyncOnOnline = true;
    nodeB.config.autoSyncOnOnline = true;
    await nodeB.start();

    // Wait until A automatically receives chat-b2-auto without any manual button click!
    await waitFor(() => {
      const ids = scanConversations(dirA).map((c) => c.conversationId);
      return ids.includes('chat-b2-auto');
    }, 10000);

    assert.equal(readConversationBody(dirA, 'chat-b2-auto'), '检测到上线后自动同步过来的消息');
    console.log('  ✓ 检测到同账号终端上线后自动完成增量同步！');
  } finally {
    await nodeA.stop();
    await nodeB.stop();
    await nodeC.stop();
    await relay.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    fs.rmSync(dirC, { recursive: true, force: true });
  }

  console.log('\n🎉 所有端到端测试全部通过！');
}

runTests().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
