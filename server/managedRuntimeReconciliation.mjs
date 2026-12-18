const MAX_INVENTORY_ITEMS = 1000;

function invalidInventory() {
  const error = new Error('invalid_provider_inventory');
  error.code = 'invalid_provider_inventory';
  return error;
}

function validateResource(resource) {
  if (!resource || typeof resource !== 'object' || Array.isArray(resource)
    || Object.keys(resource).some(key => !['provider', 'providerInstanceId', 'region', 'resourceTags'].includes(key))
    || typeof resource.provider !== 'string' || !/^[a-z0-9_-]{2,40}$/.test(resource.provider)
    || typeof resource.providerInstanceId !== 'string'
    || !/^[A-Za-z0-9._:-]{1,200}$/.test(resource.providerInstanceId)
    || (resource.region !== undefined && (typeof resource.region !== 'string'
      || !/^[A-Za-z0-9._:-]{1,100}$/.test(resource.region)))
    || !resource.resourceTags || typeof resource.resourceTags !== 'object'
    || Array.isArray(resource.resourceTags)
    || Object.keys(resource.resourceTags).length !== 3
    || resource.resourceTags.managedBy !== 'noads'
    || typeof resource.resourceTags.runtimeId !== 'string'
    || !/^[0-9a-f-]{36}$/i.test(resource.resourceTags.runtimeId)
    || typeof resource.resourceTags.taskId !== 'string'
    || !/^[0-9a-f-]{36}$/i.test(resource.resourceTags.taskId)) {
    throw invalidInventory();
  }
  return {
    provider: resource.provider,
    providerInstanceId: resource.providerInstanceId,
    region: resource.region ?? null,
    runtimeId: resource.resourceTags.runtimeId,
    taskId: resource.resourceTags.taskId,
  };
}

/**
 * Read-only comparison of provider inventory against NoAds runtime/task ownership.
 * The adapter must return only resources carrying the exact NoAds management marker.
 * This function never adopts, updates, stops, or deletes provider resources.
 */
export async function inspectManagedRuntimeInventory({ db, provider }) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('database is required');
  if (!provider || typeof provider.listManagedResources !== 'function') {
    throw new TypeError('provider.listManagedResources is required');
  }
  const inventory = await provider.listManagedResources({
    managedBy: 'noads',
    limit: MAX_INVENTORY_ITEMS,
  });
  if (!Array.isArray(inventory) || inventory.length > MAX_INVENTORY_ITEMS) {
    throw invalidInventory();
  }

  const seen = new Set();
  const resources = inventory.map(item => {
    const resource = validateResource(item);
    const identity = resource.provider + ':' + resource.providerInstanceId;
    const duplicate = seen.has(identity);
    seen.add(identity);

    const owner = db.prepare(`SELECT runtime.id AS runtime_id, runtime.state AS runtime_state,
        runtime.provider AS stored_provider, runtime.provider_instance_id AS stored_instance_id,
        task.id AS task_id, task.action AS task_action, task.status AS task_status
      FROM managed_runtimes runtime
      JOIN managed_runtime_tasks task ON task.id = ?
        AND task.runtime_id = runtime.id
      WHERE runtime.id = ?`).get(resource.taskId, resource.runtimeId);

    let classification;
    if (duplicate) classification = 'duplicate_inventory_entry';
    else if (!owner || owner.task_action !== 'provision') classification = 'untracked_managed_resource';
    else if (owner.stored_instance_id
      && (owner.stored_provider !== resource.provider || owner.stored_instance_id !== resource.providerInstanceId)) {
      classification = 'runtime_identity_conflict';
    } else if (!owner.stored_instance_id && owner.runtime_state === 'provisioning'
      && ['queued', 'leased', 'failed'].includes(owner.task_status)) {
      classification = 'recoverable_provision_candidate';
    } else if (owner.stored_provider === resource.provider
      && owner.stored_instance_id === resource.providerInstanceId) {
      classification = 'matched';
    } else {
      classification = 'state_conflict';
    }

    return {
      provider: resource.provider,
      providerInstanceId: resource.providerInstanceId,
      region: resource.region,
      runtimeId: resource.runtimeId,
      taskId: resource.taskId,
      classification,
    };
  });

  const counts = resources.reduce((result, resource) => {
    result[resource.classification] = (result[resource.classification] ?? 0) + 1;
    return result;
  }, {});
  return Object.freeze({
    readOnly: true,
    inspected: resources.length,
    counts: Object.freeze(counts),
    resources: Object.freeze(resources.map(resource => Object.freeze(resource))),
  });
}
