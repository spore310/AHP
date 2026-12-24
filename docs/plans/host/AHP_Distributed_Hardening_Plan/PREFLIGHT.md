# Preflight

P00 is the executable packet; this is its quick checklist, not a second ledger.

## Before any feature edit

- Read the repository instructions and current source. Confirm user-authorized mode and available local tools.
- Record actual branch, HEAD and working-tree changes. Preserve unrelated work.
- Confirm the pinned toolchain and dependencies. Avoid upgrades while establishing baseline.
- Install this plan at `docs/plans/host/AHP_Distributed_Hardening_Plan/` and register it in `docs/plans/README.md`.
- Run/record the baseline repository gate. Known failures remain visible.
- Run the four source-hash-checked diagnostic cases if the candidate matches; otherwise inspect the delta and reproduce against current code.
- Inspect the protected 128-row catalogue, host-currentness, authority acknowledgement, membership reconciliation and lifecycle paths.
- Reconcile every old multi-host criterion. Record old claim, evidence level, current verdict and new criterion/owner for carryover.
- Make D04/D05/D07 concrete: authoritative revision, final delivery/settlement lifetime and cursor basis.
- Review those contracts before allowing dependent implementation.

## Baseline diagnostic

From repository root after installing this package:

```sh
node --disable-warning=ExperimentalWarning docs/plans/host/AHP_Distributed_Hardening_Plan/evidence/router-review-probes.mjs .
```

This executes selected production functions with fake external boundaries and asserts the known defective outcomes. It refuses changed source hashes. It is a historical diagnostic, not the final regression suite; implement normal positive/negative tests in `src/tests/`.

If the source changed, do not update hashes just to make the diagnostic pass. Record the new candidate, inspect the affected logic and write a suitable current regression.

## First handoff

Record candidate, baseline gate outcome, confirmed/open findings, agreed contracts, archive inventory and next packet in [HANDOFF.md](HANDOFF.md). Leave implementation criteria NOT RUN until exercised.
