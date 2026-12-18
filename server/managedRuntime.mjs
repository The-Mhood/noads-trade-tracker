import { randomBytes, randomUUID } from 'node:crypto';

export const RUNTIME_STATES = Object.freeze([
  'requested', 'provisioning', 'logging_in', 'synchronizing', 'online',
  'reconnecting', 'action_required', 'disconnected', 'blocked', 'error',
  'stopping', 'stopped', 'destroyed',
]);

const TRANSITIONS = Object.freeze({
  requested: new Set(['provisioning', 'blocked', 'error', 'stopped']),
  provisioning: new Set(['logging_in', 'reconnecting', 'action_required', 'blocked', 'error', 'stopping']),
  logging_in: new Set(['synchronizing', 'reconnecting', 'action_required', 'blocked', 'error', 'stopping']),
  synchronizing: new Set(['online', 'reconnecting', 'action_required', 'blocked', 'error', 'stopping']),
  online: new Set(['reconnecting', 'disconnected', 'blocked', 'error', 'stopping']),
  reconnecting: new Set(['provisioning', 'logging_in', 'synchronizing', 'online', 'action_required', 'blocked', 'error', 'stopping']),
  action_required: new Set(['provisioning', 'logging_in', 'blocked', 'stopping']),
  disconnected: new Set(['reconnecting', 'blocked', 'stopping']),
  blocked: new Set(['stopping', 'stopped']),
  error: new Set(['provisioning', 'blocked', 'stopping']),
  stopping: new Set(['stopped', 'error']),
  stopped: new Set(['provisioning', 'destroyed']),
  destroyed: new Set(),
});

const SAFE_METADATA = Object.freeze({
  provider: 'provider',
  providerInstanceId: 'provider_instance_id',
  region: 'region',
  brokerLogin: 'broker_login',
  brokerServer: 'broker_server',
  brokerConnected: 'broker_connected',
  terminalBuild: 'terminal_build',
  eaVersion: 'ea_version',
  lastHeartbeatAt: 'last_heartbeat_at',
  lastSnapshotAt: 'last_snapshot_at',
  failureCode: 'failure_code',
});

export class RuntimeError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.name = 'RuntimeError';
    this.code = code;
    this.status = status;
  }
}

export function initializeManagedRuntimeRegistry(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS managed_runtimes (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL REFERENCES customer_tenants(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES customer_broker_accounts(id) ON DELETE CASCADE,
      terminal_id TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN (${RUNTIME_STATES.map(state => "'" + state + "'").join(',')})),
      provider TEXT,
      provider_instance_id TEXT,
      region TEXT,
      broker_login TEXT,
      broker_server TEXT,
      broker_connected INTEGER NOT NULL DEFAULT 0 CHECK(broker_connected IN (0,1)),
      terminal_build TEXT,
      ea_version TEXT,
      last_heartbeat_at TEXT,
      last_snapshot_at TEXT,
      failure_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      destroyed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS managed_runtimes_tenant_state
      ON managed_runtimes(tenant_id, state, updated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS managed_runtimes_one_active_per_account
      ON managed_runtimes(account_id) WHERE state <> 'destroyed';
  `);
}

function rowToRuntime(row) {
  if (!row) return null;
  return {
    id: row.id, tenantId: row.tenant_id, accountId: row.account_id,
    terminalId: row.terminal_id, state: row.state,
    provider: row.provider, providerInstanceId: row.provider_instance_id, region: row.region,
    brokerLogin: row.broker_login, brokerServer: row.broker_server,
    brokerConnected: Boolean(row.broker_connected), terminalBuild: row.terminal_build,
    eaVersion: row.ea_version, lastHeartbeatAt: row.last_heartbeat_at,
    lastSnapshotAt: row.last_snapshot_at, failureCode: row.failure_code,
    createdAt: row.created_at, updatedAt: row.updated_at, destroyedAt: row.destroyed_at,
  };
}

function runtimeById(db, tenantId, runtimeId) {
  return rowToRuntime(db.prepare('SELECT * FROM managed_runtimes WHERE id = ? AND tenant_id = ?')
    .get(runtimeId, tenantId));
}

export function requestManagedRuntime(db, { tenantId, accountId, now = Date.now() }) {
  if (typeof tenantId !== 'string' || !tenantId || typeof accountId !== 'string' || !accountId) {
    throw new RuntimeError('invalid_runtime_owner');
  }
  const account = db.prepare(`SELECT id, tenant_id, login, broker_server, revoked_at
    FROM customer_broker_accounts WHERE id = ? AND tenant_id = ?`).get(accountId, tenantId);
  if (!account || account.revoked_at) throw new RuntimeError('active_customer_account_required', 404);

  const existing = db.prepare("SELECT * FROM managed_runtimes WHERE account_id = ? AND state <> 'destroyed'")
    .get(accountId);
  if (existing) return rowToRuntime(existing);

  const id = randomUUID();
  const terminalId = 'rt_' + randomBytes(18).toString('hex');
  const timestamp = new Date(now).toISOString();
  db.prepare(`INSERT INTO managed_runtimes
    (id, tenant_id, account_id, terminal_id, state, broker_login, broker_server, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'requested', ?, ?, ?, ?)`)
    .run(id, tenantId, accountId, terminalId, account.login, account.broker_server, timestamp, timestamp);
  return runtimeById(db, tenantId, id);
}

export function getManagedRuntime(db, { tenantId, runtimeId }) {
  return runtimeById(db, tenantId, runtimeId);
}

export function listManagedRuntimes(db, { tenantId }) {
  return db.prepare('SELECT * FROM managed_runtimes WHERE tenant_id = ? ORDER BY created_at DESC')
    .all(tenantId).map(rowToRuntime);
}

export function blockManagedRuntimeForAccount(db, { tenantId, accountId, reason = 'account_revoked', now = Date.now() }) {
  const timestamp = new Date(now).toISOString();
  const result = db.prepare(`UPDATE managed_runtimes
    SET state = 'blocked', broker_connected = 0, failure_code = ?, updated_at = ?
    WHERE tenant_id = ? AND account_id = ? AND state NOT IN ('blocked','stopped','destroyed')`)
    .run(reason, timestamp, tenantId, accountId);
  return Number(result.changes);
}

export function transitionManagedRuntime(db, {
  tenantId, runtimeId, toState, expectedState, metadata = {}, now = Date.now(),
  snapshotMaxAgeMs = 120_000,
}) {
  if (!RUNTIME_STATES.includes(toState)) throw new RuntimeError('invalid_runtime_state');
  const current = runtimeById(db, tenantId, runtimeId);
  if (!current) throw new RuntimeError('runtime_not_found', 404);
  if (expectedState && current.state !== expectedState) throw new RuntimeError('runtime_state_conflict', 409);
  if (!TRANSITIONS[current.state]?.has(toState)) throw new RuntimeError('invalid_runtime_transition', 409);
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new RuntimeError('invalid_runtime_metadata');
  }

  const updates = {};
  for (const [input, column] of Object.entries(SAFE_METADATA)) {
    if (!Object.hasOwn(metadata, input)) continue;
    const value = metadata[input];
    if (input === 'brokerConnected') {
      if (typeof value !== 'boolean') throw new RuntimeError('invalid_runtime_metadata');
      updates[column] = Number(value);
    } else if (value !== null && (typeof value !== 'string' || value.length > 200)) {
      throw new RuntimeError('invalid_runtime_metadata');
    } else {
      updates[column] = value;
    }
  }
  if (Object.keys(metadata).some(key => !Object.hasOwn(SAFE_METADATA, key))) {
    throw new RuntimeError('unsupported_runtime_metadata');
  }

  if (toState === 'online') {
    const account = db.prepare('SELECT login, broker_server, revoked_at FROM customer_broker_accounts WHERE id = ? AND tenant_id = ?')
      .get(current.accountId, tenantId);
    const brokerLogin = updates.broker_login ?? current.brokerLogin;
    const brokerServer = updates.broker_server ?? current.brokerServer;
    const brokerConnected = updates.broker_connected ?? Number(current.brokerConnected);
    const lastHeartbeatAt = updates.last_heartbeat_at ?? current.lastHeartbeatAt;
    const lastSnapshotAt = updates.last_snapshot_at ?? current.lastSnapshotAt;
    const heartbeatTime = typeof lastHeartbeatAt === 'string' ? Date.parse(lastHeartbeatAt) : NaN;
    const snapshotTime = typeof lastSnapshotAt === 'string' ? Date.parse(lastSnapshotAt) : NaN;
    if (!account || account.revoked_at || brokerLogin !== account.login || brokerServer !== account.broker_server
      || brokerConnected !== 1 || !Number.isFinite(heartbeatTime) || heartbeatTime > now
      || now - heartbeatTime > snapshotMaxAgeMs || !Number.isFinite(snapshotTime) || snapshotTime > now
      || now - snapshotTime > snapshotMaxAgeMs) {
      throw new RuntimeError('runtime_online_verification_required', 409);
    }
  }

  const timestamp = new Date(now).toISOString();
  const columns = Object.keys(updates);
  const assignments = columns.map(column => column + ' = ?');
  assignments.push('state = ?', 'updated_at = ?');
  const values = [...columns.map(column => updates[column]), toState, timestamp, runtimeId, tenantId, current.state];
  if (toState === 'destroyed') assignments.push('destroyed_at = ?'), values.splice(values.length - 3, 0, timestamp);
  const result = db.prepare(`UPDATE managed_runtimes SET ${assignments.join(', ')}
    WHERE id = ? AND tenant_id = ? AND state = ?`).run(...values);
  if (Number(result.changes) !== 1) throw new RuntimeError('runtime_state_conflict', 409);
  return runtimeById(db, tenantId, runtimeId);
}

const PROVIDER_METHODS = Object.freeze([
  'provision', 'start', 'stop', 'restart', 'health',
  'installAgent', 'injectSecret', 'collectDiagnostics', 'destroy',
]);

export function assertRuntimeProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new TypeError('runtime provider is required');
  const missing = PROVIDER_METHODS.filter(method => typeof provider[method] !== 'function');
  if (missing.length) throw new TypeError('runtime provider missing methods: ' + missing.join(', '));
  return provider;
}
