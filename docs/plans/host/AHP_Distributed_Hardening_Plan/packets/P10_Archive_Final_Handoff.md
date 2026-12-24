# P10 — Archive reconciliation and final chat handoff

**Status:** NOT STARTED. **Depends on:** P09.  
**Primary owner:** Orchestrator owns status, scoped documentation and archives.  
**Handoff:** [P10.md](../handoffs/P10.md). **Acceptance:** [DH10](../ACCEPTANCE.md#dh10).

## Outcome

Retire superseded planning material truthfully and leave one clear, tested baseline for the next effort. Finish with the requested high-level report in chat.

## Read set

- `docs/plans/README.md`
- `docs/archive/README.md`
- `docs/plans/host/AHP_Multi_Host_Plan/`
- `docs/plans/ProvidersPlan.md`
- `Changed module README files`
- `This plan's ARCHIVE.md, ACCEPTANCE.md, LEDGER.md, HANDOFF.md and FINAL_CHAT_TEMPLATE.md`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Scoped module/guide documentation`
- `Plan and archive indexes`
- `Eligible old plan location and archive banner`
- `This plan's final handoffs/evidence/status`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Reconcile every new criterion against the final candidate and every old multi-host carryover against its new proof. Reopen anything unsupported by the actual tests.
2. Update module READMEs and guides to describe implemented contracts, defaults, errors, limits, migration/rotation steps and operating profile. Preserve source/target/history distinctions.
3. Follow ARCHIVE.md exactly. Move the prior multi-host package only when its work is either verified or explicitly preserved in a still-active carryover record. Use a superseded banner if that is the honest status; do not manufacture “fully verified.”
4. Keep historical result tables intact apart from necessary link repairs and an explicit new status/banner. Preserve the old candidate/date and link to this effort's corrective evidence.
5. Repair relative links and incoming references in the active/archive indexes and scoped docs. Preserve the existing archived P0–P5 plan and unfinished ProvidersPlan milestones.
6. Complete each packet handoff, overall handoff, ledger and notepad. Remove stale “next action” guidance and leave a concise actual next-safe-action entry.
7. Validate documentation and the final diff after archive moves. If source/config changes during closeout, return to the affected P09 gates; do not reuse stale final evidence.
8. Send the final response in chat using FINAL_CHAT_TEMPLATE.md. Explain all major changes at a high level, their practical behavior, test evidence, archived paths and remaining limits. Include the production-profile verdict and exact candidate.

## Tests and proof

Run scoped relative-link/manifest checks, pnpm docs:check and the required final gate on any changed candidate. Verify archive links from their new locations. Independently inspect that no acceptance row says PASS with an empty evidence reference and no required unresolved row is hidden by the archive.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH10-01 | New acceptance status matches actual final evidence. | No unexplained PASS, stale candidate, missing assertion or hidden mandatory failure. | T53 |
| DH10-02 | Every old carryover is resolved or preserved in an active explicitly incomplete record. | Complete reconciliation table; no acceptance requirement lost during retirement. | T54 |
| DH10-03 | Eligible old plans are archived with honest scope and history. | Move/banner diff preserves original evidence and links to corrective work. | T54 |
| DH10-04 | Unfinished provider milestones and unrelated archives remain intact. | Plans/archive index review and narrow diff. | T54 |
| DH10-05 | Current docs match implemented behavior and supported limits. | Scoped drift check with contract/examples/errors/TLS/migration verification. | T53 |
| DH10-06 | All internal and incoming plan/archive links work after moves. | Link validation output; documentation source mapping gate passes. | T54 |
| DH10-07 | Handoffs and ledger let another agent resume without guessing. | Final candidate, results, blockers/limits and next safe action recorded once. | T54 |
| DH10-08 | The coding agent posts the complete high-level final report in chat. | All completed work areas, verification, archive changes, remaining limits and readiness verdict; not just file links. | T54 |

## Completion and handoff

Do not stop after updating Markdown. The last chat report is a required acceptance deliverable. If any mandatory criterion remains blocked, state it plainly and retain an active place for that work.

Update the acceptance rows, [packet handoff](../handoffs/P10.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
