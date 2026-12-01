# Prior-plan reconciliation and retirement

## Intent

Leave one active distributed-hardening plan and preserve the earlier plans as evidence. Archiving is a documentation lifecycle action, not proof that every historical claim was correct.

## Scope

| Current location | Disposition |
| --- | --- |
| `docs/plans/host/AHP_Multi_Host_Plan/` | Reconcile; retire to `docs/archive/plans/host/AHP_Multi_Host_Plan/` when the conditions below are met |
| `docs/archive/plans/ahp-v1/` | Already archived P0–P5; preserve history and update only necessary references/carryover links |
| `docs/plans/ProvidersPlan.md` | Keep active; Milestone 1 implementation does not complete the later proposed milestones |
| Other existing archives | Leave unchanged unless an incoming scoped link must be repaired |
| New hardening plan | Active execution/status source for this effort; retain final verified baseline/evidence when completed |

## P00: inspect and map before moving

Create a reconciliation table for every historical multi-host acceptance row:

| Old ID | Old claim/status | Original candidate/evidence | Current evidence level | Current disposition | New criterion / active owner |
| --- | --- | --- | --- | --- | --- |
| H6-09 | Historical PASS for output authority | Preserve original link/date | Reopened by F01 and its focused diagnostic; full fix pending | Carry forward | DH02 criteria / P02 |
| H2-04 | Historical PASS for dropped-hint revocation | Preserve original link/date | Prior mechanism proves fencing/invalidation; real durable-grant proof needed | Carry forward | DH01 criteria / P01 |
| Remaining rows | Read each original row | Preserve original record | Record actual checks | Verified / carry forward / superseded with reason | Explicit mapping |

The two rows above are examples, not a substitute for the full 107-row sweep. Use exact new IDs after reading the acceptance ledger. Do not automatically label every old test invalid because one boundary failed.

## Retirement conditions

An old packet/plan may be retired when:

1. Its implementation and tests have been inspected against the actual candidate.
2. Completed requirements retain their original evidence, plus any newly required recheck.
3. Every unresolved/reopened requirement has an explicit active destination, owner and status. No carryover vanishes because a folder moved.
4. The archive banner states the correct status:
   - **Completed and verified for its recorded scope**, only when current required evidence supports it; or
   - **Superseded by the distributed hardening plan; listed gaps carried forward**, when that is the truthful state.
5. The new active plan and indexes are in place, and all affected links can be repaired in the same coherent change.

The user's requested retirement permits a superseded archive with explicit active carryovers. It does not permit changing unfinished criteria to PASS. If mapping/evidence is incomplete, retain the old plan as pending reconciliation until it is safe to retire.

## Move and preserve

Use a history-preserving move in the working tree under the user's execution authorization. Do not delete the old records and write a fabricated clean summary.

Suggested final archive README banner:

```md
> Archived: superseded by the distributed hardening effort.
> Original candidate and validation claims are preserved below.
> Later findings and their disposition are recorded in the new plan's
> REVIEW.md, ACCEPTANCE.md and archive reconciliation evidence.
> This archive is historical context, not the current execution prompt.
```

Use actual relative links from the archive's final location. Keep original test counts/dates labeled historical; append corrective context rather than silently rewriting what was reported.

## Repair links and active navigation

- Update `docs/plans/README.md` to link the hardening plan and retain ProvidersPlan.
- Update `docs/archive/README.md` with the retired multi-host plan and original scope/status.
- Repair outgoing relative links inside moved files; their directory depth changes.
- Find incoming links from scoped module READMEs, guides and indexes and update them.
- Keep one canonical execution `PROMPT.md` for the new plan. An optional old-path redirect must say “archived/superseded,” never look like an active implementation prompt.
- Validate links from the archive, not only from the original paths.

## P10: final reconciliation

Compare historical carryovers with completed hardening criteria. Link the exact new regression/evidence. If any required carryover remains unresolved, the active handoff must show it and the final chat verdict must be incomplete.

Do not archive unfinished provider milestones to make the plan directory look clean. Do not mark old reports “newly verified” just because the final repository tests pass; map the behavior actually covered.
