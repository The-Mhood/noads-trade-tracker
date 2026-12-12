# TradingView → Signal Intake → MT5 Bridge Contract (Design Draft)

**Status:** Design only. The self-hosted bridge currently supports read-only snapshots; this document does not add order execution or claim the webhook receiver exists.

## 1. Target flow

1. TradingView strategy/alert sends an HTTPS POST to our public webhook URL.
2. The intake handler authenticates the alert, validates its schema and size, records it durably, and responds quickly with an accepted/rejected HTTP status.
3. An asynchronous signal processor resolves the user’s configured strategy, broker account, symbol mapping, and policy. It performs deduplication, freshness checks, signal normalization, and risk evaluation.
4. If allowed, the platform creates a durable transfer/command record bound to one enrolled terminal and one account. The self-hosted EA polls outbound over HTTPS.
5. EA checks command authenticity, identity, expiry and mechanical safety constraints. In the current milestone it may only report/read snapshots. Future trade execution must be separately feature-gated.
6. Execution-capable future EA returns broker retcode and ticket identifiers; platform reconciles the result against readback. Ambiguous delivery/execution becomes UNKNOWN and blocks automatic resend.

TradingView does not connect directly to MT5, and it should not be given broker login credentials or bridge bearer tokens.

## 2. Webhook intake requirements

- Public endpoint uses HTTPS on port 443 (or supported standard webhook port); do not expose a custom port to TradingView.
- Endpoint is independent of the MT5 terminal and should return within TradingView's documented timeout. Acknowledge only after durable intake commit, not after trade execution.
- Keep request body size bounded; parse JSON strictly; reject malformed, stale, expired, unsupported, or incorrectly authenticated alerts.
- Configure TradingView's supported webhook authentication/certificate mechanisms where applicable. A shared secret in the alert body may be used only as a carefully managed credential; never embed broker credentials. Rotate secrets and redact them from logs.
- Do not treat source IP alone as authentication. Use provider-published IP allowlisting as defense in depth only if kept current.
- Rate limit by credential, user, strategy and source. Add replay and duplicate protection.
- A durable queue/outbox is required; webhook success means safely accepted for processing, not that a broker order was placed.
- Monitor webhook delivery failures, latency, intake backlog and processor lag.

## 3. Proposed normalized signal envelope (v1 draft)

The schema is illustrative pending product decisions and must be validated against the existing canonical TradeInstruction/risk engine before implementation.

```json
{
  "schemaVersion": "1",
  "eventId": "strategy-generated-unique-id",
  "strategyId": "user-configured-strategy",
  "issuedAt": "2026-12-12T12:00:00Z",
  "expiresAt": "2026-12-12T12:00:30Z",
  "symbol": "EURUSD",
  "action": "BUY",
  "orderType": "MARKET",
  "quantity": 0.01,
  "stopLoss": 1.08000,
  "takeProfit": 1.08500,
  "timeInForce": "GTC"
}
```

Rules:
- eventId is mandatory and idempotent within a strategy/user namespace.
- Issued/expiry times must be UTC, validated and bounded by configured freshness policy.
- Symbol is a strategy/source symbol; a user-configured mapping resolves it to the broker's exact symbol (including suffix/prefix).
- Actions and order types are explicit enums. No arbitrary code, shell commands, MQL snippets, or free-form execution instruction.
- Quantity is not accepted as final authorization: backend risk policy resolves permitted volume and exposure. Contract must specify whether this is fixed lots, risk percentage, or target sizing.
- SL/TP requirements, allowed order types, partial-close semantics, netting/hedging behavior and price deviation are not finalized.
- No execution until a canonical instruction and risk engine mapping are confirmed.

## 4. Transfer and command lifecycle

Suggested lifecycle:
- RECEIVED → VALIDATED → REJECTED (validation/policy failure)
- VALIDATED → RISK_APPROVED → QUEUED
- QUEUED → DELIVERED → ACKNOWLEDGED → RECONCILING → CONFIRMED
- Any uncertain terminal outcome → UNKNOWN (requires readback/reconciliation; no blind resend)
- Expired queued item → EXPIRED
- Terminal policy/identity rejection → REJECTED

A command carries an immutable command ID, event/idempotency key, account and terminal binding, created/expiry timestamps, normalized instruction hash, and policy/risk decision reference. Persist state transitions and actor/time in an append-only audit trail. Uniqueness constraints must prevent duplicate transfers across repeated TradingView webhook deliveries.

The terminal poll protocol should use leases or an explicit delivery receipt; acknowledgment of receipt must not be conflated with broker execution confirmation. Exactly-once execution cannot be assumed across network failure. Design for at-least-once transport with idempotent processing and conservative UNKNOWN fencing.

## 5. Account and terminal mapping

- User connects a terminal through explicit enrollment; each terminal identity is pinned to broker login, server and platform.
- User selects the intended account and strategy destination in the dashboard; backend stores the association and checks it on every signal.
- EA sends outbound HTTPS only. No inbound MT5/VPS port should be opened for this bridge.
- Bridge token is per terminal, rotatable/revocable, stored hashed server-side and kept out of source control, browser code and logs.
- Broker password remains exclusively in the MT5 terminal.
- Verify symbol specification, volume min/max/step, tick size/value, stops/freeze levels, trading sessions and account mode before any later execution support.

## 6. Security, operational and product gates

Before customer-facing beta:
- TLS deployment, rate limits, schema validation, durable DB and backup/restore drill.
- Per-user authorization and tenant isolation; secrets management, rotation and revocation.
- Admin kill switch, terminal disable switch, strategy disable switch and account-wide execution halt.
- Audit/event log, metrics, alerting and support diagnostics with credential redaction.
- User-facing statuses clearly distinguish webhook received, signal accepted, transfer queued, terminal online, broker execution confirmed, rejected, and UNKNOWN.
- Demo-account test matrix: duplicates/replays, expired alert, symbol mismatch, disabled Algo Trading, disconnect before/after poll, EA restart, broker rejection, slippage/deviation, invalid stops, partial fill, and uncertain acknowledgement.
- Independent security review, risk controls review and jurisdiction-specific legal/compliance review before live-money launch.

## 7. Implementation sequence from the current read-only baseline

1. Inspect existing canonical TradeInstruction, risk engine, idempotency and journal code; reconcile this draft with actual contracts.
2. Implement webhook intake plus tests for auth, validation, durability, dedupe and fast acknowledgment. No MT5 trade send.
3. Add strategy/account configuration and dashboard statuses.
4. Define execution command protocol and simulate it against mock terminal outcomes.
5. Add demo-only gated EA execution incrementally, with reconciliation and UNKNOWN fencing.
6. Run user-side MetaEditor compile and demo terminal tests; record evidence before changing the milestone status.

## 8. External integration facts to verify at implementation time

TradingView documents webhook alert setup, supported ports, authentication/certificate options, credential cautions and delivery errors. MetaTrader documents the EA WebRequest API and the terminal's trusted URL setting. These behaviors should be rechecked against official documentation when coding/deploying; this design is not itself a claim of provider compliance.
