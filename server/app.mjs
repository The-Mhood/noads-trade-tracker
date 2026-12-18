import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { initializeSignalInbox, receiveTradingViewAlert } from './pipeline/inputs/alertInbox.mjs';
import { initializeCredentialVault, encryptCredential, decryptCredential } from './credentialVault.mjs';
import { blockManagedRuntimeForAccount, initializeManagedRuntimeRegistry } from './managedRuntime.mjs';
import {
  planManagedRuntimeRecovery,
  queueManagedRuntimeHealthCheck,
} from './managedRuntimeRecovery.mjs';
import {
  clearCustomerSessionCookie,
  createCustomerSession,
  customerSessionCookie,
  dummyPasswordHash,
  findCustomerSession,
  hashPassword,
  initializeCustomerIdentity,
  readSessionCookie,
  revokeCustomerSession,
  verifyPassword,
} from './auth.mjs';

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

export function createApp({ dbPath = './app.sqlite', webhookToken, adminToken, customerRegistrationToken, appOrigins = ['http://127.0.0.1:5173', 'http://localhost:5173'], bridgeBaseUrl = 'http://127.0.0.1:8788', bridgeEnrollmentToken, brokerCredentialsKey, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  if (!webhookToken || webhookToken.length < 32) throw new Error('WEBHOOK_TOKEN must be at least 32 characters');
  if (!adminToken || adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  const db = new DatabaseSync(dbPath);
  initializeSignalInbox(db);
  initializeCustomerIdentity(db);
  initializeCredentialVault(db);
  initializeManagedRuntimeRegistry(db);
  if (!brokerCredentialsKey) throw new Error('BROKER_CREDENTIALS_KEY must be configured');
  const allowedAppOrigins = new Set(appOrigins);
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
      const authPath = url.pathname;
      const isAuthMutation = req.method === 'POST'
        && ['/v1/auth/register', '/v1/auth/login', '/v1/auth/logout', '/v1/customer/accounts'].includes(authPath)
        || req.method === 'DELETE' && /^\/v1\/customer\/accounts\/[a-f0-9-]{36}$/.test(authPath);
      if (isAuthMutation && !allowedAppOrigins.has(req.headers.origin)) {
        return json(res, 403, { error: 'origin_not_allowed' });
      }

      if (req.method === 'POST' && authPath === '/v1/auth/register') {
        if (!customerRegistrationToken) return json(res, 503, { error: 'customer_registration_disabled' });
        if (!sameSecret(req.headers['x-customer-registration-token'], customerRegistrationToken)) {
          return json(res, 401, { error: 'invalid_registration_token' });
        }
        const body = parseObjectBody(await readBody(req));
        if (!body) return json(res, 400, { error: 'invalid_request_body' });
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const tenantName = typeof body.tenantName === 'string' ? body.tenantName.trim() : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
          || !tenantName || tenantName.length > 80 || /[\u0000-\u001f]/.test(tenantName)
          || Array.from(password).length < 12 || Buffer.byteLength(password, 'utf8') > 1024) {
          return json(res, 400, { error: 'invalid_registration_details' });
        }
        if (db.prepare('SELECT 1 FROM customer_users WHERE email = ?').get(email)) {
          return json(res, 409, { error: 'email_already_registered' });
        }
        const passwordHash = await hashPassword(password);
        const tenantId = randomUUID();
        const userId = randomUUID();
        const createdAt = new Date(now()).toISOString();
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare('INSERT INTO customer_tenants (id, name, created_at) VALUES (?, ?, ?)')
            .run(tenantId, tenantName, createdAt);
          db.prepare('INSERT INTO customer_users (id, tenant_id, email, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(userId, tenantId, email, passwordHash, 'owner', createdAt);
          const session = createCustomerSession(db, { userId, tenantId, now: now() });
          db.exec('COMMIT');
          res.setHeader('set-cookie', customerSessionCookie(session.token));
          return json(res, 201, {
            user: { id: userId, email, role: 'owner' },
            tenant: { id: tenantId, name: tenantName },
            expiresAt: session.expiresAt,
          });
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          if (String(error?.code ?? '').startsWith('SQLITE_CONSTRAINT')) {
            return json(res, 409, { error: 'email_already_registered' });
          }
          throw error;
        }
      }

      if (req.method === 'POST' && authPath === '/v1/auth/login') {
        const body = parseObjectBody(await readBody(req));
        if (!body) return json(res, 400, { error: 'invalid_request_body' });
        const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254
          || !password || Buffer.byteLength(password, 'utf8') > 1024) {
          return json(res, 400, { error: 'invalid_login_details' });
        }
        const user = db.prepare('SELECT id, tenant_id, email, password_hash, role, disabled_at FROM customer_users WHERE email = ?').get(email);
        const passwordMatches = await verifyPassword(password, user?.password_hash ?? dummyPasswordHash());
        if (!user || user.disabled_at || !passwordMatches) return json(res, 401, { error: 'invalid_credentials' });
        const tenant = db.prepare('SELECT id, name FROM customer_tenants WHERE id = ?').get(user.tenant_id);
        if (!tenant) return json(res, 401, { error: 'invalid_credentials' });
        const session = createCustomerSession(db, { userId: user.id, tenantId: user.tenant_id, now: now() });
        res.setHeader('set-cookie', customerSessionCookie(session.token));
        return json(res, 200, {
          user: { id: user.id, email: user.email, role: user.role },
          tenant,
          expiresAt: session.expiresAt,
        });
      }

      if (req.method === 'POST' && authPath === '/v1/customer/accounts') {
        const session = findCustomerSession(db, readSessionCookie(req.headers.cookie), now());
        if (!session) return json(res, 401, { error: 'unauthorized' });
        const body = parseObjectBody(await readBody(req));
        if (!body) return json(res, 400, { error: 'invalid_request_body' });
        const label = typeof body.label === 'string' ? body.label.trim() : '';
        const brokerServer = typeof body.brokerServer === 'string' ? body.brokerServer.trim() : '';
        const login = typeof body.login === 'string' ? body.login.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';
        const accountKind = body.accountKind;
        if (!label || label.length > 80 || /[\u0000-\u001f]/.test(label)
          || !brokerServer || brokerServer.length > 160 || /[\u0000-\u001f]/.test(brokerServer)
          || !/^[0-9]{1,20}$/.test(login) || !password || Buffer.byteLength(password, 'utf8') > 1024
          || !['demo', 'propfirm', 'live'].includes(accountKind)) {
          return json(res, 400, { error: 'invalid_account_details' });
        }
        const id = randomUUID();
        const encrypted = encryptCredential(brokerCredentialsKey, password, { tenantId: session.tenant.id, accountId: id });
        db.prepare(`INSERT INTO customer_broker_accounts
          (id, tenant_id, label, account_kind, broker_server, login, platform, credential_version, credential_nonce, credential_ciphertext, credential_tag, created_at)
          VALUES (?, ?, ?, ?, ?, ?, 'mt5', 1, ?, ?, ?, ?)`)
          .run(id, session.tenant.id, label, accountKind, brokerServer, login,
            encrypted.nonce, encrypted.ciphertext, encrypted.tag, new Date(now()).toISOString());
        return json(res, 201, { account: { id, label, accountKind, brokerServer, login, platform: 'mt5', status: 'credentials_saved', createdAt: new Date(now()).toISOString() } });
      }

      if (req.method === 'GET' && authPath === '/v1/customer/accounts') {
        const session = findCustomerSession(db, readSessionCookie(req.headers.cookie), now());
        if (!session) return json(res, 401, { error: 'unauthorized' });
        const accounts = db.prepare(`SELECT id, label, account_kind, broker_server, login, platform, created_at, revoked_at
          FROM customer_broker_accounts WHERE tenant_id = ? ORDER BY created_at DESC`).all(session.tenant.id);
        return json(res, 200, { accounts: accounts.map(account => ({
          id: account.id, label: account.label, accountKind: account.account_kind,
          brokerServer: account.broker_server, login: account.login, platform: account.platform,
          status: account.revoked_at ? 'revoked' : 'credentials_saved', createdAt: account.created_at,
          revokedAt: account.revoked_at,
        })) });
      }

      const customerAccountDelete = /^\/v1\/customer\/accounts\/([a-f0-9-]{36})$/.exec(authPath);
      if (req.method === 'DELETE' && customerAccountDelete) {
        const session = findCustomerSession(db, readSessionCookie(req.headers.cookie), now());
        if (!session) return json(res, 401, { error: 'unauthorized' });
        db.exec('BEGIN IMMEDIATE');
        try {
          const result = db.prepare(`UPDATE customer_broker_accounts
            SET revoked_at = ?, credential_nonce = NULL, credential_ciphertext = NULL, credential_tag = NULL
            WHERE id = ? AND tenant_id = ? AND revoked_at IS NULL`)
            .run(new Date(now()).toISOString(), customerAccountDelete[1], session.tenant.id);
          if (!result.changes) {
            db.exec('ROLLBACK');
            return json(res, 404, { error: 'account_not_found' });
          }
          blockManagedRuntimeForAccount(db, {
            tenantId: session.tenant.id, accountId: customerAccountDelete[1],
            reason: 'account_revoked', now: now(),
          });
          db.exec('COMMIT');
          return json(res, 200, { revoked: true });
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch {}
          throw error;
        }
      }

      if (req.method === 'GET' && authPath === '/v1/auth/session') {
        const token = readSessionCookie(req.headers.cookie);
        const session = findCustomerSession(db, token, now());
        if (!session) return json(res, 401, { error: 'unauthorized' });
        return json(res, 200, { user: session.user, tenant: session.tenant, expiresAt: session.expiresAt });
      }

      if (req.method === 'POST' && authPath === '/v1/auth/logout') {
        const token = readSessionCookie(req.headers.cookie);
        revokeCustomerSession(db, token, now());
        res.setHeader('set-cookie', clearCustomerSessionCookie());
        return json(res, 200, { loggedOut: true });
      }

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

      if (url.pathname === '/v1/admin/managed-runtimes' && req.method === 'GET') {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam === null ? 50 : Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
          return json(res, 400, { error: 'invalid_limit' });
        }
        const rows = db.prepare(`SELECT runtime.id, runtime.tenant_id, runtime.account_id,
            runtime.state, runtime.provider, runtime.provider_instance_id, runtime.region,
            runtime.broker_login, runtime.broker_server, runtime.broker_connected,
            runtime.terminal_build, runtime.ea_version, runtime.last_heartbeat_at,
            runtime.last_snapshot_at, runtime.failure_code, runtime.created_at, runtime.updated_at,
            account.label AS account_label, account.account_kind, account.revoked_at,
            (SELECT task.id FROM managed_runtime_tasks task
              WHERE task.runtime_id = runtime.id
              ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS latest_task_id,
            (SELECT task.action FROM managed_runtime_tasks task
              WHERE task.runtime_id = runtime.id
              ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS latest_task_action,
            (SELECT task.status FROM managed_runtime_tasks task
              WHERE task.runtime_id = runtime.id
              ORDER BY task.created_at DESC, task.id DESC LIMIT 1) AS latest_task_status
          FROM managed_runtimes runtime
          JOIN customer_broker_accounts account ON account.id = runtime.account_id
            AND account.tenant_id = runtime.tenant_id
          ORDER BY runtime.updated_at DESC, runtime.id
          LIMIT ?`).all(limit);
        const recovery = planManagedRuntimeRecovery({
          db, now: now(), runtimeIds: rows.map(row => row.id),
        });
        const recoveryByRuntime = new Map(recovery.plans.map(plan => [plan.runtimeId, plan]));
        const runtimes = rows.map(row => ({
          runtimeId: row.id,
          tenantId: row.tenant_id,
          accountId: row.account_id,
          accountLabel: row.account_label,
          accountKind: row.account_kind,
          accountRevoked: Boolean(row.revoked_at),
          state: row.state,
          provider: row.provider,
          providerInstanceId: row.provider_instance_id,
          region: row.region,
          brokerLogin: row.broker_login,
          brokerServer: row.broker_server,
          brokerConnected: Boolean(row.broker_connected),
          terminalBuild: row.terminal_build,
          eaVersion: row.ea_version,
          lastHeartbeatAt: row.last_heartbeat_at,
          lastSnapshotAt: row.last_snapshot_at,
          failureCode: row.failure_code,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          latestTask: row.latest_task_id ? {
            id: row.latest_task_id,
            action: row.latest_task_action,
            status: row.latest_task_status,
          } : null,
          recovery: recoveryByRuntime.get(row.id) ?? null,
        }));
        return json(res, 200, { runtimes, inspected: runtimes.length, limit });
      }

      const managedRuntimeHealthCheck = /^\/v1\/admin\/managed-runtimes\/([a-f0-9-]{36})\/health-check$/.exec(url.pathname);
      if (req.method === 'POST' && managedRuntimeHealthCheck) {
        if (!sameSecret(bearer(req), adminToken)) return json(res, 401, { error: 'unauthorized' });
        const runtime = db.prepare('SELECT tenant_id FROM managed_runtimes WHERE id = ?')
          .get(managedRuntimeHealthCheck[1]);
        if (!runtime) return json(res, 404, { error: 'runtime_not_found' });
        const result = queueManagedRuntimeHealthCheck({
          db, tenantId: runtime.tenant_id, runtimeId: managedRuntimeHealthCheck[1], now: now(),
        });
        return json(res, result.status === 'queued' ? 202 : 200, result);
      }

      // Customer-facing terminal enrollment is retired. Managed runtime provisioning
      // must mint and retain machine credentials inside the control plane, never in the browser.
      if (req.method === 'POST' && (url.pathname === '/v1/accounts/enroll'
        || /^\/v1\/accounts\/[A-Za-z0-9_-]{3,80}\/token\/rotate$/.test(url.pathname))) {
        return json(res, 410, { error: 'managed_runtime_required' });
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
