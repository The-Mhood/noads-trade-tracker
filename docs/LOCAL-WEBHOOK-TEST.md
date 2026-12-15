# Local webhook test handout

This test verifies the local TradingView alert intake, duplicate handling, and dashboard visibility. It does **not** place trades; execution remains disabled.

## 1. Start the API

Start the backend in its own terminal using the existing configured `WEBHOOK_TOKEN` and `ADMIN_TOKEN` values:

```bash
node server/start.mjs
```

Keep that terminal running. The API listens on `http://127.0.0.1:8787` by default.

## 2. Send a valid test alert

In a second terminal, enter the **same `WEBHOOK_TOKEN` configured in the API process**. This is **not** the `ADMIN_TOKEN` you enter in the dashboard; the two secrets serve different endpoints and should be distinct. The input is hidden as you type. If the request returns `401`, the entered value does not match the `WEBHOOK_TOKEN` used by the currently running API process:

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

**Do not** type the literal text `YOUR_WEBHOOK_TOKEN`; it is only a placeholder and will correctly produce HTTP `401 Unauthorized`. A correct-looking payload cannot compensate for a wrong token. The API intentionally returns the same generic unauthorized response rather than revealing which secret was expected.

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
