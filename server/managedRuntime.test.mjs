import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  assertRuntimeProvider, blockManagedRuntimeForAccount, getManagedRuntime, initializeManagedRuntimeRegistry,
  listManagedRuntimes, requestManagedRuntime, RuntimeError, transitionManagedRuntime,
} from './managedRuntime.mjs';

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
    INSERT INTO customer_tenants VALUES ('tenant_b', 'Tenant B', '2026-12-18T00:00:00.000Z');
    INSERT INTO customer_broker_accounts VALUES ('account_a', 'tenant_a', '12345678', 'Broker-Demo', NULL);
    INSERT INTO customer_broker_accounts VALUES ('account_b', 'tenant_b', '87654321', 'Broker-Live', NULL);
  `);
  initializeManagedRuntimeRegistry(db);
  return db;
}

test('runtime request is tenant-bound and idempotent per active broker account', () => {
  const db = fixture();
  const first = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  const repeated = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW + 1000 });
  assert.equal(first.id, repeated.id);
  assert.equal(first.state, 'requested');
  assert.match(first.terminalId, /^rt_[a-f0-9]{36}$/);
  assert.equal(listManagedRuntimes(db, { tenantId: 'tenant_a' }).length, 1);
  assert.equal(listManagedRuntimes(db, { tenantId: 'tenant_b' }).length, 0);
  assert.equal(getManagedRuntime(db, { tenantId: 'tenant_b', runtimeId: first.id }), null);
  db.close();
});

test('runtime request rejects missing, cross-tenant and revoked customer accounts', () => {
  const db = fixture();
  assert.throws(() => requestManagedRuntime(db, { tenantId: 'tenant_b', accountId: 'account_a' }),
    error => error instanceof RuntimeError && error.status === 404);
  db.prepare("UPDATE customer_broker_accounts SET revoked_at = '2026-12-18T09:00:00.000Z' WHERE id = 'account_a'").run();
  assert.throws(() => requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a' }),
    error => error.code === 'active_customer_account_required');
  db.close();
});

test('runtime cannot be marked online without matching broker identity and fresh heartbeat/snapshot', () => {
  const db = fixture();
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  transitionManagedRuntime(db, { tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'provisioning', now: NOW });
  transitionManagedRuntime(db, { tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'logging_in', now: NOW });
  transitionManagedRuntime(db, { tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'synchronizing', now: NOW });
  const identity = { brokerLogin: '12345678', brokerServer: 'Broker-Demo', brokerConnected: true };
  assert.throws(() => transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'online', now: NOW,
    metadata: { ...identity, lastSnapshotAt: new Date(NOW).toISOString() },
  }), error => error.code === 'runtime_online_verification_required');
  assert.throws(() => transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'online', now: NOW,
    metadata: { ...identity, lastHeartbeatAt: new Date(NOW).toISOString(),
      lastSnapshotAt: new Date(NOW - 180_000).toISOString() },
  }), error => error.code === 'runtime_online_verification_required');
  const online = transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'online', now: NOW,
    metadata: { ...identity, lastHeartbeatAt: new Date(NOW).toISOString(),
      lastSnapshotAt: new Date(NOW).toISOString() },
  });
  assert.equal(online.state, 'online');
  assert.equal(online.brokerConnected, true);
  db.close();
});

test('runtime lifecycle rejects illegal transitions and stale optimistic updates', () => {
  const db = fixture();
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  assert.throws(() => transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'online', now: NOW,
  }), error => error.code === 'invalid_runtime_transition');
  assert.throws(() => transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'provisioning', expectedState: 'online', now: NOW,
  }), error => error.code === 'runtime_state_conflict');
  db.close();
});

test('runtime metadata is allowlisted and cannot store secret material', () => {
  const db = fixture();
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  assert.throws(() => transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: runtime.id, toState: 'provisioning',
    metadata: { password: 'do-not-store-this' }, now: NOW,
  }), error => error.code === 'unsupported_runtime_metadata');
  db.close();
});

test('destroyed runtimes retain an audit timestamp and allow a fresh runtime identity', () => {
  const db = fixture();
  const first = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  transitionManagedRuntime(db, { tenantId: 'tenant_a', runtimeId: first.id, toState: 'stopped', now: NOW + 1000 });
  const destroyed = transitionManagedRuntime(db, {
    tenantId: 'tenant_a', runtimeId: first.id, toState: 'destroyed', now: NOW + 2000,
  });
  assert.equal(destroyed.state, 'destroyed');
  assert.equal(destroyed.destroyedAt, new Date(NOW + 2000).toISOString());
  const second = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW + 3000 });
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.terminalId, first.terminalId);
  db.close();
});

test('account revocation immediately fences its managed runtime', () => {
  const db = fixture();
  const runtime = requestManagedRuntime(db, { tenantId: 'tenant_a', accountId: 'account_a', now: NOW });
  assert.equal(blockManagedRuntimeForAccount(db, {
    tenantId: 'tenant_a', accountId: 'account_a', now: NOW + 1000,
  }), 1);
  const blocked = getManagedRuntime(db, { tenantId: 'tenant_a', runtimeId: runtime.id });
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.brokerConnected, false);
  assert.equal(blocked.failureCode, 'account_revoked');
  assert.equal(blockManagedRuntimeForAccount(db, {
    tenantId: 'tenant_b', accountId: 'account_a', now: NOW + 2000,
  }), 0);
  db.close();
});

test('runtime provider contract requires lifecycle, secret injection and diagnostics operations', () => {
  const provider = Object.fromEntries([
    'provision', 'start', 'stop', 'restart', 'health', 'installAgent',
    'injectSecret', 'collectDiagnostics', 'destroy',
  ].map(method => [method, async () => ({ accepted: true })]));
  assert.equal(assertRuntimeProvider(provider), provider);
  assert.throws(() => assertRuntimeProvider({ provision() {} }), /missing methods/);
});
