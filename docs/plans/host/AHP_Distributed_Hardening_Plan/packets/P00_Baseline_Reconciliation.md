# P00 — Baseline and prior-plan reconciliation

**Status:** BASELINE RECORDED; DH00-03 BLOCKED. **Depends on:** none.  
**Primary owner:** Orchestrator; no feature implementation.  
**Handoff:** [P00.md](../handoffs/P00.md). **Acceptance:** [DH00](../ACCEPTANCE.md#dh00).

## Outcome

Establish a truthful, reproducible candidate and turn the previous completion narrative into a checked baseline. Install this package as the active hardening plan without marking its implementation complete.

## Read set

- `AGENTS.md`
- `.agents/AGENTS.md`
- `docs/CodingRules.md`
- `docs/plans/README.md`
- `docs/plans/host/AHP_Multi_Host_Plan/ACCEPTANCE.md`
- `docs/plans/host/AHP_Multi_Host_Plan/DECISIONS.md`
- `docs/plans/host/AHP_Multi_Host_Plan/handoffs/H9.md`
- `docs/plans/ProvidersPlan.md`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `New hardening plan directory`
- `docs/plans/README.md`
- `Scoped documentation corrections identified in REVIEW.md`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Inspect branch, HEAD, staged/unstaged diff and relevant untracked files. Do not reset, stash, overwrite another change or assume that the remote SHA describes a dirty local checkout.
2. Read the repository skills required by AGENTS. Apply the existing documentation-drift procedure once within this task's scope. The user has requested scoped documentation/plan updates; do not repeatedly request approval for them.
3. Check pinned Node/pnpm/dependencies. Run the existing repository validation once as a baseline; record baseline failures separately. Do not repair unrelated failures by disabling tests or weakening acceptance.
4. Reproduce F01–F04 using the supplied diagnostic only when source hashes match. Port the relevant counterexamples into normal repository tests in their owning packets. Check the real protected 128-row path separately; the diagnostic's fake owner does not exercise it.
5. Revalidate F05–F13 from current source. A newer fix can close a finding only with exact counter-evidence and the regression that would catch its return.
6. Inventory all 107 old multi-host acceptance rows and their evidence. Map affected or unresolved claims to new criteria. Read the old archived P0–P5 ledger only along affected invariants; preserve unrelated historical work.
7. Freeze the cross-module decisions in DECISIONS.md: durable application authority, deferred delivery lifetime, cursor basis, private protocol compatibility and scaling envelope. Independent review should challenge those contracts before shared implementation begins.
8. Register the new plan in the plans index. Prepare the archive mapping; move the old plan only under ARCHIVE.md's conditions. Leave the proposed provider milestones active.
9. Create the evidence index and current handoff. Record exact next packet, known baseline failures and the user's local harness restrictions.

## Tests and proof

Run `git status --short`, `git rev-parse HEAD`, `git diff --stat`, `git diff --cached --stat`, `node --version` and `pnpm --version`. Read the lockfile and scripts before running `pnpm validate`. Use [VERIFICATION.md](../VERIFICATION.md) for database fallback and evidence classification. A baseline test failure is evidence, not a reason to relabel it PASS.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH00-01 | Pin the actual candidate including staged, unstaged and relevant untracked changes. | Candidate record with commit, diff/snapshot hashes and toolchain; no destructive workspace cleanup. | T01 |
| DH00-02 | Record the baseline repository gate exactly as executed. | Command, exit, sanitized output and candidate; pre-existing failures are identified. | T01 |
| DH00-03 | Revalidate the four router counterexamples and their real-public-path limitations. | Diagnostic output/source hashes, plus reproduction tasks tied to F01–F04; no claim of full integration. | T01 |
| DH00-04 | Map every old multi-host acceptance row to retained evidence, reopened work or a justified supersession. | A complete 107-row reconciliation; no unresolved row disappears into archive. | T53 |
| DH00-05 | Resolve the security/delivery/paging/scale contract decisions before dependent edits. | Concrete flows and API owners, plan review with counterexamples and disposition. | T53 |
| DH00-06 | Establish runnable validation on a fresh checkout. | Tracked manual/automated PostgreSQL path; ignored local runner is not the only proof route. | T50 |
| DH00-07 | Install the active plan and preserve unfinished future milestones. | Plans index diff; ProvidersPlan remains active; archive inventory identifies only eligible plans. | T54 |
| DH00-08 | Initialize truthful execution status and bounded orchestration. | Implementation rows NOT RUN, owned paths and budgets documented, no invented subagents/test passes. | T53 |

## Completion and handoff

P00 is complete when the candidate, decisions and baseline evidence are usable. Any unresolved authority linearization/API ownership question blocks the dependent packet, not unrelated baseline documentation. Do not call the product production-ready at this stage.

Update the acceptance rows, [packet handoff](../handoffs/P00.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
