import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { initializeManagedRuntimeRegistry, requestManagedRuntime, transitionManagedRuntime } from './managedRuntime.mjs';
import { inspectManagedRuntimeInventory } from './managedRuntimeReconciliation.mjs';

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
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  const task = db.prepare('SELECT id FROM managed_runtime_tasks WHERE runtime_id = ?').get(runtime.id);
  transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'provisioning', now: NOW + 1,
  });
  return { db, runtime, task };
}

function item(runtimeId, taskId, overrides = {}) {
  return {
    provider: 'synthetic',
    providerInstanceId: 'vm-123',
    region: 'test-region',
    resourceTags: { managedBy: 'noads', runtimeId, taskId },
    ...overrides,
  };
}

test('inventory reconciliation classifies exact unpersisted provisioning resources as recoverable without mutation', async () => {
  const { db, runtime, task } = fixture();
  const before = db.prepare('SELECT provider_instance_id, state FROM managed_runtimes WHERE id = ?').get(runtime.id);
  const report = await inspectManagedRuntimeInventory({
    db,
    provider: { listManagedResources: async ({ managedBy, limit }) => {
      assert.equal(managedBy, 'noads');
      assert.equal(limit, 1000);
      return [item(runtime.id, task.id)];
    } },
  });
  assert.equal(report.readOnly, true);
  assert.equal(report.inspected, 1);
  assert.equal(report.counts.recoverable_provision_candidate, 1);
  assert.equal(report.resources[0].classification, 'recoverable_provision_candidate');
  const after = db.prepare('SELECT provider_instance_id, state FROM managed_runtimes WHERE id = ?').get(runtime.id);
  assert.deepEqual({ ...after }, { ...before });
  db.close();
});

test('inventory reconciliation distinguishes persisted matches, identity conflicts and untracked resources', async () => {
  const { db, runtime, task } = fixture();
  db.prepare("UPDATE managed_runtimes SET provider='synthetic', provider_instance_id='vm-123' WHERE id=?").run(runtime.id);
  const unknownRuntime = randomUUID();
  const unknownTask = randomUUID();
  const report = await inspectManagedRuntimeInventory({
    db,
    provider: { listManagedResources: async () => [
      item(runtime.id, task.id),
      item(runtime.id, task.id, { providerInstanceId: 'different-vm' }),
      item(unknownRuntime, unknownTask, { providerInstanceId: 'orphan-vm' }),
    ] },
  });
  assert.deepEqual(report.resources.map(resource => resource.classification), [
    'matched', 'runtime_identity_conflict', 'untracked_managed_resource',
  ]);
  assert.equal(report.counts.matched, 1);
  assert.equal(report.counts.runtime_identity_conflict, 1);
  assert.equal(report.counts.untracked_managed_resource, 1);
  db.close();
});

test('inventory reconciliation marks duplicate provider identities and never acts on them', async () => {
  const { db, runtime, task } = fixture();
  const report = await inspectManagedRuntimeInventory({
    db,
    provider: { listManagedResources: async () => [
      item(runtime.id, task.id),
      item(runtime.id, task.id),
    ] },
  });
  assert.equal(report.resources[0].classification, 'recoverable_provision_candidate');
  assert.equal(report.resources[1].classification, 'duplicate_inventory_entry');
  db.close();
});

test('inventory reconciliation rejects malformed or overbroad provider records', async () => {
  const { db, runtime, task } = fixture();
  await assert.rejects(() => inspectManagedRuntimeInventory({
    db,
    provider: { listManagedResources: async () => [
      item(runtime.id, task.id, { password: 'must-not-be-returned' }),
    ] },
  }), error => error.code === 'invalid_provider_inventory');
  await assert.rejects(() => inspectManagedRuntimeInventory({
    db,
    provider: { listManagedResources: async () => Array(1001).fill(item(runtime.id, task.id)) },
  }), error => error.code === 'invalid_provider_inventory');
  db.close();
});
