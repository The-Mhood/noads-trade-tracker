# Managed Execution Architecture

This is the binding implementation contract for the owner-confirmed NoAds-managed trading experience. It supersedes customer-owned terminal/VPS instructions in older notes.

See also:
- [Product implementation roadmap](PRODUCT-IMPLEMENTATION-ROADMAP.md)
- [Main architecture](ARCHITECTURE.md)
- [Managed MT5 runtime engineering plan](SELF-HOSTED-MT5-BRIDGE.md)
- [MT5 hosting topology spike decision](MT5-HOSTING-TOPOLOGY-SPIKE.md)

## Owner-confirmed product behaviour

- Customers access NoAds from a mobile-first website/browser. Native app packaging is a later delivery choice.
- Customers connect an MT5 broker account once and configure persistent account settings once.
- TradingView alerts are the external signal source. There is no assumption of TradingView account OAuth or access to arbitrary private drawings.
- NoAds selects enabled accounts, applies each account's saved risk profile and mapping, and automatically executes validated signals.
- NoAds operates the MT5 terminal runtime. Customers never need to keep their Mac/PC/phone running, install an EA, configure a VPS or paste an internal terminal token.
- Account settings can be edited at any time. The original pending-order rule remains: unfilled pending orders are cancelled and replaced using the latest relevant settings only after authoritative cancel/zero-fill confirmation. Fill races/partial fills/uncertainty are reconciled and fenced. Filled trades retain their committed execution/risk snapshot.

## Service boundaries

```text
Customer web/mobile UI
  ├─ customer identity/session
  ├─ broker account connection form
  ├─ persistent account settings and account selection
  ├─ TradingView alert setup instructions
  └─ execution, health and audit views

NoAds control plane
  ├─ tenant/account authorization
  ├─ encrypted broker credential vault
  ├─ TradingView webhook receiver + dedupe
  ├─ canonical signal validation
  ├─ per-account symbol mapping and risk/sizing
  ├─ pending-order revision manager
  ├─ durable execution command journal
  └─ runtime orchestrator + health/recovery

NoAds execution plane
  ├─ managed MT5 terminal instance(s)
  ├─ internal NoAds EA/bridge agent
  ├─ authenticated heartbeat/snapshot/poll/ack
  └─ broker orders, deals, positions and history
```

The MT5 terminal process must run somewhere continuously. NoAds supplies and operates that environment. A Windows VM/VPS is a possible internal implementation, not a customer requirement. The initial implementation is MT5; MT4 needs a separate compatibility programme.

## Credential and identity contract

- Initial customer connection requires broker/server, account login and trading authentication, unless a specific broker later provides a documented alternate authorization mechanism.
- Submit credentials only over TLS. Encrypt at rest with a managed key/envelope scheme. Never include plaintext in logs, traces, events, error bodies, API responses, frontend state persistence or source control.
- Only the provisioning/runtime service can request the credential secret. Runtime credential access is gated by the tenant-bound runtime, an active provisioning/secret-injection task, the current worker identity and an unexpired lease. The secret is exposed only inside a callback as a short-lived buffer, zeroed when the callback settles, and access is audited without recording secret material. Callers must not retain, log, serialize or copy the buffer.
- Create a separate internal runtime identity and random terminal token for each connected account/runtime. Token rotation and revocation are service operations; no customer needs to see or copy the token.
- A database account row or successful credential submission is not a connected state. Require terminal-reported login/server match, connected broker state and sufficiently fresh account snapshot.
- Every account, secret reference, runtime, command and audit query must be scoped to the owning tenant.

## Runtime contract

A provider-neutral orchestrator must support:
- provision runtime from account identity and secret reference;
- install/update terminal and EA version;
- start/stop/restart and bounded watchdog recovery;
- inject or rotate runtime-only secret material;
- report runtime identity, account login/server, terminal build, EA version, algo-trading and broker connection;
- ingest snapshots, quotes, orders, positions and history with source times and coverage;
- deprovision and revoke terminal identity securely.

Lifecycle state: `requested → provisioning → logging_in → synchronizing → online`, with `reconnecting`, `action_required`, `disconnected`, `blocked` and `error` as explicit states.

The backend now contains a provider-neutral lifecycle registry. Runtime records are tenant/account-bound, one active runtime is allowed per account, and state changes use an explicit transition graph plus expected-state checks. Runtime metadata is allowlisted; secret material is not accepted as lifecycle metadata. The registry is internal-only and does not expose provider credentials or runtime tokens through customer APIs.

An account may enter `online` only when the runtime reports the exact saved broker login and server, broker connectivity is true, and both heartbeat and account snapshot timestamps are fresh. Revoking a broker account immediately fences its registered runtime in the control plane. Provider-side stop, secret revocation and destruction still require the future orchestrator worker/provider adapter.

Start with strict account isolation: separate terminal data directory, process/security identity, credential access and command scope per connected account. For the first hosted demo, use one dedicated Windows VM for one demo account; this is a provisional validation boundary, not a final cost or scale decision. Do not pool customer terminals on a shared host until a separate isolation review and measured capacity/cost tests pass. See the [hosting topology spike decision](MT5-HOSTING-TOPOLOGY-SPIKE.md). Do not assume shared MT5 terminal processes or shared data folders are safe.

A restart does not resume order sends immediately. Reconcile command IDs, broker orders/deals/positions, SL/TP, open exposure and history first. Any UNKNOWN or contradictory state remains fenced.

## Persistent account settings and pending orders

The account settings include enabled/disabled selection, risk percentage, locked/current balance basis, locked reference balance, max lots per trade, max open positions, daily loss ceiling and per-account TradingView-symbol-to-broker-symbol mapping.

One valid TradingView signal fans out to every selected and enabled account, unless the supported instruction explicitly specifies one account. Every account is sized independently using its own broker data and saved policy. No per-trade manual entry in NoAds is required.

When settings change:
1. Persist a new settings revision.
2. Identify unfilled managed pending orders whose effective risk or execution parameters are affected.
3. Serialize a cancel-and-replace workflow per account/setup.
4. Request cancellation and reconcile broker order/deal/position/history state.
5. Submit the replacement only after authoritative final cancellation and sufficiently complete evidence of zero fills; calculate it from the newest settings and current broker data.
6. If a fill races cancellation, any partial fill exists, history is incomplete or results contradict, mark UNKNOWN, retain actual filled exposure, fence unsafe follow-up and reconcile. Never issue a blind replacement.
7. Once filled, the trade's actual execution and risk snapshot are immutable. Later setting edits affect future trades only.

## Test gates

1. Credential lifecycle and tenant isolation tests (no secret leakage).
2. Provisioning-state and runtime-orchestrator contract tests.
3. One real NoAds-hosted demo MT5 terminal, broker login identity check, EA heartbeat and fresh snapshot.
4. Runtime crash/restart/reconnect with command and exposure reconciliation.
5. Account settings persistence, per-account sizing and fan-out tests.
6. Pending cancel/replace race, partial fill and UNKNOWN reconciliation tests.
7. Guarded demo order placement and broker readback.
8. Public HTTPS TradingView → NoAds → hosted demo runtime end-to-end test.

Offline tests and a successful local webhook do not establish hosted broker connectivity or trading execution.


## Durable runtime operation queue

A runtime request and its initial `provision` task are committed atomically. Tasks contain only a runtime reference and an allowlisted operation name; they never contain broker passwords, terminal tokens or provider secrets. Workers claim tasks with expiring leases and unique lease tokens. A stale worker cannot complete or fail a task after its lease has been reclaimed. Provider failures retry with a bounded attempt count; exhausted tasks become terminal failures. Revoking a customer broker account atomically clears its encrypted credential fields, cancels queued/leased tasks and fences the runtime. The queue is provider-neutral groundwork; no provider worker or real hosting integration is enabled yet.

## Provider-neutral worker orchestration

The backend now includes a provider-neutral task runner. It claims at most one queued task using the durable lease mechanism, routes only the allowlisted task action to the corresponding provider method, and checks the task lease, runtime state and broker-account revocation fence before and after provider calls. Provisioning transitions a newly requested runtime into `provisioning`; credential access remains restricted to the vault callback for provisioning or explicit secret-injection tasks. Provider exceptions are reduced to bounded safe error codes and passed to the existing retry policy.

The provider contract must call the supplied `assertActive()` callback immediately before each irreversible remote operation. The post-call fence prevents stale work from being acknowledged as successful, but cannot undo an external operation already accepted by a provider. In particular, a secret already handed to a provider cannot be clawed back from that provider's memory; revocation fences subsequent work and requires provider-side stop/revoke handling.

This is orchestration code and contract testing only. It is not yet a continuously running worker service, provider adapter, hosted VM integration, broker login, or order-execution capability. Those remain gated on provider selection, security review and an explicitly approved hosted demo spike.


## Provider adapter conformance checkpoint

The worker integration suite now exercises the provider boundary using a synthetic adapter. It verifies dispatch for start, restart, health, agent installation and diagnostics; safe runtime metadata is passed instead of customer credentials; provider runtime snapshots and the operation envelope are immutable at the adapter boundary; provider operations can re-check the task lease/account fence; and provider failures are reduced to bounded error codes before they enter task state. The credential-bearing path remains isolated to the vault callback used by provisioning and explicit secret injection.

Cleanup is deliberately distinct from execution. A revoked or blocked runtime may run only stop/destroy cleanup tasks; ordinary start, restart, health, installation and diagnostics operations remain fenced. This lets an operator tear down an external resource without reopening broker access. A provider must still call the supplied fence immediately before each remote side effect.

These are contract/integration tests against a synthetic provider, not a real cloud adapter. They do not prove VM isolation, terminal installation, broker authentication, EA behavior or remote cleanup. Those require a separately approved hosted demo spike and security review.


## Worker service lifecycle

A reusable polling service now wraps the one-task executor. The host process supplies the database handle, provider implementation, worker identity, credential key and an AbortSignal; the loop executes one task at a time, waits between idle polls, backs off after loop-level failures, and exits gracefully after the current task settles. Error callbacks are isolated so a logging failure cannot terminate the worker. The service deliberately does not construct a database connection or select/load a provider: those are deployment-specific responsibilities and remain disabled until an adapter and hosting decision are approved. An abort request does not forcibly interrupt an in-flight provider call; provider-side fencing remains mandatory.

The service has no standalone production entrypoint yet. It is an embeddable lifecycle primitive tested with injected executor/wait functions, not proof of an always-on deployed worker, durable process supervision, distributed worker coordination beyond database leases, or hosted VM operation.


## Provider adapter idempotency and resource identity

Every provider operation receives an immutable operation envelope containing a stable idempotency key derived from the runtime ID and durable task ID, plus NoAds ownership tags. A provider adapter must use that key for create/provision operations and return the same external resource on retries; it must not create a second VM because a worker crashed after the provider accepted the first request. The attempt number is diagnostic only and must not be part of the idempotency key.

A successful provision response is deliberately narrow: `provider`, `providerInstanceId`, and optional `region`. The worker validates this allowlist and persists the provider resource identity only while the exact task lease remains current, the runtime is still provisioning, and the customer account is not revoked. That identity is then available to later lifecycle operations and cleanup. Provider responses containing arbitrary fields (including secrets) are rejected. The adapter must independently reconcile an uncertain create response using the same idempotency key and ownership tags before retrying or reporting failure.

This reduces duplicate-resource risk but does not guarantee provider-side idempotency: the actual adapter must prove that its provider API supports stable create semantics or implement a safe lookup/reconciliation path. No adapter or VM is selected or deployed by this contract.


## Provider resource recovery before create

The provider contract includes a required `findProvisionedResource` lookup. Before issuing a create/provision call, the worker asks the adapter to find the resource associated with the exact stable operation idempotency key and NoAds ownership tags. If found, the worker validates and persists the same narrow resource identity and continues with secret injection; it does not create another instance.

The lookup must be exact: the adapter must verify the NoAds management marker, runtime ID, task ID and idempotency key against provider-side metadata. It must return only the allowlisted provider identity (`provider`, `providerInstanceId`, optional `region`), or `null` when no matching resource exists. Ambiguous matches, mismatched ownership, extra fields or uncertain provider results must fail closed; they must never be treated as permission to adopt or delete a resource. The worker rechecks the lease/account fence after lookup and before create.

This closes the worker-crash gap only when a real adapter implements a strongly consistent lookup or provider-supported idempotency semantics. The synthetic contract tests prove dispatch and validation, not cloud API consistency or actual orphan cleanup. No provider-specific sweeper or destructive cleanup is enabled.


## Read-only provider inventory reconciliation

The provider adapter may expose a bounded `listManagedResources({ managedBy: 'noads', limit })` inventory operation. The NoAds reconciliation inspector compares each returned resource's exact management marker, runtime ID and provisioning task ID against the runtime/task registry. It reports only safe resource identity metadata and classifies entries as matched, recoverable provisioning candidates, identity conflicts, duplicate inventory entries, untracked managed resources or state conflicts.

Inventory records are strictly allowlisted and bounded. Malformed records, unexpected fields, missing ownership tags or an oversized inventory fail closed. Duplicate provider identities are explicitly flagged. The inspector is read-only: it never adopts a resource, changes runtime state, stops a VM or deletes infrastructure. Recoverable candidates must still pass the existing lease-fenced `findProvisionedResource` path before NoAds persists their identity or injects broker credentials. Untracked resources require manual investigation and separate authorization before any cleanup design is considered.

The synthetic tests validate classification and prove the database remains unchanged. They do not validate a real provider's inventory completeness, tag integrity, consistency guarantees or API pagination behavior.

## Read-only runtime recovery planning

The backend now includes a recovery planner that reads the runtime registry, account revocation state, active task queue and persisted provider identity. It reports whether a runtime needs no action, should wait for an existing task, should receive a provider health inspection, or requires operator review.

The planner recommends a health inspection for disconnected/reconnecting/error runtimes with a known provider identity, and for online runtimes whose broker connection, heartbeat or snapshot is no longer healthy/fresh. It suppresses duplicate recommendations while a task is queued or leased. Provisioning that has exhausted retries, is stale without a provider identity, or reports success without a persisted identity is routed to operator review rather than blindly reprovisioned. Revoked accounts are explicitly marked for provider cleanup review.

The planner itself is strictly read-only: it does not enqueue tasks, change lifecycle state, call a provider, or access credentials. A separate tenant-scoped health-check request function may enqueue only the allowlisted `health` task when the planner recommends inspection. It rechecks the runtime snapshot inside an immediate database transaction, refuses revoked/missing-identity/healthy/already-busy runtimes, uses a stable full-snapshot SHA-256 dedupe key, and caps health-task attempts at three. Repeated calls for the same snapshot reuse the existing task. If all attempts fail for the unchanged snapshot, the recovery planner stops recommending automatic health checks and routes the runtime to operator review; a materially changed runtime fingerprint can qualify for a new health-check task. It does not schedule restarts, reprovisioning, credential injection or trading actions, and no unattended scheduler is wired to call it yet.

A health task invokes the provider's read-only `health` operation and accepts only a narrow report: terminal reachability, broker login/server, broker-connected flag, heartbeat and snapshot timestamps, plus optional terminal-build and EA-version strings. Extra fields (including credentials or arbitrary provider payloads), malformed/future timestamps and inconsistent reachability/connection flags are rejected.

The worker persists a report only inside a transaction that revalidates the exact health-task lease owner/token/expiry, active account, provider resource identity and the runtime state/version observed before the provider call. A concurrent newer runtime update fences the stale report. A matching identity with a connected broker and fresh heartbeat plus snapshot is eligible for `online`; mismatched broker identity becomes `action_required`, a terminal/broker disconnect becomes `disconnected`, and stale evidence becomes `reconnecting`. These outcomes never start/restart a terminal or submit an order.

The durable worker remains responsible for the existing task lease, account revocation and provider-side `assertActive()` fences. A health response alone is not sufficient to mark a runtime online; exact broker identity plus fresh heartbeat and account snapshot remain mandatory. This is still a synthetic provider contract. No adapter, hosted terminal, unattended recovery scheduler or customer-visible recovery operation has been deployed.

## Internal runtime operator API

The admin-token-protected `GET /v1/admin/managed-runtimes` endpoint exposes a bounded inventory of safe runtime/account metadata, latest task status and the current read-only recovery recommendation. Recovery planning is scoped to the selected inventory page (at most 100 runtime IDs), rather than scanning all tenants when an operator requests a small page. The tenant-scoped `POST /v1/admin/managed-runtimes/:runtimeId/health-check` endpoint requests only the coalesced health task described above. Both endpoints require the control-plane admin bearer token; neither is a customer endpoint.

Responses omit encrypted credential fields, broker passwords, runtime tokens and provider secrets. The inventory limit is bounded, and a health request resolves the tenant from the runtime record server-side rather than trusting a tenant ID supplied by the caller. A queued health task remains subject to the normal worker lease/account fences. These endpoints do not provide provisioning, restart, stop, destruction or trade execution controls.
