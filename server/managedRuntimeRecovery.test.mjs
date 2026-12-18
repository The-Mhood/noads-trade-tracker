import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  initializeManagedRuntimeRegistry,
  requestManagedRuntime,
  transitionManagedRuntime,
  blockManagedRuntimeForAccount,
} from './managedRuntime.mjs';
import { planManagedRuntimeRecovery, queueManagedRuntimeHealthCheck } from './managedRuntimeRecovery.mjs';

const NOW = Date.parse('2026-12-18T10:00:00.000Z');

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE customer_tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE customer_broker_accounts (
      id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL REFERENCES customer_tenants(id),
      login TEXT NOT NULL, broker_server TEXT NOT NULL, revoked_at TEXT
    );
    INSERT INTO customer_tenants VALUES ('tenant_a', 'Tenant A', '2026-12-18T00:00:00.000Z');
    INSERT INTO customer_broker_accounts VALUES ('account_a', 'tenant_a', '12345678', 'Broker-Demo', NULL);
  `);
  initializeManagedRuntimeRegistry(db);
  const runtime = requestManagedRuntime(db, {
    tenantId: 'tenant_a', accountId: 'account_a', now: NOW,
  });
  const task = db.prepare('SELECT id FROM managed_runtime_tasks WHERE runtime_id = ?')
    .get(runtime.id);
  return { db, runtime, task };
}

function storeProviderIdentity(db, runtimeId) {
  db.prepare(`UPDATE managed_runtimes
    SET provider = 'synthetic', provider_instance_id = 'vm-123', region = 'test-region'
    WHERE id = ?`).run(runtimeId);
}

function completeProvisionTask(db, taskId) {
  db.prepare(`UPDATE managed_runtime_tasks SET status = 'succeeded',
    completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(new Date(NOW + 1).toISOString(), new Date(NOW + 1).toISOString(), taskId);
}

function makeOnline(db, runtimeId) {
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId, toState: 'provisioning', now: NOW + 1,
  });
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId, toState: 'logging_in', now: NOW + 2,
  });
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId, toState: 'synchronizing', now: NOW + 3,
  });
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a',
    runtimeId,
    toState: 'online',
    now: NOW + 4,
    metadata: {
      brokerLogin: '12345678',
      brokerServer: 'Broker-Demo',
      brokerConnected: true,
      lastHeartbeatAt: new Date(NOW + 4).toISOString(),
      lastSnapshotAt: new Date(NOW + 4).toISOString(),
    },
  });
}

test('healthy online runtimes need no recovery action', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  const beforeTasks = db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count;
  const report = planManagedRuntimeRecovery({ db, now: NOW + 10 });
  assert.equal(report.readOnly, true);
  assert.equal(report.inspected, 1);
  assert.equal(report.plans[0].recommendation, 'none');
  assert.equal(report.plans[0].reasonCode, 'runtime_heartbeat_and_snapshot_fresh');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count, beforeTasks);
  db.close();
});

test('online runtime with stale heartbeat or snapshot recommends a provider health check', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  db.prepare('UPDATE managed_runtimes SET last_heartbeat_at = ? WHERE id = ?')
    .run(new Date(NOW - 300_000).toISOString(), runtime.id);
  const report = planManagedRuntimeRecovery({ db, now: NOW });
  assert.equal(report.plans[0].recommendation, 'health_check');
  assert.equal(report.plans[0].taskAction, 'health');
  assert.equal(report.plans[0].reasonCode, 'online_runtime_health_is_stale_or_disconnected');
  db.close();
});

test('disconnected runtime with a known provider identity recommends health inspection without queuing work', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'disconnected', now: NOW + 5,
  });
  const beforeTasks = db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count;
  const report = planManagedRuntimeRecovery({ db, now: NOW + 10 });
  assert.equal(report.plans[0].recommendation, 'health_check');
  assert.equal(report.plans[0].taskAction, 'health');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count, beforeTasks);
  db.close();
});

test('an existing queued or leased task suppresses a duplicate recovery recommendation', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  db.prepare(`UPDATE managed_runtimes SET last_snapshot_at = ? WHERE id = ?`)
    .run(new Date(NOW - 300_000).toISOString(), runtime.id);
  const id = randomUUID();
  const timestamp = new Date(NOW).toISOString();
  db.prepare(`INSERT INTO managed_runtime_tasks
    (id, runtime_id, action, dedupe_key, status, available_at, created_at, updated_at)
    VALUES (?, ?, 'health', ?, 'queued', ?, ?, ?)`)
    .run(id, runtime.id, 'health:' + runtime.id, timestamp, timestamp, timestamp);
  const report = planManagedRuntimeRecovery({ db, now: NOW });
  assert.equal(report.plans[0].recommendation, 'wait');
  assert.equal(report.plans[0].reasonCode, 'runtime_task_already_active');
  assert.equal(report.plans[0].taskAction, 'health');
  db.close();
});

test('stale provisioning without a provider identity is routed to operator review', () => {
  const { db, runtime, task } = fixture();
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'provisioning', now: NOW + 1,
  });
  db.prepare(`UPDATE managed_runtime_tasks SET status = 'failed',
    completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(new Date(NOW + 1).toISOString(), new Date(NOW + 1).toISOString(), task.id);
  const report = planManagedRuntimeRecovery({ db, now: NOW + 600_000 });
  assert.equal(report.plans[0].recommendation, 'manual_review');
  assert.equal(report.plans[0].reasonCode, 'provision_attempts_exhausted');
  assert.equal(report.plans[0].requiresOperator, true);
  db.close();
});

test('revoked and blocked runtimes remain visible for provider cleanup review', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  db.prepare('UPDATE customer_broker_accounts SET revoked_at = ? WHERE id = ?')
    .run(new Date(NOW + 1).toISOString(), 'account_a');
  blockManagedRuntimeForAccount(db, {
    tenantId: 'tenant_a', accountId: 'account_a', reason: 'account_revoked', now: NOW + 2,
  });
  const report = planManagedRuntimeRecovery({ db, now: NOW + 10 });
  assert.equal(report.plans[0].state, 'blocked');
  assert.equal(report.plans[0].recommendation, 'manual_review');
  assert.equal(report.plans[0].reasonCode, 'account_revoked_requires_provider_cleanup');
  assert.equal(report.plans[0].requiresOperator, true);
  db.close();
});

test('stale online runtime queues one durable health task and reuses it for the same snapshot', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  db.prepare('UPDATE managed_runtimes SET last_heartbeat_at = ? WHERE id = ?')
    .run(new Date(NOW - 300_000).toISOString(), runtime.id);

  const first = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 10,
  });
  assert.equal(first.status, 'queued');
  assert.equal(first.taskAction, 'health');
  assert.equal(first.taskStatus, 'queued');
  assert.equal(first.attemptCount, 0);

  db.prepare(`UPDATE managed_runtime_tasks SET status = 'succeeded',
    completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(new Date(NOW + 11).toISOString(), new Date(NOW + 11).toISOString(), first.taskId);

  const second = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 12,
  });
  assert.equal(second.status, 'existing_snapshot_task');
  assert.equal(second.taskId, first.taskId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count, 2);
  db.close();
});

test('a changed connection field produces a distinct health task fingerprint', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  db.prepare('UPDATE managed_runtimes SET last_heartbeat_at = ? WHERE id = ?')
    .run(new Date(NOW - 300_000).toISOString(), runtime.id);

  const first = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 10,
  });
  assert.equal(first.status, 'queued');
  db.prepare(`UPDATE managed_runtime_tasks SET status = 'succeeded',
    completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(new Date(NOW + 11).toISOString(), new Date(NOW + 11).toISOString(), first.taskId);

  // Simulate a new broker-connected observation with unchanged terminal timestamps.
  db.prepare('UPDATE managed_runtimes SET broker_connected = 0 WHERE id = ?').run(runtime.id);
  const second = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 12,
  });
  assert.equal(second.status, 'queued');
  assert.notEqual(second.taskId, first.taskId);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count, 3);
  db.close();
});

test('exhausted health checks require operator review until the runtime snapshot changes', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  db.prepare('UPDATE managed_runtimes SET last_heartbeat_at = ? WHERE id = ?')
    .run(new Date(NOW - 300_000).toISOString(), runtime.id);
  const row = db.prepare(`SELECT state, provider, provider_instance_id, updated_at,
    last_heartbeat_at, last_snapshot_at, broker_connected, revoked_at
    FROM managed_runtimes WHERE id=?`).get(runtime.id);
  const fingerprint = JSON.stringify([
    row.state, row.provider, row.provider_instance_id, row.updated_at,
    row.last_heartbeat_at, row.last_snapshot_at, row.broker_connected, row.revoked_at,
  ]);
  const dedupeKey = 'health:' + runtime.id + ':'
    + createHash('sha256').update(fingerprint).digest('hex');
  const failedTaskId = randomUUID();
  const timestamp = new Date(NOW + 5).toISOString();
  db.prepare(`INSERT INTO managed_runtime_tasks
    (id, runtime_id, action, dedupe_key, status, attempt_count, max_attempts,
      available_at, created_at, updated_at, completed_at, last_error_code)
    VALUES (?, ?, 'health', ?, 'failed', 3, 3, ?, ?, ?, ?, 'provider_operation_failed')`)
    .run(failedTaskId, runtime.id, dedupeKey, timestamp, timestamp, timestamp, timestamp);

  const report = planManagedRuntimeRecovery({ db, now: NOW + 10 });
  assert.equal(report.plans[0].recommendation, 'manual_review');
  assert.equal(report.plans[0].reasonCode, 'health_check_attempts_exhausted');
  assert.equal(report.plans[0].requiresOperator, true);

  const noRepeat = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 10,
  });
  assert.equal(noRepeat.status, 'not_queued');
  assert.equal(noRepeat.reasonCode, 'health_check_attempts_exhausted');
  assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM managed_runtime_tasks
    WHERE runtime_id=? AND action='health'`).get(runtime.id).count, 1);

  db.prepare('UPDATE managed_runtimes SET broker_connected=0, updated_at=? WHERE id=?')
    .run(new Date(NOW + 20).toISOString(), runtime.id);
  const refreshedPlan = planManagedRuntimeRecovery({ db, now: NOW + 30 });
  assert.equal(refreshedPlan.plans[0].recommendation, 'health_check');
  const retry = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 30,
  });
  assert.equal(retry.status, 'queued');
  assert.notEqual(retry.taskId, failedTaskId);
  db.close();
});

test('healthy online runtime does not enqueue a health task', () => {
  const { db, runtime, task } = fixture();
  storeProviderIdentity(db, runtime.id);
  completeProvisionTask(db, task.id);
  makeOnline(db, runtime.id);
  const result = queueManagedRuntimeHealthCheck({
    db, tenantId: 'tenant_a', runtimeId: runtime.id, now: NOW + 10,
  });
  assert.equal(result.status, 'not_queued');
  assert.equal(result.reasonCode, 'runtime_heartbeat_and_snapshot_fresh');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM managed_runtime_tasks').get().count, 1);
  db.close();
});

test('runtime with an existing task, missing provider identity or revoked account is never given a health task', () => {
  const activeFixture = fixture();
  const activeResult = queueManagedRuntimeHealthCheck({
    db: activeFixture.db, tenantId: 'tenant_a', runtimeId: activeFixture.runtime.id, now: NOW + 10,
  });
  assert.equal(activeResult.status, 'not_queued');
  assert.equal(activeResult.reasonCode, 'runtime_task_already_active');
  activeFixture.db.close();

  const missingIdentity = fixture();
  transitionManagedRuntime(missingIdentity.db, {
    tenantId: 'tenant_a', runtimeId: missingIdentity.runtime.id,
    toState: 'provisioning', now: NOW + 1,
  });
  missingIdentity.db.prepare(`UPDATE managed_runtime_tasks SET status = 'failed',
    completed_at = ?, updated_at = ? WHERE id = ?`)
    .run(new Date(NOW + 1).toISOString(), new Date(NOW + 1).toISOString(), missingIdentity.task.id);
  const missing = queueManagedRuntimeHealthCheck({
    db: missingIdentity.db, tenantId: 'tenant_a', runtimeId: missingIdentity.runtime.id,
    now: NOW + 600_000,
  });
  assert.equal(missing.status, 'not_queued');
  assert.equal(missing.reasonCode, 'provision_attempts_exhausted');
  missingIdentity.db.close();

  const revoked = fixture();
  storeProviderIdentity(revoked.db, revoked.runtime.id);
  revoked.db.prepare('UPDATE customer_broker_accounts SET revoked_at = ? WHERE id = ?')
    .run(new Date(NOW + 1).toISOString(), 'account_a');
  blockManagedRuntimeForAccount(revoked.db, {
    tenantId: 'tenant_a', accountId: 'account_a', reason: 'account_revoked', now: NOW + 2,
  });
  const blocked = queueManagedRuntimeHealthCheck({
    db: revoked.db, tenantId: 'tenant_a', runtimeId: revoked.runtime.id, now: NOW + 10,
  });
  assert.equal(blocked.status, 'not_queued');
  assert.equal(blocked.reasonCode, 'account_revoked_requires_provider_cleanup');
  revoked.db.close();
});

test('health task requests are tenant-scoped', () => {
  const { db, runtime } = fixture();
  assert.throws(
    () => queueManagedRuntimeHealthCheck({
      db, tenantId: 'other_tenant', runtimeId: runtime.id, now: NOW,
    }),
    error => error.code === 'runtime_not_found',
  );
  db.close();
});

test('recovery planning can be limited to an explicit bounded runtime set', () => {
  const { db, runtime } = fixture();
  const empty = planManagedRuntimeRecovery({ db, now: NOW, runtimeIds: [] });
  assert.equal(empty.inspected, 0);
  assert.equal(empty.plans.length, 0);

  const selected = planManagedRuntimeRecovery({
    db, now: NOW, runtimeIds: [runtime.id],
  });
  assert.equal(selected.inspected, 1);
  assert.equal(selected.plans[0].runtimeId, runtime.id);

  assert.throws(
    () => planManagedRuntimeRecovery({ db, now: NOW, runtimeIds: ['not-a-runtime-id'] }),
    error => error.code === 'invalid_managed_runtime_recovery_input',
  );
  assert.throws(
    () => planManagedRuntimeRecovery({
      db, now: NOW, runtimeIds: Array.from({ length: 101 }, () => randomUUID()),
    }),
    error => error.code === 'invalid_managed_runtime_recovery_input',
  );
  db.close();
});

test('recovery planner rejects invalid age windows', () => {
  const { db } = fixture();
  assert.throws(
    () => planManagedRuntimeRecovery({ db, now: NOW, heartbeatMaxAgeMs: 10 }),
    error => error.code === 'invalid_managed_runtime_recovery_input',
  );
  db.close();
});
