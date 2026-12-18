import {
  claimManagedRuntimeTask,
  completeManagedRuntimeTask,
  failManagedRuntimeTask,
  getManagedRuntime,
  transitionManagedRuntime,
  assertRuntimeProvider,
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

async function invokeTask({ db, provider, task, workerId, credentialKey, now }) {
  const context = loadTaskContext(db, task.id);
  if (!context) throw Object.assign(new Error('runtime_task_context_missing'), { code: 'runtime_task_context_missing' });
  const runtime = getManagedRuntime(db, { tenantId: context.tenant_id, runtimeId: task.runtimeId });
  if (!runtime) throw Object.assign(new Error('runtime_not_found'), { code: 'runtime_not_found' });

  const fence = () => assertTaskFence(db, { task, workerId, now: now() });
  fence();

  if (task.action === 'provision' && runtime.state === 'requested') {
    transitionManagedRuntime(db, {
      tenantId: runtime.tenantId, runtimeId: runtime.id,
      toState: 'provisioning', expectedState: 'requested', now: now(),
    });
  }

  if (task.action === 'provision') {
    if (!credentialKey) throw Object.assign(new Error('broker_credentials_key_missing'), { code: 'broker_credentials_key_missing' });
    const provisioned = await provider.provision({ runtime });
    fence();
    await withRuntimeBrokerCredential(db, {
      key: credentialKey, tenantId: runtime.tenantId, runtimeId: runtime.id,
      taskId: task.id, leaseToken: task.leaseToken, workerId, now: now(),
      useCredential: credential => provider.injectSecret({ runtime, provisioned, credential, assertActive: fence }),
    });
    fence();
    return;
  }

  if (task.action === 'inject_secret') {
    if (!credentialKey) throw Object.assign(new Error('broker_credentials_key_missing'), { code: 'broker_credentials_key_missing' });
    await withRuntimeBrokerCredential(db, {
      key: credentialKey, tenantId: runtime.tenantId, runtimeId: runtime.id,
      taskId: task.id, leaseToken: task.leaseToken, workerId, now: now(),
      useCredential: credential => provider.injectSecret({ runtime, credential, assertActive: fence }),
    });
    fence();
    return;
  }

  const method = PROVIDER_METHODS[task.action];
  if (!method) throw Object.assign(new Error('unsupported_runtime_task_action'), { code: 'unsupported_runtime_task_action' });
  await provider[method]({ runtime, assertActive: fence });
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
