# P09 — Conformance, fault matrix and integrated code review

**Status:** NOT STARTED. **Depends on:** P01, P02, P03, P04, P05, P06, P07, P08.  
**Primary owner:** Orchestrator integrates; independent reviewer reads final source/tests.  
**Handoff:** [P09.md](../handoffs/P09.md). **Acceptance:** [DH09](../ACCEPTANCE.md#dh09).

## Outcome

Prove the integrated candidate's behavior with failure-oriented tests and a source-first final review, then freeze the tested production baseline.

## Read set

- `All changed owning modules and direct callers`
- `src/tests/host/`
- `src/tests/persistence/conformance/`
- `src/tests/persistence/adapters/postgres/`
- `examples/host/acceptance.ts`
- `examples/host/kubernetes/acceptance.ts`
- `This plan's TEST_MATRIX.md and VERIFICATION.md`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Focused tests/acceptance drivers`
- `Tracked CI or verification runner if missing`
- `Narrow fixes for verified in-scope findings`
- `Evidence and status records`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Run every TEST_MATRIX scenario at its required evidence level. Map actual test names/assertions and process probes to criteria; matching an ID in a title is not sufficient.
2. For each repaired bug, show that the regression fails against the defective baseline or with the minimal fix reverted. Use deterministic barriers and an authorized positive control. Never add a test that only restates helper implementation.
3. Run real PostgreSQL conformance, including lost notifications, database-clock expiry, late committing lower outbox events, retention reset, lock-order contention and uncertain commit.
4. Exercise A–D with independent processes and the encrypted production profile. Run 10-owner pressure, 1,001-row pagination, multi-namespace isolation, durable grant revocation, churn and scale-down.
5. Run the pod acceptance flow with the declared cluster/profile. Record actual Kubernetes/CNI versions, workload counts, TLS path and limitations.
6. Run a bounded mixed-load/soak exercise: default 10 minutes, at least 32 public connections and 16 concurrent operations across the declared owner set, including slow consumers and periodic owner churn. Resource refusal is allowed only under an explicit limit with no data/authority corruption; explain any workload revision before the run.
7. Run pnpm validate on the actual final tree. Ensure new tests are included in a tracked script/CI path, and document which live gates require explicit local resources. Do not make a mandatory live suite silently skip as PASS in CI.
8. Review the actual final source, interfaces, tests and diff before reading the author's completion narrative. Check clean module ownership, error taxonomy, cancellation, secret handling and documentation drift. Use bounded independent review where authorized.
9. Fix required findings, rerun affected tests and the final integrated gates. Store exact candidate/fingerprint and sanitized logs. A later source/config/test change invalidates its dependent evidence.

## Tests and proof

See VERIFICATION.md. Use one final candidate for repository validation, PostgreSQL, Compose, Kubernetes and review. A content fingerprint may account for uncommitted work; record all included paths. Do not treat a package install, typecheck, suite count or reviewer agreement as proof of a distributed invariant.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH09-01 | Every acceptance criterion maps to an executed, meaningful assertion/probe. | Evidence index includes exact test/probe, candidate, command, output and limitations. | T01–T55 |
| DH09-02 | Regression tests distinguish old defective behavior from the fix. | Red/green or minimal-revert controls for F01–F04 and confirmed later findings. | T01, T10–T18, T23–T29 |
| DH09-03 | Real PostgreSQL proves fencing, timing and durable-event failure cases. | Clock/lock/dropped-hint/late-commit/retention/unknown-commit outcomes inspected in state. | T02–T09, T40–T43, T50 |
| DH09-04 | A–D process scenarios pass under the final production configuration. | Independent processes and load balancer, not two wrappers sharing one registry. | T30, T32, T33, T40 |
| DH09-05 | Declared Kubernetes behavior is exercised on actual pods. | Scale/rollout/replacement, TLS and applicable policy enforcement evidence tied to manifests. | T31, T47–T49 |
| DH09-06 | Mixed-load/soak evidence establishes bounded resource behavior. | Recorded latency/reset/error counts, queue/pool/socket/cursor levels and recovery after pressure. | T52 |
| DH09-07 | The complete repository gate passes on the final candidate. | pnpm validate succeeds; skipped live suites remain separately visible; baseline exceptions are not counted as PASS. | T53 |
| DH09-08 | Independent final review has no unresolved required finding for the claimed profile. | Source-first report, scope, evidence, fixes and targeted rechecks; honest independence label. | T53 |
| DH09-09 | Final evidence identifies the exact tree and is reproducible from tracked instructions. | Candidate hashes, toolchain, commands, deterministic fixture seeds and clean/same-environment rerun results. | T53 |

## Completion and handoff

An unavailable mandatory live environment means IMPLEMENTED / VALIDATION INCOMPLETE, not VERIFIED. Stop optional testing after the concrete risks and required gates are resolved; do not create an endless reviewer loop.

Update the acceptance rows, [packet handoff](../handoffs/P09.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
