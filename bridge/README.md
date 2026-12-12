# Read-only MT5 bridge API (initial slice)

This service is a first, isolated bridge prototype. It is **read-only**: its only terminal command is `read_snapshot`. It has no order-placement, modification, cancellation, or close endpoint.

## Requirements

- Node.js 24 (uses built-in `node:sqlite`; no npm packages).
- Set `BRIDGE_ENROLLMENT_TOKEN` to a private random secret (at least 32 characters).
- Keep `BRIDGE_DB_PATH` on durable storage with restricted file permissions and backups.
- Run behind a TLS reverse proxy for remote terminal connections. Do not expose this service over plaintext internet HTTP.
- Enrollment token and issued terminal tokens are secrets. The terminal token is shown once during enrollment; only its SHA-256 hash is persisted by this service.

Generate a local secret without printing it into project files:

```sh
export BRIDGE_ENROLLMENT_TOKEN="$(openssl rand -hex 32)"
export BRIDGE_DB_PATH="$PWD/bridge.sqlite"
node bridge/server.mjs
```

The server defaults to binding `127.0.0.1:8787`. A reverse proxy can forward traffic to that local listener. Avoid setting `HOST=0.0.0.0` unless the network and firewall are deliberately configured.

## API slice

- `GET /health` — public liveness only; not broker connectivity.
- `POST /v1/enroll` — admin bearer token; body terminal identity (`terminalId`, numeric `login`, `server`, `platform: "mt5"`). Returns one-time terminal token. Duplicate enrollment returns 409.
- `POST /v1/admin/terminals/:terminalId/token/rotate` — admin bearer token; issues a replacement terminal token and immediately revokes the previous token. The replacement is returned once; store it securely.
- `POST /v1/admin/terminals/:terminalId/commands` — admin bearer token; currently accepts only `{ "type": "read_snapshot", "expiresInSeconds": 15..300 }`.
- `POST /v1/terminals/:terminalId/heartbeat` — terminal bearer token; reports timestamp, terminal-connected flag, trading-allowed flag, and EA version.
- `POST /v1/terminals/:terminalId/commands/poll` — terminal bearer token; one queued snapshot command at a time. Poll delivery is durably marked before returning.
- `POST /v1/terminals/:terminalId/snapshots` — terminal bearer token; accepts account/quote/orders/positions and history coverage metadata. Snapshot IDs are unique per database.
- `POST /v1/terminals/:terminalId/commands/:commandId/ack` — terminal bearer token; acknowledges a delivered read-only command.

All POST bodies are bounded to 256 KiB. Responses carry request IDs and no-store headers. Terminal timestamps are checked for limited clock skew. API errors avoid returning internal exception details.

## Tests

```sh
node --test bridge/server.test.mjs
node --check bridge/server.mjs
node --check bridge/server.test.mjs
```

Tests use a temporary SQLite database and loopback HTTP server. They cover auth, enrollment duplicate protection, heartbeat, snapshot idempotency, read-only command allowlisting, poll, and acknowledgement. They do not test an actual MT5 terminal, broker connection, TLS proxy, VPS recovery, or trading behavior.

## Known gaps before remote deployment

- Enrollment has no terminal-token rotation/revocation yet.
- Snapshot payloads now have bounded field checks, finite numeric validation, and a 500-item cap for order/position arrays; broader operational hardening remains.
- Rate limiting, TLS proxy configuration, observability/metrics, backups/restore drills, and secret rotation procedure are not yet implemented.
- The MQL5 EA remains a prototype and has not been compiled or verified against a live terminal.
- This prototype is not production-ready and must not be used to route trades.


## Read-only EA client (prototype)

Source: `bridge/ea/NoAdsBridge.mq5`. It sends a heartbeat on a timer, polls for the sole allowlisted `read_snapshot` command, submits a snapshot of account identity, one configured symbol quote, active orders and positions, then acknowledges the command. Snapshot IDs are kept within the API identifier bounds. It has **no MQL trade functions**.

To prepare a local MT5 demo terminal (not yet a verified test):
1. Compile the EA in MetaEditor. Compilation has not been performed in this remote session because MetaEditor/MT5 is unavailable here.
2. Enroll a terminal using the API; store the returned terminal token in a protected local EA input/config, not Git or chat.
3. In MT5 terminal settings, add the bridge HTTPS origin to the Expert Advisors' allowed WebRequest URLs.
4. Attach the EA to a chart, set the enrolled terminal ID/token, base URL and quote symbol, and observe logs/heartbeats. Do not enable any trading command; none exists in this EA.
5. Verify API snapshot account login/server/platform identity matches the enrolled terminal and compare reported active orders/positions with the terminal manually.

The EA snapshot intentionally marks historical deal coverage incomplete. Quote time is labeled as broker-server time (no timezone conversion is assumed). This is a monitoring prototype, not a broker-state finality proof or a production execution bridge.
