# Self-hosted MT5 Bridge — Engineering Plan

**Decision status:** Owner selected the self-hosted MT5 bridge as the preferred execution integration to build (2026-12-12). This is an engineering direction, not permission to place orders or claim production readiness. MetaApi POC-1 evidence remains separate and must not be relabeled PASS.

## Goal

Run a customer-owned MT5 terminal on a Windows VPS, with a project-owned Expert Advisor (EA) that communicates outbound over HTTPS with our bridge service. This removes MetaApi's hosted terminal from the execution path. The VPS/terminal/broker remain external availability dependencies; "always up" means supervised recovery and observable health, not a 100% uptime guarantee.

## Proposed topology

TradingView webhook → App backend (auth, dedupe, signal validation, risk + audit) → Bridge API + durable command queue ↔ outbound HTTPS poll / heartbeat / readback ↔ MT5 EA on Windows VPS → MT5 terminal → broker trade server.

The EA initiates outbound requests; no inbound port is opened on the VPS. Each terminal is enrolled with a distinct bridge identity and secret. Secrets are stored outside source control and transmitted only over TLS. The bridge service must not accept arbitrary commands from the terminal or expose account credentials.

## EA / bridge responsibilities

**EA (MQL5):**
- Startup handshake; report terminal/account identity, broker server, terminal build, EA version, algo-trading state, and connection state.
- Heartbeat and bounded polling with server-issued backoff.
- Read and report account info, symbols/specifications, quotes, open orders, positions, and history snapshots with timestamps and cursor/coverage metadata.
- Receive a command only after validating its account binding, expiry, unique id, allowed command type, and authentication.
- Execute only allowlisted operations (initially read-only health/snapshot; later market/pending order, modify, cancel, close as individually gated capabilities).
- Return request correlation id, MT5 retcode, order/deal/position tickets, and terminal readback. A timeout or lost acknowledgement is UNKNOWN, never an automatic retry.
- On reconnect, reconcile outstanding command ids and account state before accepting new execution commands.
- Fail closed on stale quote, trading disabled, disconnected terminal, incomplete state/history, invalid SL/TP, or identity mismatch.

**Bridge service (Node.js/TypeScript):**
- Authenticated enrollment, heartbeat, snapshot ingest, command polling and acknowledgement endpoints.
- Durable command lifecycle: queued → delivered → acknowledged → reconciled, or explicit unknown/rejected; idempotency key and uniqueness per account.
- No blind retry of a command whose delivery/execution may have occurred.
- Audit log with UTC timestamps and request IDs; redact credentials and secrets.
- Health endpoint and metrics for terminal last-seen, broker connectivity, queue age, outstanding UNKNOWN commands, EA/version drift, and synchronization state.
- Rate limits, TLS, strict schemas, per-account authorization, secret rotation/revocation, and admin kill switch.
- Database-backed queue; never rely on in-memory queue as the only record.

## Availability and recovery

- Windows VPS with reputable provider, fixed host identity, automatic OS restart policy, MT5 terminal auto-start, EA attached to intended chart, and Windows Task Scheduler/service watchdog.
- Watchdog checks process existence and bridge heartbeat; restart terminal/EA on crash with bounded backoff. Do not restart-loop on broker auth errors.
- Bridge API hosted separately with process supervision and managed durable database/backups.
- Monitoring alerts when heartbeat is stale, broker disconnected, EA missing, queue stalls, or account state cannot be reconciled.
- Recovery procedure: restore terminal, verify identity and synchronization, perform read-only snapshot, reconcile outstanding commands, then resume only after all safety gates clear.
- Availability objectives and VPS/provider cost require explicit later decision; redundant terminals on one account can create duplicate execution risk and are not assumed.

## Safety gates

- Keep the existing canonical TradeInstruction, risk engine, idempotency, journal/audit, protection readback, account-wide exposure baseline, and UNKNOWN fencing.
- EA is an execution adapter, not a second risk engine. Backend remains the source of policy; EA independently validates mechanical constraints and command binding.
- Stop-loss remains mandatory for automated entries; broker-confirmed SL/TP readback required where the policy expects protection.
- Initially implement and test **read-only bridge connectivity and snapshots only**. Execution commands are a separate stage requiring simulation/unit tests, code review, a demo account, explicit test authorization, and case-by-case review.
- No live/prop account use, no real-money orders, no automated order retry after ambiguous outcomes.
- Do not put MT5 passwords, bridge tokens, or private keys in Git, logs, chat, or frontend bundles.

## Implementation sequence

1. **Contract + threat model:** API schemas, enrollment/auth, command state machine, identity binding, replay/idempotency, data freshness and history completeness definitions.
2. **Bridge service read-only slice:** health, authenticated heartbeat, poll, snapshot ingest; durable storage and unit/integration tests.
3. **MQL5 EA read-only slice:** enrollment/heartbeat/poll, account identity, account/quote/order/position snapshots, reconnect behavior; test using MT5 Strategy Tester where applicable and compile with MetaEditor.
4. **Operational packaging:** VPS bootstrap guide, terminal/EA watchdog, secure config, logs/metrics, recovery runbook.
5. **Execution adapter behind disabled feature flag:** simulate commands first, then demo-only market and pending types incrementally. Reconcile broker state and independently review every test result.
6. **Production gate:** resilience drills, reconnect and crash recovery, duplicate/replay tests, security review, audited broker finality/protection semantics, documented SLO and owner approval.

## What this does not claim

This document does not assert the EA is compiled, the bridge is deployed, a broker is connected, orders are tested, or 24/7 uptime is achieved. Those are evidenced milestones, not assumptions.
