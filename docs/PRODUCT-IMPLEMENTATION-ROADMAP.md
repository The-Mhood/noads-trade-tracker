# NoAds Trade Tracker — Product implementation roadmap

**Product direction ratified:** 2026-12-18.  
**Active route:** TradingView alerts → NoAds risk/routing engine → NoAds-managed MT5 execution runtime → broker.  
**Customer device requirement:** browser/mobile access only. Customers do not run or maintain MetaTrader terminals, Expert Advisors, PCs or VPSs.  
**Execution:** disabled in the current repository. No broker order-send implementation is active.

## 1. Product experience and operating contract

1. A customer signs in to NoAds from a browser or phone. The first delivery is a responsive web application; native mobile packaging can follow without changing the execution architecture.
2. The customer connects an existing MT5 broker account once by supplying broker/server, account login and the required trading authentication through a secure NoAds connection flow. NoAds encrypts credentials server-side and provisions the account's managed execution runtime. The customer does not need to log into MT5 again to send or manage automated trades. Credentials must never be returned by APIs, written to logs, stored in browser persistence or committed to source control.
3. NoAds creates and manages the internal terminal identity, EA configuration and machine-to-machine bridge credential. The one-time terminal token from the current prototype is an internal runtime credential, not a customer credential or customer setup step.
4. The customer configures each account once: enabled/disabled selection, risk percentage, locked/current balance basis, risk limits and TradingView-to-broker symbol mapping. Those settings persist and can be changed from any signed-in device.
5. The customer creates TradingView alerts using the NoAds webhook URL and generated message template. There is no TradingView password/OAuth connection in this flow. TradingView alerts are the inbound signal mechanism; NoAds owns account selection and execution routing.
6. When an alert arrives, NoAds authenticates and deduplicates it, validates the instruction, routes it to every selected and enabled account (unless an explicitly supported account override is supplied), independently maps the symbol, computes risk/volume and checks broker live constraints.
7. Market orders are submitted automatically after all safety checks pass. For pending BUY/SELL LIMIT or STOP orders, the alert must fire when the setup is armed, before price reaches entry; NoAds submits the pending order and the broker holds it until its trigger condition.
8. The customer can change account settings at any time. The original ratified policy remains: while a managed pending order is still unfilled, relevant settings changes cause NoAds to safely cancel the old pending order, confirm final cancellation and zero fills, recalculate from the latest settings and submit a separately fenced replacement. If the old order fills during the cancellation race, or state is partial/ambiguous, NoAds reconciles and fences the affected exposure; it never blindly replaces or retries. Once filled, the executed trade and its risk snapshot are locked; later settings affect future trades, not that filled trade.
9. NoAds continuously monitors each runtime and broker connection, recovers failed terminal processes where safe, reconciles outstanding commands and displays real connection/execution states. The customer's laptop or phone may be off.

**TradingView boundary:** TradingView does not expose arbitrary private chart drawings or a user's chart workspace to this service. On TradingView.com, users configure an alert that sends the structured setup to our webhook. Drawing-aware trade setups inside a future licensed NoAds chart workspace remain a separate later capability.

**Platform scope:** MT5 is the active implementation target. MT4 requires its own adapter/EA and compatibility test programme; it is not supported by the current MT5 code.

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
- BUY requires SL below entry and TP above entry; SELL requires SL above entry and TP below entry.
- Broker quote, symbol rules, sessions and pending-order side/price validity are checked by the execution/risk pipeline, not guessed by the webhook parser.
- The webhook identifies the trade setup. Account selection and each account's risk profile are held by NoAds, not re-entered on every trade.

A pending order can only be staged before entry if the webhook fires on the setup-armed event. A webhook that fires at/after the entry touch cannot retroactively place the pending order before that touch.

## 3. Persistent account settings and risk policy

The ratified product policy is a fixed risk percentage per account, with two reference-balance modes:

- **locked:** use the user's explicitly locked reference balance. Monetary risk remains stable until the user changes/resets that reference (e.g. 1% × $5,000 = $50).
- **current:** use the account's latest broker-reported balance when the signal is processed.
- maxLotsPerTrade, maxOpenPositions and dailyLossLimit are separate account-level guardrails.
- An arbitrary fixed-cash override on each individual TradingView alert is not part of the current contract.
- Every signal gets a versioned settings/risk snapshot per target account so decisions are explainable later.

**Pending-order setting changes retain the original policy.** Relevant settings changes update the desired revision for an unfilled managed pending order. The engine serializes each account/setup revision, requests cancellation, and requires authoritative final cancellation plus sufficiently complete evidence of zero fills before sending a new independently validated replacement. A cancel acknowledgement alone is not finality. A fill/cancel race, partial fill, missing history or contradictory readback becomes UNKNOWN/blocked and is reconciled; no blind retry, duplicate replacement or silent risk mutation is allowed. After a fill, the execution snapshot is immutable and later account-setting edits affect new trades only.

Sizing must use broker-authoritative contract/tick/volume/margin data and a fresh direction-appropriate quote. Round volume down only; never round up beyond the risk budget. Reject if the minimum lot exceeds configured risk, symbol conversion is missing, quote/spec is stale or contradictory, or free margin is insufficient. A preview is not a guarantee of realized loss.

## 4. Managed execution architecture

The product has a **control plane** and an **execution plane**:

- **Control plane:** customer authentication, broker-account connection workflow, encrypted credential vault, account settings, TradingView webhook receiver, risk engine, symbol mapper, durable command queue, audit and mobile-first dashboard.
- **Execution plane:** NoAds-operated MT5 terminal instances and the NoAds EA/bridge agent. The agent sends outbound authenticated heartbeats, snapshots, polls for account-bound commands and reports broker acknowledgements/readback. No public inbound port is opened to a customer's device.
- **Runtime ownership:** NoAds provisions, supervises, updates and monitors execution runtimes. A Windows VM/VPS may be part of our internal hosting implementation because the MT5 terminal needs a supported always-on environment; it is NoAds infrastructure, not something each customer buys or manages.
- **Isolation:** start with an isolated terminal data directory/process and account-bound runtime identity per connected broker account. The hosting spike must validate resource isolation, concurrent instances, recovery and cost before choosing VM-per-account versus a safely isolated pooled host. Do not share credential files, terminal data directories or command authority across customers.
- **Credentials:** broker trading credentials are accepted only over TLS, encrypted at rest using managed key/envelope encryption, exposed only to the provisioning/runtime service for login, redacted from logs/traces, never returned to clients, and revocable/deletable. The internal terminal token is generated, rotated and used service-to-runtime only.
- **Runtime lifecycle:** requested → provisioning → logging_in → synchronizing → online; recoverable failures show reconnecting; unrecoverable authentication or identity mismatch requires customer action. Enrollment alone never means connected.
- **Availability:** watchdogs and health checks supervise terminal process, EA, broker connection, quote/snapshot freshness, command queue age and UNKNOWN commands. On restart, reconcile outstanding commands and actual broker exposure before permitting new sends.
- **Hosting decision:** cloud vendor, region, isolation topology, per-account cost and service objectives remain open engineering decisions. No infrastructure spend or production claim is implied.

MetaTrader's official documentation describes 24/7 automated trading as requiring a continuously running terminal environment and documents terminal startup/configuration options. This requirement moves behind NoAds; it is not pushed onto customers. See the official [MT5 virtual hosting guide](https://www.metatrader5.com/en/terminal/help/virtual_hosting) and [terminal startup/configuration guide](https://www.metatrader5.com/en/terminal/help/start_advanced/start).

## 5. Delivery phases and acceptance

### Batch 1 — Signal types and TradingView templates
**Status: implemented in the current repository; local tests/build passed on 2026-12-18.**

- Normalize market/limit/stop, entry, mandatory SL and optional TP.
- Validate the canonical alert payload; retain idempotent webhook intake.
- Acceptance: market and directional pending payloads parse; malformed/missing fields reject; duplicates remain idempotent; order type is visible.

### Batch 2 — Managed broker-account connection and customer identity
**Backend foundation implemented and locally verified on 2026-12-18; customer-facing connection UI and broker login verification remain outstanding.**

- Replace static local admin-token-only customer access with tenant-scoped customer authentication and server-side ownership checks.
- Build a customer-facing **Connect MT5 Account** flow (broker/server, login, trading credential, account label and account kind).
- Add credential-vault interface, encryption/key handling, redaction tests, credential rotation/revocation and deletion.
- Provisioning must create the internal terminal identity and token automatically. Never display or request a one-time EA token from the customer.
- Acceptance: customer can connect only their own account; credentials never appear in API responses, browser storage, logs or audit payloads; disconnect/revoke prevents further runtime access; an account is not marked online until broker login and fresh snapshot are verified.

### Batch 3 — NoAds-managed MT5 runtime orchestration
**Provider-neutral lifecycle registry and durable task queue implemented and locally verified on 2026-12-18; provider adapter and hosted runtime remain outstanding.**

A separate spike record now recommends one dedicated Windows VM for the first demo account only. No provider, region, SKU or spend is approved; production pooling remains an evidence-gated decision. See [MT5 hosting topology spike](MT5-HOSTING-TOPOLOGY-SPIKE.md).
- Persist tenant/account-bound runtime identities and lifecycle state with one active runtime per account.
- Atomically enqueue provisioning tasks; process allowlisted operations through durable expiring leases, fencing tokens, bounded retries and cancellation on account revocation.
- Enforce legal lifecycle transitions and optimistic state checks; an account cannot be marked online without matching broker login/server, connected broker state, and fresh heartbeat plus account snapshot.
- Fence the runtime immediately when its customer broker account is revoked.
- Define a provider-neutral runtime provider contract: provision, start, stop, restart, health, attach/update EA, inject secret, collect diagnostics and destroy.
- Run a technical hosting spike with one demo account: unattended MT5 launch, EA startup, broker login, authenticated heartbeat/snapshot, terminal restart and state reconciliation.
- Validate isolated data directories/process identities, resource usage, concurrent account instances, crash recovery, credential scrubbing and broker connectivity.
- Compare host-pool versus VM-per-account deployment, regions near broker infrastructure, provider terms and monthly cost. Select provider only after evidence.
- Acceptance: one NoAds-managed demo runtime reconnects without the customer's Mac/phone or local MT5 running; exact broker login/server identity and fresh snapshots are verified; restart does not duplicate commands.

### Batch 4 — Persistent account settings and risk engine
- Persist enabled-account selection, risk percent, locked/current reference basis, locked reference balance, max lots/trade, max open positions, daily loss ceiling and settings version history.
- Persist explicit TradingView ticker → broker symbol mappings per account.
- Build pure sizing and fan-out services using broker-authoritative contract/tick/volume/FX/margin data and fresh quotes.
- Implement the original pending-order update policy: relevant setting changes cancel and replace unfilled managed pending orders only after verified final cancellation and zero-fill reconciliation; races/partial fills go UNKNOWN and are reconciled; filled trade snapshots remain locked.
- Acceptance: golden sizing cases, independent account fan-out, setting-version snapshots, pending revision/cancel/fill race tests, no silent skips and no sizing from incomplete broker data.

### Batch 5 — Guarded demo order execution
- Expand bridge protocol from read_snapshot-only to versioned, durable, account-bound execution commands.
- Implement MT5 market/limit/stop placement plus modify/cancel operations needed by the pending-order revision policy.
- Use expiry, idempotency, per-account serialization and a durable single-send fence. EA validates command binding and broker mechanics; backend remains the policy/risk authority.
- Read back broker order/deal/position IDs, actual volume/price, pending entry, SL/TP and final state. Reconcile partial fills, residual orders, cancellation races and history gaps.
- Begin with demo accounts only, one verified command at a time. Live/prop accounts remain disabled until separately reviewed.
- Acceptance: end-to-end demo matrix proves order, modification, cancellation, protection, reconciliation and risk controls against the actual broker.

### Batch 6 — Production deployment and operational review
- Deploy public HTTPS endpoints on port 443, durable database, managed secrets, backups, runtime supervision, health metrics and alerting.
- Verify real TradingView alert delivery to production-like HTTPS and missed-delivery monitoring.
- Conduct restart/disconnection/replay/kill-switch/UNKNOWN drills, credential-security review, tenant-isolation review, broker/prop-firm terms review and capacity/cost assessment.
- Define service objectives, customer support/recovery and incident process before live/prop availability.

## 6. Current verified status and blockers

**Owner verification, 2026-12-18:** the owner pulled commit `971745fa728811ab4c6f7ea252c1f3c592714650`, ran the full `npm test` suite and `npm run build` locally, and reported **87 tests passed, 0 failures** with a successful production build. The matching pull-request CI run also passed all tests, build and syntax checks. Subsequent recovery hardening commits are being validated separately and must not be treated as locally tested until the owner pulls them.

**Implemented backend foundations:**
- Tenant-bound customer registration, login, server-side sessions, account ownership and browser-origin checks.
- AES-256-GCM broker credential vault with tenant/account-bound encryption, callback-only runtime access, metadata-only access audit and credential erasure on revocation.
- Managed runtime registry and durable provider-neutral task queue with lifecycle transitions, active-runtime uniqueness, expiring leases, fencing, bounded retries and revocation cleanup fencing.
- Provider-neutral worker and embeddable worker loop, with stable idempotency keys, ownership tags, exact provision-resource recovery and strict provider-response allowlists.
- Read-only provider inventory reconciliation and read-only runtime recovery planning.
- Coalesced health-check task requests and lease-fenced provider health-report persistence. A runtime is online only after broker identity, broker connectivity and fresh heartbeat/snapshot verification.
- Admin-token-protected runtime inventory and health-check request endpoints. These are internal operator endpoints, not customer-facing runtime controls.
- The legacy customer terminal-enrollment/token-rotation routes return `410 managed_runtime_required`; the old token flow is not the customer setup path.

**What these foundations prove:** current automated tests exercise the control-plane contracts against SQLite and synthetic provider behavior. They establish code-level tenant, credential, task-lease, identity, health-report and recovery safeguards. They do not establish external provider behavior, VM/process isolation, continuous worker supervision, MT5 installation, broker authentication or actual trading.

**Current blockers and unimplemented product milestones:**
- No cloud provider, region, VM SKU or hosting spend has been selected or approved.
- No provider-specific infrastructure adapter, real Windows VM or always-on worker deployment exists.
- No real NoAds-hosted MT5 terminal has logged in to a broker demo account; MetaEditor/MQL5 compilation and EA integration remain outstanding.
- The broker-account form currently saves encrypted credentials, but end-to-end hosted provisioning and broker-login verification are not available yet.
- Persistent account settings, enabled-account selection, symbol mappings, versioned risk profiles and the sizing/fan-out engine are not implemented.
- There is no broker order-send path, modify/cancel/replace workflow, pending-order race reconciliation or guarded demo execution.
- Public HTTPS deployment, production database/backup operations, monitoring, incident response and live TradingView delivery to a hosted runtime remain outstanding.

**Safety boundary:** no real customer broker credentials, live/prop account, paid hosting resource or order send was used or enabled by these code-level tests. Keep execution disabled until the separately reviewed hosted demo milestone is complete.

## 7. Testing policy

Keep owner-visible test batches small and ordered. At each checkpoint, report the exact branch commit, CI test count, production build and remaining blockers. The owner should pull only after the current branch head has green CI; do not ask them to repeat a prior successful test against an unchanged commit.

Do not ask the owner to test customer-owned terminal setup or manual one-time terminal-token handling; that flow has been retired. The next hosted-execution test must be a controlled NoAds-managed demo runtime with an explicitly approved provider and spend boundary. Until then, continue synthetic provider-contract, security and recovery tests without claiming they prove hosted execution.
