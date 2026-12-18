import { runNextManagedRuntimeTask } from './managedRuntimeWorker.mjs';

const MAX_DELAY_MS = 60_000;

function validateDelay(value, name) {
  if (!Number.isInteger(value) || value < 100 || value > MAX_DELAY_MS) {
    throw new TypeError(`${name} must be an integer from 100 to ${MAX_DELAY_MS}`);
  }
}

function waitForNextPoll(delayMs, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, delayMs);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/**
 * Serial polling service around the durable one-task executor.
 * The host owns DB/provider construction and supplies an AbortSignal for graceful stop.
 * An in-flight provider call is awaited; providers must enforce the task fence themselves.
 */
export async function runManagedRuntimeWorkerLoop({
  db, provider, workerId, credentialKey, signal,
  idleDelayMs = 1_000, errorDelayMs = 2_000,
  execute = runNextManagedRuntimeTask, wait = waitForNextPoll, onError,
}) {
  validateDelay(idleDelayMs, 'idleDelayMs');
  validateDelay(errorDelayMs, 'errorDelayMs');
  if (!signal || typeof signal.aborted !== 'boolean'
    || typeof signal.addEventListener !== 'function'
    || typeof signal.removeEventListener !== 'function') {
    throw new TypeError('signal must be an AbortSignal');
  }
  if (typeof execute !== 'function' || typeof wait !== 'function') {
    throw new TypeError('execute and wait must be functions');
  }
  if (onError !== undefined && typeof onError !== 'function') {
    throw new TypeError('onError must be a function');
  }

  const summary = { executed: 0, succeeded: 0, failed: 0, fenced: 0, idlePolls: 0, loopErrors: 0 };
  while (!signal.aborted) {
    try {
      const result = await execute({ db, provider, workerId, credentialKey });
      if (signal.aborted) break;
      if (result.status === 'idle') {
        summary.idlePolls += 1;
        await wait(idleDelayMs, signal);
        continue;
      }
      summary.executed += 1;
      if (result.status === 'succeeded') summary.succeeded += 1;
      else if (result.status === 'fenced') summary.fenced += 1;
      else summary.failed += 1;
    } catch (error) {
      summary.loopErrors += 1;
      try { onError?.(error); } catch { /* Logging must not terminate the worker loop. */ }
      if (!signal.aborted) await wait(errorDelayMs, signal);
    }
  }
  return summary;
}
