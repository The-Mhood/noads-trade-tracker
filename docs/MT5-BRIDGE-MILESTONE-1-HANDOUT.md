# MT5 Bridge — Milestone 1 Owner Handout

## Latest code checkpoint (2026-12-14)

Bridge shutdown is now graceful: the HTTP server closes before SQLite, the close operation returns a promise, and repeated close calls share the same result. The test fixture uses the same lifecycle API and includes an idempotent-close regression test. This is code-reviewed by inspection only in this session; GitHub Actions has not yet reported a run for the latest commit.

## What this milestone checks

This milestone is still **read-only**. The bridge can enroll an MT5 terminal, authenticate it, receive heartbeat/account snapshots, and let an authenticated admin inspect enrolled terminals and the latest snapshot. It does not place, modify, or close trades.

## 1. Pull the latest branch

From your existing repository clone:

```bash
git fetch origin
git switch arena/self-hosted-mt5-bridge
git pull --ff-only origin arena/self-hosted-mt5-bridge
```

If you are already on that branch, the switch command is harmless.

## 2. Run the API checks locally

Use Node.js 24 (the CI target):

```bash
node --version
node --test bridge/server.test.mjs
node --check bridge/server.mjs
node --check bridge/server.test.mjs
```

Expected: the test suite completes with no failures. Please send me the full terminal output if any command fails. These tests use temporary SQLite databases and synthetic account data; they do not connect to a broker.

## 3. Compile the EA in MetaEditor

1. Open `bridge/ea/NoAdsBridge.mq5` in MetaEditor from your MT5 installation.
2. Compile it (F7).
3. Report the compiler result and any errors/warnings. Do not attach it to a live or prop-firm account.

## 4. Demo-terminal preparation (when we have a TLS endpoint)

The EA deliberately refuses a non-HTTPS bridge URL. Before attaching it to MT5, we need a reachable HTTPS host for the bridge service and an enrollment-issued terminal token. We have not deployed or provisioned that host yet; do not invent credentials or paste any token into chat.

Once I provide the endpoint and enrollment instructions:
- Use a demo account only.
- In MT5, allow WebRequest for the exact bridge HTTPS origin in Tools → Options → Expert Advisors.
- Configure the terminal ID, issued terminal token, bridge URL, and a symbol available on that demo account.
- Observe heartbeat and snapshot delivery. The admin inventory should show last-seen / last-snapshot timestamps and the latest snapshot endpoint should return the same demo account identity.
- No order execution is part of this test.

## Report back

Send:
- Node test output (pass/fail summary).
- MetaEditor compile outcome.
- After HTTPS setup: whether the terminal heartbeat and snapshot appeared, plus any red error messages from the MT5 Experts/Journal tabs. Redact credentials and tokens.

## What is next after this milestone

I will continue the next batch in parallel: hardening the bridge lifecycle and admin observability, then designing a guarded execution boundary (no order sending until separately reviewed and demo-tested). For the wider app, I will map the existing repository structure and implement the non-execution product slices without weakening the risk, idempotency, UNKNOWN, or POC evidence gates.


## Webhook inbox foundation checkpoint (2026-12-14)

The backend now has a standalone durable TradingView alert inbox module at `server/pipeline/inputs/alertInbox.mjs`. It validates bearer auth, payload version/action/symbol, coerces string numerics, requires a positive stop-loss, stores raw and normalized payload plus rejection reason, dedupes byte-identical replays, and enforces a 16 KiB body cap. This is **inbox-only**: response explicitly marks `execution: disabled`; it does not size or send trades. Five native Node tests cover auth, numeric coercion, replay dedupe, missing SL, malformed/oversized input. CI now includes these tests and syntax checks for `server/**`.

Run locally after pulling:

```bash
node --test bridge/server.test.mjs server/pipeline/inputs/alertInbox.test.mjs
node --check server/pipeline/inputs/alertInbox.mjs
node --check server/pipeline/inputs/alertInbox.test.mjs
```

The isolated tests were run in the session runtime against an equivalent implementation: **5/5 passed**. GitHub Actions for the remote commit has not yet been observed. This is not a full HTTP app route yet; the next batch will wire this module into the server composition seam and expand audit/read models.


## Backend HTTP API composition checkpoint (2026-12-14)

Added `server/app.mjs` to compose the SQLite signal inbox into a dependency-free Node HTTP API:
- `GET /health` — non-secret service health.
- `POST /v1/webhooks/tradingview` — bearer-authenticated alert intake, capped request body, durable dedupe.
- `GET /v1/signals?limit=50` — admin-authenticated read-only signal list (limit 1–100).
- `GET /v1/signals/:uuid` — admin-authenticated detail, including stored raw payload.
- Graceful, idempotent `close()` closes HTTP before SQLite.

Added `server/app.test.mjs` for HTTP integration checks and expanded CI to run app + inbox + bridge tests and syntax checks, on both PR and push paths. **This API is still inbox/read-only; there is no execution route.**

Run checks after pulling:

```bash
node --test bridge/server.test.mjs server/pipeline/inputs/alertInbox.test.mjs server/app.test.mjs
node --check server/app.mjs
node --check server/app.test.mjs
```

The app integration tests were run in the session runtime against the matching implementation: **3/3 passed**. Remote GitHub Actions results are not yet available.


## Backend runtime entrypoint/config checkpoint (2026-12-14)

Added `server/start.mjs` with validated configuration and graceful SIGINT/SIGTERM shutdown. Environment keys: `WEBHOOK_TOKEN` and `ADMIN_TOKEN` (each at least 32 chars and distinct in actual deployment), optional `HOST` (defaults loopback `127.0.0.1`), `PORT` (defaults 8787; must be 1–65535), and `APP_DB_PATH` (defaults `./app.sqlite`). Template: `server/.env.example` contains placeholders only. The backend uses Node built-ins; no npm dependencies were added. Admin bearer comparison now uses constant-time hash comparison.

After pulling, run the backend checks:

```bash
node --test bridge/server.test.mjs server/pipeline/inputs/alertInbox.test.mjs server/app.test.mjs server/start.test.mjs
for f in server/*.mjs server/*.test.mjs server/pipeline/inputs/*.mjs server/pipeline/inputs/*.test.mjs; do node --check "$f"; done
```

The backend subset executed in the session runtime: **10/10 tests passed** (3 HTTP integration + 5 inbox + 2 runtime config). Remote CI has not yet returned a run. To start the API, set environment variables privately and run `node server/start.mjs`; do not use the example placeholder secrets as production values. At present no frontend or trade execution service is connected.


## Signal audit read-model checkpoint (2026-12-14)

Added a persisted audit event table and an admin-token-protected read-only endpoint:
- `GET /v1/audit?limit=50` returns recent event records; limit is restricted to 1–100.
- Inbound outcomes are recorded as `signal_received`, `signal_rejected`, or `signal_duplicate`, with signal UUID, timestamp, HTTP status, and validation reason where applicable.
- Audit events do not include raw webhook bodies or credentials. The endpoint requires the same admin bearer token as signal list/detail.
- Added integration assertions for unauthorized access and accepted/replay audit entries.

No trade execution, risk sizing, or broker connection is added. Note: audit insertion is currently a follow-on write after inbox processing, not one atomic transaction; hardening that consistency boundary remains queued.

After pulling, run the full commands listed above; especially:

```bash
node --test bridge/server.test.mjs server/pipeline/inputs/alertInbox.test.mjs server/app.test.mjs server/start.test.mjs
node --check server/app.mjs
node --check server/app.test.mjs
```
Remote Actions and exact-source local test outcome have not yet been confirmed.

## Read-model and transaction consistency checkpoint (2026-12-14)

The admin API now has a read-only dashboard summary endpoint:

- `GET /v1/summary` (admin bearer required) reports total inbox signals, audit-event totals, counts grouped by signal status and audit event type, the latest signal timestamp, and explicitly returns `execution: disabled`.
- Webhook intake now wraps the inbox insertion and associated audit event write in a SQLite `BEGIN IMMEDIATE` transaction. The transaction commits together or rolls back on an exception, preventing an accepted/rejected inbox record from being left without its corresponding audit record due to a follow-on write failure.
- Added an HTTP integration assertion for summary authentication and aggregate counts.

No GitHub Actions test is being relied upon. The code has been implemented by source inspection, but this checkpoint's exact branch code has not yet been executed in a local runtime in this session. Please wait for my explicit “pull now” notice before syncing your device; I am continuing with the next implementation batch.



## Dashboard foundation milestone — local device test instructions (2026-12-14)

A first read-only dashboard shell is now included at the repository root using React 18 + TypeScript + Vite. It provides:
- API connection fields (default Vite same-origin proxy at `/api`), with the admin bearer token held in React memory only and not written to browser storage.
- Summary cards for total inbox signals, accepted/rejected counts and audit-event total.
- Signal feed (latest 50 records), status filter, timestamps, entry/SL/TP fields, rejection reasons.
- Audit trail (latest 50), status styling, refresh control, and 15-second refresh while an admin token is entered.
- Responsive dark monitoring layout for desktop/mobile.
- Execution prominently remains disabled/read-only. No broker accounts, credentials, risk settings, order submit controls, or trading capabilities are implemented in this UI slice.

### Local dashboard bring-up

Use Node 22+ on your Mac. From repository root:

```bash
npm install
```

Terminal 1 — start the API. Configure `WEBHOOK_TOKEN` and `ADMIN_TOKEN` privately in your shell (each >=32 characters; distinct), and start the service:

```bash
node server/start.mjs
```

Terminal 2 — start the dashboard dev server:

```bash
npm run dev
```

Open the Vite URL shown in terminal (default `http://127.0.0.1:5173`). Dashboard API traffic is routed through Vite's `/api` proxy to `http://127.0.0.1:8787`, avoiding local browser CORS setup. Enter the same admin token configured for the API in the dashboard's admin token field, then press CONNECT.

### Manual dashboard test checklist

1. API unavailable: dashboard displays a visible fetch error instead of silently rendering successful data.
2. Wrong admin token: UI reports authentication failure and does not cache the token.
3. Correct admin token: summary totals load; signal and audit lists display.
4. Submit an authorized test webhook to the local API; click REFRESH and verify the new signal plus audit events appear. Duplicate replay should show the duplicate audit type.
5. Select RECEIVED / REJECTED filters; each narrows the feed and ALL restores the list.
6. Resize to phone viewport; connection fields, cards, feed table (horizontal scroll), and audit history remain accessible.
7. Close/reopen browser tab: admin token should not persist.
8. Confirm no order placement, broker connection, or trade execution UI is present.

Build sanity check (run locally; no Actions required):

```bash
npm run build
```

Please report build output and any UI/API behavior defects. This checkpoint is implemented on the remote branch; I am doing a final source audit and handoff update before I tell you to pull.



## 2026-12-15 dashboard and regression-test update

The API connection control now has explicit visual states: orange before connection, an orange pulse with a rotating glyph while the user starts a connection, and lemon-green after the API authentication and data load succeed. A failed attempt returns the control to orange with a visible error. The separate REFRESH button is back to lemon-green; scheduled background refreshes do not animate the Connect control.

Two read-model ordering fixes use SQLite insertion order as the tie-break when multiple signals or audit events share the same timestamp. This prevents random UUID ordering from making a newer duplicate event appear behind an older receipt.

The root `package.json` now defines `npm test` for the four Node test files. A token-safe webhook walkthrough is in [LOCAL-WEBHOOK-TEST.md](LOCAL-WEBHOOK-TEST.md). The exact-source changes have been committed to the branch; the owner should run `npm test` and `npm run build` locally after pulling. GitHub Actions is not being treated as proof, and no broker order-execution test is part of this milestone.
