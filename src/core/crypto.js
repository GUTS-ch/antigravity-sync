const crypto = require('node:crypto');
const fs = require('node:fs');

const keyCache = new Map();

/**
 * Derive deterministic accountToken (for presence matching without leaking credentials)
 * and aesKey (for AES-256-GCM E2EE) from accountId + syncKey.
 */
function deriveAccountKeys(accountId, syncKey) {
  const normAccount = String(accountId || '').trim().toLowerCase();
  const normKey = String(syncKey || '');
  if (!normAccount || !normKey) {
    throw new Error('账号和同步密钥不能为空');
  }

  const cacheKey = `${normAccount}\0${normKey}`;
  if (keyCache.has(cacheKey)) {
    return keyCache.get(cacheKey);
  }

  const salt = crypto.createHash('sha256').update(`agy-sync-v1:${normAccount}`).digest();
  const master = crypto.scryptSync(normKey, salt, 64, { N: 16384, r: 8, p: 1 });

  const aesKey = master.subarray(0, 32);
  const authKey = master.subarray(32, 64);
  const accountToken = crypto
    .createHmac('sha256', authKey)
    .update(`token:${normAccount}`)
    .digest('hex')
    .slice(0, 32);

  const result = { accountToken, aesKey, authKey };
  keyCache.set(cacheKey, result);
  return result;
}

function deriveAccountKeysAsync(accountId, syncKey) {
  const normAccount = String(accountId || '').trim().toLowerCase();
  const normKey = String(syncKey || '');
  if (!normAccount || !normKey) {
    return Promise.reject(new Error('账号和同步密钥不能为空'));
  }

  const cacheKey = `${normAccount}\0${normKey}`;
  if (keyCache.has(cacheKey)) {
    return Promise.resolve(keyCache.get(cacheKey));
  }

  const salt = crypto.createHash('sha256').update(`agy-sync-v1:${normAccount}`).digest();
  return new Promise((resolve, reject) => {
    crypto.scrypt(normKey, salt, 64, { N: 16384, r: 8, p: 1 }, (err, master) => {
      if (err) {
        reject(err);
        return;
      }
      const aesKey = master.subarray(0, 32);
      const authKey = master.subarray(32, 64);
      const accountToken = crypto
        .createHmac('sha256', authKey)
        .update(`token:${normAccount}`)
        .digest('hex')
        .slice(0, 32);
      const result = { accountToken, aesKey, authKey };
      keyCache.set(cacheKey, result);
      resolve(result);
    });
  });
}

/**
 * Encrypt arbitrary Buffer with AES-256-GCM.
 * Output format: [12-byte IV][16-byte AuthTag][Ciphertext]
 */
function encryptBuffer(plainBuf, aesKey) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]);
}

/**
 * Decrypt Buffer produced by encryptBuffer.
 */
function decryptBuffer(encBuf, aesKey) {
  if (!Buffer.isBuffer(encBuf) || encBuf.length < 28) {
    throw new Error('无效的加密数据包');
  }
  const iv = encBuf.subarray(0, 12);
  const tag = encBuf.subarray(12, 28);
  const ciphertext = encBuf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function encryptJSON(obj, aesKey) {
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  return encryptBuffer(plain, aesKey).toString('base64');
}

function decryptJSON(b64, aesKey) {
  const enc = Buffer.from(b64, 'base64');
  const plain = decryptBuffer(enc, aesKey);
  return JSON.parse(plain.toString('utf8'));
}

function signString(str, authKey) {
  return crypto.createHmac('sha256', authKey).update(str).digest('hex');
}

function verifySignature(str, sig, authKey) {
  const expected = signString(str, authKey);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(String(sig || ''), 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const data = fs.readFileSync(filePath);
  hash.update(data);
  return hash.digest('hex');
}

module.exports = {
  deriveAccountKeys,
  deriveAccountKeysAsync,
  encryptBuffer,
  decryptBuffer,
  encryptJSON,
  decryptJSON,
  signString,
  verifySignature,
  sha256Buffer,
  sha256File,
};
