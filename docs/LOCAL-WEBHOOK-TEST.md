# Local webhook test handout

This test verifies the local TradingView alert intake, duplicate handling, and dashboard visibility. It does **not** place trades; execution remains disabled.

## 1. Configure persistent local credentials and start the API

The backend now loads the repository-root `.env` automatically. It is ignored by Git. In Terminal 1, from the repository root, first stop the currently running API with `Ctrl+C`. Then preserve the exact secrets already used for the successful webhook test by writing the values from that same shell to the private file:

```zsh
if [ -z "${WEBHOOK_TOKEN:-}" ] || [ -z "${ADMIN_TOKEN:-}" ]; then
  echo "ERROR: both token variables must be present in this API Terminal. Do not overwrite .env."
else
  umask 077
  cat > .env <<EOF
WEBHOOK_TOKEN=${WEBHOOK_TOKEN}
ADMIN_TOKEN=${ADMIN_TOKEN}
HOST=127.0.0.1
PORT=8787
APP_DB_PATH=./app.sqlite
EOF
  printf '%s' "$ADMIN_TOKEN" | pbcopy
  printf 'Saved local credentials. Admin token copied for the dashboard.\n'
fi
```

This preserves the webhook secret that just passed the `202`/duplicate test. The copied clipboard value is the API's matching admin token. Do not print either secret or commit `.env`.

Start the API again in Terminal 1:

```bash
node server/start.mjs
```

Keep that terminal running. The API listens on `http://127.0.0.1:8787` by default. It reads the same `.env` file on every restart, so a separate Terminal no longer needs to recreate the secrets. If the save command reports that a token variable is empty, do not write the file; return to the shell where the successful API was started and repeat there.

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

Open `http://127.0.0.1:5173`. In the ADMIN BEARER TOKEN field, select the old masked value, paste the admin token copied in Step 1, and click **CONNECT**. That token is for the dashboard only; it is distinct from the webhook token.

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
