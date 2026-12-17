import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from './app.mjs';
import { createBridge } from '../bridge/server.mjs';

const WEBHOOK = 'test-webhook-token-that-is-at-least-32-chars';
const ADMIN = 'test-admin-token-that-is-at-least-32-characters';
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'noads-app-test-'));
  const app = createApp({ dbPath: join(dir, 'app.sqlite'), webhookToken: WEBHOOK, adminToken: ADMIN, now: () => 1760000000000 });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const request = (path, { method = 'GET', token, body } = {}) => fetch(base + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { request };
}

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

test('admin can enroll a demo MT5 terminal and see pending then reported snapshot state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'noads-account-integration-'));
  const bridgeToken = 'test-bridge-enrollment-secret-at-least-32-chars';
  const now = () => 1760000000000;
  const bridge = createBridge({ dbPath: join(dir, 'bridge.sqlite'), enrollmentToken: bridgeToken, now });
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  const bridgeBaseUrl = `http://127.0.0.1:${bridge.server.address().port}`;
  const app = createApp({
    dbPath: join(dir, 'app.sqlite'),
    webhookToken: WEBHOOK,
    adminToken: ADMIN,
    bridgeBaseUrl,
    bridgeEnrollmentToken: bridgeToken,
    now,
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const request = (path, { method = 'GET', token, body } = {}) => fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const bridgeRequest = (path, { method = 'POST', token, body } = {}) => fetch(bridgeBaseUrl + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  t.after(async () => {
    await app.close();
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal((await request('/v1/accounts')).status, 401);
  const enrollment = await request('/v1/accounts/enroll', {
    method: 'POST', token: ADMIN,
    body: { terminalId: 'MT5-DEMO-01', login: '12345678', server: 'Broker-Demo', platform: 'mt5', label: 'Primary demo', accountKind: 'demo' },
  });
  assert.equal(enrollment.status, 201);
  const issued = await enrollment.json();
  assert.equal(issued.status, 'awaiting_terminal');
  assert.equal(typeof issued.terminalToken, 'string');
  assert.ok(issued.terminalToken.length >= 32);

  const inventory = await request('/v1/accounts', { token: ADMIN });
  assert.equal(inventory.status, 200);
  const enrolled = (await inventory.json()).accounts[0];
  assert.equal(enrolled.label, 'Primary demo');
  assert.equal(enrolled.status, 'awaiting_terminal');
  assert.equal(enrolled.snapshot, null);

  const rotation = await request('/v1/accounts/MT5-DEMO-01/token/rotate', { method: 'POST', token: ADMIN });
  assert.equal(rotation.status, 200);
  const rotatedToken = (await rotation.json()).terminalToken;
  assert.notEqual(rotatedToken, issued.terminalToken);
  const afterRotation = await request('/v1/accounts', { token: ADMIN });
  assert.equal((await afterRotation.json()).accounts[0].status, 'awaiting_terminal');
  const timestamp = new Date(now()).toISOString();
  const oldTokenHeartbeat = await bridgeRequest('/v1/terminals/MT5-DEMO-01/heartbeat', {
    token: issued.terminalToken,
    body: { reportedAt: timestamp, terminalConnected: true, tradingAllowed: false, eaVersion: '0.1.0' },
  });
  assert.equal(oldTokenHeartbeat.status, 401);
  const heartbeat = await bridgeRequest('/v1/terminals/MT5-DEMO-01/heartbeat', {
    token: rotatedToken,
    body: { reportedAt: timestamp, terminalConnected: true, tradingAllowed: false, eaVersion: '0.1.0' },
  });
  assert.equal(heartbeat.status, 200);
  const afterHeartbeat = await request('/v1/accounts', { token: ADMIN });
  assert.equal((await afterHeartbeat.json()).accounts[0].status, 'awaiting_snapshot');

  const snapshot = await bridgeRequest('/v1/terminals/MT5-DEMO-01/snapshots', {
    token: rotatedToken,
    body: {
      snapshotId: 'snapshot-demo-001',
      capturedAt: timestamp,
      account: { login: '12345678', server: 'Broker-Demo', platform: 'mt5', currency: 'USD', balance: 5000, equity: 5000, margin: 0 },
      quote: { symbol: 'EURUSD', bid: 1.1, ask: 1.1002 },
      orders: [],
      positions: [],
      historyCoverage: { complete: false, from: null, to: null, note: 'Initial connection snapshot' },
    },
  });
  assert.equal(snapshot.status, 201);
  const afterSnapshot = await request('/v1/accounts', { token: ADMIN });
  const connected = (await afterSnapshot.json()).accounts[0];
  assert.equal(connected.status, 'last_reported_online');
  assert.equal(connected.snapshot.account.balance, 5000);
  assert.equal(connected.snapshot.openOrders, 0);
  assert.equal(connected.snapshot.openPositions, 0);

  const duplicate = await request('/v1/accounts/enroll', {
    method: 'POST', token: ADMIN,
    body: { terminalId: 'MT5-DEMO-01', login: '12345678', server: 'Broker-Demo', platform: 'mt5', label: 'Primary demo', accountKind: 'demo' },
  });
  assert.equal(duplicate.status, 409);
});

test('account enrollment rejects invalid identities and fails clearly when bridge is not configured', async t => {
  const { request } = await fixture(t);
  const invalid = await request('/v1/accounts/enroll', {
    method: 'POST', token: ADMIN,
    body: { terminalId: '../bad', login: 'not-a-login', server: '', platform: 'mt5', label: '', accountKind: 'demo' },
  });
  assert.equal(invalid.status, 400);
  assert.equal((await request('/v1/accounts', { token: ADMIN })).status, 503);
  const liveAccount = await request('/v1/accounts/enroll', {
    method: 'POST', token: ADMIN,
    body: { terminalId: 'MT5-LIVE-01', login: '12345678', server: 'Broker-Live', platform: 'mt5', label: 'Live', accountKind: 'live' },
  });
  assert.equal(liveAccount.status, 400);
});
