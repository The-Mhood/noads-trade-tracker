import test from 'node:test';
import assert from 'node:assert/strict';
import { runManagedRuntimeWorkerLoop } from './managedRuntimeWorkerService.mjs';

function abortController() { return new AbortController(); }

test('worker service polls serially, counts outcomes, and exits on abort', async () => {
  const controller = abortController();
  const statuses = ['succeeded', 'fenced', 'queued', 'idle'];
  const seen = [];
  const summary = await runManagedRuntimeWorkerLoop({
    db: {}, provider: {}, workerId: 'service-worker', signal: controller.signal,
    execute: async args => {
      seen.push(args.workerId);
      return { status: statuses.shift() ?? 'idle' };
    },
    wait: async (_delay, signal) => { assert.equal(signal, controller.signal); controller.abort(); },
    wait: async (_delay, signal) => { assert.equal(signal, controller.signal); controller.abort(); },
  });
  assert.equal(seen.length, 4);
  assert.deepEqual(summary, {
    executed: 3, succeeded: 1, failed: 1, fenced: 1, idlePolls: 1, loopErrors: 0,
  });
});

test('worker service waits between idle polls and stops cleanly during the wait', async () => {
  const controller = abortController();
  let calls = 0;
  const summary = await runManagedRuntimeWorkerLoop({
    db: {}, provider: {}, workerId: 'service-worker', signal: controller.signal,
    execute: async () => { calls += 1; return { status: 'idle' }; },
    wait: async (delay, signal) => {
      assert.equal(delay, 250);
      assert.equal(signal.aborted, false);
      controller.abort();
    },
    idleDelayMs: 250,
  });
  assert.equal(calls, 1);
  assert.equal(summary.idlePolls, 1);
});

test('worker service backs off after loop errors and keeps error callbacks isolated', async () => {
  const controller = abortController();
  let attempts = 0;
  let observed = 0;
  const summary = await runManagedRuntimeWorkerLoop({
    db: {}, provider: {}, workerId: 'service-worker', signal: controller.signal,
    execute: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('synthetic database failure');
      controller.abort();
      return { status: 'succeeded' };
    },
    wait: async delay => { assert.equal(delay, 500); },
    onError: () => { observed += 1; throw new Error('logger failure'); },
    errorDelayMs: 500,
  });
  assert.equal(observed, 1);
  assert.equal(summary.loopErrors, 1);
  assert.equal(summary.succeeded, 0);
});

test('worker service validates polling delays and requires an abort signal', async () => {
  await assert.rejects(() => runManagedRuntimeWorkerLoop({
    db: {}, provider: {}, workerId: 'worker', signal: new AbortController().signal,
    idleDelayMs: 20,
  }), /idleDelayMs/);
  await assert.rejects(() => runManagedRuntimeWorkerLoop({
    db: {}, provider: {}, workerId: 'worker',
  }), /AbortSignal/);
});
