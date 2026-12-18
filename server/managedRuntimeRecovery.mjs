import { createHash, randomUUID } from 'node:crypto';

const DEFAULT_HEARTBEAT_MAX_AGE_MS = 120_000;
const DEFAULT_SNAPSHOT_MAX_AGE_MS = 120_000;
const DEFAULT_PROVISIONING_STALE_MS = 300_000;

function invalidRecoveryInput() {
  const error = new TypeError('invalid_managed_runtime_recovery_input');
  error.code = 'invalid_managed_runtime_recovery_input';
  return error;
}

function ageOf(value, now) {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed > now) return null;
  return now - parsed;
}

function validateWindow(value) {
  return Number.isInteger(value) && value >= 1_000 && value <= 86_400_000;
}

/**
 * Build a read-only recovery plan from persisted runtime state.
 *
 * Recommendations are informational. This function never queues tasks, changes runtime
 * state, calls a provider, accesses credentials, or authorizes an external side effect.
 * The durable worker remains responsible for lease/revocation fences when a separately
 * authorized task is enqueued.
 */
export function planManagedRuntimeRecovery({
  db,
  now = Date.now(),
  heartbeatMaxAgeMs = DEFAULT_HEARTBEAT_MAX_AGE_MS,
  snapshotMaxAgeMs = DEFAULT_SNAPSHOT_MAX_AGE_MS,
  provisioningStaleMs = DEFAULT_PROVISIONING_STALE_MS,
  runtimeIds,
} = {}) {
  if (!db || typeof db.prepare !== 'function' || !Number.isFinite(now)
    || !validateWindow(heartbeatMaxAgeMs) || !validateWindow(snapshotMaxAgeMs)
    || !validateWindow(provisioningStaleMs)
    || (runtimeIds !== undefined && (!Array.isArray(runtimeIds) || runtimeIds.length > 100
      || runtimeIds.some(id => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id))))) {
    throw invalidRecoveryInput();
  }

  let runtimeFilter = '';
  let runtimeParams = [];
  if (runtimeIds !== undefined) {
    runtimeFilter = runtimeIds.length
      ? 'WHERE runtime.id IN (' + runtimeIds.map(() => '?').join(', ') + ')'
      : 'WHERE 1 = 0';
    runtimeParams = runtimeIds;
  }
  const rows = db.prepare(`
    SELECT runtime.id, runtime.state, runtime.provider, runtime.provider_instance_id,
      runtime.broker_connected, runtime.last_heartbeat_at, runtime.last_snapshot_at,
      runtime.updated_at, account.revoked_at,
      (SELECT task.action FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.status IN ('queued', 'leased')
        ORDER BY task.created_at, task.id LIMIT 1) AS active_task_action,
      (SELECT task.status FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.action = 'provision'
        ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS provision_task_status,
      (SELECT task.status FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.action = 'health'
        ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS health_task_status,
      (SELECT task.attempt_count FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.action = 'health'
        ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS health_task_attempt_count,
      (SELECT task.max_attempts FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.action = 'health'
        ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS health_task_max_attempts,
      (SELECT task.dedupe_key FROM managed_runtime_tasks task
        WHERE task.runtime_id = runtime.id AND task.action = 'health'
        ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS health_task_dedupe_key
    FROM managed_runtimes runtime
    JOIN customer_broker_accounts account ON account.id = runtime.account_id
      AND account.tenant_id = runtime.tenant_id
    ${runtimeFilter}
    ORDER BY runtime.created_at, runtime.id
  `).all(...runtimeParams);

  const plans = rows.map(row => {
    const base = {
      runtimeId: row.id,
      state: row.state,
      recommendation: 'none',
      reasonCode: 'runtime_not_in_recovery_state',
      taskAction: null,
      requiresOperator: false,
    };
    const recommend = (recommendation, reasonCode, taskAction = null, requiresOperator = false) => ({
      ...base, recommendation, reasonCode, taskAction, requiresOperator,
    });

    if (row.revoked_at) {
      return recommend('manual_review', 'account_revoked_requires_provider_cleanup', null, true);
    }
    if (['blocked', 'stopping', 'stopped', 'destroyed'].includes(row.state)) {
      return recommend('none', 'runtime_fenced_or_terminal');
    }
    if (row.active_task_action) {
      return recommend('wait', 'runtime_task_already_active', row.active_task_action);
    }
    if (row.state === 'action_required') {
      return recommend('manual_review', 'runtime_requires_customer_or_operator_action', null, true);
    }
    if (row.state === 'requested') {
      return recommend('manual_review', 'requested_runtime_missing_active_provision_task', null, true);
    }
    if (row.state === 'provisioning' && !row.provider_instance_id) {
      const age = ageOf(row.updated_at, now);
      if (row.provision_task_status === 'failed') {
        return recommend('manual_review', 'provision_attempts_exhausted', null, true);
      }
      if (row.provision_task_status === 'succeeded') {
        return recommend('manual_review', 'provision_succeeded_without_resource_identity', null, true);
      }
      if (age === null || age > provisioningStaleMs) {
        return recommend('manual_review', 'provision_stale_without_resource_identity', null, true);
      }
      return recommend('wait', 'provision_task_expected');
    }
    if (!row.provider || !row.provider_instance_id) {
      return recommend('manual_review', 'runtime_provider_identity_missing', null, true);
    }
    const currentHealthDedupeKey = 'health:' + row.id + ':'
      + createHash('sha256').update(runtimeFingerprint(row)).digest('hex');
    if (row.health_task_status === 'failed'
      && row.health_task_attempt_count >= row.health_task_max_attempts
      && row.health_task_dedupe_key === currentHealthDedupeKey) {
      return recommend('manual_review', 'health_check_attempts_exhausted', null, true);
    }
    if (row.state === 'online') {
      const heartbeatAge = ageOf(row.last_heartbeat_at, now);
      const snapshotAge = ageOf(row.last_snapshot_at, now);
      const healthy = Boolean(row.broker_connected)
        && heartbeatAge !== null && heartbeatAge <= heartbeatMaxAgeMs
        && snapshotAge !== null && snapshotAge <= snapshotMaxAgeMs;
      if (healthy) return recommend('none', 'runtime_heartbeat_and_snapshot_fresh');
      return recommend('health_check', 'online_runtime_health_is_stale_or_disconnected', 'health');
    }
    if (['reconnecting', 'disconnected', 'error'].includes(row.state)) {
      return recommend('health_check', 'runtime_requires_provider_health_inspection', 'health');
    }
    if (['logging_in', 'synchronizing'].includes(row.state)) {
      const age = ageOf(row.updated_at, now);
      if (age === null || age > provisioningStaleMs) {
        return recommend('health_check', 'runtime_startup_progress_is_stale', 'health');
      }
      return recommend('wait', 'runtime_startup_transition_in_progress');
    }
    return recommend('manual_review', 'unclassified_runtime_recovery_state', null, true);
  });

  const counts = plans.reduce((result, plan) => {
    result[plan.recommendation] = (result[plan.recommendation] ?? 0) + 1;
    return result;
  }, {});
  return Object.freeze({
    readOnly: true,
    inspected: plans.length,
    counts: Object.freeze(counts),
    plans: Object.freeze(plans.map(plan => Object.freeze(plan))),
  });
}

function runtimeFingerprint(row) {
  return JSON.stringify([
    row.state, row.provider, row.provider_instance_id, row.updated_at,
    row.last_heartbeat_at, row.last_snapshot_at, row.broker_connected, row.revoked_at,
  ]);
}

function recoveryTaskResult(row, status) {
  return {
    status,
    taskId: row.id,
    taskAction: row.action,
    taskStatus: row.status,
    attemptCount: row.attempt_count,
  };
}

/**
 * Queue one lease-protected, provider health inspection for a tenant-owned runtime.
 * Calls are coalesced by the runtime health snapshot fingerprint. The operation does
 * not call the provider and cannot enqueue start/restart/provision or trading actions.
 */
export function queueManagedRuntimeHealthCheck({
  db,
  tenantId,
  runtimeId,
  now = Date.now(),
  heartbeatMaxAgeMs = DEFAULT_HEARTBEAT_MAX_AGE_MS,
  snapshotMaxAgeMs = DEFAULT_SNAPSHOT_MAX_AGE_MS,
  provisioningStaleMs = DEFAULT_PROVISIONING_STALE_MS,
} = {}) {
  if (!db || typeof db.prepare !== 'function'
    || typeof tenantId !== 'string' || !tenantId
    || typeof runtimeId !== 'string' || !runtimeId) {
    throw invalidRecoveryInput();
  }

  const readRuntime = () => db.prepare(`
    SELECT runtime.id, runtime.state, runtime.provider, runtime.provider_instance_id,
      runtime.broker_connected, runtime.last_heartbeat_at, runtime.last_snapshot_at,
      runtime.updated_at, account.revoked_at
    FROM managed_runtimes runtime
    JOIN customer_broker_accounts account ON account.id = runtime.account_id
      AND account.tenant_id = runtime.tenant_id
    WHERE runtime.id = ? AND runtime.tenant_id = ?
  `).get(runtimeId, tenantId);

  const before = readRuntime();
  if (!before) {
    const error = new Error('runtime_not_found');
    error.code = 'runtime_not_found';
    error.status = 404;
    throw error;
  }

  if (!before.revoked_at) {
    const activeHealth = db.prepare(`SELECT id, action, status, attempt_count
      FROM managed_runtime_tasks
      WHERE runtime_id = ? AND action = 'health' AND status IN ('queued', 'leased')
      ORDER BY created_at, id LIMIT 1`).get(runtimeId);
    if (activeHealth) return recoveryTaskResult(activeHealth, 'already_active');
  }

  const plan = planManagedRuntimeRecovery({
    db, now, heartbeatMaxAgeMs, snapshotMaxAgeMs, provisioningStaleMs,
    runtimeIds: [runtimeId],
  }).plans.find(item => item.runtimeId === runtimeId);
  if (!plan || plan.recommendation !== 'health_check' || plan.taskAction !== 'health') {
    return {
      status: 'not_queued',
      reasonCode: plan?.reasonCode ?? 'runtime_not_found',
      recommendation: plan?.recommendation ?? 'manual_review',
    };
  }

  const snapshotHash = createHash('sha256')
    .update(runtimeFingerprint(before))
    .digest('hex');
  const dedupeKey = 'health:' + runtimeId + ':' + snapshotHash;
  const timestamp = new Date(now).toISOString();

  db.exec('BEGIN IMMEDIATE');
  try {
    const current = readRuntime();
    if (!current) {
      db.exec('ROLLBACK');
      const error = new Error('runtime_not_found');
      error.code = 'runtime_not_found';
      error.status = 404;
      throw error;
    }
    if (runtimeFingerprint(current) !== runtimeFingerprint(before)) {
      db.exec('ROLLBACK');
      return { status: 'stale_plan', reasonCode: 'runtime_changed_during_recovery_planning' };
    }

    const active = db.prepare(`SELECT id, action, status, attempt_count
      FROM managed_runtime_tasks
      WHERE runtime_id = ? AND status IN ('queued', 'leased')
      ORDER BY created_at, id LIMIT 1`).get(runtimeId);
    if (active) {
      db.exec('COMMIT');
      return recoveryTaskResult(active, 'already_active');
    }

    const existing = db.prepare(`SELECT id, action, status, attempt_count
      FROM managed_runtime_tasks WHERE dedupe_key = ?`).get(dedupeKey);
    if (existing) {
      db.exec('COMMIT');
      return recoveryTaskResult(existing, 'existing_snapshot_task');
    }

    const id = randomUUID();
    db.prepare(`INSERT INTO managed_runtime_tasks
      (id, runtime_id, action, dedupe_key, status, max_attempts,
        available_at, created_at, updated_at)
      VALUES (?, ?, 'health', ?, 'queued', 3, ?, ?, ?)`)
      .run(id, runtimeId, dedupeKey, timestamp, timestamp, timestamp);
    db.exec('COMMIT');
    return {
      status: 'queued',
      taskId: id,
      taskAction: 'health',
      taskStatus: 'queued',
      attemptCount: 0,
    };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* Transaction may already be closed. */ }
    throw error;
  }
}
