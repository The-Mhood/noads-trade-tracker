import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  decryptCredential, encryptCredential, initializeCredentialVault,
  withRuntimeBrokerCredential,
} from './credentialVault.mjs';
import { claimManagedRuntimeTask, initializeManagedRuntimeRegistry, requestManagedRuntime } from './managedRuntime.mjs';

const KEY = 'c'.repeat(64);
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customer_tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO customer_tenants VALUES ('tenant_a', 'Tenant A', '2026-12-18T00:00:00.000Z');
  `);
  initializeCredentialVault(db);
  initializeManagedRuntimeRegistry(db);
  const encrypted = encryptCredential(KEY, 'synthetic-broker-password', { tenantId: 'tenant_a', accountId: 'account_a' });
  db.prepare(`INSERT INTO customer_broker_accounts
    (id, tenant_id, label, account_kind, broker_server, login, platform, credential_version,
     credential_nonce, credential_ciphertext, credential_tag, created_at)
    VALUES ('account_a', 'tenant_a', 'Demo', 'demo', 'Broker-Demo', '12345678', 'mt5', 1, ?, ?, ?, ?)`)
    .run(encrypted.nonce, encrypted.ciphertext, encrypted.tag, new Date(NOW).toISOString());
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  const lease = claimManagedRuntimeTask(db, { workerId: 'runtime-worker-1', now: NOW, leaseMs: 30_000 });
  return { db, runtime, lease };
}

test('runtime credential is available only inside an authorized callback and buffer is zeroed', async () => {
  const { db, runtime, lease } = fixture();
  let received;
  const result = await withRuntimeBrokerCredential(db, {
    key: KEY, tenantId: 'tenant_a', runtimeId: runtime.id, taskId: lease.id,
    leaseToken: lease.leaseToken, workerId: 'runtime-worker-1', now: NOW,
    useCredential: async secret => {
      received = secret;
      assert.equal(secret.toString('utf8'), 'synthetic-broker-password');
      return { injected: true };
    },
  });
  assert.deepEqual(result, { injected: true });
  assert.ok(received.every(byte => byte === 0));
  const audit = db.prepare('SELECT tenant_id, account_id, runtime_id, task_id, worker_id FROM runtime_credential_access_events').get();
  assert.equal(audit.tenant_id, 'tenant_a');
  assert.equal(audit.account_id, 'account_a');
  assert.equal(audit.runtime_id, runtime.id);
  assert.equal(audit.task_id, lease.id);
  assert.equal(audit.worker_id, 'runtime-worker-1');
  assert.equal(JSON.stringify(audit).includes('synthetic-broker-password'), false);
  db.close();
});

test('runtime credential buffer is zeroed when provider callback fails', async () => {
  const { db, runtime, lease } = fixture();
  let received;
  await assert.rejects(withRuntimeBrokerCredential(db, {
    key: KEY, tenantId: 'tenant_a', runtimeId: runtime.id, taskId: lease.id,
    leaseToken: lease.leaseToken, workerId: 'runtime-worker-1', now: NOW,
    useCredential: secret => { received = secret; throw new Error('provider_failed'); },
  }), /provider_failed/);
  assert.ok(received.every(byte => byte === 0));
  db.close();
});

test('runtime credential rejects wrong tenant, worker, lease token and expired lease', async () => {
  const { db, runtime, lease } = fixture();
  const base = {
    key: KEY, runtimeId: runtime.id, taskId: lease.id, leaseToken: lease.leaseToken,
    workerId: 'runtime-worker-1', now: NOW, useCredential: () => assert.fail('secret must not be delivered'),
  };
  await assert.rejects(withRuntimeBrokerCredential(db, { ...base, tenantId: 'tenant_other' }), /runtime_credential_not_available/);
  await assert.rejects(withRuntimeBrokerCredential(db, { ...base, tenantId: 'tenant_a', workerId: 'other-worker' }), /runtime_credential_lease_invalid/);
  await assert.rejects(withRuntimeBrokerCredential(db, { ...base, tenantId: 'tenant_a', leaseToken: 'wrong-token' }), /runtime_credential_lease_invalid/);
  await assert.rejects(withRuntimeBrokerCredential(db, { ...base, tenantId: 'tenant_a', now: NOW + 30_000 }), /runtime_credential_lease_invalid/);
  assert.equal(db.prepare('SELECT count(*) AS count FROM runtime_credential_access_events').get().count, 0);
  db.close();
});

test('runtime credential rejects revoked accounts and fenced runtimes', async () => {
  const revoked = fixture();
  const revokedArgs = {
    key: KEY, tenantId: 'tenant_a', runtimeId: revoked.runtime.id, taskId: revoked.lease.id,
    leaseToken: revoked.lease.leaseToken, workerId: 'runtime-worker-1', now: NOW,
    useCredential: () => assert.fail('secret must not be delivered'),
  };
  dbRevoke(revoked.db);
  await assert.rejects(withRuntimeBrokerCredential(revoked.db, revokedArgs), /runtime_credential_not_available/);
  assert.equal(revoked.db.prepare('SELECT count(*) AS count FROM runtime_credential_access_events').get().count, 0);
  revoked.db.close();

  const blocked = fixture();
  const blockedArgs = {
    key: KEY, tenantId: 'tenant_a', runtimeId: blocked.runtime.id, taskId: blocked.lease.id,
    leaseToken: blocked.lease.leaseToken, workerId: 'runtime-worker-1', now: NOW,
    useCredential: () => assert.fail('secret must not be delivered'),
  };
  blocked.db.prepare("UPDATE managed_runtimes SET state = 'blocked' WHERE id = ?").run(blocked.runtime.id);
  await assert.rejects(withRuntimeBrokerCredential(blocked.db, blockedArgs), /runtime_credential_runtime_blocked/);
  assert.equal(blocked.db.prepare('SELECT count(*) AS count FROM runtime_credential_access_events').get().count, 0);
  blocked.db.close();
});

function dbRevoke(db) {
  db.prepare(`UPDATE customer_broker_accounts SET revoked_at = ?,
    credential_nonce = NULL, credential_ciphertext = NULL, credential_tag = NULL
    WHERE id = 'account_a'`).run(new Date(NOW).toISOString());
}

test('credential envelope still authenticates tenant and account identity', () => {
  const encrypted = encryptCredential(KEY, 'credential', { tenantId: 'tenant_a', accountId: 'account_a' });
  assert.equal(decryptCredential(KEY, encrypted, { tenantId: 'tenant_a', accountId: 'account_a' }), 'credential');
  assert.throws(() => decryptCredential(KEY, encrypted, { tenantId: 'tenant_b', accountId: 'account_a' }));
});
