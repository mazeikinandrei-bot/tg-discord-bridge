import crypto from 'node:crypto';

const SCRYPT_KEYLEN = 64;

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 4) {
    throw new Error('Пароль должен быть строкой минимум из 4 символов');
  }
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string' || !stored) return false;
  if (stored.startsWith('scrypt$')) {
    const [, saltHex, hashHex] = stored.split('$');
    if (!saltHex || !hashHex) return false;
    try {
      const expected = Buffer.from(hashHex, 'hex');
      const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
      return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }
  // Plain-text password from env (ADMIN_PASSWORD). Compare constant-time.
  const a = crypto.createHash('sha256').update(password).digest();
  const b = crypto.createHash('sha256').update(stored).digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Проверяет пароль против admin.passwordHash (предпочтительно) или admin.password.
 */
export function checkAdminPassword(password, adminConfig) {
  if (adminConfig.passwordHash) return verifyPassword(password, adminConfig.passwordHash);
  if (adminConfig.password) return verifyPassword(password, adminConfig.password);
  return false;
}

export function deriveSessionSecret(adminConfig) {
  if (adminConfig.sessionSecret) return adminConfig.sessionSecret;
  const basis = adminConfig.passwordHash || adminConfig.password || '';
  return crypto.createHash('sha256').update(`bridge-session:${basis}`).digest('hex');
}

export function createSessionToken(secret, ttlSec = 12 * 3600, nowMs = Date.now()) {
  const exp = Math.floor(nowMs / 1000) + ttlSec;
  const nonce = crypto.randomBytes(9).toString('base64url');
  const payload = `${exp}.${nonce}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  const payload = `${expStr}.${nonce}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  const exp = Number.parseInt(expStr, 10);
  return Number.isFinite(exp) && exp * 1000 > nowMs;
}

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function isOwner(userId, ownerIds) {
  // Fail-closed: если список владельцев не задан (DISCORD_OWNER_ID), Discord-команды
  // настройки недоступны никому — иначе любой участник сервера мог бы пытаться
  // подбирать пароль через /bridge. Веб-админка /admin при этом работает по паролю.
  if (!Array.isArray(ownerIds) || ownerIds.length === 0) return false;
  return ownerIds.map(String).includes(String(userId));
}
