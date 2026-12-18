import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { encryptCredential, initializeCredentialVault } from './credentialVault.mjs';
import { initializeManagedRuntimeRegistry, requestManagedRuntime, claimManagedRuntimeTask } from './managedRuntime.mjs';
import { runNextManagedRuntimeTask } from './managedRuntimeWorker.mjs';

const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const KEY = 'c'.repeat(64);

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(`CREATE TABLE customer_tenants (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL
  );`);
  db.exec(`INSERT INTO customer_tenants VALUES ('tenant_a','Tenant A','2026-12-18T00:00:00.000Z');`);
  initializeCredentialVault(db);
  initializeManagedRuntimeRegistry(db);
  const envelope = encryptCredential(KEY, 'synthetic-demo-password', {
    tenantId: 'tenant_a', accountId: 'account_a',
  });
  db.prepare(`INSERT INTO customer_broker_accounts
    (id,tenant_id,label,account_kind,broker_server,login,platform,credential_version,
     credential_nonce,credential_ciphertext,credential_tag,created_at,revoked_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(
      'account_a','tenant_a','Demo','demo','Broker-Demo','12345678','mt5',
      envelope.version,envelope.nonce,envelope.ciphertext,envelope.tag,
      '2026-12-18T00:00:00.000Z');
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  return { db, runtime };
}

function provider(overrides = {}) {
  const methods = ['provision','start','stop','restart','health','installAgent',
    'injectSecret','collectDiagnostics','destroy'];
  return Object.fromEntries(methods.map(method => [method, async () => ({ accepted: true })]
    .map(([name, fn]) => [name, overrides[name] ?? fn])));
}

test('worker provisions through provider and injects credential only in the vault callback', async () => {
  const { db, runtime } = fixture();
  let received;
  const fake = provider({
    provision: async ({ runtime: supplied }) => {
      assert.equal(supplied.id, runtime.id);
      return { instance: 'synthetic-instance' };
    },
    injectSecret: async ({ runtime: supplied, provisioned, credential, assertActive }) => {
      assert.equal(supplied.id, runtime.id);
      assert.equal(provisioned.instance, 'synthetic-instance');
      assert.equal(credential.toString('utf8'), 'synthetic-demo-password');
      received = credential;
      assertActive();
      return { accepted: true };
    },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'worker-test', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.action, 'provision');
  assert.ok(received);
  assert.deepEqual([...received], Array(received.length).fill(0));
  const audit = db.prepare('SELECT worker_id FROM runtime_credential_access_events').get();
  assert.equal(audit.worker_id, 'worker-test');
  const task = db.prepare('SELECT status FROM managed_runtime_tasks').get();
  assert.equal(task.status, 'succeeded');
  db.close();
});

test('worker rechecks revocation fence after provisioning and never injects secret', async () => {
  const { db } = fixture();
  let injected = false;
  const fake = provider({
    provision: async () => {
      db.exec(`UPDATE customer_broker_accounts SET revoked_at='2026-12-18T10:00:00.050Z',
        credential_nonce=NULL, credential_ciphertext=NULL, credential_tag=NULL WHERE id='account_a'`);
      db.exec(`UPDATE managed_runtime_tasks SET status='cancelled', lease_owner=NULL,
        lease_token=NULL, lease_expires_at=NULL WHERE status='leased'`);
      db.exec(`UPDATE managed_runtimes SET state='blocked', broker_connected=0 WHERE account_id='account_a'`);
      return { instance: 'synthetic-instance' };
    },
    injectSecret: async () => { injected = true; },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'worker-test', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(injected, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.errorCode, 'runtime_execution_fenced');
  assert.equal(db.prepare('SELECT status FROM managed_runtime_tasks').get().status, 'cancelled');
  db.close();
});

test('worker returns idle without claiming work and requires a complete provider contract', async () => {
  const { db } = fixture();
  const fake = provider();
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'worker-test', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  const idle = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'worker-test', credentialKey: KEY,
    now: () => NOW + 200,
  });
  assert.equal(idle.status, 'idle');
  await assert.rejects(() => runNextManagedRuntimeTask({
    db, provider: { provision() {} }, workerId: 'worker-test', now: () => NOW + 300,
  }), /missing methods/);
  db.close();
});
