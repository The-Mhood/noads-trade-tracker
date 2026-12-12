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
- `POST /v1/enroll` — admin bearer token; body terminal identity (`terminalId`, numeric `login`, `server`, `platform: "mt5"`). Returns one-time terminal token. Duplicate enrollment returns 409; no re-enrollment/rotation route yet.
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
- Add strict per-field schema/size bounds for nested snapshot objects and explicit snapshot account identity match against enrolled login/server.
- Rate limiting, TLS proxy configuration, observability/metrics, backups/restore drills, and secret rotation procedure are not yet implemented.
- A read-only MQL5 EA client is not yet implemented.
- This prototype is not production-ready and must not be used to route trades.
