import {
  claimManagedRuntimeTask,
  completeManagedRuntimeTask,
  failManagedRuntimeTask,
  getManagedRuntime,
  transitionManagedRuntime,
  assertRuntimeProvider,
  applyManagedRuntimeHealthReport,
} from './managedRuntime.mjs';
import { withRuntimeBrokerCredential } from './credentialVault.mjs';

const PROVIDER_METHODS = Object.freeze({
  start: 'start',
  stop: 'stop',
  restart: 'restart',
  health: 'health',
  install_agent: 'installAgent',
  collect_diagnostics: 'collectDiagnostics',
  destroy: 'destroy',
});

function safeErrorCode(error) {
  const candidate = error?.code;
  return typeof candidate === 'string' && /^[a-z0-9_:-]{1,100}$/.test(candidate)
    ? candidate : 'provider_operation_failed';
}

function loadTaskContext(db, taskId) {
  return db.prepare(`SELECT task.id AS task_id, task.runtime_id, task.action,
      runtime.tenant_id, runtime.state AS runtime_state, account.revoked_at
    FROM managed_runtime_tasks task
    JOIN managed_runtimes runtime ON runtime.id = task.runtime_id
    JOIN customer_broker_accounts account ON account.id = runtime.account_id
      AND account.tenant_id = runtime.tenant_id
    WHERE task.id = ?`).get(taskId) ?? null;
}

function assertTaskFence(db, { task, workerId, now }) {
  const current = db.prepare(`SELECT task.status, task.lease_owner, task.lease_token,
      task.lease_expires_at, runtime.state AS runtime_state, account.revoked_at
    FROM managed_runtime_tasks task
    JOIN managed_runtimes runtime ON runtime.id = task.runtime_id
    JOIN customer_broker_accounts account ON account.id = runtime.account_id
      AND account.tenant_id = runtime.tenant_id
    WHERE task.id = ? AND runtime.id = ?`).get(task.id, task.runtimeId);

  if (!current || current.status !== 'leased' || current.lease_owner !== workerId
    || current.lease_token !== task.leaseToken
    || !current.lease_expires_at || Date.parse(current.lease_expires_at) <= now) {
    const error = new Error('runtime_task_lease_lost');
    error.code = 'runtime_task_lease_lost';
    error.status = 409;
    throw error;
  }
  const cleanupOnly = task.action === 'stop' || task.action === 'destroy';
  const cleanupState = ['blocked', 'stopping', 'stopped'].includes(current.runtime_state);
  if (current.runtime_state === 'destroyed'
    || ((current.revoked_at || cleanupState) && !cleanupOnly)
    || (current.revoked_at && !['stop', 'destroy'].includes(task.action))) {
    const error = new Error('runtime_execution_fenced');
    error.code = 'runtime_execution_fenced';
    error.status = 409;
    throw error;
  }
}

function immutableProviderRuntime(runtime) {
  // Provider code is an isolation boundary: it may inspect this snapshot but must not
  // mutate the worker's in-memory view used for lease, identity and state fencing.
  return Object.freeze({ ...runtime });
}

function providerOperation(task, runtime) {
  return Object.freeze({
    idempotencyKey: `noads:${runtime.id}:${task.id}`,
    runtimeId: runtime.id,
    taskId: task.id,
    action: task.action,
    attempt: task.attemptCount,
    resourceTags: Object.freeze({
      managedBy: 'noads',
      runtimeId: runtime.id,
      taskId: task.id,
    }),
  });
}

function persistProvisionedInstance(db, { runtime, task, workerId, provisioned, now }) {
  if (!provisioned || typeof provisioned !== 'object' || Array.isArray(provisioned)
    || typeof provisioned.provider !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(provisioned.provider)
    || typeof provisioned.providerInstanceId !== 'string'
    || !/^[A-Za-z0-9._:-]{1,200}$/.test(provisioned.providerInstanceId)
    || (provisioned.region !== undefined && (typeof provisioned.region !== 'string'
      || !/^[A-Za-z0-9._:-]{1,100}$/.test(provisioned.region)))
    || Object.keys(provisioned).some(key => !['provider', 'providerInstanceId', 'region'].includes(key))) {
    const error = new Error('invalid_provider_provision_result');
    error.code = 'invalid_provider_provision_result';
    throw error;
  }
  const result = db.prepare(`UPDATE managed_runtimes
    SET provider = ?, provider_instance_id = ?, region = ?, updated_at = ?
    WHERE id = ? AND tenant_id = ? AND state = 'provisioning'
      AND EXISTS (
        SELECT 1 FROM managed_runtime_tasks task
        JOIN customer_broker_accounts account ON account.id = ?
          AND account.tenant_id = ?
        WHERE task.id = ? AND task.runtime_id = managed_runtimes.id
          AND task.status = 'leased' AND task.lease_owner = ?
          AND task.lease_token = ? AND task.lease_expires_at > ?
          AND account.revoked_at IS NULL
      )`).run(
    provisioned.provider, provisioned.providerInstanceId, provisioned.region ?? null,
    new Date(now).toISOString(), runtime.id, runtime.tenantId,
    runtime.accountId, runtime.tenantId, task.id, workerId, task.leaseToken,
    new Date(now).toISOString(),
  );
  if (Number(result.changes) !== 1) {
    const error = new Error('runtime_execution_fenced');
    error.code = 'runtime_execution_fenced';
    error.status = 409;
    throw error;
  }
}

async function invokeTask({ db, provider, task, workerId, credentialKey, now }) {
  const context = loadTaskContext(db, task.id);
  if (!context) throw Object.assign(new Error('runtime_task_context_missing'), { code: 'runtime_task_context_missing' });
  const runtime = getManagedRuntime(db, { tenantId: context.tenant_id, runtimeId: task.runtimeId });
  if (!runtime) throw Object.assign(new Error('runtime_not_found'), { code: 'runtime_not_found' });

  const fence = () => assertTaskFence(db, { task, workerId, now: now() });
  const operation = providerOperation(task, runtime);
  fence();

  if (task.action === 'provision' && runtime.state === 'requested') {
    transitionManagedRuntime(db, {
      tenantId: runtime.tenantId, runtimeId: runtime.id,
      toState: 'provisioning', expectedState: 'requested', now: now(),
    });
  }

  const providerRuntime = immutableProviderRuntime(getManagedRuntime(db, {
    tenantId: runtime.tenantId, runtimeId: runtime.id,
  }));

  if (task.action === 'provision') {
    if (!credentialKey) throw Object.assign(new Error('broker_credentials_key_missing'), { code: 'broker_credentials_key_missing' });
    // Recover a provider-accepted create before attempting another create. The adapter
    // must query by the stable idempotency key and verify exact NoAds ownership tags.
    const recovered = await provider.findProvisionedResource({ runtime: providerRuntime, operation, assertActive: fence });
    fence();
    const provisioned = recovered ?? await provider.provision({ runtime: providerRuntime, operation, assertActive: fence });
    fence();
    persistProvisionedInstance(db, { runtime, task, workerId, provisioned, now: now() });
    const provisionedRuntime = getManagedRuntime(db, { tenantId: runtime.tenantId, runtimeId: runtime.id });
    await withRuntimeBrokerCredential(db, {
      key: credentialKey, tenantId: runtime.tenantId, runtimeId: runtime.id,
      taskId: task.id, leaseToken: task.leaseToken, workerId, now: now(),
      useCredential: credential => provider.injectSecret({ runtime: immutableProviderRuntime(provisionedRuntime), provisioned, operation, credential, assertActive: fence }),
    });
    fence();
    return;
  }

  if (task.action === 'inject_secret') {
    if (!credentialKey) throw Object.assign(new Error('broker_credentials_key_missing'), { code: 'broker_credentials_key_missing' });
    await withRuntimeBrokerCredential(db, {
      key: credentialKey, tenantId: runtime.tenantId, runtimeId: runtime.id,
      taskId: task.id, leaseToken: task.leaseToken, workerId, now: now(),
      useCredential: credential => provider.injectSecret({ runtime: providerRuntime, operation, credential, assertActive: fence }),
    });
    fence();
    return;
  }

  if (task.action === 'health') {
    const report = await provider.health({ runtime: providerRuntime, operation, assertActive: fence });
    fence();
    applyManagedRuntimeHealthReport(db, {
      tenantId: runtime.tenantId,
      runtimeId: runtime.id,
      taskId: task.id,
      leaseToken: task.leaseToken,
      workerId,
      expectedState: runtime.state,
      expectedUpdatedAt: runtime.updatedAt,
      expectedProviderInstanceId: runtime.providerInstanceId,
      report,
      now: now(),
    });
    fence();
    return;
  }

  const method = PROVIDER_METHODS[task.action];
  if (!method) throw Object.assign(new Error('unsupported_runtime_task_action'), { code: 'unsupported_runtime_task_action' });
  await provider[method]({ runtime: providerRuntime, operation, assertActive: fence });
  fence();
}

/**
 * Executes at most one durable runtime task. Provider calls receive only safe runtime
 * metadata. Broker secrets are supplied solely to injectSecret through the vault callback.
 * Providers must call assertActive immediately before any irreversible remote operation.
 */
export async function runNextManagedRuntimeTask({
  db, provider, workerId, credentialKey, now = () => Date.now(),
  leaseMs = 30_000, retryDelayMs = 5_000,
}) {
  assertRuntimeProvider(provider);
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  const claimedAt = now();
  const task = claimManagedRuntimeTask(db, { workerId, now: claimedAt, leaseMs });
  if (!task) return { status: 'idle' };

  try {
    await invokeTask({ db, provider, task, workerId, credentialKey, now });
    completeManagedRuntimeTask(db, { taskId: task.id, leaseToken: task.leaseToken, now: now() });
    return { status: 'succeeded', taskId: task.id, action: task.action };
  } catch (error) {
    if (error?.code === 'runtime_task_lease_lost') {
      return { status: 'fenced', taskId: task.id, action: task.action };
    }
    try {
      const failed = failManagedRuntimeTask(db, {
        taskId: task.id, leaseToken: task.leaseToken,
        errorCode: safeErrorCode(error), retryDelayMs, now: now(),
      });
      return { status: failed.status, taskId: task.id, action: task.action,
        errorCode: failed.lastErrorCode };
    } catch (leaseError) {
      if (leaseError?.code === 'runtime_task_lease_lost') {
        return { status: 'fenced', taskId: task.id, action: task.action };
      }
      throw leaseError;
    }
  }
}
