# Local webhook test handout

This test verifies the local TradingView alert intake, duplicate handling, and dashboard visibility. It does **not** place trades; execution remains disabled.

## 1. Configure and start the API

Open Terminal 1 at the repository root. The API needs both secrets in the **same shell that starts the process**. Your dashboard admin token may already be set, but the webhook token must also be set. Generate a fresh random webhook token and copy it to the macOS clipboard without printing the secret:

```zsh
export WEBHOOK_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$WEBHOOK_TOKEN" | pbcopy
printf 'Webhook token is set (%s characters) and copied.\\n' "${#WEBHOOK_TOKEN}"
printf 'Admin token length: %s\\n' "${#ADMIN_TOKEN}"
```

Confirm the admin-token length is at least 32. If it is zero or shorter than 32, configure a separate admin token before starting the API. Do not make the two tokens identical.

Now start the API in that same Terminal 1:

```bash
node server/start.mjs
```

Keep that terminal running. The API listens on `http://127.0.0.1:8787` by default. If it reports that port 8787 is already in use, stop the existing API process in its original terminal before starting this one; do not start a second instance.

## 2. Send a valid test alert

In Terminal 2, paste the copied token into the hidden prompt below. This must be the **same `WEBHOOK_TOKEN` that was generated in Terminal 1**. It is **not** the `ADMIN_TOKEN` entered in the dashboard.

```bash
read -s "WEBHOOK_TOKEN?Enter the configured WEBHOOK_TOKEN: "
printf '\n'
curl -i -X POST http://127.0.0.1:8787/v1/webhooks/tradingview \
  -H "Authorization: Bearer ${WEBHOOK_TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{"v":1,"action":"buy","symbol":"EURUSD","entry":"1.1000","sl":"1.0950","tp":"1.1100"}'
```

Expected: HTTP `202 Accepted`, JSON status `received`, and `execution: disabled`.

## 3. Replay the exact same request

Run the same `curl` request again without changing even one character in the JSON body.

Expected: HTTP `200 OK` and JSON status `duplicate_ignored`. This replay should not create a second signal record.

When finished, clear the shell variable:

```bash
unset WEBHOOK_TOKEN
```

**Do not** type the literal text `YOUR_WEBHOOK_TOKEN`; it is only a placeholder and will correctly produce HTTP `401 Unauthorized`. A correct-looking payload cannot compensate for a wrong token. If you see `401`, verify that the hidden prompt received the clipboard value generated in Terminal 1 and that the API was started in that same Terminal 1 after setting `WEBHOOK_TOKEN`. The API intentionally returns a generic unauthorized response rather than revealing which secret was expected.

## 4. Confirm in the dashboard

Open `http://127.0.0.1:5173`, enter the API's configured `ADMIN_TOKEN`, and click **CONNECT** or **REFRESH**.

Expected:
- Inbox signals: `1`
- Received: `1`
- Audit events: `2` (one `signal_received`, one `signal_duplicate`)
- The newest audit event is `signal_duplicate`.
- Execution remains disabled.

The dashboard keeps the admin token in page memory only. After a full browser reload, enter it again.

## 5. Run automated checks

From the repository root:

```bash
npm test
npm run build
```

These commands exercise the local application and bridge tests and compile the production dashboard. They do not contact a broker or execute orders.
