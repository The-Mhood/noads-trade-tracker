import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function keyBuffer(key) {
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new Error('BROKER_CREDENTIALS_KEY must be 64 hexadecimal characters (32 bytes)');
  }
  return Buffer.from(key, 'hex');
}
function aad({ tenantId, accountId }) {
  if (typeof tenantId !== 'string' || !tenantId || typeof accountId !== 'string' || !accountId) {
    throw new TypeError('tenantId and accountId are required for credential encryption');
  }
  return Buffer.from('noads:broker-credential:v1:' + tenantId + ':' + accountId, 'utf8');
}

export function initializeCredentialVault(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_broker_accounts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES customer_tenants(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      account_kind TEXT NOT NULL CHECK(account_kind IN ('demo','propfirm','live')),
      broker_server TEXT NOT NULL,
      login TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform = 'mt5'),
      credential_version INTEGER NOT NULL CHECK(credential_version = 1),
      credential_nonce TEXT,
      credential_ciphertext TEXT,
      credential_tag TEXT,
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      CHECK((revoked_at IS NULL AND credential_nonce IS NOT NULL AND credential_ciphertext IS NOT NULL AND credential_tag IS NOT NULL)
        OR (revoked_at IS NOT NULL AND credential_nonce IS NULL AND credential_ciphertext IS NULL AND credential_tag IS NULL))
    );
    CREATE INDEX IF NOT EXISTS customer_broker_accounts_tenant
      ON customer_broker_accounts(tenant_id, created_at);
  `);
}

export function encryptCredential(key, plaintext, identity) {
  if (typeof plaintext !== 'string' || !plaintext || Buffer.byteLength(plaintext, 'utf8') > 1024) {
    throw new TypeError('credential must be a non-empty string no larger than 1024 bytes');
  }
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBuffer(key), nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(identity));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return { version: 1, nonce: nonce.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
}

export function decryptCredential(key, envelope, identity) {
  if (!envelope || envelope.version !== 1) throw new Error('unsupported_credential_version');
  const nonce = Buffer.from(envelope.nonce, 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error('invalid_credential_envelope');
  const decipher = createDecipheriv('aes-256-gcm', keyBuffer(key), nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(identity));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}
