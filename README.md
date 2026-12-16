# NoAds Trade Tracker

NoAds Trade Tracker is a personal TradingView alert intake and MT terminal integration project. The currently implemented dashboard/API checkpoint is **read-only**: alerts are stored and observed; automated order execution is not enabled.

## Current local development slice

- Node.js 22+ backend using built-in `node:sqlite` and HTTP.
- React 18 + TypeScript + Vite monitoring dashboard.
- Dashboard reads authenticated signal summary, inbox list/detail APIs, and audit feed.
- Vite local proxy maps `/api/*` to `http://127.0.0.1:8787/*`.
- Self-hosted MT5 bridge remains a separate read-only terminal heartbeat/account snapshot adapter.
- Trading execution, risk sizing, account connection UI, and order mutation are not currently wired into this dashboard.

## Local setup

Install dashboard dependencies from repo root:

```bash
npm install
```

Set `WEBHOOK_TOKEN` and `ADMIN_TOKEN` privately in the **same shell** used to start the API. Each must be at least 32 characters and they must be distinct. For a local test, generate a webhook token with `export WEBHOOK_TOKEN="$(openssl rand -hex 32)"`; keep it available to the shell that runs the API. The [local webhook test handout](docs/LOCAL-WEBHOOK-TEST.md) explains how to copy it safely to a second Terminal for testing.

Start the API in terminal one:

```bash
node server/start.mjs
```

Start the Vite dashboard in terminal two:

```bash
npm run dev
```

Open the URL Vite prints (default `http://127.0.0.1:5173`) and enter the API's admin token in the connection panel. Token is held in page memory and is not persisted to browser storage.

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
