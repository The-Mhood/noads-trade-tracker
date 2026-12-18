import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const PASSWORD_COST = 16_384;
const PASSWORD_BLOCK_SIZE = 8;
const PASSWORD_PARALLELISM = 1;
const PASSWORD_KEY_BYTES = 64;
const PASSWORD_SALT_BYTES = 16;
const PASSWORD_MAX_MEMORY = 64 * 1024 * 1024;

export const SESSION_COOKIE_NAME = 'noads_session';
export const SESSION_TTL_SECONDS = 12 * 60 * 60;
const SESSION_TTL_MS = SESSION_TTL_SECONDS * 1000;

const DUMMY_SALT = Buffer.alloc(PASSWORD_SALT_BYTES, 0x5a);
const DUMMY_DIGEST = scryptSync('not-a-real-customer-password', DUMMY_SALT, PASSWORD_KEY_BYTES, {
  N: PASSWORD_COST,
  r: PASSWORD_BLOCK_SIZE,
  p: PASSWORD_PARALLELISM,
  maxmem: PASSWORD_MAX_MEMORY,
});
const DUMMY_PASSWORD_HASH = [
  'scrypt',
  PASSWORD_COST,
  PASSWORD_BLOCK_SIZE,
  PASSWORD_PARALLELISM,
  DUMMY_SALT.toString('base64url'),
  DUMMY_DIGEST.toString('base64url'),
].join('$');

export function initializeCustomerIdentity(db) {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec([
    'CREATE TABLE IF NOT EXISTS customer_tenants (',
    '  id TEXT PRIMARY KEY,',
    '  name TEXT NOT NULL,',
    '  created_at TEXT NOT NULL',
    ');',
    'CREATE TABLE IF NOT EXISTS customer_users (',
    '  id TEXT PRIMARY KEY,',
    '  tenant_id TEXT NOT NULL REFERENCES customer_tenants(id) ON DELETE CASCADE,',
    '  email TEXT NOT NULL COLLATE NOCASE UNIQUE,',
    '  password_hash TEXT NOT NULL,',
    "  role TEXT NOT NULL CHECK(role IN ('owner','member')),",
    '  created_at TEXT NOT NULL,',
    '  disabled_at TEXT',
    ');',
    'CREATE INDEX IF NOT EXISTS customer_users_tenant ON customer_users(tenant_id);',
    'CREATE TABLE IF NOT EXISTS customer_sessions (',
    '  token_hash TEXT PRIMARY KEY,',
    '  user_id TEXT NOT NULL REFERENCES customer_users(id) ON DELETE CASCADE,',
    '  tenant_id TEXT NOT NULL REFERENCES customer_tenants(id) ON DELETE CASCADE,',
    '  created_at TEXT NOT NULL,',
    '  expires_at_ms INTEGER NOT NULL,',
    '  last_seen_at TEXT NOT NULL,',
    '  revoked_at TEXT',
    ');',
    'CREATE INDEX IF NOT EXISTS customer_sessions_expiry ON customer_sessions(expires_at_ms);',
    'CREATE INDEX IF NOT EXISTS customer_sessions_user ON customer_sessions(user_id);',
  ].join('\n'));
}

export async function hashPassword(password) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  const salt = randomBytes(PASSWORD_SALT_BYTES);
  const digest = await scrypt(password, salt, PASSWORD_KEY_BYTES, {
    N: PASSWORD_COST,
    r: PASSWORD_BLOCK_SIZE,
    p: PASSWORD_PARALLELISM,
    maxmem: PASSWORD_MAX_MEMORY,
  });
  return [
    'scrypt',
    PASSWORD_COST,
    PASSWORD_BLOCK_SIZE,
    PASSWORD_PARALLELISM,
    salt.toString('base64url'),
    Buffer.from(digest).toString('base64url'),
  ].join('$');
}

export async function verifyPassword(password, encodedHash) {
  if (typeof password !== 'string') return false;
  const parts = typeof encodedHash === 'string' ? encodedHash.split('$') : [];
  const validFormat = parts.length === 6
    && parts[0] === 'scrypt'
    && Number(parts[1]) === PASSWORD_COST
    && Number(parts[2]) === PASSWORD_BLOCK_SIZE
    && Number(parts[3]) === PASSWORD_PARALLELISM;
  const salt = validFormat ? Buffer.from(parts[4], 'base64url') : DUMMY_SALT;
  const expected = validFormat ? Buffer.from(parts[5], 'base64url') : DUMMY_DIGEST;
  const validLengths = salt.length === PASSWORD_SALT_BYTES && expected.length === PASSWORD_KEY_BYTES;
  const actual = await scrypt(password, validLengths ? salt : DUMMY_SALT, PASSWORD_KEY_BYTES, {
    N: PASSWORD_COST,
    r: PASSWORD_BLOCK_SIZE,
    p: PASSWORD_PARALLELISM,
    maxmem: PASSWORD_MAX_MEMORY,
  });
  return Boolean(validFormat && validLengths && timingSafeEqual(Buffer.from(actual), expected));
}

export function createCustomerSession(db, { userId, tenantId, now = Date.now() }) {
  const token = randomBytes(32).toString('base64url');
  const createdAt = new Date(now).toISOString();
  const expiresAtMs = now + SESSION_TTL_MS;
  db.prepare('DELETE FROM customer_sessions WHERE expires_at_ms <= ? OR revoked_at IS NOT NULL').run(now);
  db.prepare([
    'INSERT INTO customer_sessions',
    '(token_hash, user_id, tenant_id, created_at, expires_at_ms, last_seen_at)',
    'VALUES (?, ?, ?, ?, ?, ?)',
  ].join(' ')).run(hashSessionToken(token), userId, tenantId, createdAt, expiresAtMs, createdAt);
  return { token, expiresAt: new Date(expiresAtMs).toISOString() };
}

export function hashSessionToken(token) {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function readSessionCookie(header) {
  if (typeof header !== 'string') return null;
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0 || item.slice(0, separator).trim() !== SESSION_COOKIE_NAME) continue;
    const value = item.slice(separator + 1).trim();
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
  }
  return null;
}

export function findCustomerSession(db, token, now = Date.now()) {
  if (typeof token !== 'string') return null;
  const tokenHash = hashSessionToken(token);
  const session = db.prepare([
    'SELECT s.token_hash, s.user_id, s.tenant_id, s.expires_at_ms,',
    'u.email, u.role, u.disabled_at, t.name AS tenant_name',
    'FROM customer_sessions s',
    'JOIN customer_users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id',
    'JOIN customer_tenants t ON t.id = s.tenant_id',
    'WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at_ms > ?',
  ].join(' ')).get(tokenHash, now);
  if (!session || session.disabled_at) return null;
  db.prepare('UPDATE customer_sessions SET last_seen_at = ? WHERE token_hash = ?')
    .run(new Date(now).toISOString(), tokenHash);
  return {
    user: { id: session.user_id, email: session.email, role: session.role },
    tenant: { id: session.tenant_id, name: session.tenant_name },
    expiresAt: new Date(session.expires_at_ms).toISOString(),
    tokenHash,
  };
}

export function revokeCustomerSession(db, token, now = Date.now()) {
  if (typeof token !== 'string') return;
  db.prepare('UPDATE customer_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .run(new Date(now).toISOString(), hashSessionToken(token));
}

export function customerSessionCookie(token) {
  return SESSION_COOKIE_NAME + '=' + token + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + SESSION_TTL_SECONDS;
}

export function clearCustomerSessionCookie() {
  return SESSION_COOKIE_NAME + '=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';
}

export function dummyPasswordHash() {
  return DUMMY_PASSWORD_HASH;
}
