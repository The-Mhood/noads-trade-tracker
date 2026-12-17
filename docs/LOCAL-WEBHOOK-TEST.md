# Local webhook and dashboard smoke test

This checks the local API, the TradingView-compatible URL-token route, dashboard authentication, signal persistence and audit visibility. It does **not** place trades; execution remains disabled.

## 1. Create persistent local credentials

From the repository root:

```bash
npm run setup:local
```

This creates `.env` only if it does not already exist. It generates separate random webhook/admin tokens and sets local API defaults. The file is git-ignored and created with owner-only permissions. It never prints the secret values. If `.env` already exists, it is left unchanged.

## 2. Prepare and start both backend services\n\nRun `npm run setup:local` again after pulling the MT5 account batch. It adds only missing bridge settings to an existing `.env` and preserves the current webhook/admin credentials.\n\nStart the read-only MT5 bridge in Terminal 1:\n\n```bash\nnode bridge/server.mjs\n```\n\nKeep it running. It listens on `127.0.0.1:8788`.\n\n## 3. Start the main API

Copy the admin token to your clipboard (without printing it), then start the API:

```bash
sed -n 's/^ADMIN_TOKEN=//p' .env | pbcopy
node server/start.mjs
```

Keep this Terminal running. It listens on `http://127.0.0.1:8787`. The API automatically loads the repository-root `.env`; shell-exported values take precedence over values in the file.

## 4. Connect the dashboard

In a second Terminal:

```bash
npm run dev
```

Open `http://127.0.0.1:5173`. Paste the admin token copied in Step 2 into ADMIN BEARER TOKEN, then click CONNECT.

Expected: `Connected successfully`. The dashboard should display any previously stored signals and audit events. For the known prior local test, expect one signal and two audit events if `app.sqlite` was retained. A fresh database will show zero until a webhook is sent.

If the dashboard returns `Admin authentication failed`, select the entire token field and paste again from the API's `.env`. The admin token is different from the webhook token. Do not rotate secrets merely to retry the dashboard.

## 5. Optional local webhook route smoke test

TradingView's alert configuration supplies a webhook URL and alert-message body, not a custom Authorization-header field. The backend therefore supports a per-user secret in the URL path:

`POST /v1/webhooks/tradingview/{WEBHOOK_TOKEN}`

To test this route locally, open a third Terminal and run:

```zsh
WEBHOOK_TOKEN="$(sed -n 's/^WEBHOOK_TOKEN=//p' .env)"
curl -i -X POST "http://127.0.0.1:8787/v1/webhooks/tradingview/${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"v":1,"action":"buy","orderType":"market","symbol":"EURUSD","entry":"1.1000","sl":"1.0950","tp":"1.1100"}'
unset WEBHOOK_TOKEN
```

Expected on the first send of that exact body: HTTP `202`, `status: received`. Sending the exact same request again returns HTTP `200`, `status: duplicate_ignored`.

For a **pending BUY LIMIT** instruction, the alert body must identify the order type and entry explicitly:

    {"v":1,"action":"buy","orderType":"limit","symbol":"EURUSD","entry":"1.1000","sl":"1.0950","tp":"1.1100"}

A pending SELL LIMIT uses action "sell" with entry above the stop-loss and take-profit below entry. A pending BUY/SELL STOP uses orderType "stop". The parser defaults an omitted orderType to "market" for backward compatibility; it does not infer pending orders. These are normalized inbox instructions only—no broker order is sent yet.

The previous bearer-header route remains supported for local callers. Do not paste the URL/token into chat or screenshots. Production use still requires a public HTTPS endpoint on port 443 and proxy/access-log redaction; localhost is not reachable by TradingView.

## 6. Automated checks

From the repository root:

```bash
npm test
npm run build
```

The root suite currently contains 27 Node test cases. These tests and the frontend build do not connect to MT5 and do not execute orders.
