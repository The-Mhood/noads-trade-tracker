import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.mjs';
import { createBridge } from '../bridge/server.mjs';
import { decryptCredential } from './credentialVault.mjs';
import { requestManagedRuntime } from './managedRuntime.mjs';

const WEBHOOK = 'test-webhook-token-that-is-at-least-32-chars';
const ADMIN = 'test-admin-token-that-is-at-least-32-characters';
const CUSTOMER_REGISTRATION = 'test-customer-registration-token-at-least-32-chars';
const BROKER_KEY = 'b'.repeat(64);
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'noads-app-test-'));
  const app = createApp({ dbPath: join(dir, 'app.sqlite'), webhookToken: WEBHOOK, adminToken: ADMIN, customerRegistrationToken: CUSTOMER_REGISTRATION, brokerCredentialsKey: BROKER_KEY, now: () => 1760000000000 });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const request = (path, { method = 'GET', token, body, cookie, origin, registrationToken } = {}) => fetch(base + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}), ...(registrationToken ? { 'x-customer-registration-token': registrationToken } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { request, app };
}


test('customer registration, login, session and logout use tenant-bound server-side sessions', async t => {
  const { request, app } = await fixture(t);
  const origin = 'http://127.0.0.1:5173';
  const registration = await request('/v1/auth/register', {
    method: 'POST',
    origin,
    registrationToken: CUSTOMER_REGISTRATION,
    body: { email: 'Owner@Example.com', password: 'a-long-test-password-123', tenantName: 'Owner Workspace' },
  });
  assert.equal(registration.status, 201);
  const registered = await registration.json();
  assert.equal(registered.user.email, 'owner@example.com');
  assert.equal(registered.user.role, 'owner');
  assert.equal(registered.tenant.name, 'Owner Workspace');
  assert.equal(Object.hasOwn(registered, 'password'), false);
  const cookieHeader = registration.headers.get('set-cookie');
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /Secure/);
  assert.match(cookieHeader, /SameSite=Strict/);
  const cookie = cookieHeader.split(';')[0];
  const sessionRow = app.db.prepare('SELECT token_hash FROM customer_sessions').get();
  assert.ok(sessionRow);
  assert.notEqual(sessionRow.token_hash, cookie.split('=')[1]);

  const sessionResponse = await request('/v1/auth/session', { cookie });
  assert.equal(sessionResponse.status, 200);
  const session = await sessionResponse.json();
  assert.equal(session.user.id, registered.user.id);
  assert.equal(session.tenant.id, registered.tenant.id);
  assert.equal(Object.hasOwn(session.user, 'password_hash'), false);

  const wrongLogin = await request('/v1/auth/login', {
    method: 'POST', origin,
    body: { email: 'owner@example.com', password: 'incorrect-password' },
  });
  assert.equal(wrongLogin.status, 401);
  assert.equal((await wrongLogin.json()).error, 'invalid_credentials');

  const login = await request('/v1/auth/login', {
    method: 'POST', origin,
    body: { email: 'OWNER@example.com', password: 'a-long-test-password-123' },
  });
  assert.equal(login.status, 200);
  const loginCookie = login.headers.get('set-cookie').split(';')[0];
  assert.notEqual(loginCookie, cookie);

  const duplicate = await request('/v1/auth/register', {
    method: 'POST', origin, registrationToken: CUSTOMER_REGISTRATION,
    body: { email: 'owner@example.com', password: 'another-long-password-123', tenantName: 'Duplicate' },
  });
  assert.equal(duplicate.status, 409);

  const blockedOrigin = await request('/v1/auth/logout', { method: 'POST', origin: 'https://attacker.example', cookie });
  assert.equal(blockedOrigin.status, 403);

  const logout = await request('/v1/auth/logout', { method: 'POST', origin, cookie });
  assert.equal(logout.status, 200);
  assert.equal((await logout.json()).loggedOut, true);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await request('/v1/auth/session', { cookie })).status, 401);
  assert.equal((await request('/v1/auth/session', { cookie: loginCookie })).status, 200);
});

test('customer registration is gated by an invite token and valid browser origin', async t => {
  const { request } = await fixture(t);
  const body = { email: 'new@example.com', password: 'a-long-test-password-123', tenantName: 'New Workspace' };
  assert.equal((await request('/v1/auth/register', { method: 'POST', origin: 'http://127.0.0.1:5173', body })).status, 401);
  assert.equal((await request('/v1/auth/register', { method: 'POST', registrationToken: CUSTOMER_REGISTRATION, body })).status, 403);
  assert.equal((await request('/v1/auth/register', {
    method: 'POST', origin: 'http://127.0.0.1:5173', registrationToken: CUSTOMER_REGISTRATION,
    body: { ...body, password: 'short' },
  })).status, 400);
});

test('customer broker accounts are encrypted, tenant-isolated, and revocable', async t => {
  const { request, app } = await fixture(t);
  const origin = 'http://127.0.0.1:5173';
  async function register(email, tenantName) {
    const response = await request('/v1/auth/register', { method: 'POST', origin,
      registrationToken: CUSTOMER_REGISTRATION,
      body: { email, password: 'a-long-test-password-123', tenantName } });
    assert.equal(response.status, 201);
    return { data: await response.json(), cookie: response.headers.get('set-cookie').split(';')[0] };
  }
  const first = await register('first@example.com', 'First tenant');
  const second = await register('second@example.com', 'Second tenant');
  const create = await request('/v1/customer/accounts', { method: 'POST', origin, cookie: first.cookie,
    body: { label: 'Primary demo', accountKind: 'demo', brokerServer: 'Broker-Demo', login: '12345678', password: 'synthetic-broker-password' } });
  assert.equal(create.status, 201);
  const created = await create.json();
  const runtime = requestManagedRuntime(app.db, { tenantId: first.data.tenant.id, accountId: created.account.id, now: 1760000000000 });
  assert.equal(created.account.status, 'credentials_saved');
  assert.equal(JSON.stringify(created).includes('synthetic-broker-password'), false);
  const stored = app.db.prepare('SELECT * FROM customer_broker_accounts WHERE id = ?').get(created.account.id);
  assert.notEqual(stored.credential_ciphertext, 'synthetic-broker-password');
  assert.equal(stored.tenant_id, first.data.tenant.id);
  assert.equal(stored.credential_version, 1);
  assert.equal(decryptCredential(BROKER_KEY, { version: 1, nonce: stored.credential_nonce, ciphertext: stored.credential_ciphertext, tag: stored.credential_tag }, { tenantId: first.data.tenant.id, accountId: created.account.id }), 'synthetic-broker-password');
  assert.throws(() => decryptCredential(BROKER_KEY, { version: 1, nonce: stored.credential_nonce, ciphertext: stored.credential_ciphertext, tag: stored.credential_tag }, { tenantId: second.data.tenant.id, accountId: created.account.id }));
  assert.equal(JSON.stringify(stored).includes('synthetic-broker-password'), false);
  const ownList = await request('/v1/customer/accounts', { cookie: first.cookie });
  assert.equal((await ownList.json()).accounts.length, 1);
  const otherList = await request('/v1/customer/accounts', { cookie: second.cookie });
  assert.equal((await otherList.json()).accounts.length, 0);
  const crossTenantDelete = await request('/v1/customer/accounts/' + created.account.id, { method: 'DELETE', origin, cookie: second.cookie });
  assert.equal(crossTenantDelete.status, 404);
  const revoked = await request('/v1/customer/accounts/' + created.account.id, { method: 'DELETE', origin, cookie: first.cookie });
  assert.equal(revoked.status, 200);
  const after = app.db.prepare('SELECT revoked_at, credential_nonce, credential_ciphertext, credential_tag FROM customer_broker_accounts WHERE id = ?').get(created.account.id);
  assert.ok(after.revoked_at);
  assert.equal(after.credential_nonce, null);
  assert.equal(after.credential_ciphertext, null);
  assert.equal(after.credential_tag, null);
  const fenced = app.db.prepare('SELECT state, broker_connected, failure_code FROM managed_runtimes WHERE id = ?').get(runtime.id);
  assert.equal(fenced.state, 'blocked');
  assert.equal(fenced.broker_connected, 0);
  assert.equal(fenced.failure_code, 'account_revoked');
  const cancelledTask = app.db.prepare('SELECT status FROM managed_runtime_tasks WHERE runtime_id = ?').get(runtime.id);
  assert.equal(cancelledTask.status, 'cancelled');
});

test('customer broker account mutations require an allowed origin and session', async t => {
  const { request } = await fixture(t);
  assert.equal((await request('/v1/customer/accounts', { method: 'POST', origin: 'https://attacker.example', body: {} })).status, 403);
  assert.equal((await request('/v1/customer/accounts', { method: 'POST', origin: 'http://127.0.0.1:5173', body: {} })).status, 401);
});

test('health reports service without secrets', async t => {
  const { request } = await fixture(t);
  const response = await request('/health');
  assert.equal(response.status, 200);
  assert.equal((await response.json()).service, 'noads-trade-tracker-api');
});

test('webhook route stores signal, dedupes replay, and admin can list it', async t => {
  const { request } = await fixture(t);
  const body = { v: 1, action: 'buy', symbol: 'BTCUSDT', entry: '100', sl: '90', tp: '120' };
  assert.equal((await request('/v1/webhooks/tradingview', { method: 'POST', body })).status, 401);
  assert.equal((await request('/v1/webhooks/tradingview/not-a-valid-token', { method: 'POST', body })).status, 401);
  const tradingViewUrl = `/v1/webhooks/tradingview/${WEBHOOK}`;
  const accepted = await request(tradingViewUrl, { method: 'POST', body });
  assert.equal(accepted.status, 202);
  const acceptedBody = await accepted.json();
  assert.equal((await request(tradingViewUrl, { method: 'POST', body })).status, 200);
  assert.equal((await request('/v1/signals')).status, 401);
  const listing = await request('/v1/signals', { token: ADMIN });
  assert.equal(listing.status, 200);
  const signals = (await listing.json()).signals;
  assert.equal(signals.length, 1);
  assert.equal(signals[0].id, acceptedBody.signalId);
  assert.equal(signals[0].instruction.stopLoss, 90);
  assert.equal((await request('/v1/summary')).status, 401);
  const summaryResponse = await request('/v1/summary', { token: ADMIN });
  assert.equal(summaryResponse.status, 200);
  const summary = await summaryResponse.json();
  assert.deepEqual(summary.totals, { signals: 1, auditEvents: 2 });
  assert.deepEqual(summary.signalsByStatus, { received: 1 });
  assert.deepEqual(summary.auditEventsByType, { signal_duplicate: 1, signal_received: 1 });
  assert.equal(summary.execution, 'disabled');
  assert.equal((await request('/v1/audit')).status, 401);
  const audit = await request('/v1/audit?limit=10', { token: ADMIN });
  assert.equal(audit.status, 200);
  const events = (await audit.json()).events;
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'signal_duplicate');
  assert.equal(events[1].type, 'signal_received');
  assert.equal(events[0].signalId, acceptedBody.signalId);
});

test('admin signal detail is authenticated and limit is bounded', async t => {
  const { request } = await fixture(t);
  const body = { v: 1, action: 'sell', symbol: 'EURUSD', sl: '1.2' };
  const accepted = await request('/v1/webhooks/tradingview', { method: 'POST', token: WEBHOOK, body });
  const signalId = (await accepted.json()).signalId;
  assert.equal((await request(`/v1/signals/${signalId}`)).status, 401);
  const detail = await request(`/v1/signals/${signalId}`, { token: ADMIN });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).rawPayload, JSON.stringify(body));
  assert.equal((await request('/v1/signals?limit=101', { token: ADMIN })).status, 400);
});

test('admin runtime inventory and health-check request are authenticated and secret-free', async t => {
  const { request, app } = await fixture(t);
  const origin = 'http://127.0.0.1:5173';
  const registration = await request('/v1/auth/register', {
    method: 'POST', origin, registrationToken: CUSTOMER_REGISTRATION,
    body: {
      email: 'runtime-operator-test@example.com',
      password: 'a-long-test-password-123',
      tenantName: 'Runtime Test',
    },
  });
  assert.equal(registration.status, 201);
  const registered = await registration.json();
  const cookie = registration.headers.get('set-cookie').split(';')[0];
  const accountResponse = await request('/v1/customer/accounts', {
    method: 'POST', origin, cookie,
    body: {
      label: 'Synthetic demo',
      accountKind: 'demo',
      brokerServer: 'Broker-Demo',
      login: '12345678',
      password: 'synthetic-health-endpoint-password',
    },
  });
  assert.equal(accountResponse.status, 201);
  const account = (await accountResponse.json()).account;
  const runtime = requestManagedRuntime(app.db, {
    tenantId: registered.tenant.id, accountId: account.id, now: 1760000000000,
  });

  app.db.prepare(`UPDATE managed_runtimes SET state='disconnected',
    provider='synthetic', provider_instance_id='operator-test-instance',
    region='test-region', updated_at=? WHERE id=?`)
    .run(new Date(1760000000000).toISOString(), runtime.id);
  app.db.prepare(`UPDATE managed_runtime_tasks SET status='succeeded',
    completed_at=?, updated_at=? WHERE runtime_id=? AND action='provision'`)
    .run(new Date(1760000000000).toISOString(), new Date(1760000000000).toISOString(), runtime.id);

  assert.equal((await request('/v1/admin/managed-runtimes')).status, 401);
  const inventoryResponse = await request('/v1/admin/managed-runtimes?limit=10', { token: ADMIN });
  assert.equal(inventoryResponse.status, 200);
  const inventory = await inventoryResponse.json();
  assert.equal(inventory.inspected, 1);
  assert.equal(inventory.runtimes[0].runtimeId, runtime.id);
  assert.equal(inventory.runtimes[0].recovery.recommendation, 'health_check');
  assert.equal(inventory.runtimes[0].latestTask.action, 'provision');
  assert.equal(JSON.stringify(inventory).includes('synthetic-health-endpoint-password'), false);
  assert.equal(JSON.stringify(inventory).includes('credential_ciphertext'), false);
  assert.equal((await request('/v1/admin/managed-runtimes?limit=101', { token: ADMIN })).status, 400);

  const healthPath = '/v1/admin/managed-runtimes/' + runtime.id + '/health-check';
  assert.equal((await request(healthPath, { method: 'POST' })).status, 401);
  const queued = await request(healthPath, { method: 'POST', token: ADMIN });
  assert.equal(queued.status, 202);
  const first = await queued.json();
  assert.equal(first.status, 'queued');
  assert.equal(first.taskAction, 'health');
  const repeated = await request(healthPath, { method: 'POST', token: ADMIN });
  assert.equal(repeated.status, 200);
  const second = await repeated.json();
  assert.equal(second.status, 'already_active');
  assert.equal(second.taskId, first.taskId);
  assert.equal(app.db.prepare(`SELECT COUNT(*) AS count FROM managed_runtime_tasks
    WHERE runtime_id=? AND action='health'`).get(runtime.id).count, 1);
});

test('internal managed runtime inventory is read-only through the customer API', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'noads-managed-runtime-'));
  const bridgeToken = 'test-bridge-enrollment-secret-at-least-32-chars';
  const now = () => 1760000000000;
  const bridge = createBridge({ dbPath: join(dir, 'bridge.sqlite'), enrollmentToken: bridgeToken, now });
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  const bridgeBaseUrl = `http://127.0.0.1:${bridge.server.address().port}`;
  const app = createApp({
    dbPath: join(dir, 'app.sqlite'), webhookToken: WEBHOOK, adminToken: ADMIN,
    customerRegistrationToken: CUSTOMER_REGISTRATION, brokerCredentialsKey: BROKER_KEY,
    bridgeBaseUrl, bridgeEnrollmentToken: bridgeToken, now,
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (path, { method = 'GET', token, body } = {}) => fetch(base + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bridgeRequest = (path, { method = 'POST', token, body } = {}) => fetch(bridgeBaseUrl + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  t.after(async () => { await app.close(); await bridge.close(); await rm(dir, { recursive: true, force: true }); });

  const internalEnrollment = await bridgeRequest('/v1/enroll', {
    token: bridgeToken,
    body: { terminalId: 'MT5-DEMO-INTERNAL', login: '12345678', server: 'Broker-Demo', platform: 'mt5' },
  });
  assert.equal(internalEnrollment.status, 201);
  const internalCredential = (await internalEnrollment.json()).terminalToken;
  assert.equal(typeof internalCredential, 'string');

  assert.equal((await request('/v1/accounts')).status, 401);
  const inventoryResponse = await request('/v1/accounts', { token: ADMIN });
  assert.equal(inventoryResponse.status, 200);
  const inventory = await inventoryResponse.json();
  assert.equal(inventory.accounts.length, 1);
  assert.equal(inventory.accounts[0].terminalId, 'MT5-DEMO-INTERNAL');
  assert.equal(inventory.accounts[0].status, 'awaiting_terminal');
  assert.equal(Object.hasOwn(inventory.accounts[0], 'terminalToken'), false);

  const customerEnrollment = await request('/v1/accounts/enroll', {
    method: 'POST', token: ADMIN,
    body: { terminalId: 'CUSTOMER-TERMINAL', login: '12345678', server: 'Broker-Demo', platform: 'mt5', label: 'Primary demo', accountKind: 'demo' },
  });
  assert.equal(customerEnrollment.status, 410);
  assert.equal((await customerEnrollment.json()).error, 'managed_runtime_required');

  const customerRotation = await request('/v1/accounts/MT5-DEMO-INTERNAL/token/rotate', { method: 'POST', token: ADMIN });
  assert.equal(customerRotation.status, 410);
  assert.equal((await customerRotation.json()).error, 'managed_runtime_required');

  const timestamp = new Date(now()).toISOString();
  const heartbeat = await bridgeRequest('/v1/terminals/MT5-DEMO-INTERNAL/heartbeat', {
    token: internalCredential,
    body: { reportedAt: timestamp, terminalConnected: true, tradingAllowed: false, eaVersion: '0.1.0' },
  });
  assert.equal(heartbeat.status, 200);
  const afterHeartbeat = await request('/v1/accounts', { token: ADMIN });
  assert.equal((await afterHeartbeat.json()).accounts[0].status, 'awaiting_snapshot');
});

test('customer-facing legacy enrollment is retired for every account type', async t => {
  const { request } = await fixture(t);
  for (const accountKind of ['demo', 'propfirm', 'live']) {
    const response = await request('/v1/accounts/enroll', {
      method: 'POST', token: ADMIN,
      body: { terminalId: 'MT5-TEST-01', login: '12345678', server: 'Broker-Server', platform: 'mt5', label: 'Test', accountKind },
    });
    assert.equal(response.status, 410);
    assert.equal((await response.json()).error, 'managed_runtime_required');
  }
  assert.equal((await request('/v1/accounts/MT5-TEST-01/token/rotate', { method: 'POST', token: ADMIN })).status, 410);
});
