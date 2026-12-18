# NoAds Trade Tracker

NoAds Trade Tracker is a personal TradingView alert intake and MT terminal integration project. The currently implemented dashboard/API checkpoint is **read-only**: alerts are stored and observed; automated order execution is not enabled.

## Current local development slice

- Node.js 22+ backend using built-in `node:sqlite` and HTTP.
- React 18 + TypeScript + Vite monitoring dashboard.
- Dashboard reads authenticated signal summary, inbox list/detail APIs, and audit feed.
- Vite local proxy maps `/api/*` to `http://127.0.0.1:8787/*`.
- Self-hosted MT5 bridge remains a separate read-only terminal heartbeat/account snapshot adapter, proxied through authenticated `/v1/accounts` routes in the main API.
- Main webhook/dashboard API defaults to `127.0.0.1:8787`; the independent self-hosted MT5 bridge defaults to `127.0.0.1:8788` (`BRIDGE_HOST` / `BRIDGE_PORT`).
- Trading execution and risk sizing are not implemented. Account enrollment and read-only bridge visibility are being added; enrollment alone does not mean the terminal is connected.

## Local setup

Install dashboard dependencies from repo root:

```bash
npm install
```

Prepare persistent local-only credentials (creates `.env`, or adds missing settings without replacing existing secrets):

```bash
npm run setup:local
```

The command creates a git-ignored `.env` with separate random 64-character webhook, admin and bridge-enrollment tokens, local loopback defaults and owner-only file permissions. The API loads this file automatically. Shell-exported values take precedence. Copy the dashboard admin token to the clipboard without printing it:

```bash
sed -n 's/^ADMIN_TOKEN=//p' .env | pbcopy
```

Keep `.env` private and never commit it. Start the read-only MT5 bridge in terminal one with the same root `.env` settings:

```bash
env -u BRIDGE_ENROLLMENT_TOKEN -u BRIDGE_HOST -u BRIDGE_PORT -u BRIDGE_DB_PATH node bridge/server.mjs
```

Start the main API in terminal two:

```bash
env -u WEBHOOK_TOKEN -u ADMIN_TOKEN -u PORT -u HOST -u APP_DB_PATH -u BRIDGE_BASE_URL -u BRIDGE_ENROLLMENT_TOKEN node server/start.mjs
```

For safe credential setup, admin-token synchronization, and webhook replay verification, follow the [local webhook test handout](docs/LOCAL-WEBHOOK-TEST.md).

Start the Vite dashboard in terminal three:

```bash
npm run dev
```

Open the URL Vite prints (default `http://127.0.0.1:5173`), paste the copied admin token into the connection panel, and click CONNECT. The token is held in page memory only and is not persisted to browser storage.


## Customer identity API (first implementation slice)

The customer identity API is available for controlled beta testing; the dashboard still uses its existing local developer API connection and has not yet been switched to customer sign-in.

The local setup command adds a private CUSTOMER_REGISTRATION_TOKEN and a 32-byte BROKER_CREDENTIALS_KEY to .env without replacing existing secrets. Back up the encryption key securely: losing it makes stored broker credentials unrecoverable. Registration is disabled when this setting is absent. Treat the token as an invite gate and do not put it in frontend code or source control. Registration creates a tenant owner and starts an HttpOnly, Secure, SameSite=Strict server-side session. Only a SHA-256 hash of the session token is stored in SQLite. Passwords are stored as scrypt hashes. Login and registration mutations require an allowed Origin from APP_ORIGINS.

Customer endpoints:
- POST /v1/auth/register — requires Origin, X-Customer-Registration-Token, email, password (12+ characters), and tenantName.
- POST /v1/auth/login — requires Origin, email, and password.
- GET /v1/auth/session — returns the current user and tenant for the session cookie.
- POST /v1/auth/logout — requires Origin and revokes the current session.

Customer broker-account records are tenant-scoped. Broker passwords are encrypted with AES-256-GCM using BROKER_CREDENTIALS_KEY, with tenant/account IDs authenticated as additional data. The customer API never returns credentials. Revocation deletes the encrypted credential fields. This is a credential-vault foundation only: it does not provision a managed MT5 runtime, validate broker login, or make an account appear connected.

## Local validation

```bash
npm test
npm run build
for f in server/*.mjs server/*.test.mjs server/pipeline/inputs/*.mjs server/pipeline/inputs/*.test.mjs; do node --check "$f"; done
```

For a safe webhook acceptance/replay test, follow [the local webhook test handout](docs/LOCAL-WEBHOOK-TEST.md).

Compile `bridge/ea/NoAdsBridge.mq5` using MetaEditor on the owner’s MT5 machine. Use a demo terminal only when a proper HTTPS bridge endpoint and enrollment credentials are provisioned. See [the milestone handout](docs/MT5-BRIDGE-MILESTONE-1-HANDOUT.md) and [the architecture](docs/ARCHITECTURE.md).

## Safety status

No order send, modify, or close operation is exposed by the currently implemented bridge or dashboard. Execution capability remains a separate, gated engineering phase requiring review and demo validation.
