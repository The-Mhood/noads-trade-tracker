# NoAds-Managed MT5 Runtime — Engineering Plan

**Decision status:** On 2026-12-18 the owner confirmed that NoAds must host and operate execution. Customers must not own, configure or maintain a Windows computer, VPS, MetaTrader terminal or Expert Advisor. MT5 is the active execution target. MetaApi remains historical alternative evidence, not the active provider.

**Canonical contract:** see [Product implementation roadmap](PRODUCT-IMPLEMENTATION-ROADMAP.md), [Managed execution architecture](MANAGED-EXECUTION-ARCHITECTURE.md), and [MT5 hosting topology spike decision](MT5-HOSTING-TOPOLOGY-SPIKE.md).

## Goal

NoAds receives TradingView alert webhooks, applies the customer's saved account selection and risk settings, and executes through NoAds-managed MT5 terminal runtimes. Customers configure the service from a phone, can turn their own devices off, and return later to review account/order status. The runtime remains operated by NoAds.

A cloud VM/VPS may be used internally to host MetaTrader terminal processes. That is an implementation detail and operating cost of NoAds, not a customer setup requirement.

## Topology

Customer browser/mobile app → NoAds account/control plane → encrypted broker credential vault + account settings → runtime orchestrator → NoAds-managed MT5 terminal + NoAds EA → broker.

TradingView alert service → public HTTPS webhook → validation/deduplication → per-account routing and risk → durable command queue → managed runtime → broker order → reconciliation/audit → customer dashboard.

TradingView account OAuth/password is not part of the integration. The customer configures webhook alerts in TradingView. The webhook payload describes the trade; NoAds account settings determine which connected accounts receive it.

## Customer account connection

- Customer signs into NoAds, selects Connect MT5 Account, and supplies broker/server, account login, trading authentication and an account label/type.
- If a broker offers a documented supported authorization method later, it can be added behind the same credential-provider interface. Do not claim that MT5 provides universal broker OAuth.
- The credential is transmitted to NoAds only over TLS, encrypted at rest, and available only to the provisioning/runtime service. It is never returned to the browser after submission, stored in browser persistence, included in telemetry or written to logs.
- NoAds automatically creates the terminal/runtime identity and a random machine-to-machine bridge token. That token is never shown as a customer setup step.
- The runtime logs into MT5 and reports its verified account login, broker server, connection state, trading permissions and fresh account snapshot.
- The customer may disconnect, reconnect, rotate broker credentials or delete the connection. Deprovisioning must revoke runtime authority and securely remove the stored secret/data subject to the retention policy.

## Runtime isolation and lifecycle

- A managed runtime is bound to one broker account identity. The first implementation should use a distinct terminal data directory and process/security identity per account.
- For the first hosted demo, the provisional topology is one dedicated Windows VM for one demo account. This is a validation boundary only; it does not settle production pooling or unit economics. A pooled-host design requires a separate isolation review and measured capacity/cost evidence. See [MT5 hosting topology spike decision](MT5-HOSTING-TOPOLOGY-SPIKE.md).
- Runtime lifecycle: requested → provisioning → logging_in → synchronizing → online; recoverable transport/process failure → reconnecting; identity/authentication mismatch → action_required or error.
- The runtime orchestrator must provision, start, stop, restart, health-check, update the EA, inject and rotate internal credentials, collect redacted logs/metrics, and deprovision.
- On restart/reconnect, the runtime first reports identity and a read-only snapshot. The backend reconciles outstanding commands, pending orders, deals, positions, protection and history before authorizing new execution.
- Health signals include terminal process alive, broker connection, EA heartbeat/version, account identity, trading permission, snapshot age/coverage, command queue age and outstanding UNKNOWN states.
- Watchdogs use bounded restart backoff and must not loop on invalid broker credentials. A terminal being process-alive is not enough to count the account as online.

## EA and bridge responsibilities

The current MQL5 EA/bridge remains the internal adapter foundation.

**Current implemented capability:**
- Per-terminal enrollment identity and machine-to-machine token.
- Authenticated heartbeat, terminal inventory and account snapshot ingestion.
- A read-only `read_snapshot` command.

**Not implemented yet:**
- Provisioning a terminal from customer credentials.
- Managed host/runtime lifecycle and credential injection.
- Per-account risk settings and symbol mappings.
- Order placement, modification, cancellation, pending-order revision and broker readback.

The EA is an execution adapter, not a second risk engine. The backend owns policy, account selection, sizing and command authorization. The EA independently enforces command binding, expiry, allowed command type and MT5 mechanical checks.

## Risk and pending-order policy

Each connected account has persistent settings: enabled/disabled selection, risk percentage, locked/current balance basis, locked reference balance, maximum lots per trade, maximum open positions, daily loss limit and explicit TradingView ticker-to-broker-symbol mapping.

One TradingView signal fans out to every selected and enabled account, independently sized using each account's settings and broker data. The user does not choose risk or re-enter account information for each signal.

**The original pending-order setting-change rule is retained:**
- While an accepted pending order is unfilled, a relevant account-setting change updates the desired settings revision and triggers a managed cancel-and-replace workflow.
- Serialize by account/setup. Request cancellation, then verify final broker cancellation and sufficiently complete zero-fill evidence before calculating and submitting a separately fenced replacement.
- If a fill races cancellation, or partial fill/history/readback is ambiguous, mark UNKNOWN, fence the relevant exposure and reconcile. Never blindly resubmit or assume zero exposure.
- Once filled, the actual execution and its risk/settings snapshot are locked. Future account-setting changes apply to new trades.

## Security gates

- Tenant-scoped authorization: every account, runtime, credential, setting, command and audit query is authorized against the owning customer.
- Broker credentials: encrypted at rest with managed key/envelope encryption; secrets only decrypted in the narrowly scoped runtime service; no plaintext logs, traces, crash dumps or frontend bundles.
- Internal terminal tokens: high entropy, service-to-runtime only, per runtime, revocable/rotatable.
- TLS for all public and runtime service communication; strict request schemas, replay protection, rate limits, command expiry and durable idempotency.
- Runtime isolation test must demonstrate that one tenant cannot inspect another account's terminal files, credentials, snapshots or command queue.
- Global/account kill switches and UNKNOWN incident fences remain mandatory.

## Implementation sequence

1. **Architecture and threat model:** define customer identity, broker credential vault contract, runtime lifecycle, per-account isolation boundary, host-provider adapter and command protocol. Decide whether a VM pool or VM-per-account passes the security/cost tests.
2. **Managed account connection:** implement customer auth, account ownership, encrypted credential lifecycle, connect/disconnect/revoke and account connection states. Keep terminal token invisible to customers.
3. **Runtime orchestrator + demo spike:** launch one MT5 instance unattended in NoAds-controlled infrastructure, inject credentials safely, attach EA, verify the exact broker account, observe heartbeat/snapshot, restart and reconcile.
4. **Account settings and risk:** persist settings and snapshots; implement symbol mapping, fan-out, sizing and original pending cancel/replace behavior.
5. **Guarded demo execution:** add versioned market/limit/stop/modify/cancel commands and broker-confirmed readback; test race conditions, partial fills and UNKNOWN recovery.
6. **Production operation:** HTTPS, durable storage/backups, monitoring, watchdog, incident response, capacity/cost/SLO review, security audit and demo end-to-end sign-off.

## Explicit non-claims

This plan does not mean the runtime has been deployed, customer broker credentials are stored, an account has connected to a hosted terminal, or orders have been sent. Those are separate milestones requiring evidence. No live/prop trading is enabled by this plan.
