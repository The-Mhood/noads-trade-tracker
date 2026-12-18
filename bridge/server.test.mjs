import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge, readBridgeRuntimeConfig } from './server.mjs';

const ADMIN = 'test-enrollment-secret-that-is-long-enough-0001';
const identity = { terminalId: 'terminal_test01', login: '1234567', server: 'Broker-Demo', platform: 'mt5' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mt5-bridge-test-'));
  const bridge = createBridge({ dbPath: join(dir, 'test.sqlite'), enrollmentToken: ADMIN });
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
  t.after(async () => {
    await bridge.close();
    await rm(dir, { recursive: true, force: true });
  });
  const request = (path, { method = 'GET', token, body } = {}) => fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const enroll = async () => {
    const response = await request('/v1/enroll', { method: 'POST', token: ADMIN, body: identity });
    assert.equal(response.status, 201);
    return response.json();
  };
  return { request, enroll };
}

test('admin terminal inventory requires admin auth and excludes token hashes', async t => {
  const { request, enroll } = await fixture(t);
  await enroll();
  assert.equal((await request('/v1/admin/terminals')).status, 401);
  const response = await request('/v1/admin/terminals', { token: ADMIN });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.terminals.length, 1);
  assert.equal(payload.terminals[0].terminalId, identity.terminalId);
  assert.equal(payload.terminals[0].terminalConnected, false);
  assert.equal(Object.hasOwn(payload.terminals[0], 'token_hash'), false);
});

test('admin latest snapshot returns accepted snapshot and requires admin auth', async t => {
  const { request, enroll } = await fixture(t);
  const { terminalToken } = await enroll();
  const path = `/v1/admin/terminals/${identity.terminalId}/snapshots/latest`;
  assert.equal((await request(path, { token: ADMIN })).status, 404);
  assert.equal((await request(path)).status, 401);
  const capturedAt = new Date().toISOString();
  const snapshot = { snapshotId: 'snapshot_adminview01', capturedAt,
    account: { login: identity.login, server: identity.server, platform: 'mt5', balance: 1000, equity: 1000, margin: 0, currency: 'USD' },
    quote: { symbol: 'EURUSD', bid: 1.1, ask: 1.1002 }, orders: [], positions: [],
    historyCoverage: { complete: false, from: null, to: capturedAt } };
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/snapshots`, { method: 'POST', token: terminalToken, body: snapshot })).status, 201);
  const response = await request(path, { token: ADMIN });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.snapshotId, snapshot.snapshotId);
  assert.equal(payload.account.login, identity.login);
  assert.equal(payload.quote.symbol, 'EURUSD');
  const inventory = await request('/v1/admin/terminals', { token: ADMIN });
  assert.equal((await inventory.json()).terminals[0].lastSnapshotAt, payload.receivedAt);
});

test('health endpoint is public and identifies service', async t => {
  const { request } = await fixture(t);
  const res = await request('/health');
  assert.equal(res.status, 200);
  assert.equal((await res.json()).service, 'mt5-bridge');
});

test('enrollment requires admin secret and duplicate terminal is rejected', async t => {
  const { request, enroll } = await fixture(t);
  assert.equal((await request('/v1/enroll', { method: 'POST', body: identity })).status, 401);
  await enroll();
  assert.equal((await request('/v1/enroll', { method: 'POST', token: ADMIN, body: identity })).status, 409);
});

test('admin can rotate a terminal token and the previous token is revoked', async t => {
  const { request, enroll } = await fixture(t);
  const { terminalToken: oldToken } = await enroll();
  const path = `/v1/admin/terminals/${identity.terminalId}/token/rotate`;
  assert.equal((await request(path, { method: 'POST' })).status, 401);
  const rotated = await request(path, { method: 'POST', token: ADMIN });
  assert.equal(rotated.status, 200);
  const { terminalToken: newToken } = await rotated.json();
  assert.notEqual(newToken, oldToken);
  const heartbeat = { reportedAt: new Date().toISOString(), terminalConnected: true, tradingAllowed: false, eaVersion: '0.1.0' };
  const terminalPath = `/v1/terminals/${identity.terminalId}/heartbeat`;
  assert.equal((await request(terminalPath, { method: 'POST', token: oldToken, body: heartbeat })).status, 401);
  const inventoryAfterRotation = await request('/v1/admin/terminals', { token: ADMIN });
  const terminalAfterRotation = (await inventoryAfterRotation.json()).terminals[0];
  assert.equal(terminalAfterRotation.terminalConnected, false);
  assert.equal(terminalAfterRotation.lastSeenAt, null);
  assert.equal(terminalAfterRotation.lastSnapshotAt, null);
  assert.equal((await request(terminalPath, { method: 'POST', token: newToken, body: heartbeat })).status, 200);
});

test('terminal bearer token authorizes heartbeat and snapshot; invalid token rejected', async t => {
  const { request, enroll } = await fixture(t);
  const { terminalToken } = await enroll();
  const now = new Date().toISOString();
  const snapshotId = 'snapshot_valid01';
  const heartbeat = { reportedAt: now, terminalConnected: true, tradingAllowed: false, eaVersion: '0.1.0' };
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/heartbeat`, {
    method: 'POST', token: 'incorrect-token', body: heartbeat,
  })).status, 401);
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/heartbeat`, {
    method: 'POST', token: terminalToken, body: heartbeat,
  })).status, 200);

  const snapshot = { snapshotId, capturedAt: now, account: { login: identity.login, server: identity.server, platform: 'mt5', balance: 1000, equity: 1000, margin: 0, currency: 'USD' },
    quote: { symbol: 'EURUSD', bid: 1.1, ask: 1.1002 }, orders: [], positions: [],
    historyCoverage: { complete: false, from: now, to: now } };
  const mismatched = { ...snapshot, snapshotId: 'snapshot_wrong01',
    account: { ...snapshot.account, server: 'Other-Broker' } };
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/snapshots`, {
    method: 'POST', token: terminalToken, body: mismatched,
  })).status, 400);
  const malformedQuote = { ...snapshot, snapshotId: 'snapshot_badquote01', quote: { ...snapshot.quote, ask: 1.09 } };
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/snapshots`, {
    method: 'POST', token: terminalToken, body: malformedQuote,
  })).status, 400);
  const first = await request(`/v1/terminals/${identity.terminalId}/snapshots`, { method: 'POST', token: terminalToken, body: snapshot });
  assert.equal(first.status, 201);
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/snapshots`, {
    method: 'POST', token: terminalToken, body: snapshot,
  })).status, 409);
});

test('snapshot validation rejects malformed nested records and history coverage', async t => {
  const { request, enroll } = await fixture(t);
  const { terminalToken } = await enroll();
  const now = new Date().toISOString();
  const base = { snapshotId: 'snapshot_nested01', capturedAt: now,
    account: { login: identity.login, server: identity.server, platform: 'mt5', balance: 1000, equity: 1000, margin: 0, currency: 'USD' },
    quote: { symbol: 'EURUSD', bid: 1.1, ask: 1.1002 }, orders: [], positions: [],
    historyCoverage: { complete: false, from: null, to: now } };
  const cases = [
    { orders: [{ ticket: 'not-numeric', symbol: 'EURUSD', type: 0, volume: 0.1, price: 1.1, sl: 0, tp: 0 }] },
    { positions: [{ ticket: '1', symbol: 'EURUSD', type: 0, volume: 0.1, price: 1.1, sl: 0, tp: 0 }] },
    { historyCoverage: { complete: 'false', from: null, to: now } },
    { historyCoverage: { complete: false, from: 'not-a-date', to: now } },
  ];
  for (let i = 0; i < cases.length; i++) {
    const body = { ...base, snapshotId: `snapshot_nested0${i + 2}`, ...cases[i] };
    const response = await request(`/v1/terminals/${identity.terminalId}/snapshots`, {
      method: 'POST', token: terminalToken, body,
    });
    assert.equal(response.status, 400, `case ${i} should be rejected`);
  }
});

test('only read_snapshot command can be enqueued, then poll and acknowledge', async t => {
  const { request, enroll } = await fixture(t);
  const { terminalToken } = await enroll();
  const cmdPath = `/v1/admin/terminals/${identity.terminalId}/commands`;
  assert.equal((await request(cmdPath, { method: 'POST', body: { type: 'read_snapshot', expiresInSeconds: 60 } })).status, 401);
  assert.equal((await request(cmdPath, { method: 'POST', token: ADMIN,
    body: { type: 'place_order', expiresInSeconds: 60 } })).status, 400);
  const created = await request(cmdPath, { method: 'POST', token: ADMIN,
    body: { type: 'read_snapshot', expiresInSeconds: 60 } });
  assert.equal(created.status, 201);
  const { commandId } = await created.json();

  const pollPath = `/v1/terminals/${identity.terminalId}/commands/poll`;
  const poll = await request(pollPath, { method: 'POST', token: terminalToken, body: { reportedAt: new Date().toISOString() } });
  assert.equal(poll.status, 200);
  assert.equal((await poll.json()).command.commandId, commandId);
  const snapshotId = 'snapshot_ack01';
  const capturedAt = new Date().toISOString();
  const snapshot = { snapshotId, capturedAt,
    account: { login: identity.login, server: identity.server, platform: 'mt5', balance: 1000, equity: 1000, margin: 0, currency: 'USD' },
    quote: { symbol: 'EURUSD', bid: 1.1, ask: 1.1002 }, orders: [], positions: [],
    historyCoverage: { complete: false, from: capturedAt, to: capturedAt } };
  assert.equal((await request(`/v1/terminals/${identity.terminalId}/snapshots`, {
    method: 'POST', token: terminalToken, body: snapshot,
  })).status, 201);
  const ackPath = `/v1/terminals/${identity.terminalId}/commands/${commandId}/ack`;
  assert.equal((await request(ackPath, { method: 'POST', token: terminalToken,
    body: { success: true, reportedAt: new Date().toISOString(), snapshotId } })).status, 200);
  assert.equal((await request(ackPath, { method: 'POST', token: terminalToken,
    body: { success: true, reportedAt: new Date().toISOString(), snapshotId } })).status, 409);
});

test('bridge close drains the HTTP server and is safe to await repeatedly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mt5-bridge-close-'));
  const bridge = createBridge({ dbPath: join(dir, 'close.sqlite'), enrollmentToken: ADMIN });
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  await Promise.all([bridge.close(), bridge.close()]);
  assert.equal(bridge.server.listening, false);
  await rm(dir, { recursive: true, force: true });
});

test('expired delivered commands transition to expired and reject late acknowledgements', async t => {
  let clock = Date.now();
  const dir = await mkdtemp(join(tmpdir(), 'mt5-bridge-expiry-'));
  const bridge = createBridge({ dbPath: join(dir, 'expiry.sqlite'), enrollmentToken: ADMIN, now: () => clock });
  await new Promise(resolve => bridge.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await bridge.close(); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${bridge.server.address().port}`;
  const request = (path, { method = 'GET', token, body } = {}) => fetch(base + path, {
    method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const enrollment = await request('/v1/enroll', { method: 'POST', token: ADMIN, body: identity });
  assert.equal(enrollment.status, 201);
  const { terminalToken } = await enrollment.json();

  const commandPath = `/v1/admin/terminals/${identity.terminalId}/commands`;
  const created = await request(commandPath, { method: 'POST', token: ADMIN,
    body: { type: 'read_snapshot', expiresInSeconds: 15 } });
  assert.equal(created.status, 201);
  const { commandId } = await created.json();

  const pollPath = `/v1/terminals/${identity.terminalId}/commands/poll`;
  const delivered = await request(pollPath, { method: 'POST', token: terminalToken,
    body: { reportedAt: new Date(clock).toISOString() } });
  assert.equal(delivered.status, 200);
  assert.equal((await delivered.json()).command.commandId, commandId);
  assert.equal(bridge.db.prepare('SELECT status FROM commands WHERE command_id=?').get(commandId).status, 'delivered');

  clock += 16_000;
  const expiredPoll = await request(pollPath, { method: 'POST', token: terminalToken,
    body: { reportedAt: new Date(clock).toISOString() } });
  assert.equal(expiredPoll.status, 200);
  assert.equal((await expiredPoll.json()).command, null);
  assert.equal(bridge.db.prepare('SELECT status FROM commands WHERE command_id=?').get(commandId).status, 'expired');

  const lateAckPath = `/v1/terminals/${identity.terminalId}/commands/${commandId}/ack`;
  const lateAck = await request(lateAckPath, { method: 'POST', token: terminalToken,
    body: { success: false, reportedAt: new Date(clock).toISOString(), errorCode: 'late_response' } });
  assert.equal(lateAck.status, 409);
});

test('bridge runtime config uses a separate loopback port from the main API', () => {
  const config = readBridgeRuntimeConfig({ BRIDGE_ENROLLMENT_TOKEN: ADMIN });
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8788);
  assert.equal(config.dbPath, './bridge.sqlite');
});

test('bridge runtime config validates its own env names and bounds', () => {
  assert.throws(() => readBridgeRuntimeConfig({}), /BRIDGE_ENROLLMENT_TOKEN/);
  assert.throws(() => readBridgeRuntimeConfig({ BRIDGE_ENROLLMENT_TOKEN: ADMIN, BRIDGE_PORT: '0' }), /BRIDGE_PORT/);
  assert.throws(() => readBridgeRuntimeConfig({ BRIDGE_ENROLLMENT_TOKEN: ADMIN, BRIDGE_PORT: '65536' }), /BRIDGE_PORT/);
  assert.throws(() => readBridgeRuntimeConfig({ BRIDGE_ENROLLMENT_TOKEN: ADMIN, BRIDGE_HOST: '' }), /BRIDGE_HOST/);
  assert.throws(() => readBridgeRuntimeConfig({ BRIDGE_ENROLLMENT_TOKEN: ADMIN, BRIDGE_DB_PATH: '' }), /BRIDGE_DB_PATH/);
});
