import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const VERSION = '0.1.0';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const COMMAND_TYPES = new Set(['read_snapshot']);

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function equalSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = Buffer.from(sha256(a), 'hex');
  const bb = Buffer.from(sha256(b), 'hex');
  return timingSafeEqual(aa, bb);
}
function matchesHash(secret, storedHash) {
  if (typeof secret !== 'string' || typeof storedHash !== 'string') return false;
  const actual = Buffer.from(sha256(secret), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}
function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(payload);
}
async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('body_too_large'), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) throw Object.assign(new Error('json_body_required'), { status: 400 });
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('invalid_json'), { status: 400 });
  }
}
function bearer(req) {
  const match = /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '');
  return match?.[1] ?? null;
}
function validId(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{3,80}$/.test(value);
}
function validIso(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function boundedString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}
function validTicket(value) {
  return (typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value)))
    && /^[0-9]{1,40}$/.test(String(value));
}
function validSnapshotPayload(body) {
  const account = body?.account;
  const quote = body?.quote;
  const coverage = body?.historyCoverage;
  const validRecordArray = (items) => items.length <= 500 && items.every((item) =>
    item && typeof item === 'object' && !Array.isArray(item)
    && validTicket(item.ticket)
    && boundedString(item.symbol, 64)
    && ['type'].every((key) => Number.isInteger(item[key]))
    && ['volume', 'price', 'sl', 'tp'].every((key) => finiteNumber(item[key])));
  return account && typeof account === 'object' && !Array.isArray(account)
    && boundedString(String(account.login ?? ''), 20)
    && boundedString(account.server, 120) && account.platform === 'mt5'
    && boundedString(account.currency, 12)
    && ['balance', 'equity', 'margin'].every((key) => finiteNumber(account[key]))
    && quote && typeof quote === 'object' && !Array.isArray(quote)
    && boundedString(quote.symbol, 64) && finiteNumber(quote.bid) && finiteNumber(quote.ask)
    && quote.bid > 0 && quote.ask >= quote.bid
    && Array.isArray(body.orders) && validRecordArray(body.orders)
    && Array.isArray(body.positions) && body.positions.length <= 500
    && body.positions.every((item) => item && typeof item === 'object' && !Array.isArray(item)
      && validTicket(item.ticket) && boundedString(item.symbol, 64)
      && Number.isInteger(item.type)
      && ['volume', 'price', 'sl', 'tp', 'profit'].every((key) => finiteNumber(item[key])))
    && coverage && typeof coverage === 'object' && !Array.isArray(coverage)
    && typeof coverage.complete === 'boolean'
    && (coverage.from === null || validIso(coverage.from))
    && (coverage.to === null || validIso(coverage.to))
    && (coverage.note === undefined || (typeof coverage.note === 'string' && coverage.note.length <= 300));
}
function safeIdentity(body) {
  return body && validId(body.terminalId)
    && typeof body.login === 'string' && /^[0-9]{1,20}$/.test(body.login)
    && typeof body.server === 'string' && body.server.length >= 1 && body.server.length <= 120
    && body.platform === 'mt5';
}

export function createBridge({ dbPath = process.env.BRIDGE_DB_PATH ?? './bridge.sqlite',
  enrollmentToken = process.env.BRIDGE_ENROLLMENT_TOKEN, now = () => Date.now() } = {}) {
  if (!enrollmentToken || enrollmentToken.length < 32) {
    throw new Error('BRIDGE_ENROLLMENT_TOKEN must be set to a random secret of at least 32 characters');
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS terminals (
      terminal_id TEXT PRIMARY KEY,
      login TEXT NOT NULL,
      server TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform = 'mt5'),
      token_hash TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_seen_at TEXT,
      terminal_connected INTEGER NOT NULL DEFAULT 0,
      trading_allowed INTEGER NOT NULL DEFAULT 0,
      last_snapshot_at TEXT
    );
    CREATE TABLE IF NOT EXISTS commands (
      command_id TEXT PRIMARY KEY,
      terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
      command_type TEXT NOT NULL CHECK(command_type = 'read_snapshot'),
      status TEXT NOT NULL CHECK(status IN ('queued','delivered','acknowledged','expired')),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      delivered_at TEXT,
      acknowledged_at TEXT,
      result_json TEXT
    );
    CREATE INDEX IF NOT EXISTS commands_terminal_status ON commands(terminal_id, status, created_at);
    CREATE TABLE IF NOT EXISTS snapshots (
      snapshot_id TEXT PRIMARY KEY,
      terminal_id TEXT NOT NULL REFERENCES terminals(terminal_id),
      captured_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      account_json TEXT NOT NULL,
      quote_json TEXT NOT NULL,
      orders_json TEXT NOT NULL,
      positions_json TEXT NOT NULL,
      history_coverage_json TEXT NOT NULL
    );
  `);

  const statements = {
    terminal: db.prepare('SELECT * FROM terminals WHERE terminal_id = ?'),
    insertTerminal: db.prepare('INSERT INTO terminals(terminal_id, login, server, platform, token_hash, created_at) VALUES(?,?,?,?,?,?)'),
    updateHeartbeat: db.prepare('UPDATE terminals SET last_seen_at=?, terminal_connected=?, trading_allowed=? WHERE terminal_id=?'),
    rotateToken: db.prepare('UPDATE terminals SET token_hash=? WHERE terminal_id=?'),
    enqueue: db.prepare('INSERT INTO commands(command_id, terminal_id, command_type, status, created_at, expires_at) VALUES(?,?,?,\'queued\',?,?)'),
    nextCommand: db.prepare('SELECT command_id, command_type, created_at, expires_at FROM commands WHERE terminal_id=? AND status=\'queued\' AND expires_at>? ORDER BY created_at LIMIT 1'),
    markDelivered: db.prepare('UPDATE commands SET status=\'delivered\', delivered_at=? WHERE command_id=? AND status=\'queued\''),
    insertSnapshot: db.prepare('INSERT INTO snapshots(snapshot_id, terminal_id, captured_at, received_at, account_json, quote_json, orders_json, positions_json, history_coverage_json) VALUES(?,?,?,?,?,?,?,?,?)'),
    snapshotById: db.prepare('SELECT snapshot_id FROM snapshots WHERE snapshot_id=? AND terminal_id=?'),
    ack: db.prepare('UPDATE commands SET status=\'acknowledged\', acknowledged_at=?, result_json=? WHERE command_id=? AND terminal_id=? AND status=\'delivered\' AND expires_at>?'),
  };

  function authenticateTerminal(req, terminalId) {
    const token = bearer(req);
    const row = statements.terminal.get(terminalId);
    return row && token && matchesHash(token, row.token_hash) ? row : null;
  }

  const server = createServer(async (req, res) => {
    const requestId = randomBytes(8).toString('hex');
    res.setHeader('x-request-id', requestId);
    try {
      const url = new URL(req.url ?? '/', 'http://bridge.local');
      if (req.method === 'GET' && url.pathname === '/health') {
        return json(res, 200, { status: 'ok', service: 'mt5-bridge', version: VERSION, time: new Date(now()).toISOString() });
      }
      if (req.method === 'POST' && url.pathname === '/v1/enroll') {
        if (!equalSecret(bearer(req) ?? '', enrollmentToken)) return json(res, 401, { error: 'unauthorized' });
        const body = await readJson(req);
        if (!safeIdentity(body)) return json(res, 400, { error: 'invalid_terminal_identity' });
        if (statements.terminal.get(body.terminalId)) return json(res, 409, { error: 'terminal_already_enrolled' });
        const terminalToken = randomBytes(32).toString('base64url');
        const createdAt = new Date(now()).toISOString();
        statements.insertTerminal.run(body.terminalId, body.login, body.server, body.platform, sha256(terminalToken), createdAt);
        return json(res, 201, { terminalId: body.terminalId, terminalToken, createdAt });
      }

      const tokenRotationPrefix = '/v1/admin/terminals/';
      const tokenRotationSuffix = '/token/rotate';
      const tokenRotation = url.pathname.startsWith(tokenRotationPrefix) && url.pathname.endsWith(tokenRotationSuffix)
        ? url.pathname.slice(tokenRotationPrefix.length, -tokenRotationSuffix.length) : null;
      if (req.method === 'POST' && tokenRotation && validId(tokenRotation)) {
        if (!equalSecret(bearer(req) ?? '', enrollmentToken)) return json(res, 401, { error: 'unauthorized' });
        const terminalId = tokenRotation;
        if (!statements.terminal.get(terminalId)) return json(res, 404, { error: 'terminal_not_enrolled' });
        const terminalToken = randomBytes(32).toString('base64url');
        statements.rotateToken.run(sha256(terminalToken), terminalId);
        return json(res, 200, { terminalId, terminalToken, rotatedAt: new Date(now()).toISOString() });
      }

      const adminCommand = /^\/v1\/admin\/terminals\/([a-zA-Z0-9_-]{3,80})\/commands$/.exec(url.pathname);
      if (req.method === 'POST' && adminCommand) {
        if (!equalSecret(bearer(req) ?? '', enrollmentToken)) return json(res, 401, { error: 'unauthorized' });
        const terminalId = adminCommand[1];
        if (!statements.terminal.get(terminalId)) return json(res, 404, { error: 'terminal_not_enrolled' });
        const body = await readJson(req);
        if (body?.type !== 'read_snapshot' || !Number.isInteger(body.expiresInSeconds)
          || body.expiresInSeconds < 15 || body.expiresInSeconds > 300) {
          return json(res, 400, { error: 'invalid_read_only_command' });
        }
        const createdAt = new Date(now()).toISOString();
        const expiresAt = new Date(now() + body.expiresInSeconds * 1000).toISOString();
        const commandId = randomBytes(16).toString('hex');
        statements.enqueue.run(commandId, terminalId, body.type, createdAt, expiresAt);
        return json(res, 201, { commandId, type: body.type, status: 'queued', expiresAt });
      }

      const match = /^\/v1\/terminals\/([a-zA-Z0-9_-]{3,80})\/(heartbeat|commands\/poll|snapshots|commands\/([a-zA-Z0-9_-]{8,80})\/ack)$/.exec(url.pathname);
      if (!match) return json(res, 404, { error: 'not_found' });
      const terminalId = match[1];
      const terminal = authenticateTerminal(req, terminalId);
      if (!terminal) return json(res, 401, { error: 'unauthorized' });
      const route = match[2];

      if (req.method === 'POST' && route === 'heartbeat') {
        const body = await readJson(req);
        if (!validIso(body?.reportedAt) || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS
          || typeof body.terminalConnected !== 'boolean' || typeof body.tradingAllowed !== 'boolean'
          || typeof body.eaVersion !== 'string' || body.eaVersion.length > 40) {
          return json(res, 400, { error: 'invalid_heartbeat' });
        }
        statements.updateHeartbeat.run(new Date(now()).toISOString(), Number(body.terminalConnected),
          Number(body.tradingAllowed), terminalId);
        return json(res, 200, { accepted: true, serverTime: new Date(now()).toISOString() });
      }

      if (req.method === 'POST' && route === 'commands/poll') {
        const body = await readJson(req);
        if (!validIso(body?.reportedAt) || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS) {
          return json(res, 400, { error: 'invalid_poll_timestamp' });
        }
        const current = new Date(now()).toISOString();
        db.prepare('UPDATE commands SET status=\'expired\' WHERE terminal_id=? AND status=\'queued\' AND expires_at<=?').run(terminalId, current);
        const cmd = statements.nextCommand.get(terminalId, current);
        if (!cmd) return json(res, 200, { command: null, serverTime: current, pollAfterMs: 5000 });
        const changed = statements.markDelivered.run(current, cmd.command_id);
        if (Number(changed.changes) !== 1) return json(res, 409, { error: 'command_delivery_race' });
        return json(res, 200, { command: { commandId: cmd.command_id, type: cmd.command_type, expiresAt: cmd.expires_at }, serverTime: current });
      }

      if (req.method === 'POST' && route === 'snapshots') {
        const body = await readJson(req);
        if (!validId(body?.snapshotId) || !validIso(body?.capturedAt)
          || Math.abs(now() - Date.parse(body.capturedAt)) > 10 * 60 * 1000
          || !body.account || typeof body.account !== 'object'
          || !body.quote || typeof body.quote !== 'object'
          || !validSnapshotPayload(body)
          || String(body.account.login ?? '') !== terminal.login
          || body.account.server !== terminal.server || body.account.platform !== 'mt5') {
          return json(res, 400, { error: 'invalid_snapshot' });
        }
        const receivedAt = new Date(now()).toISOString();
        try {
          statements.insertSnapshot.run(body.snapshotId, terminalId, body.capturedAt, receivedAt,
            JSON.stringify(body.account), JSON.stringify(body.quote), JSON.stringify(body.orders),
            JSON.stringify(body.positions), JSON.stringify(body.historyCoverage));
        } catch (e) {
          if (String(e).includes('UNIQUE constraint')) return json(res, 409, { error: 'duplicate_snapshot_id' });
          throw e;
        }
        return json(res, 201, { accepted: true, snapshotId: body.snapshotId, receivedAt });
      }

      const ackId = match[3];
      if (req.method === 'POST' && ackId && route.startsWith('commands/')) {
        const body = await readJson(req);
        if (!body || typeof body.success !== 'boolean' || !validIso(body.reportedAt)
          || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS) {
          return json(res, 400, { error: 'invalid_command_ack' });
        }
        if (body.success === true && (typeof body.snapshotId !== 'string'
          || !statements.snapshotById.get(body.snapshotId, terminalId))) {
          return json(res, 400, { error: 'successful_ack_requires_received_snapshot' });
        }
        const result = statements.ack.run(new Date(now()).toISOString(), JSON.stringify({ success: body.success,
          snapshotId: body.snapshotId ?? null, errorCode: body.errorCode ?? null }), ackId, terminalId, new Date(now()).toISOString());
        if (Number(result.changes) !== 1) return json(res, 409, { error: 'command_not_acknowledgeable' });
        return json(res, 200, { accepted: true });
      }
      return json(res, 405, { error: 'method_not_allowed' });
    } catch (error) {
      return json(res, error?.status ?? 500, { error: error?.message === 'body_too_large' ? 'body_too_large'
        : error?.message === 'json_body_required' || error?.message === 'invalid_json' ? error.message
        : 'internal_error' });
    }
  });

  return { server, db, close() { server.close(); db.close(); } };
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file://').href) {
  const enrollmentToken = process.env.BRIDGE_ENROLLMENT_TOKEN;
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const bridge = createBridge({ enrollmentToken });
  bridge.server.listen(port, host, () => {
    process.stdout.write(`MT5 bridge v${VERSION} listening on ${host}:${port}\n`);
  });
  const shutdown = () => bridge.close();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
).exec(url.pathname);
      if (req.method === 'POST' && tokenRotation && validId(tokenRotation)) {
        if (!equalSecret(bearer(req) ?? '', enrollmentToken)) return json(res, 401, { error: 'unauthorized' });
        const terminalId = tokenRotation[1];
        if (!statements.terminal.get(terminalId)) return json(res, 404, { error: 'terminal_not_enrolled' });
        const terminalToken = randomBytes(32).toString('base64url');
        statements.rotateToken.run(sha256(terminalToken), terminalId);
        return json(res, 200, { terminalId, terminalToken, rotatedAt: new Date(now()).toISOString() });
      }

      const adminCommand = /^\/v1\/admin\/terminals\/([a-zA-Z0-9_-]{3,80})\/commands$/.exec(url.pathname);
      if (req.method === 'POST' && adminCommand) {
        if (!equalSecret(bearer(req) ?? '', enrollmentToken)) return json(res, 401, { error: 'unauthorized' });
        const terminalId = adminCommand[1];
        if (!statements.terminal.get(terminalId)) return json(res, 404, { error: 'terminal_not_enrolled' });
        const body = await readJson(req);
        if (body?.type !== 'read_snapshot' || !Number.isInteger(body.expiresInSeconds)
          || body.expiresInSeconds < 15 || body.expiresInSeconds > 300) {
          return json(res, 400, { error: 'invalid_read_only_command' });
        }
        const createdAt = new Date(now()).toISOString();
        const expiresAt = new Date(now() + body.expiresInSeconds * 1000).toISOString();
        const commandId = randomBytes(16).toString('hex');
        statements.enqueue.run(commandId, terminalId, body.type, createdAt, expiresAt);
        return json(res, 201, { commandId, type: body.type, status: 'queued', expiresAt });
      }

      const match = /^\/v1\/terminals\/([a-zA-Z0-9_-]{3,80})\/(heartbeat|commands\/poll|snapshots|commands\/([a-zA-Z0-9_-]{8,80})\/ack)$/.exec(url.pathname);
      if (!match) return json(res, 404, { error: 'not_found' });
      const terminalId = match[1];
      const terminal = authenticateTerminal(req, terminalId);
      if (!terminal) return json(res, 401, { error: 'unauthorized' });
      const route = match[2];

      if (req.method === 'POST' && route === 'heartbeat') {
        const body = await readJson(req);
        if (!validIso(body?.reportedAt) || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS
          || typeof body.terminalConnected !== 'boolean' || typeof body.tradingAllowed !== 'boolean'
          || typeof body.eaVersion !== 'string' || body.eaVersion.length > 40) {
          return json(res, 400, { error: 'invalid_heartbeat' });
        }
        statements.updateHeartbeat.run(new Date(now()).toISOString(), Number(body.terminalConnected),
          Number(body.tradingAllowed), terminalId);
        return json(res, 200, { accepted: true, serverTime: new Date(now()).toISOString() });
      }

      if (req.method === 'POST' && route === 'commands/poll') {
        const body = await readJson(req);
        if (!validIso(body?.reportedAt) || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS) {
          return json(res, 400, { error: 'invalid_poll_timestamp' });
        }
        const current = new Date(now()).toISOString();
        db.prepare('UPDATE commands SET status=\'expired\' WHERE terminal_id=? AND status=\'queued\' AND expires_at<=?').run(terminalId, current);
        const cmd = statements.nextCommand.get(terminalId, current);
        if (!cmd) return json(res, 200, { command: null, serverTime: current, pollAfterMs: 5000 });
        const changed = statements.markDelivered.run(current, cmd.command_id);
        if (Number(changed.changes) !== 1) return json(res, 409, { error: 'command_delivery_race' });
        return json(res, 200, { command: { commandId: cmd.command_id, type: cmd.command_type, expiresAt: cmd.expires_at }, serverTime: current });
      }

      if (req.method === 'POST' && route === 'snapshots') {
        const body = await readJson(req);
        if (!validId(body?.snapshotId) || !validIso(body?.capturedAt)
          || Math.abs(now() - Date.parse(body.capturedAt)) > 10 * 60 * 1000
          || !body.account || typeof body.account !== 'object'
          || !body.quote || typeof body.quote !== 'object'
          || !validSnapshotPayload(body)
          || String(body.account.login ?? '') !== terminal.login
          || body.account.server !== terminal.server || body.account.platform !== 'mt5') {
          return json(res, 400, { error: 'invalid_snapshot' });
        }
        const receivedAt = new Date(now()).toISOString();
        try {
          statements.insertSnapshot.run(body.snapshotId, terminalId, body.capturedAt, receivedAt,
            JSON.stringify(body.account), JSON.stringify(body.quote), JSON.stringify(body.orders),
            JSON.stringify(body.positions), JSON.stringify(body.historyCoverage));
        } catch (e) {
          if (String(e).includes('UNIQUE constraint')) return json(res, 409, { error: 'duplicate_snapshot_id' });
          throw e;
        }
        return json(res, 201, { accepted: true, snapshotId: body.snapshotId, receivedAt });
      }

      const ackId = match[3];
      if (req.method === 'POST' && ackId && route.startsWith('commands/')) {
        const body = await readJson(req);
        if (!body || typeof body.success !== 'boolean' || !validIso(body.reportedAt)
          || Math.abs(now() - Date.parse(body.reportedAt)) > MAX_CLOCK_SKEW_MS) {
          return json(res, 400, { error: 'invalid_command_ack' });
        }
        if (body.success === true && (typeof body.snapshotId !== 'string'
          || !statements.snapshotById.get(body.snapshotId, terminalId))) {
          return json(res, 400, { error: 'successful_ack_requires_received_snapshot' });
        }
        const result = statements.ack.run(new Date(now()).toISOString(), JSON.stringify({ success: body.success,
          snapshotId: body.snapshotId ?? null, errorCode: body.errorCode ?? null }), ackId, terminalId, new Date(now()).toISOString());
        if (Number(result.changes) !== 1) return json(res, 409, { error: 'command_not_acknowledgeable' });
        return json(res, 200, { accepted: true });
      }
      return json(res, 405, { error: 'method_not_allowed' });
    } catch (error) {
      return json(res, error?.status ?? 500, { error: error?.message === 'body_too_large' ? 'body_too_large'
        : error?.message === 'json_body_required' || error?.message === 'invalid_json' ? error.message
        : 'internal_error' });
    }
  });

  return { server, db, close() { server.close(); db.close(); } };
}

if (import.meta.url === new URL(process.argv[1] ?? '', 'file://').href) {
  const enrollmentToken = process.env.BRIDGE_ENROLLMENT_TOKEN;
  const port = Number(process.env.PORT ?? 8787);
  const host = process.env.HOST ?? '127.0.0.1';
  const bridge = createBridge({ enrollmentToken });
  bridge.server.listen(port, host, () => {
    process.stdout.write(`MT5 bridge v${VERSION} listening on ${host}:${port}\n`);
  });
  const shutdown = () => bridge.close();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
