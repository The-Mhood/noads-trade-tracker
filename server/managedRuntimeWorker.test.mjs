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
  const methods = ['provision','findProvisionedResource','start','stop','restart','health','installAgent',
    'injectSecret','collectDiagnostics','destroy'];
  return Object.fromEntries(methods.map(method => [
    method,
    overrides[method] ?? (method === 'provision'
      ? (async () => ({ provider: 'synthetic', providerInstanceId: 'default-instance', region: 'test-region' }))
      : method === 'findProvisionedResource'
        ? (async () => null)
        : (async () => ({ accepted: true }))),
  ]));
}

test('worker provisions through provider and injects credential only in the vault callback', async () => {
  const { db, runtime } = fixture();
  let received;
  const fake = provider({
    provision: async ({ runtime: supplied, operation, assertActive }) => {
      assert.equal(supplied.id, runtime.id);
      assert.equal(operation.idempotencyKey, `noads:${runtime.id}:${db.prepare('SELECT id FROM managed_runtime_tasks').get().id}`);
      assert.equal(operation.resourceTags.runtimeId, runtime.id);
      assert.equal(typeof assertActive, 'function');
      return { provider: 'synthetic', providerInstanceId: 'synthetic-instance', region: 'test-region' };
    },
    injectSecret: async ({ runtime: supplied, provisioned, credential, assertActive }) => {
      assert.equal(supplied.id, runtime.id);
      assert.equal(supplied.providerInstanceId, 'synthetic-instance');
      assert.equal(provisioned.providerInstanceId, 'synthetic-instance');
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
    provision: async ({ operation }) => {
      assert.equal(operation.action, 'provision');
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
  assert.equal(result.status, 'fenced');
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


test('provider lifecycle operations receive safe runtime context and an active fence', async () => {
  const { db, runtime } = fixture();
  db.prepare("UPDATE managed_runtime_tasks SET status='cancelled' WHERE runtime_id=? AND action='provision'").run(runtime.id);
  db.prepare(`UPDATE managed_runtimes SET state='online', provider='synthetic',
    provider_instance_id='contract-instance', updated_at=? WHERE id=?`)
    .run(new Date(NOW).toISOString(), runtime.id);
  const calls = [];
  const fake = provider(Object.fromEntries([
    ['start', async ({ runtime: supplied, operation, assertActive }) => {
      assert.equal(supplied.id, runtime.id); assert.equal('password' in supplied, false);
      assert.equal(Object.isFrozen(supplied), true);
      assert.throws(() => { supplied.state = 'destroyed'; }, TypeError);
      assert.equal(supplied.state, 'online');
      assert.equal(Object.isFrozen(operation), true);
      assert.equal(Object.isFrozen(operation.resourceTags), true);
      assert.throws(() => { operation.resourceTags.runtimeId = 'other-runtime'; }, TypeError);
      assert.equal(operation.resourceTags.runtimeId, runtime.id);
      assertActive(); calls.push('start');
    }],
    ['restart', async ({ assertActive }) => { assertActive(); calls.push('restart'); }],
    ['health', async ({ runtime: supplied, assertActive }) => {
      assertActive(); calls.push('health');
      assert.equal(supplied.providerInstanceId, 'contract-instance');
      const observedAt = new Date(NOW + 102).toISOString();
      return {
        terminalReachable: true,
        brokerLogin: '12345678',
        brokerServer: 'Broker-Demo',
        brokerConnected: true,
        lastHeartbeatAt: observedAt,
        lastSnapshotAt: observedAt,
        terminalBuild: 'synthetic-terminal',
        eaVersion: 'synthetic-ea',
      };
    }],
    ['installAgent', async ({ assertActive }) => { assertActive(); calls.push('installAgent'); }],
    ['collectDiagnostics', async ({ assertActive }) => { assertActive(); calls.push('collectDiagnostics'); }],
  ]));
  const actions = ['start', 'restart', 'health', 'install_agent', 'collect_diagnostics'];
  for (let i = 0; i < actions.length; i += 1) {
    db.prepare(`INSERT INTO managed_runtime_tasks
      (id,runtime_id,action,dedupe_key,status,max_attempts,available_at,created_at,updated_at)
      VALUES (?,?,?,?,'queued',3,?,?,?)`).run(
        'task_' + i, runtime.id, actions[i], 'dedupe_' + i,
        new Date(NOW + i).toISOString(), new Date(NOW + i).toISOString(), new Date(NOW + i).toISOString());
    const result = await runNextManagedRuntimeTask({
      db, provider: fake, workerId: 'contract-worker', credentialKey: KEY,
      now: () => NOW + 100 + i,
    });
    assert.equal(result.status, 'succeeded', actions[i]);
  }
  assert.deepEqual(calls, ['start', 'restart', 'health', 'installAgent', 'collectDiagnostics']);
  db.close();
});

function prepareHealthTask(db, runtimeId, {
  state = 'online',
  providerInstanceId = 'health-instance',
  taskId = 'health-task',
} = {}) {
  db.prepare("UPDATE managed_runtime_tasks SET status='cancelled' WHERE runtime_id=? AND action='provision'")
    .run(runtimeId);
  db.prepare(`UPDATE managed_runtimes SET state=?, provider='synthetic',
    provider_instance_id=?, updated_at=? WHERE id=?`)
    .run(state, providerInstanceId, new Date(NOW).toISOString(), runtimeId);
  db.prepare(`INSERT INTO managed_runtime_tasks
    (id,runtime_id,action,dedupe_key,status,max_attempts,available_at,created_at,updated_at)
    VALUES (?,?, 'health', ?, 'queued', 3, ?, ?, ?)`)
    .run(taskId, runtimeId, 'health-dedupe-' + taskId, new Date(NOW).toISOString(),
      new Date(NOW).toISOString(), new Date(NOW).toISOString());
  return taskId;
}

function healthyReport(overrides = {}) {
  const observedAt = new Date(NOW + 100).toISOString();
  return {
    terminalReachable: true,
    brokerLogin: '12345678',
    brokerServer: 'Broker-Demo',
    brokerConnected: true,
    lastHeartbeatAt: observedAt,
    lastSnapshotAt: observedAt,
    terminalBuild: 'synthetic-terminal',
    eaVersion: 'synthetic-ea',
    ...overrides,
  };
}

test('health task persists a sanitized matching report and refreshes online state under its lease', async () => {
  const { db, runtime } = fixture();
  const taskId = prepareHealthTask(db, runtime.id);
  const fake = provider({
    health: async ({ assertActive }) => {
      assertActive();
      return healthyReport();
    },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(result.action, 'health');
  const row = db.prepare(`SELECT state, broker_login, broker_server, broker_connected,
    last_heartbeat_at, last_snapshot_at, terminal_build, ea_version, failure_code
    FROM managed_runtimes WHERE id=?`).get(runtime.id);
  assert.equal(row.state, 'online');
  assert.equal(row.broker_login, '12345678');
  assert.equal(row.broker_server, 'Broker-Demo');
  assert.equal(row.broker_connected, 1);
  assert.equal(row.last_heartbeat_at, new Date(NOW + 100).toISOString());
  assert.equal(row.last_snapshot_at, new Date(NOW + 100).toISOString());
  assert.equal(row.terminal_build, 'synthetic-terminal');
  assert.equal(row.ea_version, 'synthetic-ea');
  assert.equal(row.failure_code, null);
  assert.equal(db.prepare('SELECT status FROM managed_runtime_tasks WHERE id=?').get(taskId).status, 'succeeded');
  db.close();
});

test('health task with stale snapshots enters reconnecting instead of falsely marking online', async () => {
  const { db, runtime } = fixture();
  prepareHealthTask(db, runtime.id, { state: 'disconnected' });
  const stale = new Date(NOW - 300_000).toISOString();
  const fake = provider({
    health: async () => healthyReport({ lastHeartbeatAt: stale, lastSnapshotAt: stale }),
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  const row = db.prepare('SELECT state, failure_code FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.state, 'reconnecting');
  assert.equal(row.failure_code, 'runtime_health_stale');
  db.close();
});

test('health task with mismatched broker identity moves runtime to action_required', async () => {
  const { db, runtime } = fixture();
  prepareHealthTask(db, runtime.id);
  const fake = provider({
    health: async () => healthyReport({ brokerLogin: '99999999' }),
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  const row = db.prepare('SELECT state, failure_code, broker_login FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.state, 'action_required');
  assert.equal(row.failure_code, 'broker_identity_mismatch');
  assert.equal(row.broker_login, '99999999');
  db.close();
});

test('health task with unreachable terminal records disconnected state', async () => {
  const { db, runtime } = fixture();
  prepareHealthTask(db, runtime.id);
  const fake = provider({
    health: async () => healthyReport({
      terminalReachable: false, brokerConnected: false,
      lastHeartbeatAt: null, lastSnapshotAt: null,
    }),
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  const row = db.prepare('SELECT state, broker_connected, failure_code FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.state, 'disconnected');
  assert.equal(row.broker_connected, 0);
  assert.equal(row.failure_code, 'provider_reported_disconnected');
  db.close();
});

test('health observation cannot overwrite a newer runtime lifecycle update', async () => {
  const { db, runtime } = fixture();
  prepareHealthTask(db, runtime.id);
  const before = db.prepare('SELECT broker_login FROM managed_runtimes WHERE id=?').get(runtime.id);
  const fake = provider({
    health: async () => {
      db.prepare('UPDATE managed_runtimes SET state = ?, updated_at = ? WHERE id = ?')
        .run('disconnected', new Date(NOW + 50).toISOString(), runtime.id);
      return healthyReport({ brokerLogin: 'stale-report-login' });
    },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100, retryDelayMs: 1000,
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.errorCode, 'runtime_execution_fenced');
  const row = db.prepare('SELECT state, updated_at, broker_login FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.state, 'disconnected');
  assert.equal(row.updated_at, new Date(NOW + 50).toISOString());
  assert.equal(row.broker_login, before.broker_login);
  db.close();
});

test('health task rejects extra secret fields and leaves runtime health unchanged', async () => {
  const { db, runtime } = fixture();
  prepareHealthTask(db, runtime.id);
  const before = db.prepare('SELECT state, broker_login, last_heartbeat_at FROM managed_runtimes WHERE id=?').get(runtime.id);
  const fake = provider({
    health: async () => healthyReport({ password: 'must-not-be-stored' }),
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'health-worker', now: () => NOW + 100, retryDelayMs: 1000,
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.errorCode, 'invalid_runtime_health_report');
  const after = db.prepare('SELECT state, broker_login, last_heartbeat_at FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.deepEqual({ ...after }, { ...before });
  const task = db.prepare('SELECT last_error_code FROM managed_runtime_tasks WHERE id=?').get('health-task');
  assert.equal(task.last_error_code, 'invalid_runtime_health_report');
  db.close();
});

test('provider errors are reduced to safe retry codes without persisting messages', async () => {
  const { db, runtime } = fixture();
  const fake = provider({
    provision: async ({ operation }) => { assert.ok(operation.idempotencyKey); throw Object.assign(
      new Error('synthetic-demo-password must never be persisted'), { code: 'UNSAFE provider error' },
    ); },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'contract-worker', credentialKey: KEY,
    now: () => NOW + 100, retryDelayMs: 1000,
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.errorCode, 'provider_operation_failed');
  const task = db.prepare('SELECT last_error_code FROM managed_runtime_tasks WHERE runtime_id = ?').get(runtime.id);
  assert.equal(task.last_error_code, 'provider_operation_failed');
  assert.equal(JSON.stringify(task).includes('synthetic-demo-password'), false);
  db.close();
});

test('revoked or blocked runtimes permit only stop/destroy cleanup operations', async () => {
  const { db, runtime } = fixture();
  db.prepare(`UPDATE customer_broker_accounts SET revoked_at = ?,
    credential_nonce=NULL, credential_ciphertext=NULL, credential_tag=NULL WHERE id=?`)
    .run(new Date(NOW).toISOString(), 'account_a');
  db.prepare("UPDATE managed_runtimes SET state='blocked', broker_connected=0 WHERE id=?").run(runtime.id);
  db.prepare("UPDATE managed_runtime_tasks SET status='cancelled' WHERE runtime_id=? AND action='provision'").run(runtime.id);
  const calls = [];
  const fake = provider({
    stop: async ({ assertActive }) => { assertActive(); calls.push('stop'); },
    destroy: async ({ assertActive }) => { assertActive(); calls.push('destroy'); },
    health: async ({ assertActive }) => { assertActive(); calls.push('health'); },
  });
  for (const action of ['stop', 'destroy']) {
    const id = 'cleanup_' + action;
    db.prepare(`INSERT INTO managed_runtime_tasks
      (id,runtime_id,action,dedupe_key,status,max_attempts,available_at,created_at,updated_at)
      VALUES (?,?,?,?,'queued',3,?,?,?)`).run(
        id, runtime.id, action, id, new Date(NOW).toISOString(),
        new Date(NOW).toISOString(), new Date(NOW).toISOString());
    const result = await runNextManagedRuntimeTask({
      db, provider: fake, workerId: 'cleanup-worker', now: () => NOW + 100,
    });
    assert.equal(result.status, 'succeeded', action);
  }
  db.prepare(`INSERT INTO managed_runtime_tasks
    (id,runtime_id,action,dedupe_key,status,max_attempts,available_at,created_at,updated_at)
    VALUES ('blocked_health',?,'health','blocked_health','queued',3,?,?,?)`)
    .run(runtime.id, new Date(NOW).toISOString(), new Date(NOW).toISOString(), new Date(NOW).toISOString());
  const denied = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'cleanup-worker', now: () => NOW + 100,
  });
  assert.equal(denied.status, 'queued');
  assert.deepEqual(calls, ['stop', 'destroy']);
  db.close();
});


test('provision retries reuse the same provider idempotency key and persisted resource identity', async () => {
  const { db, runtime } = fixture();
  const keys = [];
  let injections = 0;
  const fake = provider({
    provision: async ({ operation }) => {
      keys.push(operation.idempotencyKey);
      return { provider: 'synthetic', providerInstanceId: 'stable-instance', region: 'test-region' };
    },
    injectSecret: async () => {
      injections += 1;
      if (injections === 1) throw Object.assign(new Error('temporary injection failure'), { code: 'temporary_injection_failure' });
      return { accepted: true };
    },
  });
  const first = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'retry-worker', credentialKey: KEY,
    now: () => NOW + 100, retryDelayMs: 1000,
  });
  assert.equal(first.status, 'queued');
  const persisted = db.prepare('SELECT provider, provider_instance_id, region FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.deepEqual({ ...persisted }, {
    provider: 'synthetic', provider_instance_id: 'stable-instance', region: 'test-region',
  });
  const second = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'retry-worker', credentialKey: KEY,
    now: () => NOW + 1200,
  });
  assert.equal(second.status, 'succeeded');
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(injections, 2);
  db.close();
});

test('provision result rejects unknown fields and never persists provider-supplied secret material', async () => {
  const { db, runtime } = fixture();
  const fake = provider({
    provision: async () => ({
      provider: 'synthetic', providerInstanceId: 'instance-safe',
      password: 'synthetic-demo-password',
    }),
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'strict-provider', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.errorCode, 'invalid_provider_provision_result');
  const row = db.prepare('SELECT provider, provider_instance_id FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.provider, null);
  assert.equal(row.provider_instance_id, null);
  db.close();
});


test('provision recovers an existing provider resource before attempting create', async () => {
  const { db, runtime } = fixture();
  let lookups = 0;
  let creates = 0;
  let injected = 0;
  const fake = provider({
    findProvisionedResource: async ({ operation, assertActive }) => {
      lookups += 1;
      assert.equal(operation.idempotencyKey, `noads:${runtime.id}:${db.prepare('SELECT id FROM managed_runtime_tasks').get().id}`);
      assert.equal(operation.resourceTags.managedBy, 'noads');
      assertActive();
      return { provider: 'synthetic', providerInstanceId: 'recovered-instance', region: 'test-region' };
    },
    provision: async () => { creates += 1; throw new Error('must not create duplicate'); },
    injectSecret: async ({ runtime: supplied, provisioned, assertActive }) => {
      injected += 1;
      assert.equal(supplied.providerInstanceId, 'recovered-instance');
      assert.equal(provisioned.providerInstanceId, 'recovered-instance');
      assertActive();
    },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'recovery-worker', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(result.status, 'succeeded');
  assert.equal(lookups, 1);
  assert.equal(creates, 0);
  assert.equal(injected, 1);
  const row = db.prepare('SELECT provider, provider_instance_id FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.provider, 'synthetic');
  assert.equal(row.provider_instance_id, 'recovered-instance');
  db.close();
});

test('provision fails closed when provider recovery returns an invalid resource identity', async () => {
  const { db, runtime } = fixture();
  let creates = 0;
  const fake = provider({
    findProvisionedResource: async () => ({
      provider: 'synthetic', providerInstanceId: 'someone-elses-instance',
      tenantId: 'tenant_b',
    }),
    provision: async () => { creates += 1; },
  });
  const result = await runNextManagedRuntimeTask({
    db, provider: fake, workerId: 'recovery-worker', credentialKey: KEY,
    now: () => NOW + 100,
  });
  assert.equal(result.status, 'queued');
  assert.equal(result.errorCode, 'invalid_provider_provision_result');
  assert.equal(creates, 0);
  const row = db.prepare('SELECT provider_instance_id FROM managed_runtimes WHERE id=?').get(runtime.id);
  assert.equal(row.provider_instance_id, null);
  db.close();
});
