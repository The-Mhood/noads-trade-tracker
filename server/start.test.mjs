import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadLocalEnvFile, readConfig } from './start.mjs';

const base = { BROKER_CREDENTIALS_KEY: 'a'.repeat(64), WEBHOOK_TOKEN: 'webhook-secret-that-is-32-characters-minimum', ADMIN_TOKEN: 'admin-secret-that-is-32-characters-minimum' };
test('runtime config applies local-safe defaults and reads database path', () => {
  assert.deepEqual(readConfig(base), { webhookToken: base.WEBHOOK_TOKEN, adminToken: base.ADMIN_TOKEN, customerRegistrationToken: undefined, brokerCredentialsKey: base.BROKER_CREDENTIALS_KEY, appOrigins: ['http://127.0.0.1:5173', 'http://localhost:5173'], port: 8787, host: '127.0.0.1', dbPath: './app.sqlite', bridgeBaseUrl: 'http://127.0.0.1:8788', bridgeEnrollmentToken: undefined });
  assert.deepEqual(readConfig({ ...base, PORT: '9000', HOST: '0.0.0.0', APP_DB_PATH: '/data/app.sqlite', BRIDGE_BASE_URL: 'https://bridge.example.com', BRIDGE_ENROLLMENT_TOKEN: 'bridge-enrollment-secret-that-is-long-enough', CUSTOMER_REGISTRATION_TOKEN: 'customer-registration-secret-is-long-enough', APP_ORIGINS: 'https://app.example.com' }),
    { webhookToken: base.WEBHOOK_TOKEN, adminToken: base.ADMIN_TOKEN, customerRegistrationToken: 'customer-registration-secret-is-long-enough', brokerCredentialsKey: base.BROKER_CREDENTIALS_KEY, appOrigins: ['https://app.example.com'], port: 9000, host: '0.0.0.0', dbPath: '/data/app.sqlite', bridgeBaseUrl: 'https://bridge.example.com', bridgeEnrollmentToken: 'bridge-enrollment-secret-that-is-long-enough' });
});
test('runtime config fails closed for missing secrets and invalid port', () => {
  assert.throws(() => readConfig({ ADMIN_TOKEN: base.ADMIN_TOKEN }), /WEBHOOK_TOKEN/);
  assert.throws(() => readConfig({ ...base, PORT: '0' }), /PORT/);
  assert.throws(() => readConfig({ ...base, PORT: '65536' }), /PORT/);
  assert.throws(() => readConfig({ ...base, APP_DB_PATH: '' }), /APP_DB_PATH/);
  assert.throws(() => readConfig({ ...base, CUSTOMER_REGISTRATION_TOKEN: 'too-short' }), /CUSTOMER_REGISTRATION_TOKEN/);
  assert.throws(() => readConfig({ ...base, BROKER_CREDENTIALS_KEY: 'bad' }), /BROKER_CREDENTIALS_KEY/);
  assert.throws(() => readConfig({ ...base, APP_ORIGINS: 'not-an-origin' }), /APP_ORIGINS/);
});


test('local env file loads missing variables but preserves shell overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'noads-env-test-'));
  const filePath = join(dir, '.env');
  const suffix = randomUUID().replaceAll('-', '').toUpperCase();
  const fileKey = `NOADS_ENV_FILE_VALUE_${suffix}`;
  const overrideKey = `NOADS_ENV_FILE_OVERRIDE_${suffix}`;
  const originalFileValue = process.env[fileKey];
  const originalOverrideValue = process.env[overrideKey];
  t.after(async () => {
    if (originalFileValue === undefined) delete process.env[fileKey];
    else process.env[fileKey] = originalFileValue;
    if (originalOverrideValue === undefined) delete process.env[overrideKey];
    else process.env[overrideKey] = originalOverrideValue;
    await rm(dir, { recursive: true, force: true });
  });

  delete process.env[fileKey];
  process.env[overrideKey] = 'shell-value';
  await writeFile(filePath, `${fileKey}=loaded-from-file\n${overrideKey}=file-value\n`);
  assert.equal(loadLocalEnvFile(filePath), true);
  assert.equal(process.env[fileKey], 'loaded-from-file');
  assert.equal(process.env[overrideKey], 'shell-value');
  assert.equal(loadLocalEnvFile(join(dir, 'missing.env')), false);
});
