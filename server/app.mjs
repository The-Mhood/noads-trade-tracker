import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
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

export function createApp({ dbPath = './app.sqlite', webhookToken, adminToken, now = () => Date.now() } = {}) {
  if (!webhookToken || webhookToken.length < 32) throw new Error('WEBHOOK_TOKEN must be at least 32 characters');
  if (!adminToken || adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  const db = new DatabaseSync(dbPath);
  initializeSignalInbox(db);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://app.local');
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { status: 'ok', service: 'noads-trade-tracker-api', time: new Date(now()).toISOString() });
      if (req.method === 'POST' && url.pathname === '/v1/webhooks/tradingview') {
        const rawBody = await readBody(req);
        const result = receiveTradingViewAlert({ db, webhookToken, authorization: req.headers.authorization, rawBody, now });
        return json(res, result.status, result.body);
      }
      if (req.method === 'GET' && url.pathname === '/v1/signals') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? 50 : Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json(res, 400, { error: 'invalid_limit' });
        const rows = db.prepare(`SELECT id, fingerprint, source, received_at, normalized_json, status, reject_reason
          FROM inbound_signals ORDER BY received_at DESC, id DESC LIMIT ?`).all(limit);
        return json(res, 200, { signals: rows.map(row => ({ id: row.id, fingerprint: row.fingerprint,
          source: row.source, receivedAt: row.received_at, instruction: row.normalized_json ? JSON.parse(row.normalized_json) : null,
          status: row.status, rejectReason: row.reject_reason })), limit });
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
