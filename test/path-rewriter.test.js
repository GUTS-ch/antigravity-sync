const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const {
  isValidProtobufWire,
  repairCorruptedProtobufBytes,
  rewriteProtobufBytes,
  createAntigravityPathTransformer,
  rewriteConversationDbPaths,
} = require('../src/core/pathRewriter');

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

function testProtobufRewrite() {
  console.log('=== [1/3] 测试：嵌套 Protobuf 变长路径重写（HEYTEA 6字节 -> 碇真嗣 9字节 / %E7%A2%87 27字节） ===');
  const targetDir = 'C:\\Users\\碇真嗣\\.gemini\\antigravity';
  const sourceDir = 'C:\\Users\\HEYTEA\\.gemini\\antigravity';
  const transform = createAntigravityPathTransformer(targetDir, sourceDir);

  const innerMsg = Buffer.concat([
    pbVarintField(1, 42),
    pbStringField(2, 'C:\\Users\\HEYTEA\\.gemini\\antigravity\\brain\\abc\\index.html'),
    pbStringField(3, 'file:///C:/Users/HEYTEA/.gemini/antigravity/brain/abc/index.html'),
    pbStringField(4, '{"path":"C:\\\\Users\\\\HEYTEA\\\\.gemini\\\\antigravity\\\\brain\\\\abc\\\\a.png"}'),
  ]);
  const outerMsg = Buffer.concat([
    pbVarintField(1, 999),
    pbMessageField(2, innerMsg),
    pbStringField(3, 'unchanged hello world'),
  ]);

  const res = rewriteProtobufBytes(outerMsg, transform);
  assert.equal(res.valid, true, '重写后应为合法 protobuf');
  assert.equal(res.changed, true, '应检测到路径变更');

  // Re-verify the rewritten buffer is STILL 100% valid protobuf and idempotent on second pass!
  const secondPass = rewriteProtobufBytes(res.buffer, transform);
  assert.equal(secondPass.valid, true, '二次解析重写后的 protobuf 必须合法（证明 varint 长度前缀完全正确）');
  assert.equal(secondPass.changed, false, '二次重写应保持幂等（无残留 HEYTEA 路径）');

  const outStr = res.buffer.toString('utf8');
  assert.ok(!outStr.includes('HEYTEA'), '不应再包含旧用户名 HEYTEA');
  assert.ok(outStr.includes('C:\\Users\\碇真嗣\\.gemini\\antigravity\\brain\\abc\\index.html'));
  assert.ok(outStr.includes('file:///C:/Users/%E7%A2%87%E7%9C%9F%E5%97%A3/.gemini/antigravity/brain/abc/index.html'));
  assert.ok(outStr.includes('C:\\\\Users\\\\碇真嗣\\\\.gemini\\\\antigravity\\\\brain\\\\abc\\\\a.png'));
  assert.ok(outStr.includes('unchanged hello world'));
  console.log('  ✓ 嵌套 Protobuf 变长字符串重写与幂等校验全部通过');
}

function testSqliteDbRewrite() {
  console.log('=== [2/3] 测试：SQLite steps 表 Protobuf 路径安全重写 ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pb-test-'));
  const dbPath = path.join(tmpDir, 'conv.db');
  const targetDir = 'C:\\Users\\碇真嗣\\.gemini\\antigravity';

  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_payload BLOB, metadata BLOB);`);
  const payload = pbMessageField(
    5,
    pbStringField(1, 'C:\\Users\\HEYTEA\\.gemini\\antigravity\\brain\\1234\\page.html')
  );
  db.prepare('INSERT INTO steps (idx, step_payload, metadata) VALUES (1, ?, NULL)').run(payload);
  db.close();

  const rw = rewriteConversationDbPaths(dbPath, targetDir);
  assert.equal(rw.modifiedRows, 1);
  assert.equal(rw.modifiedFields, 1);

  const db2 = new DatabaseSync(dbPath, { readOnly: true });
  const row = db2.prepare('SELECT step_payload FROM steps WHERE idx = 1').get();
  db2.close();

  const check = rewriteProtobufBytes(Buffer.from(row.step_payload), createAntigravityPathTransformer(targetDir));
  assert.equal(check.valid, true);
  assert.equal(check.changed, false);
  assert.ok(Buffer.from(row.step_payload).toString('utf8').includes('C:\\Users\\碇真嗣\\.gemini\\antigravity\\brain\\1234\\page.html'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log('  ✓ SQLite steps 表 Protobuf 二进制读写与完整性校验通过');
}

function testPrintableNestedProtobufNoCorruption() {
  console.log('=== [3/5] 测试：v1.2.4 回归——纯可见 ASCII/0x0a 嵌套 Protobuf 不得被误判为纯文本破坏 ===');
  const toHeytea = createAntigravityPathTransformer(
    'C:\\Users\\HEYTEA\\.gemini\\antigravity',
    'C:\\Users\\碇真嗣\\.gemini\\antigravity'
  );
  const toShinji = createAntigravityPathTransformer(
    'C:\\Users\\碇真嗣\\.gemini\\antigravity',
    'C:\\Users\\HEYTEA\\.gemini\\antigravity'
  );

  // Pattern A: f9.f2 { f1: "file:///..." } — 99 bytes (0x63='c') preceded by tag 0x0a ('\n')
  const uriShinji = 'file:///C:/Users/%E7%A2%87%E7%9C%9F%E5%97%A3/.gemini/antigravity/scratch/akira-portfolio/index.html';
  const uriHeytea = 'file:///C:/Users/HEYTEA/.gemini/antigravity/scratch/akira-portfolio/index.html';
  const msgAOrig = pbMessageField(2, pbStringField(1, uriShinji));
  const msgAExpected = pbMessageField(2, pbStringField(1, uriHeytea));
  const resA = rewriteProtobufBytes(msgAOrig, toHeytea);
  assert.equal(resA.valid, true);
  assert.equal(resA.changed, true);
  assert.ok(resA.buffer.equals(msgAExpected), 'Pattern A 重写结果必须与标准编码逐字节完全一致');
  // Round-trip back to 碇真嗣
  const resABack = rewriteProtobufBytes(resA.buffer, toShinji);
  assert.ok(resABack.buffer.equals(msgAOrig), 'Pattern A 反向重写回原用户名必须逐字节还原');

  // Pattern B: f10.f3 { f1: 'node "..."', f4: 'Akira portfolio preview...' } — 0x0a 0x4f ... 0x22 0x39 ...
  const cmdShinji = 'node "C:\\Users\\碇真嗣\\.gemini\\antigravity\\scratch\\akira-portfolio\\server.js"';
  const cmdHeytea = 'node "C:\\Users\\HEYTEA\\.gemini\\antigravity\\scratch\\akira-portfolio\\server.js"';
  const outText = 'Akira portfolio preview running at http://127.0.0.1:4173\n';
  const msgBOrig = pbMessageField(3, Buffer.concat([pbStringField(1, cmdShinji), pbStringField(4, outText)]));
  const msgBExpected = pbMessageField(3, Buffer.concat([pbStringField(1, cmdHeytea), pbStringField(4, outText)]));
  const resB = rewriteProtobufBytes(msgBOrig, toHeytea);
  assert.equal(resB.valid, true);
  assert.equal(resB.changed, true);
  assert.ok(resB.buffer.equals(msgBExpected), 'Pattern B 多字段嵌套消息重写必须逐字节一致');
  const resBBack = rewriteProtobufBytes(resB.buffer, toShinji);
  assert.ok(resBBack.buffer.equals(msgBOrig), 'Pattern B 反向重写必须逐字节还原');

  // Pattern C: RunCommand Any { f5 (0x2a): "powershell", f6 (0x32): "Get-ChildItem ..." }
  const psShinji = 'Get-ChildItem -Path "C:\\Users\\碇真嗣\\.gemini\\antigravity" | Select-Object Name';
  const psHeytea = 'Get-ChildItem -Path "C:\\Users\\HEYTEA\\.gemini\\antigravity" | Select-Object Name';
  const msgCOrig = pbMessageField(2, Buffer.concat([pbStringField(5, 'powershell'), pbStringField(6, psShinji)]));
  const msgCExpected = pbMessageField(2, Buffer.concat([pbStringField(5, 'powershell'), pbStringField(6, psHeytea)]));
  const resC = rewriteProtobufBytes(msgCOrig, toHeytea);
  assert.equal(resC.valid, true);
  assert.equal(resC.changed, true);
  assert.ok(resC.buffer.equals(msgCExpected), 'Pattern C RunCommand 嵌套消息重写必须逐字节一致');

  // Pattern D: VS Code / Antigravity %3A encoded drive colon URI
  const pctShinji = 'file:///c%3A/Users/%E7%A2%87%E7%9C%9F%E5%97%A3/.gemini/antigravity/brain/132c/akira_bike_1.glb';
  const pctHeytea = 'file:///c%3A/Users/HEYTEA/.gemini/antigravity/brain/132c/akira_bike_1.glb';
  assert.equal(toHeytea(pctShinji), pctHeytea, 'c%3A 编码 URI 应正确重映射到 HEYTEA');
  assert.equal(toShinji(pctHeytea), pctShinji, 'c%3A 编码 URI 应正确反向重映射到 碇真嗣');
  console.log('  ✓ Pattern A/B/C 嵌套 Protobuf 双向重写与 c%3A URI 重映射全部逐字节精确通过');
}

function testSelfHealCorruptedProtobufs() {
  console.log('=== [4/5] 测试：v1.2.4 自动无损修复 v1.2.3 遗留损坏的嵌套 Protobuf ===');
  const uriHeytea = 'file:///C:/Users/HEYTEA/.gemini/antigravity/scratch/akira-portfolio/index.html';
  // Simulate v1.2.3 corruption: outer len updated to 80, inner len still 99 (0x63)
  const brokenAInner = Buffer.concat([Buffer.from([0x0a, 99]), Buffer.from(uriHeytea, 'utf8')]);
  const brokenAOuter = pbMessageField(2, brokenAInner);
  const expectedA = pbMessageField(2, pbStringField(1, uriHeytea));
  assert.equal(isValidProtobufWire(brokenAInner), false);
  const healedA = repairCorruptedProtobufBytes(brokenAOuter);
  assert.equal(healedA.valid, true);
  assert.equal(healedA.repaired, true);
  assert.equal(healedA.repairedCount, 1);
  assert.ok(healedA.buffer.equals(expectedA), 'Pattern A 损坏应无损还原至标准 Protobuf');

  // Simulate Pattern B corruption: inner f1 len still 79 (0x4f) while actual is 76
  const cmdHeytea = 'node "C:\\Users\\HEYTEA\\.gemini\\antigravity\\scratch\\akira-portfolio\\server.js"';
  const outText = 'Akira portfolio preview running at http://127.0.0.1:4173\n';
  const brokenBInner = Buffer.concat([
    Buffer.from([0x0a, 79]),
    Buffer.from(cmdHeytea, 'utf8'),
    pbStringField(4, outText),
  ]);
  const brokenBOuter = pbMessageField(3, brokenBInner);
  const expectedB = pbMessageField(3, Buffer.concat([pbStringField(1, cmdHeytea), pbStringField(4, outText)]));
  const healedB = repairCorruptedProtobufBytes(brokenBOuter);
  assert.equal(healedB.valid, true);
  assert.equal(healedB.repaired, true);
  assert.ok(healedB.buffer.equals(expectedB), 'Pattern B 损坏应无损还原至标准 Protobuf');

  // Simulate Pattern C corruption: RunCommand f6 len still 82 while actual is 79
  const psHeytea = 'Get-ChildItem -Path "C:\\Users\\HEYTEA\\.gemini\\antigravity" | Select-Object Name';
  const brokenCInner = Buffer.concat([
    pbStringField(5, 'powershell'),
    Buffer.from([0x32, psHeytea.length + 3]),
    Buffer.from(psHeytea, 'utf8'),
  ]);
  const brokenCOuter = pbMessageField(2, brokenCInner);
  const expectedC = pbMessageField(2, Buffer.concat([pbStringField(5, 'powershell'), pbStringField(6, psHeytea)]));
  const healedC = repairCorruptedProtobufBytes(brokenCOuter);
  assert.equal(healedC.valid, true);
  assert.equal(healedC.repaired, true);
  assert.ok(healedC.buffer.equals(expectedC), 'Pattern C 损坏应无损还原至标准 Protobuf');
  console.log('  ✓ Pattern A/B/C 遗留损坏 Protobuf 自动无损修复测试全部通过');
}

function testRealHeyteaDbDryRunOnCopy() {
  console.log('=== [5/5] 测试：用本机真实 Antigravity 对话临时副本验证双向 Protobuf 路径重写 ===');
  const localDataDir = path.join(os.homedir(), '.gemini', 'antigravity');
  const convDir = path.join(localDataDir, 'conversations');
  if (!fs.existsSync(convDir)) {
    console.log('  (跳过：无本机数据目录)');
    return;
  }
  // Pick a real local DB (prefer moderate size < 15 MB for fast test) whose live steps actually contain `.gemini/antigravity`
  const files = fs
    .readdirSync(convDir)
    .filter((f) => f.endsWith('.db'))
    .map((f) => ({ name: f, size: fs.statSync(path.join(convDir, f)).size }))
    .filter((x) => x.size > 4096 && x.size < 15 * 1024 * 1024)
    .sort((a, b) => a.size - b.size);

  let targetFile = null;
  for (const f of files) {
    let db;
    try {
      db = new DatabaseSync(path.join(convDir, f.name), { readOnly: true });
      const rows = db.prepare('SELECT step_payload FROM steps WHERE step_payload IS NOT NULL').all();
      const hasAntigravityPath = rows.some((r) => {
        const buf = Buffer.from(r.step_payload);
        return (
          buf.includes(Buffer.from('.gemini\\antigravity')) ||
          buf.includes(Buffer.from('.gemini/antigravity')) ||
          buf.includes(Buffer.from('.gemini\\\\antigravity'))
        );
      });
      if (hasAntigravityPath) {
        targetFile = f.name;
        break;
      }
    } catch {
      // skip locked/unreadable db
    } finally {
      if (db) {
        try {
          db.close();
        } catch {}
      }
    }
  }
  if (!targetFile) {
    console.log('  (跳过：未找到含本机 .gemini/antigravity 路径的活跃对话)');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-copy-'));
  try {
    const copyPath = path.join(tmpDir, targetFile);
    fs.copyFileSync(path.join(convDir, targetFile), copyPath);

    const syntheticTargetDir = 'C:\\Users\\SYNTHETIC_PEER_USER\\.gemini\\antigravity';
    const rw = rewriteConversationDbPaths(copyPath, syntheticTargetDir, localDataDir);
    assert.ok(rw.modifiedFields > 0, `应在真实对话副本 ${targetFile} 中重写至少 1 处路径`);

    const db = new DatabaseSync(copyPath, { readOnly: true });
    const integrity = db.prepare('PRAGMA integrity_check;').get();
    db.close();
    assert.equal(integrity.integrity_check, 'ok');

    // Second pass must be idempotent (0 changes)
    const rw2 = rewriteConversationDbPaths(copyPath, syntheticTargetDir, localDataDir);
    assert.equal(rw2.modifiedFields, 0, '二次扫描该真实对话副本应为 0 处需修改');

    // Round-trip back to localDataDir must also succeed with integrity_check = ok
    const rwBack = rewriteConversationDbPaths(copyPath, localDataDir, syntheticTargetDir);
    assert.ok(rwBack.modifiedFields > 0, '反向重写回本机用户名应至少修改 1 处路径');
    const dbBack = new DatabaseSync(copyPath, { readOnly: true });
    const integrityBack = dbBack.prepare('PRAGMA integrity_check;').get();
    dbBack.close();
    assert.equal(integrityBack.integrity_check, 'ok');

    console.log(
      `  ✓ 真实对话副本 (${targetFile.slice(0, 8)}) 双向重写 ${rw.modifiedFields}/${rwBack.modifiedFields} 处路径，SQLite integrity_check = ok，二次幂等 = 0`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

testProtobufRewrite();
testSqliteDbRewrite();
testPrintableNestedProtobufNoCorruption();
testSelfHealCorruptedProtobufs();
testRealHeyteaDbDryRunOnCopy();
console.log('\n🎉 路径重映射与 Protobuf 安全重写测试全部通过！');
