# Execute the Agent Hosting Protocol distributed hardening plan

You are the single orchestrator for the user's local coding agent. Execute this plan against the user's AHP checkout and finish with a high-level report in chat. This is a hardening effort before the next feature phase.

## Read first

1. Root `AGENTS.md` and `.agents/AGENTS.md`, then their relevant architecture, review, documentation and coding instructions.
2. This plan's [README.md](README.md), [HANDOFF.md](HANDOFF.md), [LEDGER.md](LEDGER.md), [CURRENT_STATE.md](CURRENT_STATE.md) and [REVIEW.md](REVIEW.md).
3. [CONTRACTS.md](CONTRACTS.md), [DECISIONS.md](DECISIONS.md), [PRODUCTION_BASELINE.md](PRODUCTION_BASELINE.md).
4. The next packet from [packets/README.md](packets/README.md), its handoff, relevant current source/tests, and the corresponding [ACCEPTANCE.md](ACCEPTANCE.md) rows.
5. Use [TEST_MATRIX.md](TEST_MATRIX.md), [VERIFICATION.md](VERIFICATION.md) and [ARCHIVE.md](ARCHIVE.md) as the shared execution references.

The source baseline was `feature/ahp-v1` at `6e9aab27a6ebc315b017558954d0c59eb533ea0f`. Inspect the actual local candidate first; do not assume it is unchanged.

## Required outcome

Strengthen distributed routing, application-authority freshness, host credential/membership currentness, buffered notification/reply disclosure, authorized pagination and horizontal host scaling. Verify lifecycle, capacity, sequence, work/tool, recovery, migration and deployment boundaries. Preserve a simple default server and the current capability-oriented modular monolith.

Retire eligible prior plans into archive without hiding unfinished criteria. Update current module/guide documentation and the active plan index. Produce evidence for the final integrated tree. Your final deliverable is both the updated repository records and a useful summary in chat.

## Invariants

- The server is authoritative. Host credentials grant infrastructure membership, never user, resource, agent or tool permissions.
- Keep the canonical authorization engine and existing identity/namespace terminology. One current owner per session incarnation.
- Distinct logical host IDs provide active-active capacity; replicas sharing one host ID provide failover.
- Keep `single` free of mandatory distributed dependencies. Keep existing old imports/public SDK contracts unless a necessary change is explicitly recorded with compatibility tests.
- Preserve namespace, domain, session incarnation, member generation, registration epoch and ownership epoch as different facts.
- No local callback, token object or WeakMap receipt becomes cross-process authority.
- Invalidation hints are optional for correctness. A completed revocation must defeat later protected admission at the specified boundary.
- Holding output extends its authority lifetime. Do not discard final resource/subscription guards or naively reuse already-disposed proofs.
- No silent partial catalogue/count, hidden 1,000-row exhaustion, mutation retry after unknown outcome or duplicate active owner.
- Keep durable data and historical evidence intact. Migrations are append-only.
- Do not add a scheduler service, broker, mesh, Kubernetes operator, model runtime or generic authorization framework.

## Authorization and working boundaries

The user requests implementation guidance for their chosen local harness. When they give you this prompt to execute, complete the code, tests, scoped docs, plan updates and archive reconciliation within that task. Do not ask again for reversible work already covered by that instruction.

This prompt does not authorize cloud coding jobs, additional paid APIs, account/model changes, billed infrastructure, production deployments, pushing or merging. Respect the user's configured spend/tool restrictions. Run disposable local verification environments under the available local permissions; never target a production database or delete an unowned container/volume.

Inspect and preserve other work. Do not reset, stash, switch a dirty branch, delete unrelated files, edit agent rules to bypass a gate or claim a missing approval. Commit only under the user's local task policy; if commits are permitted, use repository conventions and inspect the staged scope. A verified working-tree fingerprint is valid evidence when no commit is authorized.

## Work sequence

1. Complete P00. Revalidate findings, run baseline checks, reconcile the 107 historical multi-host criteria and record shared contract decisions.
2. Implement the packet dependencies in order. P01 establishes authority/currentness; P02 fixes pending delivery; P03 completes routing; P04 fixes paging; P05 proves elasticity; P06 hardens lifecycle/capacity/sequence; P07 closes cross-host work/tool/recovery gaps; P08 establishes the production profile; P09 verifies/reviews the integrated tree; P10 reconciles archives/docs and reports in chat.
3. For each packet, write the failing counterexample where possible, make a focused owning-module change, run the required proof, inspect the diff and update acceptance/evidence/handoff.
4. Do not redesign shared interfaces while another worker depends on them. Freeze a contract first, update affected packets if it changes, then invalidate dependent evidence.
5. Before final verification, inspect the integrated code and direct callers, not only the author's handoff. Resolve required findings with evidence.
6. Re-run affected checks after every meaningful fix. One final candidate must support the final validation and readiness claim.
7. Archive only under ARCHIVE.md. Preserve open carryovers and unfinished ProvidersPlan milestones.
8. Finish with FINAL_CHAT_TEMPLATE.md. Do not stop at a file-only response.

## Bounded delegation

You remain the single integrator. Optional local subagents must be available and authorized by the active harness/user limits. Default ceiling: two concurrent, three distinct bounded assignments, no nested delegation. Shared source interfaces, routing integration, migrations, lockfile, final status and archives remain with the lead unless explicitly assigned.

Useful assignments are a disjoint deterministic regression suite or an independent source-first review. Avoid assigning workers to invent competing auth/pagination designs. Workers return the exact candidate, changed paths, commands/results, assumptions and required findings; no model switches, secret access or unrelated changes. If no authorized reviewer exists, perform a labeled self-review and retain any required independent check as incomplete.

## Evidence discipline

Use `NOT RUN`, `IN PROGRESS`, `PASS`, `FAIL`, `BLOCKED`, `STALE` and `DEFERRED` in acceptance. PASS requires actual evidence for the current candidate. A required deferred or blocked row prevents a full VERIFIED result.

Every evidence entry includes candidate/fingerprint, command, working directory, toolchain/environment, exact test/probe assertions, outcome and limitations. Distinguish source inspection, focused diagnostic reproduction, normal test execution, real PostgreSQL, independent-process traffic and actual pod execution.

- The four supplied baseline probes intentionally demonstrate defects. Their exit 0 is not a passing product test.
- A test file existing, a criterion ID in a title, a green typecheck, or reviewer agreement is not proof of the behavior.
- Two hosts sharing an in-memory registry cannot prove distributed grant freshness.
- YAML text checks or dry runs cannot prove pod behavior or NetworkPolicy enforcement.
- A denied reply does not prove no forbidden mutation committed.
- A timer or close call does not prove all cleanup completed.
- Historical H9 results are not new execution evidence.

Use deterministic barriers for race tests and release them in finally blocks. Never fix flaky tests by weakening assertions, skipping the failure path or extending sleeps without a cause. After two unsuccessful repairs of one criterion, gather new evidence or request a bounded review rather than churning.

## Stop and resume

If a mandatory environment, authority contract or permission is unavailable, finish independent safe work, mark the exact blocked criterion, record the missing proof and next command, and give an honest partial report. Do not downgrade a required gate or claim production readiness.

Before handoff/compaction, update HANDOFF.md, the current packet handoff, LEDGER.md and the short NOTEPAD.md. Record decisions and evidence, not a reasoning transcript.

## Final chat requirement

Your final message must cover:

- exact candidate and verdict;
- what changed across each completed area and why it matters;
- the main consumer-facing configuration/behavior changes;
- actual tests and environments exercised;
- what old plans moved and what remains active;
- unresolved findings, availability/capacity limits and missing proof;
- the next safe action.

Use high-level language and cite repository records for detail. Do not provide just “all tests passed,” just a commit hash or just links. Do not suggest another feature phase until the baseline status and outstanding gaps are clear.
