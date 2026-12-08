const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const {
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

function testRealHeyteaDbDryRunOnCopy() {
  console.log('=== [3/3] 测试：用本机真实 HEYTEA 同步对话的临时副本验证 Protobuf 解析与重写 ===');
  const convDir = 'C:/Users/碇真嗣/.gemini/antigravity/conversations';
  if (!fs.existsSync(convDir)) {
    console.log('  (跳过：无本机数据目录)');
    return;
  }
  const files = fs.readdirSync(convDir).filter((f) => f.endsWith('.db'));
  let targetFile = null;
  for (const f of files) {
    if (fs.readFileSync(path.join(convDir, f)).includes(Buffer.from('HEYTEA'))) {
      targetFile = f;
      break;
    }
  }
  if (!targetFile) {
    console.log('  (跳过：未找到含 HEYTEA 的对话)');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-real-copy-'));
  const copyPath = path.join(tmpDir, targetFile);
  fs.copyFileSync(path.join(convDir, targetFile), copyPath);

  const targetDir = 'C:\\Users\\碇真嗣\\.gemini\\antigravity';
  const rw = rewriteConversationDbPaths(copyPath, targetDir);
  assert.ok(rw.modifiedFields > 0, `应在真实对话副本 ${targetFile} 中重写至少 1 处路径`);

  // Verify SQLite integrity_check passes!
  const db = new DatabaseSync(copyPath, { readOnly: true });
  const integrity = db.prepare('PRAGMA integrity_check;').get();
  db.close();
  assert.equal(integrity.integrity_check, 'ok');

  // Verify second pass changes 0 fields (fully rewritten & valid protobuf)
  const rw2 = rewriteConversationDbPaths(copyPath, targetDir);
  assert.equal(rw2.modifiedFields, 0, '二次扫描该真实对话副本应为 0 处需修改');

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(`  ✓ 真实对话副本 (${targetFile.slice(0, 8)}) 重写 ${rw.modifiedFields} 处路径，SQLite integrity_check = ok，二次幂等 = 0`);
}

testProtobufRewrite();
testSqliteDbRewrite();
testRealHeyteaDbDryRunOnCopy();
console.log('\n🎉 路径重映射与 Protobuf 安全重写测试全部通过！');
