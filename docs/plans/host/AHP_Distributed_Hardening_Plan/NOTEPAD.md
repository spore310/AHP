# Orchestrator notepad

- P00 baseline and 107-row reconciliation are recorded. The user allowed P01 with DH00-03 open.
- Use the [candidate evidence](evidence/P01_VERIFICATION.md) for command outcomes and run identifiers. The evidence includes independent PostgreSQL hosts and a separate supervised sender.
- The user chose persisted pending sends. Revocation can wait indefinitely for settlement or positive proof of sender exit.
- T08 passed with two-process PostgreSQL evidence and a sabotage control; P01 verified.
- P02 partial at 36a10c6d1ad2: DH02-01, 02, 03, 04, 09, 10 pass; open parts of 05, 06, 07, 08 map to P04, P06, P07. D05/D05a hold the delivery contract and its costs. Pending user decision: start P03 with those rows open.
- A producer guard that its own send invalidates loses any notification that waited (work reset, tool cancellation were fixed); check this for every new guarded send.
- One PostgreSQL pass is not evidence: run the suite several times and use the debug entry via the runner's -Operation to see a failure. Preserve the P00 baseline and the archive inventory.
- OneDrive breaks pnpm junctions here; install with `--config.node-linker=hoisted` (not committed).
