# TradingView → Canonical TradeInstruction → Self-hosted MT5 Bridge

**Status:** Architecture design only. TradingView webhook delivery + the existing receiver's parse/token/dedupe behavior passed POC-2 (2026-10-03; see `docs/poc/POC-2-results.md`). The current self-hosted bridge is read-only. This document does not add execution capability or claim production readiness.

## 1. Existing product contract (source of truth)

The authoritative product behavior is in `docs/ARCHITECTURE.md` §§2, 3, 3A, 3B, 6, 8A and `docs/HANDOFF.md` §5. Preserve these constraints:

- Every input adapter emits the same canonical `TradeInstruction`; trading logic stays outside chart/input components.
- Each enabled account is sized independently from its own configured **risk percentage** and risk basis. No fixed-lot fallback and no alert-supplied dollar risk.
- Stop-loss is mandatory. Missing SL is rejected (`missing_stop_loss`).
- Symbol mapping, broker contract/tick/lot rules, margin checks, account limits, kill-switch and risk policy precede execution.
- v1 fan-out routes one signal to every enabled account; account-specific rejection/outcome is separately visible. Disabled accounts are excluded from new trades only.
- Idempotency must span webhook reception through execution. Uncertain submit outcomes are UNKNOWN and fenced; never assume timeout/HTTP 5xx means broker rejection or blindly resend.
- executionMode defaults to auto; confirm mode exists. These behaviors need preserve canonical project policy.
- TradingView public website must not be embedded, scraped or proxied. Alert webhook is the v1 input; licensed Charting Library/workspace is a separate v2 path.

## 2. Target topology

TradingView alert → HTTPS webhook intake → durable receipt + dedupe → alert input adapter → canonical TradeInstruction → per-account symbol mapping and risk/sizing → execution adapter selection → durable account-bound transfer command → self-hosted bridge API ↔ outbound HTTPS poll/heartbeat ↔ EA on MT5 terminal/VPS → broker trade server → broker readback/reconciliation → per-account outcome/dashboard.

TradingView does not connect directly to MT5. Broker passwords remain inside the MT5 terminal. The EA initiates outbound HTTPS; do not open inbound VPS ports for this bridge.

**Adapter boundary:** the self-hosted bridge should be one swappable execution adapter. The existing MetaApi adapter/POC evidence remains distinct; selecting a bridge does not relabel MetaApi POC-1 as PASS. Phase 1 remains governed by the evidence gates recorded in HANDOFF and ARCHITECTURE.

## 3. Webhook intake (POC-2 passed; production work remains)

POC-2 verified a real TradingView alert delivery and byte-identical replay into the project receiver: parsed payload, valid-token acceptance, duplicate ignored, wrong token HTTP 401. The observed payload used string numerics, e.g. action `buy`, symbol `BTCUSDT`, entry, SL and TP. This is evidence of webhook feasibility, not execution readiness.

Production intake requirements:
- Public HTTPS endpoint on a TradingView-supported port; quick response after durable commit, not after broker execution.
- Strict size/schema validation; coerce TradingView string numerics deliberately and reject non-finite/invalid values.
- Authenticate with managed per-user/strategy webhook credentials; rotate and redact secrets. IP filtering is defense-in-depth only, not sole authentication.
- Durable receipt/outbox, idempotent dedupe, replay/freshness controls, rate limits, visible receiver health, and monitoring for missed alerts/backlog.
- Alert symbol/side/entry/SL/TP are untrusted input. Reject missing SL; no guessed symbols or implicit risk amounts.
- Market-hours behavior and alert non-redelivery must be represented in UI and ops monitoring.

## 4. Alert payload and normalization

An example aligned to POC-2's observed shape and the product's canonical instruction (illustrative; actual parser contract in `poc/webhook-receiver.mjs` and canonical `TradeInstruction` must be inspected before implementation):

```json
{
  "v": 1,
  "action": "buy",
  "symbol": "EURUSD",
  "entry": "1.08000",
  "sl": "1.07800",
  "tp": "1.08400"
}
```

Adapter duties only:
1. Authenticate/verify credential context.
2. Parse strict versioned schema and convert string numerics to validated numeric domain values.
3. Validate side, symbol, entry semantics, mandatory SL, optional TP and freshness/deduplication identifiers.
4. Produce canonical `TradeInstruction` or explicit rejection with stable reason.
5. Do not calculate final lots, fan-out, or implement risk policy in the adapter.

Before coding, inspect canonical TradeInstruction definitions and the current alert receiver. Do not introduce an incompatible `quantity`, arbitrary `strategyId`, or `expiresAt` shape as a replacement for established contract. Add event identity/freshness only in a compatible, deliberate extension.

## 5. Account mapping, sizing and transfer

- Resolve each enabled account destination and its enrolled terminal identity server-side.
- Resolve TradingView ticker to broker symbol through configured mapping (including suffix/prefix); unknown mapping rejects explicitly.
- Risk engine calculates size independently for each account using the account's risk percent and locked/current-balance basis, entry-to-SL distance, broker tick economics and volume constraints. Show planned size and max planned loss according to product UI/policy.
- Run account-specific limits, funds/margin checks and global/account kill switches before enqueueing.
- Command is immutable and bound to user, account, terminal, instruction revision/hash, unique idempotency key, policy decision and expiry.
- Do not let client or EA override backend risk authorization. EA performs independent mechanical validation as defense-in-depth.

## 6. Durable command lifecycle and uncertain outcomes

Proposed bridge-side lifecycle, mapped to existing project states before implementation:

`QUEUED → DELIVERED → RECEIPT_ACK → SUBMITTING → BROKER_RESULT → RECONCILING → CONFIRMED`

Terminal branches: `REJECTED`, `EXPIRED`, or `UNKNOWN`. Receipt acknowledgment means command received—not broker execution confirmed.

Transport can redeliver; command identity and terminal-side dedupe must make repeated delivery harmless. Persist every state transition and correlation id. After a timeout or lost acknowledgement during submission, set UNKNOWN and apply the canonical scope-aware submission fence. Reconcile using broker order/position/deal/history evidence and readback; no blind retry. Exactly-once broker execution cannot be assumed across network failure.

## 7. EA and bridge responsibilities

**EA (MQL5):**
- Heartbeat reports terminal/broker connection, account login/server/platform, EA version and algo-trading state.
- Poll only authenticated server-originated commands; verify terminal/account binding, expiry, idempotency and allowlisted command type.
- Report account/symbol specifications, quote and open orders/positions with timestamp/coverage semantics.
- Future order execution must validate constraints mechanically and report MT5 retcode, tickets, fills, attached protection and readback.
- Reconnect/restart requires snapshot and reconciliation of outstanding commands before new submits.
- Fail closed on stale quote, disconnected terminal, disabled algo trading, identity mismatch, incomplete account state, invalid SL/TP or unsupported contract rules.
- No automated resend for ambiguous submit outcome.

**Bridge API/service:**
- Per-terminal credentials, hash at rest, rotation/revocation, TLS, rate limits and strict schemas.
- Durable database-backed queue and audit; never memory-only state.
- Account/terminal tenant isolation, admin/account/strategy kill switches.
- Metrics/alerts for stale heartbeat, broker disconnect, queue age, UNKNOWN backlog, snapshot freshness and EA version drift.
- Keep secrets out of source control, logs and frontend. Restrict DB file permissions and exercise backups/restores.

## 8. Demo validation matrix before any execution-enabled milestone

Only after canonical adapter/risk path has been reviewed and execution explicitly enabled in a demo-only gate:
- duplicate/replayed webhook and duplicate command delivery;
- expired signal, malformed/string-number fields, missing SL, unknown symbol mapping;
- disabled account, account identity mismatch, kill switch, risk-limit and insufficient-margin rejection;
- EA/terminal disconnect before poll, after receipt, during submit, after broker acceptance but before response;
- EA restart and bridge restart with outstanding command;
- market/pending supported order types as product scope permits, invalid stops, broker rejection, slippage/deviation, partial fill and cancellation/fill race;
- broker-side SL/TP readback and finality/history reconciliation;
- explicit UNKNOWN recovery and no duplicate sends.
Record evidence per case; offline tests are not broker evidence. No live/prop execution claims until separate policy, legal/compliance and security review.

## 9. Next engineering slices

1. Read and map actual canonical `TradeInstruction`, risk engine, state machine, journal, existing alert receiver and adapter interface against this document.
2. Add tests around webhook receiver contract and adapter normalization without broker execution.
3. Integrate self-hosted bridge as an adapter behind existing project architecture, not a parallel pipeline.
4. Add command simulation and lifecycle persistence; keep EA read-only.
5. Implement demo-only execution behind independent gates and reconcile-first UNKNOWN fencing.
6. User-side MetaEditor compile + demo terminal evidence, ops hardening, security review and product readiness review.

## 10. External behavior to recheck when implementing

Re-verify official TradingView webhook setup/port/authentication/delivery behavior and MetaTrader WebRequest/trusted-URL requirements during deployment. This document is a design draft, not a claim that a deployment or provider behavior has been verified.

## 11. Active self-hosted v1 decision and pending-order timing

The owner's selected execution path is the **self-hosted MT5 bridge** described in the self-hosted bridge plan. MetaApi POC-1 remains a historical, separate OPEN result; it is not evidence for the self-hosted bridge and is not the implementation target for the current path.

The v1 external TradingView integration is **alert/webhook based**, not a TradingView account login. TradingView sends a POST to the public HTTPS webhook URL with the alert message in the body. A user can create/manage that alert from any device; alert execution is server-side at TradingView. The app does not read or scrape TradingView charts/drawings.

A pending BUY LIMIT / SELL LIMIT is placed on the broker as soon as the setup-armed alert reaches our backend and passes validation, risk, symbol and account gates. The broker holds the pending order until its entry condition is reached. Therefore, the alert must fire when the setup is armed—not only after price touches the entry. If it fires on the entry crossing, the opportunity to place the pending order ahead of the touch has already passed.

Canonical v1 order types are market, limit, and stop. Omitted orderType remains backward-compatible as market; a non-market instruction requires an explicit entry. For any provided entry, SL and TP must be on the correct side for the direction. Broker-relative placement checks (e.g. whether a BUY LIMIT is below the live ask) require a fresh broker quote and are deliberately not inferred by the inbox parser.

Risk follows the existing ratified account profile: fixed risk percentage with locked or current balance basis. A locked balance produces a stable monetary amount until reset. Arbitrary per-alert/per-trade fixed-dollar overrides remain excluded unless the owner explicitly changes that prior product decision.
