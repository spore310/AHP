# Agent Hosting Protocol — distributed hardening plan

**P01 verified. P02 partial. P03 partial (DH03-03, 05, 06, 07, 09 open). P04 is partial: DH04-01, 03, 04 and 07 pass; DH04-02, 05, 06, 08, 09 and 10 retain proof gaps despite process and router-level evidence. The open P03 and P04 gaps are carried to P09 by user decision. DH02-07 root-catalogue cursors are covered; P05 is PARTIAL only because DH05-07 remains open and is carried to P06; all other DH05 rows pass. P06 is done-partial: all DH06 rows remain OPEN, with the P06 follow-up pending and remaining elements carried to P07/P08/P09; P07 is next.** [Execution handoff](HANDOFF.md) and [acceptance ledger](ACCEPTANCE.md). The original delivery manifest describes the package as received.

**Reviewed repository:** [spore310/AHP](https://github.com/spore310/AHP).  
**Branch:** `feature/ahp-v1`. **Pinned source:** [`6e9aab27a6ebc315b017558954d0c59eb533ea0f`](https://github.com/spore310/AHP/commit/6e9aab27a6ebc315b017558954d0c59eb533ea0f).  
**Plan date:** November 28, 2026, America/New_York.  
**Install at:** `docs/plans/host/AHP_Distributed_Hardening_Plan/`.

## Outcome

Stabilize the existing multi-host implementation into an explicitly tested production baseline before starting another feature effort. Keep the simple single-host default, existing application namespaces, host-specific credentials, canonical authorization engine, durable ownership and public Agent Hosting Protocol contracts. Repair distributed routing, authorization freshness, buffered disclosure, catalogue pagination and horizontal host scaling; verify lifecycle, work/tool authority and operational failure behavior.

This is an implementation plan for the user's local coding agent. Creating this package does not implement its features, update the remote repository or archive the existing plans.

## Start here

Give the coding agent [PROMPT.md](PROMPT.md). That is the single execution entry point. It reads this index, the current [HANDOFF.md](HANDOFF.md), the [LEDGER.md](LEDGER.md) and the next packet. Follow the packet dependencies and keep the handoffs current.

| Document | Purpose |
| --- | --- |
| [REVIEW.md](REVIEW.md) | Current strengths, confirmed counterexamples, source findings and evidence limits |
| [CURRENT_STATE.md](CURRENT_STATE.md) | Pinned baseline and exact source boundaries |
| [CONTRACTS.md](CONTRACTS.md) | Security, disclosure, pagination, routing and lifecycle invariants |
| [DECISIONS.md](DECISIONS.md) | Plan defaults and decisions the lead must record before changing shared contracts |
| [PRODUCTION_BASELINE.md](PRODUCTION_BASELINE.md) | What the resulting readiness claim does and does not cover |
| [PREFLIGHT.md](PREFLIGHT.md) | Safe checkout, baseline reproduction and initial plan reconciliation |
| [packets/README.md](packets/README.md) | Ordered work packets and dependencies |
| [ACCEPTANCE.md](ACCEPTANCE.md) | One status row per acceptance criterion; all implementation rows initially NOT RUN |
| [LEDGER.md](LEDGER.md) | Packet progress, finding disposition and execution evidence |
| [TEST_MATRIX.md](TEST_MATRIX.md) | Adversarial scenarios, barriers, negative controls and required proof |
| [VERIFICATION.md](VERIFICATION.md) | Commands, toolchain, real PostgreSQL/process/pod gates and evidence format |
| [ARCHIVE.md](ARCHIVE.md) | Evidence-based retirement of prior plans, without losing unresolved work |
| [HANDOFF.md](HANDOFF.md) · [handoffs/README.md](handoffs/README.md) | Overall resumption state and one handoff per packet |
| [NOTEPAD.md](NOTEPAD.md) | Short decision and blocker record |
| [FINAL_CHAT_TEMPLATE.md](FINAL_CHAT_TEMPLATE.md) | Mandatory high-level final response from the coding agent |
| [SOURCES.md](SOURCES.md) | Immutable repository evidence and primary deployment references |
| [PLAN_REVIEW.md](PLAN_REVIEW.md) | Review of this plan, separate from an implementation approval |
| [DELIVERY_VALIDATION.md](DELIVERY_VALIDATION.md) | Package structure/link/ledger checks; not product verification |
| [evidence/README.md](evidence/README.md) | Baseline diagnostic and location for future sanitized evidence |

## Important corrections to the earlier discussion

Horizontal serving is already implemented using **different logical host IDs in one namespace**. Sharing a host ID means replicas compete for that logical host's lease; it does not increase active session-owner capacity. This is intentional. This plan strengthens elastic operation of the existing model instead of introducing simultaneous writers under one host ID.

Four focused diagnostic cases reproduced routing defects against the pinned router and order-gate code with fake boundary dependencies. They do not constitute an end-to-end production test. The earlier conversational statement that these concerns had not been reproduced was too broad; [REVIEW.md](REVIEW.md) records the exact evidence level.

The historical H9 handoff reports 1,741 tests and live Compose/Kubernetes runs. Those are useful prior records, not fresh verification of the hardening work.

## Execution model

One orchestrator owns shared interfaces, migrations, security contracts, final integration and status. Local subagents are optional under the user's configured harness and spend restrictions: no more than two concurrently, three distinct assignments, and no nested delegation unless separately authorized. Use them for bounded independent tests or review; do not distribute overlapping changes to `router.ts` or security contracts.

Preserve the user's restriction on ChatGPT Work/Codex spending: this prompt is intended for their chosen local coding harness and grants no permission to start a cloud job, invoke another paid API, change models/accounts, or provision billed infrastructure.

## Completion

A packet is complete only when its acceptance evidence exists for the actual candidate. A failed or unavailable mandatory gate remains visible. The final coding-agent response must summarize what changed at a high level, how it was verified, what was archived and what remains limited. A file link, checklist or “all done” alone is not the final deliverable.
