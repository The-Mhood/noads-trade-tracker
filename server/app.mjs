import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { initializeSignalInbox, receiveTradingViewAlert } from './pipeline/inputs/alertInbox.mjs';

const MAX_BODY_BYTES = 16 * 1024;
function json(res, status, body) {
  const content = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(content), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(content);
}
function bearer(req) { return /^Bearer ([^\s]+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null; }
function sameSecret(candidate, expected) {
  if (typeof candidate !== 'string' || typeof expected !== 'string') return false;
  const hash = value => createHash('sha256').update(value, 'utf8').digest();
  return timingSafeEqual(hash(candidate), hash(expected));
}
async function readBody(req) {
  const chunks = []; let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) throw Object.assign(new Error('body_too_large'), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createApp({ dbPath = './app.sqlite', webhookToken, adminToken, bridgeBaseUrl = 'http://127.0.0.1:8788', bridgeEnrollmentToken, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  if (!webhookToken || webhookToken.length < 32) throw new Error('WEBHOOK_TOKEN must be at least 32 characters');
  if (!adminToken || adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  const db = new DatabaseSync(dbPath);
  initializeSignalInbox(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS signal_audit_events (
      id TEXT PRIMARY KEY, signal_id TEXT, occurred_at TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('signal_received','signal_rejected','signal_duplicate')),
      http_status INTEGER NOT NULL, reason TEXT
    );
    CREATE INDEX IF NOT EXISTS signal_audit_occurred_at ON signal_audit_events(occurred_at);
    CREATE TABLE IF NOT EXISTS terminal_account_metadata (
      terminal_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      account_kind TEXT NOT NULL CHECK(account_kind IN ('demo','propfirm','live')),
      created_at TEXT NOT NULL
    );
  `);
  const insertAudit = db.prepare('INSERT INTO signal_audit_events (id, signal_id, occurred_at, event_type, http_status, reason) VALUES (?, ?, ?, ?, ?, ?)');
  const accountMetadata = db.prepare('SELECT label, account_kind, created_at FROM terminal_account_metadata WHERE terminal_id = ?');
  const saveAccountMetadata = db.prepare(`INSERT INTO terminal_account_metadata (terminal_id, label, account_kind, created_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(terminal_id) DO UPDATE SET label=excluded.label, account_kind=excluded.account_kind`);
  const normalizedBridgeBaseUrl = bridgeBaseUrl.replace(/\/+$/, '');
  async function bridgeRequest(path, { method = 'GET', body } = {}) {
    if (!bridgeEnrollmentToken) return { configured: false };
    let response;
    try {
      response = await fetchImpl(`${normalizedBridgeBaseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bridgeEnrollmentToken}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      });
    } catch {
      return { configured: true, unavailable: true };
    }
    let data = null;
    try { data = await response.json(); } catch {}
    return { configured: true, status: response.status, ok: response.ok, data };
  }
  function parseObjectBody(raw) {
    let value;
    try { value = JSON.parse(raw); } catch { return null; }
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://app.local');
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok', service: 'noads-trade-tracker-api', time: new Date(now()).toISOString() });
      if (req.method === 'GET' && url.pathname === '/v1/accounts') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const upstream = await bridgeRequest('/v1/admin/terminals');
        if (!upstream.configured) return json(res, 503, { error: 'bridge_not_configured' });
        if (upstream.unavailable) return json(res, 503, { error: 'bridge_unavailable' });
        if (!upstream.ok) return json(res, 502, { error: upstream.status === 401 ? 'bridge_auth_failed' : 'bridge_upstream_error' });
        const terminals = Array.isArray(upstream.data?.terminals) ? upstream.data.terminals : [];
        const accounts = await Promise.all(terminals.map(async terminal => {
          const metadata = accountMetadata.get(terminal.terminalId);
          let snapshot = null;
          if (terminal.lastSnapshotAt) {
            const latest = await bridgeRequest(`/v1/admin/terminals/${encodeURIComponent(terminal.terminalId)}/snapshots/latest`);
            if (!latest.configured || latest.unavailable || (!latest.ok && latest.status !== 404)) {
              return { terminalId: terminal.terminalId, label: metadata?.label ?? terminal.terminalId,
                accountKind: metadata?.account_kind ?? 'demo', login: terminal.login, server: terminal.server,
                platform: terminal.platform, status: 'snapshot_unavailable', terminalConnected: terminal.terminalConnected,
                tradingAllowed: terminal.tradingAllowed, lastSeenAt: terminal.lastSeenAt, lastSnapshotAt: terminal.lastSnapshotAt,
                snapshot: null };
            }
            if (latest.ok) snapshot = latest.data;
          }
          const status = !terminal.lastSeenAt ? 'awaiting_terminal'
            : !terminal.terminalConnected ? 'disconnected'
              : !snapshot ? 'awaiting_snapshot' : 'last_reported_online';
          return {
            terminalId: terminal.terminalId,
            label: metadata?.label ?? terminal.terminalId,
            accountKind: metadata?.account_kind ?? 'demo',
            login: terminal.login,
            server: terminal.server,
            platform: terminal.platform,
            status,
            terminalConnected: terminal.terminalConnected,
            tradingAllowed: terminal.tradingAllowed,
            createdAt: terminal.createdAt,
            lastSeenAt: terminal.lastSeenAt,
            lastSnapshotAt: terminal.lastSnapshotAt,
            snapshot: snapshot ? {
              snapshotId: snapshot.snapshotId,
              capturedAt: snapshot.capturedAt,
              receivedAt: snapshot.receivedAt,
              account: snapshot.account,
              quote: snapshot.quote,
              openOrders: snapshot.orders.length,
              openPositions: snapshot.positions.length,
              historyCoverage: snapshot.historyCoverage,
            } : null,
          };
        }));
        return json(res, 200, { accounts, bridge: 'available' });
      }

      const accountTokenRotation = /^\\/v1\\/accounts\\/([A-Za-z0-9_-]{3,80})\\/token\\/rotate$/.exec(url.pathname);
      if (req.method === 'POST' && accountTokenRotation) {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const terminalId = accountTokenRotation[1];
        const upstream = await bridgeRequest(`/v1/admin/terminals/${encodeURIComponent(terminalId)}/token/rotate`, { method: 'POST' });
        if (!upstream.configured) return json(res, 503, { error: 'bridge_not_configured' });
        if (upstream.unavailable) return json(res, 503, { error: 'bridge_unavailable' });
        if (upstream.status === 404) return json(res, 404, { error: 'terminal_not_found' });
        if (!upstream.ok) return json(res, 502, { error: upstream.status === 401 ? 'bridge_auth_failed' : 'bridge_upstream_error' });
        return json(res, 200, { terminalId: upstream.data.terminalId, terminalToken: upstream.data.terminalToken,
          status: 'awaiting_terminal', rotatedAt: upstream.data.rotatedAt });
      }

      if (req.method === 'POST' && url.pathname === '/v1/accounts/enroll') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const body = parseObjectBody(await readBody(req));
        const validTerminalId = typeof body?.terminalId === 'string' && /^[A-Za-z0-9_-]{3,80}$/.test(body.terminalId);
        const validLogin = typeof body?.login === 'string' && /^[0-9]{1,20}$/.test(body.login);
        const validServer = typeof body?.server === 'string' && body.server.trim().length > 0 && body.server.length <= 120;
        const validLabel = typeof body?.label === 'string' && body.label.trim().length > 0 && body.label.trim().length <= 60;
        const validKind = body?.accountKind === 'demo';
        if (!validTerminalId || !validLogin || !validServer || !validLabel || !validKind || body?.platform !== 'mt5') {
          return json(res, 400, { error: 'invalid_account_enrollment' });
        }
        const upstream = await bridgeRequest('/v1/enroll', { method: 'POST', body: {
          terminalId: body.terminalId, login: body.login, server: body.server.trim(), platform: 'mt5',
        }});
        if (!upstream.configured) return json(res, 503, { error: 'bridge_not_configured' });
        if (upstream.unavailable) return json(res, 503, { error: 'bridge_unavailable' });
        if (upstream.status === 409) return json(res, 409, { error: 'terminal_already_enrolled' });
        if (!upstream.ok) return json(res, 502, { error: upstream.status === 401 ? 'bridge_auth_failed' : 'bridge_upstream_error' });
        saveAccountMetadata.run(body.terminalId, body.label.trim(), body.accountKind, new Date(now()).toISOString());
        // The terminal token is returned exactly once and never persisted by the app API.
        return json(res, 201, { terminalId: upstream.data.terminalId, terminalToken: upstream.data.terminalToken,
          createdAt: upstream.data.createdAt, status: 'awaiting_terminal' });
      }

      const webhookPathPrefix = '/v1/webhooks/tradingview/';
      const webhookPathToken = url.pathname.startsWith(webhookPathPrefix)
        ? url.pathname.slice(webhookPathPrefix.length) : null;
      if (req.method === 'POST' && (url.pathname === '/v1/webhooks/tradingview' || webhookPathToken !== null)) {
        // TradingView supplies a webhook URL and POST body, not a custom Authorization header.
        // Retain bearer-header support for local callers and accept a per-user URL token for TradingView.
        let authorization = req.headers.authorization;
        if (webhookPathToken !== null) {
          if (!/^[A-Za-z0-9_-]{32,128}$/.test(webhookPathToken)) {
            return json(res, 401, { error: 'unauthorized' });
          }
          authorization = `Bearer ${webhookPathToken}`;
        }
        const rawBody = await readBody(req);
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = receiveTradingViewAlert({ db, webhookToken, authorization, rawBody, now });
          if (result.status !== 401 && result.status !== 413 && result.status !== 400 && result.body?.signalId) {
            const type = result.body.status === 'duplicate_ignored' ? 'signal_duplicate' : result.body.status === 'rejected' ? 'signal_rejected' : 'signal_received';
            insertAudit.run(randomUUID(), result.body.signalId, new Date(now()).toISOString(), type, result.status, result.body.reason ?? null);
          } else if (result.status === 400 && result.body?.signalId) {
            insertAudit.run(randomUUID(), result.body.signalId, new Date(now()).toISOString(), 'signal_rejected', result.status, result.body.reason ?? null);
          }
          db.exec('COMMIT');
          return json(res, result.status, result.body);
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
      }
      if (req.method === 'GET' && url.pathname === '/v1/signals') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? 50 : Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json(res, 400, { error: 'invalid_limit' });
        const rows = db.prepare(`SELECT id, fingerprint, source, received_at, normalized_json, status, reject_reason
          FROM inbound_signals ORDER BY received_at DESC, rowid DESC LIMIT ?`).all(limit);
        return json(res, 200, { signals: rows.map(row => ({ id: row.id, fingerprint: row.fingerprint,
          source: row.source, receivedAt: row.received_at, instruction: row.normalized_json ? JSON.parse(row.normalized_json) : null,
          status: row.status, rejectReason: row.reject_reason })), limit });
      }
      if (req.method === 'GET' && url.pathname === '/v1/summary') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const signalCounts = db.prepare('SELECT status, count(*) AS count FROM inbound_signals GROUP BY status').all();
        const auditCounts = db.prepare('SELECT event_type, count(*) AS count FROM signal_audit_events GROUP BY event_type').all();
        const totalSignals = db.prepare('SELECT count(*) AS count FROM inbound_signals').get().count;
        const totalAuditEvents = db.prepare('SELECT count(*) AS count FROM signal_audit_events').get().count;
        const latestSignal = db.prepare('SELECT received_at FROM inbound_signals ORDER BY received_at DESC, id DESC LIMIT 1').get();
        return json(res, 200, {
          totals: { signals: totalSignals, auditEvents: totalAuditEvents },
          signalsByStatus: Object.fromEntries(signalCounts.map(row => [row.status, row.count])),
          auditEventsByType: Object.fromEntries(auditCounts.map(row => [row.event_type, row.count])),
          latestSignalAt: latestSignal?.received_at ?? null,
          execution: 'disabled'
        });
      }
      if (req.method === 'GET' && url.pathname === '/v1/audit') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? 50 : Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json(res, 400, { error: 'invalid_limit' });
        const events = db.prepare('SELECT id, signal_id, occurred_at, event_type, http_status, reason FROM signal_audit_events ORDER BY occurred_at DESC, rowid DESC LIMIT ?').all(limit);
        return json(res, 200, { events: events.map(e => ({ id: e.id, signalId: e.signal_id, occurredAt: e.occurred_at, type: e.event_type, httpStatus: e.http_status, reason: e.reason })), limit });
      }
      const detail = /^\/v1\/signals\/([a-f0-9-]{36})$/.exec(url.pathname);
      if (req.method === 'GET' && detail) {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const row = db.prepare('SELECT * FROM inbound_signals WHERE id = ?').get(detail[1]);
        if (!row) return json(res, 404, { error: 'signal_not_found' });
        return json(res, 200, { id: row.id, fingerprint: row.fingerprint, source: row.source,
          receivedAt: row.received_at, rawPayload: row.raw_payload,
          instruction: row.normalized_json ? JSON.parse(row.normalized_json) : null,
          status: row.status, rejectReason: row.reject_reason });
      }
      return json(res, 404, { error: 'not_found' });
    } catch (error) {
      return json(res, error?.status ?? 500, { error: error?.status === 413 ? 'body_too_large' : 'internal_error' });
    }
  });
  let closePromise;
  function close() {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve, reject) => server.close(error => {
      if (error) return reject(error);
      try { db.close(); resolve(); } catch (dbError) { reject(dbError); }
    }));
    return closePromise;
  }
  return { server, db, close };
}
