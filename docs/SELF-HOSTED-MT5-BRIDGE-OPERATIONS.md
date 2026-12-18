# Self-hosted MT5 Bridge — Operations Runbook (Draft)

**Scope:** operational checklist for the existing read-only bridge API and prototype MT5 EA. This is not a deployment record. No host, TLS endpoint, broker account, or live service is configured by this document.

## 1. Current capability boundary

- API command allowlist contains only `read_snapshot`.
- EA reports heartbeat and account/quote/open-order/position snapshots.
- No order placement, modification, cancellation, or close API/EA function is implemented.
- EA compile and terminal integration remain unverified pending owner-side MetaEditor/MT5.
- Do not use this prototype for automated trade routing.

## 2. Deployment prerequisites

Before exposing the API remotely, an operator must confirm:

- Node.js 24 is installed and bridge integration tests pass on the target runtime.
- A dedicated service account owns the bridge process and database directory.
- A durable, access-restricted path is configured for `BRIDGE_DB_PATH`.
- `BRIDGE_ENROLLMENT_TOKEN` is generated using a cryptographically secure random source and injected through the host's secret mechanism, not shell history, repository files, or source.
- A TLS reverse proxy terminates HTTPS; the bridge itself remains bound to loopback.
- Firewall permits only the required HTTPS ingress to the proxy; bridge port 8788 is not publicly exposed.
- TLS certificate renewal, service restart, host updates, time synchronization, disk capacity, log retention and monitoring are configured.
- Backup and restore procedure is tested before enrollment of any terminal.

## 3. API host start and health checks

Run from the repository root using the service manager's secret/environment injection. For a manual development check only:

```sh
export BRIDGE_ENROLLMENT_TOKEN="$(openssl rand -hex 32)"
export BRIDGE_DB_PATH="$PWD/bridge.sqlite"
export BRIDGE_HOST=127.0.0.1
export BRIDGE_PORT=8788
node bridge/server.mjs
```

The sample command creates a fresh secret and is not suitable as a persistent production secret-management strategy.

- Check `GET /health` through the local listener and then through the TLS proxy.
- Treat health as process liveness only; it does not prove broker connectivity or EA health.
- Confirm externally that the backend port is unreachable directly and only HTTPS proxy access is exposed.
- Never echo secret environment values in diagnostics.

## 4. Terminal enrollment and token handling

1. Choose a stable unique terminal ID and pin the intended MT5 login, broker server and platform.
2. Enroll using the admin bearer credential from a secure operator environment.
3. Store the returned terminal bearer token only in protected local terminal configuration/EA inputs. It is returned once; do not paste it into chat, commit it, or place it in a frontend bundle.
4. Configure the EA's bridge HTTPS origin in MT5's trusted WebRequest URL list.
5. Attach the EA only to the intended demo terminal/chart and verify heartbeat identity matches the enrollment.
6. If token exposure is suspected, rotate through the authenticated admin endpoint; securely replace the EA input. Rotation revokes the prior token immediately.
7. Reconcile identity and current snapshot before treating the terminal as operational.

## 5. Monitoring checklist

Alert or investigate on:
- API process/HTTPS liveness failure.
- Terminal heartbeat older than the chosen freshness threshold.
- Enrolled account login/server/platform mismatch.
- Snapshot ingestion errors, invalid payloads, duplicate IDs or clock-skew rejection.
- Command queue age, delivered-but-unacknowledged commands, and expired commands. A terminal poll reaps its expired queued **and delivered** commands; an acknowledgement arriving after expiry is rejected with `409`. If a terminal is offline, its expired delivered row remains visible until the terminal reconnects and polls; this is poll-driven cleanup, not a background scheduler.
- Disk capacity, SQLite errors, backup age and restore test failure.
- EA version drift or MT5 terminal disconnected / Algo Trading disabled state.

Thresholds, metrics backend, alert destinations and support SLO are intentionally not prescribed yet; owner/product decisions and hosting evidence are required.

## 6. Backup and recovery

- Decide a retention policy and encrypted off-host backup destination before customer data is stored.
- Prefer a SQLite-consistent backup mechanism; do not copy a live database file without accounting for WAL state.
- Record backup timestamp, database integrity check result and file permissions.
- Perform restore drills into an isolated environment; validate terminal enrollment, token hashes, command state and snapshots.
- After a host restore or suspected state loss, keep terminal command processing paused until outstanding command/ack state is reconciled.
- Do not regenerate/re-enroll terminal identities casually; preserve identity binding and auditability.

## 7. Windows MT5 terminal recovery

1. Confirm Windows host and MT5 terminal are running; avoid restart loops on broker authentication failures.
2. Verify broker connection, account login/server, terminal build and Algo Trading state manually.
3. Verify EA is attached to the intended chart, with correct bridge URL, terminal ID and token.
4. Confirm trusted WebRequest URL list includes the HTTPS origin.
5. Inspect EA logs and bridge heartbeat; verify the terminal identity is unchanged.
6. Request/read a fresh snapshot and compare account, quote, orders and positions against MT5 manually.
7. Investigate pending command or snapshot discrepancy before declaring recovery complete.

A process restart or heartbeat alone is not evidence that the account state is synchronized.

## 8. Security and incident response

- Revoke/rotate terminal token if compromised; restrict enrollment admin credential and rotate it through the planned secret-management procedure.
- Preserve relevant logs/audit data while redacting tokens and account secrets.
- If terminal identity, snapshot, queue state or database integrity is uncertain, stop further command issuance and escalate for reconciliation.
- For any future execution-capable release, introduce separate execution kill switches, demo-only gating, UNKNOWN fencing and broker readback/reconciliation before activation.
- No live/prop account use is authorized by this runbook.

## 9. Readiness status

The checklist is a design/runbook draft. TLS deployment, service supervision, monitoring, backups/restore drills, Windows watchdog, MetaEditor compilation and terminal validation have not been performed or evidenced in this session.

## 2026-12-16 local port separation

The main webhook/dashboard API defaults to loopback port `8787`. The independent self-hosted MT5 bridge now defaults to loopback port `8788` and uses only `BRIDGE_HOST`, `BRIDGE_PORT` and `BRIDGE_DB_PATH`; it no longer shares the generic `HOST`/`PORT` variables. This allows both services to run locally without competing for the same listener.

## 2026-12-16 command-expiry hardening

The poll endpoint now transitions both `queued` and `delivered` commands to `expired` when their deadline has passed. A delayed terminal acknowledgement is rejected rather than reviving an expired command. Cleanup is currently triggered by that terminal's next authenticated poll; this change does **not** add a background expiry worker, so an offline terminal's expired row remains until it polls again.

A regression test uses an injected clock to deliver a read-only snapshot command, advance beyond its expiry, poll again, verify the persisted `expired` state, and verify that a late acknowledgement receives `409`. The source is committed; local test execution is still required on the owner's machine.
