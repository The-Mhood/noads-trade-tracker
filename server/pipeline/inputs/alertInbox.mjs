import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';

const MAX_BYTES = 16 * 1024;
const ACTIONS = new Set(['buy', 'sell']);
const ORDER_TYPES = new Set(['market', 'limit', 'stop']);
const digest = value => createHash('sha256').update(value, 'utf8').digest();

function authorized(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string') return false;
  return timingSafeEqual(digest(received), digest(expected));
}

function numberField(value, name, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new Error(`missing_${name}`);
    return undefined;
  }
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value.trim()) : NaN;
  if (!Number.isFinite(number) || number <= 0) throw new Error(`invalid_${name}`);
  return number;
}

export function initializeSignalInbox(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbound_signals (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK(source = 'tv_alert'),
      received_at TEXT NOT NULL,
      raw_payload TEXT NOT NULL,
      normalized_json TEXT,
      status TEXT NOT NULL CHECK(status IN ('received','rejected')),
      reject_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS inbound_signals_received_at ON inbound_signals(received_at);
  `);
  return {
    insert: db.prepare(`INSERT INTO inbound_signals
      (id, fingerprint, source, received_at, raw_payload, normalized_json, status, reject_reason)
      VALUES (?, ?, 'tv_alert', ?, ?, ?, ?, ?)`),
    byFingerprint: db.prepare('SELECT id FROM inbound_signals WHERE fingerprint = ?'),
  };
}

/** Durable webhook inbox only. Normalizes a TradeInstruction candidate; never dispatches or places trades. */
export function receiveTradingViewAlert({ db, webhookToken, authorization, rawBody, now = () => Date.now() }) {
  if (!webhookToken || webhookToken.length < 32) throw new Error('webhook token must be at least 32 characters');
  const bearer = typeof authorization === 'string' ? /^Bearer ([^\s]+)$/.exec(authorization)?.[1] : undefined;
  if (!authorized(bearer, webhookToken)) return { status: 401, body: { error: 'unauthorized' } };
  if (typeof rawBody !== 'string' || rawBody.length === 0) return { status: 400, body: { error: 'json_body_required' } };
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BYTES) return { status: 413, body: { error: 'body_too_large' } };

  let payload;
  try { payload = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'invalid_json' } }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 400, body: { error: 'invalid_payload' } };

  const statements = initializeSignalInbox(db);
  const fingerprint = createHash('sha256').update(rawBody, 'utf8').digest('hex');
  const duplicate = statements.byFingerprint.get(fingerprint);
  if (duplicate) return { status: 200, body: { status: 'duplicate_ignored', signalId: duplicate.id } };

  let normalized;
  let rejectReason;
  try {
    if (payload.v !== 1) throw new Error('unsupported_version');
    if (!ACTIONS.has(payload.action)) throw new Error('invalid_action');
    if (typeof payload.symbol !== 'string' || !/^[A-Za-z0-9._:/-]{1,64}$/.test(payload.symbol)) throw new Error('invalid_symbol');
    const orderType = payload.orderType ?? 'market';
    if (!ORDER_TYPES.has(orderType)) throw new Error('invalid_order_type');
    const entry = numberField(payload.entry, 'entry', orderType !== 'market');
    const stopLoss = numberField(payload.sl ?? payload.stopLoss, 'stop_loss', true);
    const takeProfit = numberField(payload.tp ?? payload.takeProfit, 'take_profit');

    // When an entry is specified, validate protection direction before persisting.
    // Live-market placement rules are checked later against a fresh broker quote.
    if (entry !== undefined) {
      if (payload.action === 'buy' && stopLoss >= entry) throw new Error('invalid_stop_loss_side');
      if (payload.action === 'sell' && stopLoss <= entry) throw new Error('invalid_stop_loss_side');
      if (takeProfit !== undefined && payload.action === 'buy' && takeProfit <= entry) {
        throw new Error('invalid_take_profit_side');
      }
      if (takeProfit !== undefined && payload.action === 'sell' && takeProfit >= entry) {
        throw new Error('invalid_take_profit_side');
      }
    }
    normalized = { direction: payload.action, orderType, symbol: payload.symbol, entry, stopLoss, takeProfit };
  } catch (error) { rejectReason = error.message; }

  const id = randomUUID();
  const receivedAt = new Date(now()).toISOString();
  try {
    statements.insert.run(id, fingerprint, receivedAt, rawBody, normalized ? JSON.stringify(normalized) : null,
      normalized ? 'received' : 'rejected', rejectReason ?? null);
  } catch (error) {
    if (String(error).includes('UNIQUE constraint')) {
      const existing = statements.byFingerprint.get(fingerprint);
      return { status: 200, body: { status: 'duplicate_ignored', signalId: existing?.id ?? null } };
    }
    throw error;
  }
  if (rejectReason) return { status: 400, body: { status: 'rejected', signalId: id, reason: rejectReason } };
  return { status: 202, body: { status: 'received', signalId: id, execution: 'disabled' } };
}
