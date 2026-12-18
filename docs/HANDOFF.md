# HANDOFF — NoAds Trade Tracker

> **Start here.** This file keeps the project's status, open decisions, requirements, working rules and session log in one place, so the work can continue later, on another machine, or with another assistant. Evidence lives in `docs/poc/`. The plan lives in `docs/ARCHITECTURE.md`.

**Last updated:** 2026-10-10 (Lagos time; second offline session — runner hardening + BLOCKED case status) · **Session branch:** `arena/f3f69ae5-noads-trade-tracker` · **Branch base:** `5154e4a` (`main`, single-commit snapshot of the merged PR #1 state copied by the owner) · **Phase 1 code:** not started (on hold)

---

## 1. Where things stand

**What the product is.** A bridge from TradingView alerts to MetaTrader 4/5 accounts. An alert reaches our webhook. The backend sizes the trade from each account's risk settings and executes on every enabled account (fan-out). Every outcome is recorded, including UNKNOWN, which is never assumed to be a failure. A later version adds a licensed chart workspace where setups are drawn in our own app.

| Item | Status | Evidence |
|---|---|---|
| POC-2: TradingView webhook → our receiver | **PASS** (2026-10-03) | `docs/poc/POC-2-results.md` |
| POC-1: MetaApi → MT5 supported-entry execution | **OPEN**; eight-case runner hardened offline (26/26 tests); E01–E08 **BLOCKED** from the sandbox — no credentials and no network path to MetaApi; live run pending on an owner-provisioned machine | `docs/poc/POC-1-results.md` §0.1, [new plan](poc/POC-1-next-run-plan.md) |
| Phase 1 product code | **Not started; ON HOLD** | ARCHITECTURE §17 and subsequent owner confirmation gate |
| Provider/billing terms and hard spend control | Owner funds MetaApi; $500 flexible planning only; access/balance unverified | [matrix](poc/MetaApi-provider-evidence.md), [cost worksheet](poc/POC-1-next-run-plan.md) |
| TradingView Charting Library license | Owner action; status not recorded | ARCHITECTURE §15 #9 |

**Current scope:** test every supported BUY/SELL market, limit, stop and stop-limit entry type on the designated MT5 demo account; verify broker-held protection and relevant cleanup. [Matrix](poc/POC-1-next-run-plan.md). Previously observed BUY pending acceptance and manually placed orders do not establish comprehensive provider support.

- MetaApi BUY LIMIT and BUY STOP with SL and TP were accepted by the broker on the old demo account (2026-10-08). The stored SL/TP was never read back, and MT5 display of those API orders while pending was not checked.
- The owner has since manually placed a BUY LIMIT and SELL LIMIT directly in demo MT5; a Trade tab screenshot shows both as placed (§4.15 in POC-1). That Trade-tab image does not show their S/L, T/P or tickets; later History supports two cancellations/zero fills. **MetaApi SELL pending orders remain untested.**
- The current MetaApi account's first market BUY was rejected by the broker with "no quotes" (10021). No pending order was placed through it.

**Accounts and money.** The old account and the London-region account are deleted in MetaApi. At last report the current MetaApi account was undeployed and disconnected; no new API state has been checked. The MetaApi balance was reported exhausted at that time; the owner now says necessary project costs may be funded **only with itemized, explicit approval as they arise**. An undeployed account still carries a small list charge (about $0.77/month) until it is deleted. No MetaApi calls were made for this update.

**MT5 manual state (owner-confirmed).** Both manually placed XAUUSD demo pending orders were canceled; the owner personally verified the demo account flat with no open positions. History screenshot supports two canceled/zero filled for these orders. Do **not** ask for another check to do documentation or offline planning. This is not MetaApi finality/protection evidence; future authorized execution tests have separate safety preconditions. See POC-1 §4.15.

---

## 2. Current gate and next owner decision

- **Manual state:** already confirmed flat by the owner; two manual cancellations/zero fills supported by History screenshot. Stored SL/TP on those orders and MetaApi behavior remain unverified. No repeat manual check is required for Gates 3–6.
- **Ratified policy direction (not implemented):** scope-aware UNKNOWN/protection fence (setup-only only with objective proof account exposure, shared margin, account state and calculations unaffected; otherwise affected account; shared outages block dependent accounts); no replacement until authoritative canceled + complete zero-fill evidence; no automatic replacement after partial fill or residual cancellation without validation; broker-confirmed SL/TP mandatory for resumption, plus separate owner authorization; no implicit execution on unblocking. See [POC-1 decision record](poc/POC-1-decisions.md).
- **Current authorization:** offline development, simulations and in-scope MetaApi demo tests/cancel/reconciliation are authorized when the designated account, access and sufficient balance are available. No repeated billing screenshots, spending-limit proof or separate general execution approval. Payment changes, unrelated purchases, live accounts and production trading remain out of scope. $500 is flexible planning only.
- **Gate:** POC-1 OPEN and Phase 1 ON HOLD until all supported cases and required lifecycle evidence genuinely pass; then proceed directly to the prepared Phase 1 plan without another general planning cycle. No new broker observations in this turn.

The guarded [eight-case runner](../poc/README.md) is prepared and hardened offline (2026-10-10 second session: connection/sync gate, flat-baseline rule, rejection readback, direction and closing-deal verification, transport-error evidence, interruptible-journal closure; 26/26 offline tests). Provider access is unavailable in this sandbox — no `poc/.env.local` and MetaApi hosts are unreachable (probe evidence in POC-1 §0.1) — so E01–E08 are **BLOCKED** here and no live result was manufactured. A live run belongs on the owner-provisioned machine once access/balance exist, one case per invocation with its own fresh preflight. The prior owner-confirmed flat-account check need not be repeated for offline work; an authorized run independently preflights current account state. GitHub operations **are available** in this session; changes are published via the session branch and PR (§4).

---

## 3. Repository map

| Path | What it is | State |
|---|---|---|
| `docs/HANDOFF.md` | This file. | Updated 2026-10-10 |
| `docs/ARCHITECTURE.md` | The plan (§1–§17), decision log (§15), POC gate (§17). | Authoritative design updated for the tiered incident policy; Phase 1 plan added, not implemented. |
| `docs/poc/POC-1-results.md` | MetaApi/MT5 POC: evidence, findings, open items, proposals, costs, gate status. | Updated 2026-10-10 (manual evidence preserved; verdict OPEN). |
| `docs/poc/POC-1-decisions.md` | Short owner decision list, grouped from POC-1 §7 and HANDOFF §6. | Updated ratified policy; provider-dependent evidence remains open. |
| `docs/poc/MetaApi-provider-evidence.md` | Official public-source matrix and empirical unknowns. | Research only |
| `docs/poc/POC-1-next-run-plan.md` | Eight-type entry/lifecycle acceptance matrix and incident runbook. | Demo execution authorized when access/balance allow; results pending |
| `poc/metaapi-safety.mjs`, `poc/metaapi-safety.test.mjs` | Pure offline safety predicates/tests. | Not provider integration proof |
| `docs/poc/POC-2-results.md` | TradingView webhook POC: real delivery and receiver replay. | PASS |
| `poc/metaapi-exec.mjs` | Historical unsafe harness. | Disabled before I/O; do not unlock. |
| `poc/poc1-engine.mjs`, `poc/poc1-metaapi-adapter.mjs`, `poc/poc1-runner.mjs` | New guarded single-case demo runner. | Hardened offline 2026-10-10 (second session); broker execution still unverified. |
| `poc/poc1-runner.test.mjs` | Offline CLI/journal/restart gate tests (usage guards, interrupted-journal closure, PASS-gate evidence rules). | Added 2026-10-10; no network, no `.env.local` access. |
| `poc/webhook-receiver.mjs` | POC-2 receiver: `POST /webhook/:token` on port 8790. Parses, checks the token, dedupes. Logs deliveries to an ignored file. | Used for POC-2. |
| `poc/debug-list.mjs` | Historical account-list diagnostic. | Disabled before credentials/network; do not run against MetaApi. |
| `poc/.env.example` | Template for `poc/.env.local` (variable names and defaults). | `MT_PLATFORM=mt5`; credentials blank, example only. |
| `poc/README.md` | How to run POC-1 and POC-2. | Current. |
| `.gitignore` | Ignores `.env.local`, POC run logs, the journals directory and the webhook log. Keeps `.env.example` tracked. | — |
| Root `README.md` | **Does not exist in this checkout** (an earlier handoff described it; the single-commit `main` snapshot has none). | Absent; create only if the owner asks. |

**Not in the repo, by design:**

- `poc/.env.local` (secrets). It lives on the owner's machine only.
- `poc/poc1-run-*.json`: raw run logs. Git-ignored and on the owner's machine. POC-1 cites them by timestamp.
- `poc/webhook-received.log.jsonl`: webhook delivery log. Git-ignored.
- MetaApi account IDs, MT logins, passwords and tokens. Deliberately not recorded.
- Screenshots the owner sent in chat, billing data (the owner's MetaApi dashboard), and the Charting Library license status.

---

## 4. Git state (reconciled 2026-10-10, second session)

- **History:** PR #1 (`arena/5c731da5-noads-trade-tracker` → `main`) shows **MERGED** on GitHub (2026-10-09). The owner then manually copied the merged documentation/code state into `main` as a single commit `5154e4a` ("commit all", 19 files). The older merge/head objects referenced in prior handoffs (`654b936`, `96467d8`, base `487a43e`) do not exist in this checkout — the repository itself is the source of truth. That merge did not close POC-1 or authorize spending/Phase 1.
- **This session:** branch `arena/f3f69ae5-noads-trade-tracker` based on `5154e4a`; the working tree was clean at audit (no overlay, no uncommitted work). GitHub operations are **available and verified** (`gh` authenticated); this turn's runner hardening and documentation reconciliation are committed to the session branch, pushed, and published as a PR. Every remote operation is verified before being reported as successful.
- The previous turn's closed-session limitation (no push/PR, untracked overlay to preserve) applied to that checkout only and is superseded here. The authoritative project plan is `docs/ARCHITECTURE.md`.

---

## 5. Requirements traceability

Condensed from the owner's specifications. "Where" points to `docs/ARCHITECTURE.md` unless noted.

| ID | Requirement | Where | Status |
|---|---|---|---|
| R1 | Alert → webhook → size from the account's risk settings → execute on MT4/MT5 (demo, prop-firm or live). | §2, §3, §11 | Webhook leg PASS (POC-2). Execution leg OPEN (POC-1). Not built. |
| R2 | Size = monetary risk ÷ (entry-to-SL distance × tick value), using the broker's contract, tick and lot rules. Show the size before execution. Never execute if the rules cannot be met. No fixed lots. | §8A | Formula checked on a live quote at minimum lot (POC-1 step 7). Engine not built. See G-1. |
| R3 | Market, limit and stop orders; margin checks; duplicate protection; broker rejections; slippage; partial fills; unknown state; history and audit; an explicit ❌ ORDER FAILED card. | §8A (owner-spec mapping table), §9 | Market, limit and stop placement and one rejection code tested. Slippage sampled once. Partial fills, requotes, margin rejection and reconciliation not tested. |
| R4 | TradingView: Charting Library only; never embed, proxy or scrape tradingview.com. Three input modes feed one `TradeInstruction`. A closed list of actionable drawings. Pine Script never reads drawings. No trading logic in chart components. Report success, rejection, failure or unknown. | §3A, §3B; §15 #6, #9, #11 | Alert input is v1. Chart input modes are v2 and need the license. |
| R5 | Risk is a fixed percentage per account, never a dollar amount per trade. Two bases: a locked reference balance, or the current balance. Changes are allowed at any time but never affect running orders. | §6 (`riskSnapshot`), §8A Step 0; §15 #13 | Specified. Not built. |
| R6 | Setups that have not triggered follow the current risk settings. Unfilled managed orders are cancelled and replaced at the new size. | §8A "Pending setups & execution lock"; §15 #13 | Specified. Not tested. See G-3. |
| R7 | Execution lock from the entry trigger: later changes to risk %, basis, reference balance or account availability cannot alter the order. Show the size and maximum planned loss before execution. | §6, §8A | Specified. Lock point needs confirmation (G-3). |
| R8 | Fan-out (v1): one signal goes to every enabled and connected account, each at its own risk. The account toggle OFF excludes the account from new trades only. Per-account failures are shown. | §15 #8; §6 (`Account.enabled`); §8A fan-out rule | Specified. Not built. |
| R9 | `executionMode` defaults to `auto`; `confirm` is available. | §15 #7; §6 | Specified. |
| R10 | A signal without a stop-loss is rejected (`missing_stop_loss`). No fixed-lot fallback. | §15 #2; §6 | Specified. |
| R11 | An explicit `unknown` state. Reconcile by tickets and linked orders/positions/deals/history; comment is only a hint. Never assume failure after a timeout mid-send. | §6 (state machine), §8 (`reconciler.ts`), §8A table, §9 | Specified. UNKNOWN seen on a live account (HTTP 500). Reconciliation not yet proven. See G-2. |
| R12 | POC gate: POC-1 and POC-2 documented before any MVP. POCs test the real mechanism, with no mocked critical part and no MVP creep. | §17; §15 #14 | POC-2 PASS. POC-1 OPEN. MVP blocked. |
| R13 | Phase 1 starts after an evidence-backed POC-1 PASS; latest owner directive waives another general planning/approval cycle. | §15 #12 | On hold. |
| R14 | Stack: React 18, TypeScript, Vite, Tailwind CSS; Node.js ≥ 22, Express, SQLite; vitest for money math. | §1, §14; §15 #3, #4 | Tailwind and vitest approved. See G-5. |
| R15 | Frontend: components never touch storage or I/O directly. The repository seam is the only I/O. Selectors derive data. Every I/O call is awaited. Explicit async states. Debounced saves. No secrets or account credentials in the frontend or in localStorage. | §5, §7, §8 (`data/`), §9 | Specified. Not built. |
| R16 | No secrets in code or committed files. Demo credentials only in POCs. `.env.local` is git-ignored. | §12; `poc/.env.example`; `.gitignore` | Applied to the POC. |
| R17 | Alert facts: numbers arrive as strings and must be coerced and validated. Alerts fire only while the symbol's market is open. The production receiver needs always-on hosting. Missed alerts are not resent. | POC-2 findings | Recorded. |
| R18 | MetaApi bills per deployed account. Product pricing must cover that cost per connected user. | POC-1 §8 | Recorded. No real billing figure yet. |

---

## 6. Spec gaps and unresolved provider evidence (resolve before Phase 1)

**Spec gaps.** These are places where `docs/ARCHITECTURE.md` conflicts with the owner's rules or with the POC evidence.

- **G-1 Tick value source.** Proposed §6/§8A wording now sources `lossTickValue`/`profitTickValue` with quote timestamp from `/current-price`, not the REST spec; account-currency/FX semantics and numerical freshness limits still require validation.
- **G-2 `failed_timeout`.** Proposed §6/§8A wording reserves failed-pre-submit for proven no-send; any ambiguous timeout/HTTP error remains UNKNOWN with a scope-aware submission fence and no blind retry. Retry/escalation numbers still require provider validation.
- **G-3 Lock point.** Owner prefers broker-side pending orders; §6/§8A proposal separates desired from last broker-confirmed revision and locks actual fill at trigger. A fill racing cancellation can use old committed volume; record the deviation and never claim exact newest risk at trigger.
- **G-4 State names.** The owner's chain (PENDING → ENTRY TRIGGERED → PARAMS LOCKED → SIZED → EXECUTED → RUNNING) does not match §6's status list (received, validated, sized, awaiting_confirm, submitting, submitted, partial_filled, filled, rejected, failed, unknown, closed). Map one to the other, or adopt one set.
- **G-5 vitest approval text.** §8's file tree now reflects the approval already recorded in §15 #4; no product dependency installation; offline Node built-in tests are authorized.
- **G-6 Alert-to-trade path.** POC-2 captured and replayed a real alert. No alert has triggered a trade yet.

**Current interpretation:** §8A and §6 in the architecture now specify the ratified policy; older POC-1 §7 A–K questions describe **historical proposals**, not current approval or observed broker behavior. Public evidence and limitations are in [the provider matrix](poc/MetaApi-provider-evidence.md), and the [follow-up plan](poc/POC-1-next-run-plan.md) is non-executable. The older harness remains locked; a **separate guarded runner** now wires exact-account, quote, risk, readback and no-retry controls together with offline simulations, but has **not been broker-tested**. G-4 UI mapping, history finality and response to existing unprotected exposure still require evidence before product work.

**Unverified broker behavior** (POC-1 §4.5–§4.9): stored SL/TP (market and pending), MT5 display of pending orders, SELL pending orders, realized P&L, comment lookup for pending orders, and the UNKNOWN reconciliation path.

---

## 7. Harness and verification

`poc/metaapi-exec.mjs` and `poc/debug-list.mjs` stay blocked before credentials/network. New `poc/poc1-engine.mjs`, `poc/poc1-metaapi-adapter.mjs` and `poc/poc1-runner.mjs` implement a separate **single-case-at-a-time** MT5 demo path (exact account with broker-connection/synchronization gate, live spec/quote/session/risk checks, account-wide flat baseline, durable journal before POST, order/position SL/TP and direction readback, post-rejection readback, safe planned pending modification — skipped-not-fenced when locally unsafe — and cleanup with closing-deal linkage). Unexpected outcomes stop further submissions; provider REST history never yields automatic PASS; interrupted journals close only via read-only reconciliation plus a non-PASS human review. The runner has not touched MetaApi in this sandbox, and no credentials are present. See [POC README](../poc/README.md).

Offline: `node poc/poc1-runner.mjs --plan`, `node --test poc/metaapi-safety.test.mjs poc/poc1-engine.test.mjs poc/poc1-runner.test.mjs` (26/26 as of 2026-10-10), and `node --check poc/*.mjs`. Simulated failures test no duplicate sends, uncertain cancel, partial-fill race, stale quotes, mismatched protection, rejection/exposure contradiction, wrong position direction, disconnected accounts, unrelated exposure, ambiguous-send error evidence and journal/restart gates; **not** broker evidence. Once account access/balance permit, run the [matrix](poc/POC-1-next-run-plan.md) case by case and record real verdicts. Do not bypass an unreviewed journal/fence or substitute the locked historical harness.

---

## 8. Costs (list prices checked 2026-10-08; full table in POC-1 §8)

- Deployed hosting: g2 $0.012/h (about $8.76/month at 730 h); g1 $0.039376/h (about $28.74/month).
- Undeployed hosting: $0.00105/h (about $0.77/month).
- Deployment: $0.072 (g2) or $0.23625 (g1) per trading account.
- Adding a trading account: $2.10 per unique account (charged monthly if re-added).
- No free account tier is verified. The "$30/month with one free account" snippet is unverified.
- The owner's billing page is the source of truth. The owner has not yet reported the actual monthly figure.
- Product implication (R18): cost per connected user must be designed in.

---

## 9. Do not retry, and known traps

- `ORDER_DELETE` is invalid. Cancel with `ORDER_CANCEL`.
- The REST symbol spec has no tick value. Use `/current-price` (`lossTickValue`).
- The symbol spec path is `/symbols/:symbol/specification`. `/symbols/:symbol` and `/symbol-specs` return 404.
- Account records may key the ID as `_id`, not `id`. Use `id || _id` (fixed in `9f9560b`).
- Read the broker result from the body's `numericCode`. HTTP 200 alone is not success. 10008 and 10009 mean accepted.
- HTTP 429, 5xx and timeouts are not broker rejections. A timeout mid-send is UNKNOWN: reconcile before any retry.
- Historical create flow treated a 202 body ID as potentially phantom; **billable creation and deployment are now disabled**, not to be retried.
- Do not retry connection failures in a loop. Retries did not fix the London-region account's failures.
- Do not reuse any shell variable or URL built from the deleted old account ID.
- Offline predicates and tests are not provider evidence. Only separately approved empirical provider/broker evidence can close the POC.
- Dashboard times are UTC+1 (Lagos). Broker times in MetaApi responses look like UTC+3 labelled as Z (POC-1 §4.4).
- zsh (the macOS default shell) can expand `!` inside double-quoted strings. Use single quotes around inline Node code.
- The sandbox sleeps between turns and kills background processes. That is why the POC-2 capture used an external service.
- Do not add dependencies without approval (ARCHITECTURE §14).

---

## 10. Working rules (the owner's standing instructions)

1. The 2026-10-10 full-scope directive authorizes offline engineering **and** in-scope MetaApi demo execution when the designated account, access and sufficient balance are available; do not request billing screenshots, spend-cap proof or another general authorization. Payment-method changes, unrelated services, live/prop-firm accounts and credential exposure remain forbidden. Phase 1 product code stays ON HOLD until POC-1 genuinely passes; after an evidence-backed pass, proceed directly to the prepared Phase 1 plan without another general planning cycle.
2. Modify only what is needed. Do not rewrite existing code. Explain the approach before significant changes. One feature at a time.
3. Before changing files, say exactly which files will be created or changed. After implementing, say exactly how to test.
4. No new dependencies without asking. Tailwind CSS and vitest are approved.
5. Never hard-code or store secrets. Never ask for passwords, tokens or 2FA codes in chat.
6. Root-cause before fixing. Never hide or swallow errors. Surface unknown states clearly.
7. Never embed, proxy or scrape tradingview.com. Use the Charting Library only, subject to its license.
8. Pine Script is never a drawing channel. Actionable drawings are a closed list. No heuristics.
9. Trading logic never lives in chart components. Input adapters output only a `TradeInstruction` or a rejection.
10. The default `executionMode` is `auto`. Fan-out is v1. An account toggle set to OFF excludes it from NEW trades only; it never closes or cancels anything.
11. A signal without a stop-loss is rejected (`missing_stop_loss`). No fixed-lot fallback.
12. Risk is a fixed percentage per account. Users never enter a dollar risk per trade. Size comes from monetary risk, entry-to-SL distance and broker specs.
13. Execution locks at the entry trigger. Pending, untriggered setups follow the current risk settings.
14. Frontend: components never touch storage or I/O directly. The repository seam is the only place for I/O, and every I/O call is awaited, even localStorage reads.
15. Git: work only on the session branch and push only to it. Never delete or move the repository root or `.git`.
16. The owner is the product owner and decision-maker. Wait for explicit go-ahead on major decisions.

---

## 11. Session log

| Date (UTC unless noted) | Event | Reference |
|---|---|---|
| 2026-09-27 13:31 | Base commit `2070379` ("Initial commit"). | — |
| 2026-09-27 18:07 | Owner's upload to `main` (`487a43e`): root `ARCHITECTURE.md` (an unrelated Todo App proposal). | `main` |
| 2026-09-27 to 09-28 | Owner decisions (ARCHITECTURE §15) and the TradingView architecture (§3B) recorded. | ARCHITECTURE §3B, §15 |
| 2026-10-03 | POC-2 PASS: real TradingView webhook captured and replayed. | `docs/poc/POC-2-results.md` |
| 2026-10-04 | MetaApi host probing, the 202 async-create protocol, account selection fixes, `.env.example` tracked. | `c46d853` … `5564cc5` |
| 2026-10-08 | Account ID fix, market-data paths, loss-tick sizing, cancel-only mode. | `9f9560b`, `7a129b5`, `4780dff` |
| 2026-10-08 | Harness P&L check and comment lookup. The owner's full run on the old demo account: 22/22. | `4b24073`; POC-1 §3 |
| 2026-10-08 | POC-1 draft (PASS, scoped) and the cost correction. | `651a0d6`, `6349ab7` |
| 2026-10-08 | Old account removed in MetaApi (missing from the owner's list by the evening, per screenshot). | POC-1 §3B |
| Earlier (exact date not recorded) | London-region account: HTTP 500s and timeouts. A market BUY outcome was UNKNOWN until the owner checked MT5. Account deleted. | POC-1 §3B |
| 2026-10-08 18:34 | Current demo account created. | POC-1 §3B |
| 2026-10-08 21:47 | Current account: steps 1–7 pass; the market BUY was rejected with 10021. | POC-1 §3B |
| After 21:47 on 2026-10-08 | MetaApi balance used up. Account undeployed. The owner paused spending. Exact time not recorded. | — |
| 2026-10-09 | The owner reports MT5 flat. POC-1 verdict set to OPEN. This handoff saved to the repository. | `58d307b` |
| 2026-10-09 | Owner requested removal of the unrelated root Todo proposal on the new session branch. It was deleted and pushed at that time; PR #1 later merged. | `fba45e7` |
| 2026-10-09 | Owner approved merging the project-work branch into this session branch before a PR. Imported its docs and POC tools without running them or changing the POC-1 verdict; Phase 1 remains on hold. | Merge of `58d307b` into `arena/5c731da5-noads-trade-tracker` |
| 2026-10-09 | Owner shared a Trade tab screenshot showing manually placed BUY LIMIT and SELL LIMIT orders (displayed volume `0.8 / 0` each). Stop values, cleanup and MetaApi placement remain unverified. Requested a short decision list and authorized a review PR. No trade/API calls by the assistant. | POC-1 §4.15; `docs/poc/POC-1-decisions.md` |
| 2026-10-09 | Opened PR #1 against `main` for owner review of the documentation and POC tools; no merge or Phase 1 go-ahead. | https://github.com/The-Mhood/noads-trade-tracker/pull/1 |
| 2026-10-10 | Owner confirmed manual MT5 flat and ratified incident policy. Earlier review-only restriction (superseded later on 2026-10-10); no MetaApi calls made during that review. POC-1 OPEN, Phase 1 ON HOLD. | POC-1 §4.15; decision record |

| 2026-10-10 | Applied authoritative tiered policy, sourced provider matrix, non-executable POC plan and Phase 1 first-slice plan; disabled legacy MetaApi scripts before network, added offline policy checks/tests. No MetaApi calls, spending or product code. | `docs/ARCHITECTURE.md`, `docs/poc/`, `poc/` |
| 2026-10-10 | PR #1 merged in the prior turn; this turn's checkout is a separate base-plus-overlay snapshot. No GitHub operations attempted in this closed session. | Previous turn's merge record; §4 |
| 2026-10-10 | Owner clarified flexible initial $500 **project estimate**, not spend permission; revised offline POC plan to one BUY LIMIT, one conditional cancel, exact protection/finality evidence, cost/control worksheet and remaining blockers. POC-1 OPEN, Phase 1 ON HOLD. | [POC-1 next-run plan](poc/POC-1-next-run-plan.md) |
| 2026-10-10 | Owner superseded the one-order scope and billing-proof gate; authorized full supported-entry demo POC and offline engineering. Eight-case matrix and new guarded runner prepared, no live broker call/result yet. | [POC matrix](poc/POC-1-next-run-plan.md), [runner](../poc/README.md) |
| 2026-10-10 | Second offline session (`arena/f3f69ae5`): audited the single-commit checkout (`5154e4a`, clean tree); re-ran offline verification (16/16, then 26/26 after hardening); fixed runner/engine/adapter gaps (connection/sync gate, flat baseline, midnight sessions, rejection readback, position direction, closing-deal linkage, transport-error evidence, deals-window padding, ticket-less reconcile visibility, interrupted-journal closure, review PASS-gate hardening, strict broker-offset parsing, modification skip-not-fence); probed MetaApi reachability — blocked by sandbox egress with no credentials — so E01–E08 recorded **BLOCKED**; reconciled stale handoff/decision statements; published via session branch + PR. No MetaApi call, spend or verdict change: POC-1 OPEN, Phase 1 ON HOLD. | `docs/poc/POC-1-results.md` §0.1 |

---

## 12. How to resume

1. Get the code: `git clone https://github.com/The-Mhood/noads-trade-tracker` (or `git fetch` if you already have a clone). `main` is the single-commit snapshot `5154e4a`. In an Arena session, stay on the assigned session branch (this session: `arena/f3f69ae5-noads-trade-tracker`).
2. Read this file (§1, §2, §6, §10), then `docs/poc/POC-1-results.md` (§0, §5, §7, §9).
3. Manual MT5 demo flat state was confirmed by the owner; do not ask to repeat it for documentation. An authorized execution session must perform its own fresh account-state preflight. POC-1 remains OPEN.
4. The owner authorizes in-scope demo POC calls once account access/balance are available; do not unlock the legacy harness, bypass technical safeguards, access unrelated accounts or infer PASS from offline tests. The historical harness remains locked; use only the reviewed new single-case runner, and never claim an offline fixture is broker evidence.
5. The owner's `poc/.env.local` stays on the owner's machine. Do not create a local credential file for offline work. Never paste tokens or passwords into chat or Git. The live E01–E08 cases run on that machine (or any environment with MetaApi egress), one `--run-case` invocation at a time per [poc/README.md](../poc/README.md).
6. Remote operations are available in this session: work is committed to the session branch, pushed and published as a PR after verification. In any future closed session where remotes are unavailable, preserve local changes and reconcile in the next session.

To hand this to another assistant, say: "Read docs/HANDOFF.md first, then docs/poc/POC-1-results.md, and follow §10."

## 13. Self-hosted MT5 bridge direction (2026-12-12)

Owner selected a project-owned self-hosted MT5 bridge as the preferred execution integration to build, following persistent MetaApi connection instability. This direction does not claim MetaApi POC-1 PASS and does not authorize live trading. Engineering starts with read-only bridge heartbeat and account snapshots; order execution remains feature-gated and requires separate demo validation and review. Architecture and staged delivery are documented in [SELF-HOSTED-MT5-BRIDGE.md](SELF-HOSTED-MT5-BRIDGE.md). Keep the bridge as a swappable adapter and preserve existing risk, idempotency, protection-readback, reconciliation, audit, and UNKNOWN fences. High availability means supervised restart/recovery and alerting; 100% uptime cannot be promised. VPS costs and SLO remain undecided.


## 14. Bridge lifecycle hardening checkpoint (2026-12-14)

Updated `bridge/server.mjs` so shutdown is graceful and awaitable: the HTTP server drains/closes before the SQLite connection closes, and repeated calls reuse a single close promise. `bridge/server.test.mjs` now uses this lifecycle in teardown and includes an idempotent-close regression case. `docs/MT5-BRIDGE-MILESTONE-1-HANDOUT.md` records the checkpoint. The commits are pushed to `arena/self-hosted-mt5-bridge`; no Actions run surfaced for the latest SHA during this session, so execution tests remain unverified. Owner should pull and run the handout's Node tests/syntax checks, then compile the EA when convenient. Product UI/API foundations remain the next engineering batch, while order execution stays gated.


## 15. Product backend foundations batch (2026-12-14)

Created a dependency-free durable TradingView alert inbox at `server/pipeline/inputs/alertInbox.mjs` plus tests. The module enforces webhook bearer token authentication (≥32-character configured token), 16 KiB input cap, JSON/schema checks for v1 buy/sell alerts, numeric-string coercion (POC-2 behavior), mandatory positive SL, exact-body SHA-256 dedupe with a unique DB constraint, and persistence of raw payload, normalized data, status and reject reason. It only ingests and records; no TradeInstruction dispatch, risk sizing, or order execution is wired. Tests are added to `.github/workflows/mt5-bridge-ci.yml` with `server/**` path triggers. The local equivalent test suite passed 5/5; remote CI results for the latest commit were not returned during this session. See `docs/MT5-BRIDGE-MILESTONE-1-HANDOUT.md` for owner test commands. Next batch: integrate the inbox behind the backend HTTP composition with read-only signal list/detail, then establish data/repository interfaces for dashboard views; execution remains gated.


## 16. Backend HTTP composition milestone (2026-12-14)

`server/app.mjs` now composes the durable webhook inbox into a Node built-in HTTP API with `/health`, authenticated `POST /v1/webhooks/tradingview`, and admin-token-protected read-only signal list/detail routes. Input body limit is enforced before reading beyond 16 KiB; list limit is bounded 1–100; JSON responses are no-store/nosniff. Detail returns raw webhook body only behind admin bearer auth. Lifecycle close is graceful/idempotent. Added `server/app.test.mjs` (3 HTTP integration tests) and CI test/syntax coverage. Local matching tests passed 3/3; GitHub Actions latest run still unobserved. API is inbox/read-only with no risk sizing or order send. Owner run commands are in the milestone handout. Next batch: standalone runtime entry/config validation and more robust security/error/audit edge cases; dashboard UI seam is still not present in repository.


## 17. Backend runtime config/entrypoint batch (2026-12-14)

Added `server/start.mjs` executable runtime with `readConfig` validation for secret length, host, port bounds, DB path and local-loopback default; graceful SIGINT/SIGTERM shutdown. Added `server/start.test.mjs` (2 config tests) and `server/.env.example` placeholder template (no secrets). `server/app.mjs` admin token checks use constant-time SHA-256 digest comparison. CI executes 10 backend tests across inbox, HTTP composition and startup config, and syntax-checks the new files. Local backend suite result: 10/10 passed. Latest GitHub Actions remains unobserved. Owner's launch command, environment descriptions and test commands are in the milestone handout. No frontend or trade execution integration yet; continue product batch in these gated increments.


## 18. Signal audit read model batch (2026-12-14)

Added a SQLite `signal_audit_events` table and admin-authenticated `GET /v1/audit?limit=50` endpoint (bounded 1–100). Webhook inbox outcomes now emit sanitized event types `signal_received`, `signal_rejected`, or `signal_duplicate`, linked by signal UUID and timestamp; audit rows contain status/reason only, not webhook raw body or secrets. `server/app.test.mjs` now verifies admin auth and audit event ordering for accepted/replayed alerts. This remains read-only and does not execute trades. Local exact-remote source validation and Actions run are pending; endpoint event insertion currently occurs immediately after inbox processing (not yet transactionally coupled).

## 19. Read-model atomicity and dashboard foundation milestone (2026-12-14)

Follow-up source changes since sections 14–18:
- Added admin-authenticated `GET /v1/summary` for totals, signal status aggregates, audit-event type aggregates, latest signal time, and an explicit `execution: disabled` marker.
- Wrapped webhook inbox and associated audit writes in a SQLite immediate transaction, with rollback if the paired work fails. This resolves the non-atomic follow-on-write note from §18.
- Added React 18 + TypeScript + Vite root dashboard foundation: connection panel, memory-only admin bearer input, overview metrics, recent signal feed with status filtering, audit feed, manual refresh and 15-second refresh; responsive dark CSS.
- Vite dev server uses same-origin `/api` proxy to local API so the browser avoids CORS preflight/config for local development.
- Added root package scripts, TypeScript config, Vite config, and root README. Dependency set is limited to React/React DOM, Vite, plugin-react and TypeScript typings/compiler.

**Owner checkpoint:** remote PR branch now contains the dashboard and read-model slice. GitHub Actions are unavailable and are not being treated as validation. This dashboard milestone requires owner-side local build and integration checks as documented in the milestone handout. It remains a read-only monitor; no execution controls are introduced.

---

## Latest owner checkpoint — 2026-12-16

**Active implementation branch:** `arena/self-hosted-mt5-bridge`  
**Latest scope:** TradingView webhook intake + read-only monitoring dashboard + read-only self-hosted MT5 terminal bridge.  
**Execution capability:** not implemented; do not place live or demo orders through this branch.

### Verified owner-side behavior

- The owner reported a local webhook test on 2026-12-16: first request returned **HTTP 202** with `status: received` and `execution: disabled`; the byte-identical replay returned **HTTP 200** with `status: duplicate_ignored` and the same signal ID. This verifies the local webhook-token path and duplicate handling for that tested payload.
- The dashboard screenshot still showed **Admin authentication failed**. This is separate from webhook authentication: the API accepts `WEBHOOK_TOKEN`, while dashboard reads require the matching `ADMIN_TOKEN`. The owner should copy the `ADMIN_TOKEN` from the same shell/environment used to start the currently running API and paste it into the dashboard. Do not rotate it unless it is genuinely unavailable.
- The owner previously reported 18 passing / 1 failing tests; the failing audit-order assertion was fixed by ordering same-timestamp signal/audit rows by SQLite `rowid DESC`. That regression has not yet been rerun on the owner's Mac after the fix.
- A root `npm test` script was added. It now runs the four root Node test files; bridge test additions increase the combined suite to **23 test cases**. The latest local suite/build result is pending owner execution.

### Latest implementation additions

- Connect button states: orange before connection, animated orange while an explicit Connect attempt is in progress, lemon-green after successful API authentication/data load; failed attempts return to orange. Refresh is lemon-green.
- Signal and audit list ordering now has deterministic insertion-order tie-breaking for same timestamps.
- Read-only bridge command expiry now expires queued and delivered commands after their deadline when the terminal next polls; late acknowledgements are rejected with HTTP 409. This is poll-driven cleanup, not a background scheduler.
- Bridge runtime config is now isolated from the main API: main API defaults to loopback `8787`; MT5 bridge defaults to loopback `8788`, with `BRIDGE_HOST`, `BRIDGE_PORT`, `BRIDGE_DB_PATH` and a required `BRIDGE_ENROLLMENT_TOKEN`. This prevents both services competing for the same local port.

### Current boundaries and blockers

- `bridge/server.mjs` and `bridge/ea/NoAdsBridge.mq5` remain **read-only**. The only allowlisted terminal command is `read_snapshot`; no place/modify/cancel/close operation exists.
- No public TLS endpoint/VPS deployment is configured. The EA requires HTTPS and an issued terminal token; therefore live terminal heartbeat/snapshot integration remains unverified.
- MetaEditor compilation and connection to a real MT5 demo terminal have not been reported. Do not infer account linking from the successful webhook test.
- The owner selected the **self-hosted MT5 bridge** as the preferred implementation direction in `docs/SELF-HOSTED-MT5-BRIDGE.md`. Historical MetaApi POC-1 remains separately OPEN and must not be relabeled PASS. Older architecture/handoff text still describes MetaApi POC-1 as a Phase 1 gate; reconcile that written gate against the later self-hosted decision before any order-execution work. The self-hosted branch can continue read-only bridge work without claiming MetaApi evidence.
- The webhook → inbox → dashboard → audit chain has one successful owner-side webhook/replay test, but the dashboard admin-token path still needs its correct credential pasted and the complete updated automated suite/build rerun.

### Next local verification

After pulling the latest branch:

```bash
npm test
npm run build
```

Then paste the currently running API's exact `ADMIN_TOKEN` into the dashboard and click CONNECT. Do not repeat the webhook payload test unless the inbox has been reset or a distinct test payload is required. Bridge EA compilation/terminal testing is a separate owner-side milestone and must wait for a proper HTTPS bridge endpoint and enrollment setup.

### Repository audit follow-up — 2026-12-16

A source audit found that the HTTP integration test was using `Authorization: Bearer` for the local webhook, while the retained real TradingView POC uses a secret in the URL path. TradingView's alert form supplies a webhook URL and message body rather than a custom header field. The app now supports `POST /v1/webhooks/tradingview/{WEBHOOK_TOKEN}` without an Authorization header; the prior bearer-header route remains available for local callers. The HTTP integration test now exercises URL-token acceptance and exact replay.

Added `npm run setup:local`, which creates a repository-root `.env` only when absent, generates separate random webhook/admin secrets, sets loopback API defaults, and creates the file with owner-only permissions. It never prints secret values or overwrites an existing file. `server/start.mjs` already loads this file automatically. The README and local smoke-test handout now give a single consistent reboot flow and a clipboard command for the dashboard admin token.

Added SQLite database/WAL/SHM patterns to `.gitignore` because these local files contain signal/audit data and must remain untracked. The new local smoke-test flow reuses the existing database and does not repeat the webhook test unnecessarily. Source changes are committed but have not yet been executed on the owner's Mac; local `npm test` and `npm run build` remain required.

Deployment boundary: TradingView only accepts public webhook URLs on ports 80/443 and localhost is not a usable production target. The local curl route verifies the URL-token contract only; a public HTTPS deployment and actual TradingView delivery to this application remain untested.

---

## Product direction and next execution implementation — 2026-12-16

The current screen is a working **read-only monitoring dashboard**, not a live TradingView or MT5 account console. The EURUSD row was created by the owner's local curl webhook test. It is evidence that the local API persisted and displayed a synthetic payload; it is not a real TradingView delivery, linked broker account or executed order. The two audit events are the first receipt and byte-identical duplicate replay.

### Owner's active product workflow

TradingView alert (setup armed) → public HTTPS webhook → canonical TradeInstruction → account/symbol routing → per-account risk and margin checks → durable MT5 bridge command → self-hosted MT5 EA → broker pending/market order → broker readback/reconciliation → dashboard.

TradingView is not connected through username/password or OAuth. The user creates an alert in TradingView and configures this product's webhook URL and JSON message. TradingView's alert runs server-side; the user's chart/device does not need to stay open. For an order to be staged as a broker pending order before price reaches entry, the alert must fire when the setup is armed, and the payload must say orderType limit or stop with entry, SL and TP. An alert triggered only at the entry touch is too late to pre-place the pending order.

### Current risk policy to preserve

Per the ratified project specification, risk is configured **per MT account as a percentage**, with either a locked reference-balance basis or current-balance basis. The locked mode gives a fixed derived monetary amount until reset (e.g. 1% × $5,000 = $50). The current specification does not accept a free-form fixed-dollar override per trade/alert. Max lots, max open positions and daily loss limit are separate guardrails. Do not silently change this policy in code.

### Required implementation batches

1. **Signal contract and setup payloads:** include explicit market/limit/stop type, require entry for pending instructions, validate SL/TP direction, generate copy-ready TradingView alert templates and surface order type in the feed. No execution in this batch.
2. **MT5 account connection and visibility:** add account enrollment UX backed by the bridge, one-time terminal-token handoff to the EA, terminal heartbeat/snapshot status and live account summary. Enrollment alone must display as pending/disconnected until an authenticated terminal snapshot is observed. Requires a reachable HTTPS bridge host for the EA.
3. **Risk and symbol settings:** persist per-account risk percent/basis, locked reference balance, hard caps, daily loss limit, enabled flag and TradingView-to-broker symbol maps. Add a pure, unit-tested sizing preview using broker-authoritative symbol specs and fresh quotes. No send if any input is missing/stale/contradictory.
4. **Guarded demo execution:** add durable account-bound commands and idempotency/fence state, then enable only the order types covered by the reviewed v1 contract. Start with minimum broker-valid demo volume; pending orders must carry broker-side SL/TP at placement. Verify accepted pending entry/volume and broker-stored SL/TP, then reconcile trigger/fill/partial/cancel/close history. Ambiguous outcomes become UNKNOWN and never auto-resend.
5. **End-to-end and resilience verification:** real TradingView alert delivery to public HTTPS; one linked demo MT5 account; market and BUY/SELL pending-order cases, risk boundaries, insufficient margin, disabled account/kill switch, duplicate alerts/commands, restarts/disconnections, partial-fill/cancel race, SL/TP readback, UNKNOWN fences and recovery. No live/prop trading until a separate production review.

### This code batch

Webhook normalization now preserves explicit orderType (market default for existing payloads, plus limit and stop), requires an entry for pending instructions and rejects incorrectly positioned SL/TP relative to a supplied entry. The read-only signal table displays order type. Unit/integration coverage is extended. This still only records instructions: no MT5 order command has been added.

### Execution truth

The selected implementation provider is the self-hosted MT5 bridge. Its current allowlist remains read_snapshot; no order-placement function exists in the EA or bridge. The main API, dashboard and local bridge are not yet deployed to public HTTPS. MetaApi POC-1 remains historical OPEN evidence and is not to be represented as proof of self-hosted execution.

### Signal contract implementation checkpoint — 2026-12-16

- Alert normalization now preserves explicit market/limit/stop order type. Missing orderType defaults to market for backward compatibility; limit/stop require an entry.
- For any payload with an entry, BUY stop-loss must be below entry and take-profit above; SELL uses the inverse. Live market-relative eligibility is still a later broker-quote/risk check.
- Dashboard signal feed now displays order type. Existing records without the new field display MARKET by compatibility fallback.
- Added four webhook inbox tests covering pending type normalization, required pending entry, SL/TP direction and unsupported order type.
- Root suite now contains 27 tests across bridge (12), inbox (9), HTTP app (3) and startup config (3). Owner-side execution and frontend build have not yet been run for these latest changes.
- The owner-selected self-hosted route is now stated as active in the implementation roadmap and signal contract. The main architecture document explicitly labels the prior MetaApi-first recommendation/gate as historical for the self-hosted path.
- This remains a recording/normalization stage only: the bridge still accepts only read_snapshot and cannot place a market or pending order.

### MT5 account management slice — 2026-12-17

- Added authenticated main-API proxy routes `GET /v1/accounts` and `POST /v1/accounts/enroll`. The private bridge enrollment token remains server-side.
- Added local account metadata storage for display label and account kind. Initial enrollment is restricted to demo accounts.
- The bridge now loads its settings from the repository-root `.env`, using the same private enrollment secret as the main API.
- `npm run setup:local` now adds missing bridge settings to an existing `.env` without overwriting existing webhook/admin tokens.
- Added an Accounts page with demo enrollment, one-time terminal token display, terminal inventory, heartbeat/snapshot indicators and balance/equity/margin/order/position snapshot summaries.
- Enrollment is explicitly distinct from connection. The UI shows Awaiting Terminal until a heartbeat arrives, Awaiting Snapshot until the first account snapshot arrives, and Last Reported Online when both exist. It does not yet make a freshness claim because a stale-heartbeat threshold has not been selected.
- Added HTTP integration coverage for enrollment through the main API, pending state, heartbeat, snapshot readback and duplicate enrollment. Root suite is now 29 tests (bridge 12, inbox 9, app 5, startup 3). Latest source is committed but owner-side npm test/build still required.
- No execution command was added; bridge allowlist remains read_snapshot only. Public HTTPS deployment, actual MT5 terminal EA and MetaEditor compile are still outstanding.

- Follow-up token lifecycle hardening: the main API exposes authenticated terminal-token rotation, the Accounts page offers a ROTATE TERMINAL TOKEN action, and rotation revokes the old token while clearing terminal-connected and last-snapshot pointers. The new token is shown once with the correct terminal ID. Bridge regression tests and the end-to-end app/bridge integration test cover this reset.
