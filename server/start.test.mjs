import test from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from './start.mjs';

const base = { WEBHOOK_TOKEN: 'webhook-secret-that-is-32-characters-minimum', ADMIN_TOKEN: 'admin-secret-that-is-32-characters-minimum' };
test('runtime config applies local-safe defaults and reads database path', () => {
  assert.deepEqual(readConfig(base), { webhookToken: base.WEBHOOK_TOKEN, adminToken: base.ADMIN_TOKEN, port: 8787, host: '127.0.0.1', dbPath: './app.sqlite' });
  assert.deepEqual(readConfig({ ...base, PORT: '9000', HOST: '0.0.0.0', APP_DB_PATH: '/data/app.sqlite' }),
    { webhookToken: base.WEBHOOK_TOKEN, adminToken: base.ADMIN_TOKEN, port: 9000, host: '0.0.0.0', dbPath: '/data/app.sqlite' });
});
test('runtime config fails closed for missing secrets and invalid port', () => {
  assert.throws(() => readConfig({ ADMIN_TOKEN: base.ADMIN_TOKEN }), /WEBHOOK_TOKEN/);
  assert.throws(() => readConfig({ ...base, PORT: '0' }), /PORT/);
  assert.throws(() => readConfig({ ...base, PORT: '65536' }), /PORT/);
  assert.throws(() => readConfig({ ...base, APP_DB_PATH: '' }), /APP_DB_PATH/);
});
