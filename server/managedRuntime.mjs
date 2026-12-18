import { randomBytes, randomUUID } from 'node:crypto';

export const RUNTIME_STATES = Object.freeze([
  'requested', 'provisioning', 'logging_in', 'synchronizing', 'online',
  'reconnecting', 'action_required', 'disconnected', 'blocked', 'error',
  'stopping', 'stopped', 'destroyed',
]);

const TRANSITIONS = Object.freeze({
  requested: new Set(['provisioning', 'blocked', 'error', 'stopped']),
  provisioning: new Set(['logging_in', 'reconnecting', 'action_required', 'blocked', 'error', 'stopping']),
  logging_in: new Set(['synchronizing', 'reconnecting', 'disconnected', 'action_required', 'blocked', 'error', 'stopping']),
  synchronizing: new Set(['online', 'reconnecting', 'disconnected', 'action_required', 'blocked', 'error', 'stopping']),
  online: new Set(['reconnecting', 'disconnected', 'action_required', 'blocked', 'error', 'stopping']),
  reconnecting: new Set(['provisioning', 'logging_in', 'synchronizing', 'online', 'disconnected', 'action_required', 'blocked', 'error', 'stopping']),
  action_required: new Set(['provisioning', 'logging_in', 'blocked', 'stopping']),
  disconnected: new Set(['reconnecting', 'action_required', 'blocked', 'stopping']),
  blocked: new Set(['stopping', 'stopped']),
  error: new Set(['provisioning', 'reconnecting', 'disconnected', 'action_required', 'blocked', 'stopping']),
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
    CREATE TABLE IF NOT EXISTS managed_runtime_tasks (
      id TEXT PRIMARY KEY,
      runtime_id TEXT NOT NULL REFERENCES managed_runtimes(id) ON DELETE CASCADE,
      action TEXT NOT NULL CHECK(action IN ('provision','start','stop','restart','health','install_agent','inject_secret','collect_diagnostics','destroy')),
      dedupe_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL CHECK(status IN ('queued','leased','succeeded','failed','cancelled')),
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      available_at TEXT NOT NULL,
      lease_owner TEXT,
      lease_token TEXT,
      lease_expires_at TEXT,
      last_error_code TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS managed_runtime_tasks_ready
      ON managed_runtime_tasks(status, available_at, created_at);
  `);
}

const TASK_ACTIONS = new Set([
  'provision', 'start', 'stop', 'restart', 'health', 'install_agent',
  'inject_secret', 'collect_diagnostics', 'destroy',
]);

function rowToTask(row) {
  if (!row) return null;
  return {
    id: row.id, runtimeId: row.runtime_id, action: row.action, status: row.status,
    attemptCount: row.attempt_count, maxAttempts: row.max_attempts,
    availableAt: row.available_at, leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at, lastErrorCode: row.last_error_code,
    createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
  };
}

function enqueueRuntimeTask(db, { runtimeId, action, dedupeKey, now = Date.now(), maxAttempts = 5 }) {
  if (!TASK_ACTIONS.has(action)) throw new RuntimeError('invalid_runtime_task_action');
  const timestamp = new Date(now).toISOString();
  const id = randomUUID();
  db.prepare(`INSERT INTO managed_runtime_tasks
    (id, runtime_id, action, dedupe_key, status, max_attempts, available_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)`)
    .run(id, runtimeId, action, dedupeKey, maxAttempts, timestamp, timestamp, timestamp);
  return rowToTask(db.prepare('SELECT * FROM managed_runtime_tasks WHERE id = ?').get(id));
}

export function listManagedRuntimeTasks(db, { tenantId, runtimeId }) {
  return db.prepare(`SELECT task.* FROM managed_runtime_tasks task
    JOIN managed_runtimes runtime ON runtime.id = task.runtime_id
    WHERE runtime.tenant_id = ? AND runtime.id = ?
    ORDER BY task.created_at, task.id`).all(tenantId, runtimeId).map(rowToTask);
}

export function claimManagedRuntimeTask(db, { workerId, now = Date.now(), leaseMs = 30_000 }) {
  if (typeof workerId !== 'string' || !/^[A-Za-z0-9._:-]{1,100}$/.test(workerId)
    || !Number.isInteger(leaseMs) || leaseMs < 1000 || leaseMs > 300_000) {
    throw new RuntimeError('invalid_runtime_task_lease');
  }
  const timestamp = new Date(now).toISOString();
  db.prepare(`UPDATE managed_runtime_tasks SET status = 'failed', lease_owner = NULL,
    lease_token = NULL, lease_expires_at = NULL, last_error_code = 'worker_lease_expired',
    updated_at = ?, completed_at = ?
    WHERE status = 'leased' AND lease_expires_at <= ? AND attempt_count >= max_attempts`)
    .run(timestamp, timestamp, timestamp);
  const candidate = db.prepare(`SELECT id FROM managed_runtime_tasks
    WHERE attempt_count < max_attempts AND available_at <= ?
      AND (status = 'queued' OR (status = 'leased' AND lease_expires_at <= ?))
    ORDER BY available_at, created_at, id LIMIT 1`).get(timestamp, timestamp);
  if (!candidate) return null;
  const leaseToken = randomBytes(32).toString('base64url');
  const leaseExpiresAt = new Date(now + leaseMs).toISOString();
  const changed = db.prepare(`UPDATE managed_runtime_tasks
    SET status = 'leased', attempt_count = attempt_count + 1, lease_owner = ?,
      lease_token = ?, lease_expires_at = ?, updated_at = ?
    WHERE id = ? AND attempt_count < max_attempts
      AND (status = 'queued' OR (status = 'leased' AND lease_expires_at <= ?))`)
    .run(workerId, leaseToken, leaseExpiresAt, timestamp, candidate.id, timestamp);
  if (Number(changed.changes) !== 1) return null;
  const row = db.prepare('SELECT * FROM managed_runtime_tasks WHERE id = ?').get(candidate.id);
  return { ...rowToTask(row), leaseToken };
}

export function completeManagedRuntimeTask(db, { taskId, leaseToken, now = Date.now() }) {
  const timestamp = new Date(now).toISOString();
  const result = db.prepare(`UPDATE managed_runtime_tasks SET status = 'succeeded',
    lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
    updated_at = ?, completed_at = ?, last_error_code = NULL
    WHERE id = ? AND status = 'leased' AND lease_token = ? AND lease_expires_at > ?`)
    .run(timestamp, timestamp, taskId, leaseToken, timestamp);
  if (Number(result.changes) !== 1) throw new RuntimeError('runtime_task_lease_lost', 409);
  return rowToTask(db.prepare('SELECT * FROM managed_runtime_tasks WHERE id = ?').get(taskId));
}

export function failManagedRuntimeTask(db, {
  taskId, leaseToken, errorCode = 'provider_operation_failed', retryDelayMs = 5000, now = Date.now(),
}) {
  if (typeof errorCode !== 'string' || !/^[a-z0-9_:-]{1,100}$/.test(errorCode)
    || !Number.isInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 3_600_000) {
    throw new RuntimeError('invalid_runtime_task_failure');
  }
  const current = db.prepare(`SELECT attempt_count, max_attempts FROM managed_runtime_tasks
    WHERE id = ? AND status = 'leased' AND lease_token = ? AND lease_expires_at > ?`)
    .get(taskId, leaseToken, new Date(now).toISOString());
  if (!current) throw new RuntimeError('runtime_task_lease_lost', 409);
  const terminal = current.attempt_count >= current.max_attempts;
  const timestamp = new Date(now).toISOString();
  const result = db.prepare(`UPDATE managed_runtime_tasks SET status = ?, available_at = ?,
    lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
    last_error_code = ?, updated_at = ?, completed_at = ?
    WHERE id = ? AND status = 'leased' AND lease_token = ?`)
    .run(terminal ? 'failed' : 'queued', new Date(now + retryDelayMs).toISOString(),
      errorCode, timestamp, terminal ? timestamp : null, taskId, leaseToken);
  if (Number(result.changes) !== 1) throw new RuntimeError('runtime_task_lease_lost', 409);
  return rowToTask(db.prepare('SELECT * FROM managed_runtime_tasks WHERE id = ?').get(taskId));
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
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO managed_runtimes
      (id, tenant_id, account_id, terminal_id, state, broker_login, broker_server, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'requested', ?, ?, ?, ?)`)
      .run(id, tenantId, accountId, terminalId, account.login, account.broker_server, timestamp, timestamp);
    enqueueRuntimeTask(db, { runtimeId: id, action: 'provision', dedupeKey: 'provision:' + id, now });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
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
  db.prepare(`UPDATE managed_runtime_tasks SET status = 'cancelled', lease_owner = NULL,
    lease_token = NULL, lease_expires_at = NULL, updated_at = ?, completed_at = ?
    WHERE runtime_id IN (SELECT id FROM managed_runtimes WHERE tenant_id = ? AND account_id = ?)
      AND status IN ('queued','leased')`).run(timestamp, timestamp, tenantId, accountId);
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
  if (toState === 'destroyed') updates.destroyed_at = timestamp;
  const columns = Object.keys(updates);
  const assignments = columns.map(column => column + ' = ?');
  assignments.push('state = ?', 'updated_at = ?');
  const values = [...columns.map(column => updates[column]), toState, timestamp, runtimeId, tenantId, current.state];
  const result = db.prepare(`UPDATE managed_runtimes SET ${assignments.join(', ')}
    WHERE id = ? AND tenant_id = ? AND state = ?`).run(...values);
  if (Number(result.changes) !== 1) throw new RuntimeError('runtime_state_conflict', 409);
  return runtimeById(db, tenantId, runtimeId);
}

function validateHealthReport(report, now) {
  const required = [
    'terminalReachable', 'brokerLogin', 'brokerServer', 'brokerConnected',
    'lastHeartbeatAt', 'lastSnapshotAt',
  ];
  const allowed = new Set([...required, 'terminalBuild', 'eaVersion']);
  if (!report || typeof report !== 'object' || Array.isArray(report)
    || required.some(key => !Object.hasOwn(report, key))
    || Object.keys(report).some(key => !allowed.has(key))
    || typeof report.terminalReachable !== 'boolean'
    || typeof report.brokerConnected !== 'boolean'
    || (report.brokerConnected && !report.terminalReachable)) {
    throw new RuntimeError('invalid_runtime_health_report');
  }

  const validateText = (value, nullable = true) => {
    if (value === null && nullable) return null;
    if (typeof value !== 'string' || value.length < 1 || value.length > 200
      || /[\u0000-\u001f\u007f]/.test(value)) {
      throw new RuntimeError('invalid_runtime_health_report');
    }
    return value;
  };
  const validateTimestamp = value => {
    if (value === null) return null;
    if (typeof value !== 'string' || value.length > 40) {
      throw new RuntimeError('invalid_runtime_health_report');
    }
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed) || parsed > now || new Date(parsed).toISOString() !== value) {
      throw new RuntimeError('invalid_runtime_health_report');
    }
    return value;
  };

  return {
    terminalReachable: report.terminalReachable,
    brokerLogin: validateText(report.brokerLogin),
    brokerServer: validateText(report.brokerServer),
    brokerConnected: report.brokerConnected,
    lastHeartbeatAt: validateTimestamp(report.lastHeartbeatAt),
    lastSnapshotAt: validateTimestamp(report.lastSnapshotAt),
    ...(Object.hasOwn(report, 'terminalBuild') ? { terminalBuild: validateText(report.terminalBuild) } : {}),
    ...(Object.hasOwn(report, 'eaVersion') ? { eaVersion: validateText(report.eaVersion) } : {}),
  };
}

/**
 * Persist a provider health observation only while the exact health task lease remains
 * current and the owning broker account remains active. Provider-reported state cannot
 * bypass broker identity or heartbeat/snapshot freshness checks for the online state.
 */
export function applyManagedRuntimeHealthReport(db, {
  tenantId, runtimeId, taskId, leaseToken, workerId, expectedState,
  expectedUpdatedAt, expectedProviderInstanceId, report, now = Date.now(),
  snapshotMaxAgeMs = 120_000,
}) {
  if (!db || typeof db.prepare !== 'function'
    || typeof tenantId !== 'string' || !tenantId
    || typeof runtimeId !== 'string' || !runtimeId
    || typeof taskId !== 'string' || !taskId
    || typeof leaseToken !== 'string' || !leaseToken
    || typeof workerId !== 'string' || !workerId
    || typeof expectedState !== 'string' || !expectedState
    || typeof expectedUpdatedAt !== 'string' || !expectedUpdatedAt
    || typeof expectedProviderInstanceId !== 'string' || !expectedProviderInstanceId
    || !Number.isSafeInteger(now) || !Number.isInteger(snapshotMaxAgeMs)
    || snapshotMaxAgeMs < 1_000 || snapshotMaxAgeMs > 86_400_000) {
    throw new RuntimeError('invalid_runtime_health_input');
  }

  const health = validateHealthReport(report, now);
  const timestamp = new Date(now).toISOString();
  db.exec('BEGIN IMMEDIATE');
  try {
    const current = db.prepare(`SELECT runtime.state, runtime.updated_at,
        runtime.provider, runtime.provider_instance_id, account.login AS expected_login,
        account.broker_server AS expected_server, account.revoked_at,
        task.status AS task_status, task.action AS task_action,
        task.lease_owner, task.lease_token, task.lease_expires_at
      FROM managed_runtimes runtime
      JOIN customer_broker_accounts account ON account.id = runtime.account_id
        AND account.tenant_id = runtime.tenant_id
      JOIN managed_runtime_tasks task ON task.runtime_id = runtime.id
      WHERE runtime.id = ? AND runtime.tenant_id = ? AND task.id = ?`)
      .get(runtimeId, tenantId, taskId);

    if (!current || current.task_action !== 'health' || current.task_status !== 'leased'
      || current.lease_owner !== workerId || current.lease_token !== leaseToken
      || !current.lease_expires_at || !Number.isFinite(Date.parse(current.lease_expires_at))
      || Date.parse(current.lease_expires_at) <= now
      || current.revoked_at || !current.provider || !current.provider_instance_id
      || current.state !== expectedState || current.updated_at !== expectedUpdatedAt
      || current.provider_instance_id !== expectedProviderInstanceId
      || !['online', 'reconnecting', 'disconnected', 'error', 'logging_in', 'synchronizing'].includes(current.state)) {
      throw new RuntimeError('runtime_execution_fenced', 409);
    }

    const identityMatches = health.brokerLogin === current.expected_login
      && health.brokerServer === current.expected_server;
    const heartbeatTime = health.lastHeartbeatAt === null ? NaN : Date.parse(health.lastHeartbeatAt);
    const snapshotTime = health.lastSnapshotAt === null ? NaN : Date.parse(health.lastSnapshotAt);
    const fresh = Number.isFinite(heartbeatTime) && heartbeatTime <= now
      && now - heartbeatTime <= snapshotMaxAgeMs
      && Number.isFinite(snapshotTime) && snapshotTime <= now
      && now - snapshotTime <= snapshotMaxAgeMs;

    let targetState;
    let failureCode = null;
    if (health.brokerConnected && !identityMatches) {
      targetState = 'action_required';
      failureCode = 'broker_identity_mismatch';
    } else if (!health.terminalReachable || !health.brokerConnected) {
      targetState = 'disconnected';
      failureCode = 'provider_reported_disconnected';
    } else if (!fresh) {
      targetState = 'reconnecting';
      failureCode = 'runtime_health_stale';
    } else {
      targetState = 'online';
    }

    const path = [];
    let state = current.state;
    if (state === targetState) {
      path.push(targetState);
    } else if (targetState === 'online' && ['disconnected', 'error'].includes(state)) {
      path.push('reconnecting', 'online');
    } else if (targetState === 'online' && state === 'logging_in') {
      path.push('synchronizing', 'online');
    } else if (TRANSITIONS[state]?.has(targetState)) {
      path.push(targetState);
    } else {
      throw new RuntimeError('invalid_runtime_health_transition', 409);
    }

    const metadata = {
      broker_login: health.brokerLogin,
      broker_server: health.brokerServer,
      broker_connected: Number(health.brokerConnected),
      last_heartbeat_at: health.lastHeartbeatAt,
      last_snapshot_at: health.lastSnapshotAt,
      failure_code: failureCode,
    };
    if (Object.hasOwn(health, 'terminalBuild')) metadata.terminal_build = health.terminalBuild;
    if (Object.hasOwn(health, 'eaVersion')) metadata.ea_version = health.eaVersion;
    const columns = Object.keys(metadata);
    const assignments = columns.map(column => column + ' = ?');
    assignments.push('state = ?', 'updated_at = ?');

    for (let index = 0; index < path.length; index += 1) {
      const nextState = path[index];
      const values = [
        ...(index === path.length - 1 ? columns.map(column => metadata[column]) : []),
        nextState, timestamp, runtimeId, tenantId, state,
        taskId, workerId, leaseToken, timestamp,
      ];
      const setClause = index === path.length - 1
        ? assignments.join(', ')
        : 'state = ?, updated_at = ?';
      const result = db.prepare(`UPDATE managed_runtimes SET ${setClause}
        WHERE id = ? AND tenant_id = ? AND state = ?
          AND EXISTS (
            SELECT 1 FROM managed_runtime_tasks task
            JOIN customer_broker_accounts account ON account.id = managed_runtimes.account_id
              AND account.tenant_id = managed_runtimes.tenant_id
            WHERE task.id = ? AND task.runtime_id = managed_runtimes.id
              AND task.action = 'health' AND task.status = 'leased'
              AND task.lease_owner = ? AND task.lease_token = ?
              AND task.lease_expires_at > ? AND account.revoked_at IS NULL
          )`).run(...values);
      if (Number(result.changes) !== 1) throw new RuntimeError('runtime_execution_fenced', 409);
      state = nextState;
    }

    db.exec('COMMIT');
    return {
      runtimeId, previousState: current.state, state: targetState,
      brokerConnected: health.brokerConnected, identityMatches, fresh,
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Transaction may already be closed. */ }
    throw error;
  }
}

const PROVIDER_METHODS = Object.freeze([
  'provision', 'findProvisionedResource', 'start', 'stop', 'restart', 'health',
  'installAgent', 'injectSecret', 'collectDiagnostics', 'destroy',
]);

export function assertRuntimeProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new TypeError('runtime provider is required');
  const missing = PROVIDER_METHODS.filter(method => typeof provider[method] !== 'function');
  if (missing.length) throw new TypeError('runtime provider missing methods: ' + missing.join(', '));
  return provider;
}
