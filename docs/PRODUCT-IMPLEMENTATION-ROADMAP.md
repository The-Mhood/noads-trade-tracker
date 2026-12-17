# NoAds Trade Tracker — Product implementation roadmap

**Active route:** TradingView alerts + self-hosted MT5 bridge.  
**Current repository capability:** authenticated local webhook inbox, read-only dashboard and read-only MT5 terminal bridge.  
**Execution:** disabled; no order send is implemented.

## 1. What the user will experience

1. The user enrolls an existing MT5 account by linking its MetaTrader terminal. The broker password stays inside MetaTrader; the app links to the enrolled terminal identity and authenticated EA.
2. The user sets an account label/type (demo, prop-firm or live), per-account risk profile, account limits and symbol mappings.
3. The user creates an alert in TradingView. The alert's webhook URL points to the product's public HTTPS endpoint and its JSON message describes the setup.
4. When the alert triggers, the backend validates the instruction, routes it to enabled connected accounts, calculates independent risk/volume and checks broker/account constraints.
5. For pending BUY LIMIT / SELL LIMIT / BUY STOP / SELL STOP, the alert is sent when the setup is armed. The platform submits the pending order immediately; the broker holds it until its entry condition is met. It does not wait locally for the entry price to be crossed.
6. The platform displays each account's order/execution state and reconciles broker-confirmed order, fill, SL/TP and position data.

There is no TradingView account-password or OAuth connection in this v1 path. TradingView alerts are the supported external input. An alert configured and saved in TradingView is server-side and continues to run if the user's browser/chart device is closed. The product must never pretend it can read arbitrary private TradingView chart drawings.

## 2. Signal contract

Canonical v1 fields:

    {
      "v": 1,
      "action": "buy",
      "orderType": "limit",
      "symbol": "EURUSD",
      "entry": "1.1000",
      "sl": "1.0950",
      "tp": "1.1100"
    }

- action: buy or sell.
- orderType: market, limit or stop. Omitted value remains backward-compatible as market.
- entry: required for limit and stop; optional for market.
- sl: mandatory.
- tp: optional.
- With an entry, BUY requires SL below entry and TP above entry; SELL requires SL above entry and TP below entry.
- Whether a BUY LIMIT is below the fresh ask, or BUY STOP above it, is checked against the broker quote and symbol rules later. The webhook parser cannot decide this from the payload alone.

A pending order can only be staged before entry if the webhook fires on the setup-armed event. A webhook that fires at/after the entry touch cannot retroactively place the pending order before that touch.

## 3. Risk policy

The current ratified product policy is per-account fixed risk percentage, with two reference-balance modes:

- locked: use the user's explicitly locked reference balance. The derived monetary risk remains stable until the user resets that reference (e.g. 1% × $5,000 = $50).
- current: use the account's latest broker-reported balance at the trigger.

The current policy does not permit an arbitrary cash-risk amount to override the account percentage on each signal. maxLotsPerTrade, maxOpenPositions and dailyLossLimit are separate limits. If the owner later changes the fixed-dollar-risk decision, update the data contract and tests explicitly before implementation.

Sizing must use broker-authoritative contract/tick/volume/margin data and a fresh direction-appropriate quote. Round volume down only; never round up beyond the risk budget. Reject if the minimum lot exceeds the configured risk, if symbol conversion is missing, if the quote/spec is stale or contradictory, or if free margin is insufficient. A preview is not a guarantee of realized loss.

## 4. Delivery phases and acceptance

### Batch 1 — Signal types and TradingView templates

- Normalize market/limit/stop, entry, mandatory SL and optional TP.
- Generate copy-ready alert URL/message templates in the dashboard.
- Validate SL/TP relationship and reject unsupported types.
- Acceptance: market and all four directional pending forms parse; missing pending entry, invalid SL/TP and unknown order type reject; duplicates remain idempotent; dashboard shows order type.
- No order send in this batch.

### Batch 2 — MT5 account enrollment and visibility

<implementation>Initial code slice implemented; local build and integration tests pending.</implementation>

- Authenticated server-side bridge enrollment and inventory proxy, with server-only enrollment credentials and one-time terminal-token return.
- Accounts page for demo terminal enrollment, terminal inventory, heartbeat/snapshot status and account snapshot summaries.
- Terminal inventory, heartbeat, latest snapshot, live account balance/equity/free margin, broker/server and terminal connection health.
- A terminal must show Pending/Disconnected until a valid authenticated snapshot arrives. A database enrollment alone is not a connected account.
- Acceptance: one intended demo terminal enrolls, EA authenticates to public HTTPS bridge, terminal heartbeat and snapshot appear, account identity is exact, and a second request cannot silently bind a different login/server.

### Batch 3 — Per-account risk and symbol settings

- Persist risk percent, locked/current reference basis, locked reference balance, max lots/trade, max open positions and daily loss ceiling.
- Persist explicit TradingView ticker → broker symbol mappings per account.
- Pure sizing engine: validate direction, SL distance, tick size/value, contract size, account currency conversion, min/max/step, margin and quote freshness.
- Preview each account independently and show monetary risk, estimated volume, margin and rejection reason.
- Acceptance: golden calculation cases and edge/boundary tests; no preview from incomplete broker data; no account is silently skipped.

### Batch 4 — Guarded demo order execution

- Expand the bridge protocol from read_snapshot only to versioned account-bound execution commands, with durable intent, expiry, single-send fence, acknowledgement and broker readback.
- Implement MT5 EA order placement for approved market/limit/stop cases. Pending entry, volume, SL and TP are specified before send; broker-stored values are read back after placement.
- Start with the minimum broker-valid demo volume, one account and one command at a time. Live/prop accounts remain disabled.
- Reconcile fills, partial fills, open remainder, cancel/modify races and history. Ambiguous outcome = UNKNOWN and fenced; never blindly retry.
- Acceptance: broker-linked order/deal/position IDs, actual volume/fill, broker-held SL/TP, and authoritative final state for each demo case.

### Batch 5 — End-to-end deployment and production review

- Public HTTPS endpoint on port 443, secrets managed server-side, database persistence/backups, service supervision, Windows VPS/terminal watchdog and monitoring.
- Real TradingView alert through public HTTPS; alert status and missed-delivery monitoring.
- End-to-end market and pending-order matrix, duplicate/replay, kill switches, margin/risk boundaries, disconnection/restart/UNKNOWN recovery, SL/TP verification and audit history.
- Security, operational, broker/firm terms and production-readiness review before any live or prop use.

## 5. Current blockers (not tests to repeat)

- No public HTTPS deployment for the app/bridge.
- No MT5 terminal enrolled and observed with a real authenticated heartbeat/snapshot.
- Per-account risk configuration and symbol mapping UI/API are not yet implemented. The initial demo enrollment/visibility page now exists.
- No symbol mapping, canonical risk engine, execution command, or order-sending MQL function.
- No actual TradingView alert has delivered to this current implementation endpoint; the local curl test only proves the local HTTP receiver.
- MetaEditor compile and Windows MT5 demo terminal validation have not been recorded.

## 6. Current local tests

npm test and npm run build validate application code and frontend compilation. They do not prove public TradingView delivery, MT5 broker connectivity, or execution. Those require the later deployment/demo acceptance steps.
