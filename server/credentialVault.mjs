import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';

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
    CREATE TABLE IF NOT EXISTS runtime_credential_access_events (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      account_id TEXT NOT NULL,
      runtime_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS runtime_credential_access_events_runtime
      ON runtime_credential_access_events(tenant_id, runtime_id, occurred_at);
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

export function decryptCredentialBuffer(key, envelope, identity) {
  if (!envelope || envelope.version !== 1) throw new Error('unsupported_credential_version');
  const nonce = Buffer.from(envelope.nonce, 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  if (nonce.length !== NONCE_BYTES || tag.length !== TAG_BYTES) throw new Error('invalid_credential_envelope');
  const decipher = createDecipheriv('aes-256-gcm', keyBuffer(key), nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad(identity));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function decryptCredential(key, envelope, identity) {
  return decryptCredentialBuffer(key, envelope, identity).toString('utf8');
}

/**
 * Supplies a broker credential only inside a short-lived, authorized runtime callback.
 * The callback receives a Buffer that is zeroed when it settles. It must not retain,
 * log, serialize, or copy the secret. Access is audited without recording secret data.
 */
export async function withRuntimeBrokerCredential(db, {
  key, tenantId, runtimeId, taskId, leaseToken, workerId, now = Date.now(), useCredential,
}) {
  if (typeof useCredential !== 'function'
    || typeof tenantId !== 'string' || !tenantId
    || typeof runtimeId !== 'string' || !runtimeId
    || typeof taskId !== 'string' || !taskId
    || typeof leaseToken !== 'string' || !leaseToken
    || typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(workerId)) {
    throw new Error('runtime_credential_request_invalid');
  }

  const timestamp = new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  let secret;
  try {
    const row = db.prepare(`SELECT runtime.id AS runtime_id, runtime.state AS runtime_state,
        account.id AS account_id, account.tenant_id, account.credential_version,
        account.credential_nonce, account.credential_ciphertext, account.credential_tag,
        account.revoked_at, task.id AS task_id, task.action, task.status,
        task.lease_owner, task.lease_token, task.lease_expires_at
      FROM managed_runtimes runtime
      JOIN customer_broker_accounts account ON account.id = runtime.account_id
        AND account.tenant_id = runtime.tenant_id
      JOIN managed_runtime_tasks task ON task.runtime_id = runtime.id
      WHERE runtime.id = ? AND runtime.tenant_id = ? AND task.id = ?`)
      .get(runtimeId, tenantId, taskId);

    if (!row || row.revoked_at || !row.credential_nonce || !row.credential_ciphertext || !row.credential_tag) {
      throw new Error('runtime_credential_not_available');
    }
    if (!['provision', 'inject_secret'].includes(row.action)
      || row.status !== 'leased' || row.lease_owner !== workerId
      || row.lease_token !== leaseToken || !row.lease_expires_at
      || Date.parse(row.lease_expires_at) <= now) {
      throw new Error('runtime_credential_lease_invalid');
    }
    if (['blocked', 'stopping', 'stopped', 'destroyed'].includes(row.runtime_state)) {
      throw new Error('runtime_credential_runtime_blocked');
    }

    secret = decryptCredentialBuffer(key, {
      version: row.credential_version,
      nonce: row.credential_nonce,
      ciphertext: row.credential_ciphertext,
      tag: row.credential_tag,
    }, { tenantId, accountId: row.account_id });

    db.prepare(`INSERT INTO runtime_credential_access_events
      (id, tenant_id, account_id, runtime_id, task_id, worker_id, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), tenantId, row.account_id, runtimeId, taskId, workerId, timestamp);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    if (secret) secret.fill(0);
    throw error;
  }

  try {
    return await useCredential(secret);
  } finally {
    secret.fill(0);
  }
}
