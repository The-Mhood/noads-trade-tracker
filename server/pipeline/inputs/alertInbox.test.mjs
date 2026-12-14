import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { initializeSignalInbox, receiveTradingViewAlert } from './alertInbox.mjs';

const TOKEN = 'test-webhook-token-that-is-at-least-32-chars';
function setup() {
  const db = new DatabaseSync(':memory:');
  initializeSignalInbox(db);
  const receive = (rawBody, authorization = `Bearer ${TOKEN}`) =>
    receiveTradingViewAlert({ db, webhookToken: TOKEN, authorization, rawBody, now: () => 1760000000000 });
  return { db, receive };
}

test('unauthorized webhook rejected without persistence', () => {
  const { db, receive } = setup();
  assert.equal(receive('{"v":1}', 'Bearer wrong').status, 401);
  assert.equal(db.prepare('SELECT count(*) AS n FROM inbound_signals').get().n, 0);
  db.close();
});

test('valid TradingView payload coerces numeric strings and remains inbox-only', () => {
  const { db, receive } = setup();
  const response = receive('{"v":1,"action":"buy","symbol":"BTCUSDT","entry":"84862.01","sl":"2640","tp":"2670"}');
  assert.equal(response.status, 202);
  assert.equal(response.body.execution, 'disabled');
  const row = db.prepare('SELECT * FROM inbound_signals').get();
  assert.equal(row.status, 'received');
  assert.deepEqual(JSON.parse(row.normalized_json), {
    direction: 'buy', symbol: 'BTCUSDT', entry: 84862.01, stopLoss: 2640, takeProfit: 2670,
  });
  db.close();
});

test('byte-identical webhook replay is idempotently ignored', () => {
  const { db, receive } = setup();
  const raw = '{"v":1,"action":"sell","symbol":"EURUSD","sl":"1.2"}';
  assert.equal(receive(raw).status, 202);
  assert.equal(receive(raw).body.status, 'duplicate_ignored');
  assert.equal(db.prepare('SELECT count(*) AS n FROM inbound_signals').get().n, 1);
  db.close();
});

test('missing mandatory stop loss is rejected and auditable', () => {
  const { db, receive } = setup();
  const response = receive('{"v":1,"action":"buy","symbol":"EURUSD"}');
  assert.equal(response.status, 400);
  assert.equal(response.body.reason, 'missing_stop_loss');
  const row = db.prepare('SELECT status, reject_reason, raw_payload FROM inbound_signals').get();
  assert.equal(row.status, 'rejected');
  assert.equal(row.reject_reason, 'missing_stop_loss');
  db.close();
});

test('malformed JSON and oversized payload are rejected', () => {
  const { receive } = setup();
  assert.equal(receive('{bad').status, 400);
  assert.equal(receive('x'.repeat(16 * 1024 + 1)).status, 413);
});
