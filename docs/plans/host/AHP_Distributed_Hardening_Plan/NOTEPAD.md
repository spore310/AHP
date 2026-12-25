# Orchestrator notepad

- P00 baseline and 107-row reconciliation are recorded. The user allowed P01 with DH00-03 open.
- Use the [candidate evidence](evidence/P01_VERIFICATION.md) for command outcomes and run identifiers. The evidence includes independent PostgreSQL hosts and a separate supervised sender.
- The user chose persisted pending sends. Revocation can wait indefinitely for settlement or positive proof of sender exit.
- T08 passed with two-process PostgreSQL evidence and a sabotage control; P01 verified.
- P02 partial at 36a10c6d1ad2: DH02-01, 02, 03, 04, 09, 10 pass; open parts of 05, 06, 07, 08 map to P04, P06, P07. D05/D05a hold the delivery contract and its costs. The user allowed P03 to start with those rows open.
- P03 is PARTIAL: DH03-01, 02, 04, 08, 10 pass; 03, 05, 06, 07, 09 retain proof gaps despite five independent-process PostgreSQL passes on candidate 07407249328e plus 982adb7 (see [handoff](handoffs/P03.md)). P04 is PARTIAL: DH04-01, 03, 04 and 07 pass; DH04-02, 05, 06, 08, 09 and 10 retain proof gaps despite process and router-level evidence. DH02-07 root-catalogue cursors are covered, while remote count and process root-row proof remain open. The user decided to carry the open P03 and P04 proof gaps to P09 and start P05 next.
- A producer guard that its own send invalidates loses any notification that waited (work reset, tool cancellation were fixed); check this for every new guarded send.
- One PostgreSQL pass is not evidence: run the suite several times and use the debug entry via the runner's -Operation to see a failure. Preserve the P00 baseline and the archive inventory.
- OneDrive breaks pnpm junctions here; install with `--config.node-linker=hoisted` (not committed).

- P05 is PARTIAL on 291313e because DH05-07 remains open; DH05-01 through 06, 08 and 09 pass. P06 addressed stale-writer refusal and the scan/list race and count-refresh cost; see [P06 handoff](handoffs/P06.md) for limits. P08 carries opt-in mutual TLS and revision-overlap design. See [P05 handoff](handoffs/P05.md).
- P06 is done-partial; its follow-up closed specified single-case gaps, and remaining elements were carried to P07/P08/P09. See [P06 handoff](handoffs/P06.md).

- P07 is done-partial; MP items carried to P09 by user decision. P08 is next. See [P07 handoff](handoffs/P07.md); pending (a) PostgreSQL runs must be recorded in its commit.
- Start Docker Desktop before the PostgreSQL runner. After a CRLF incident, local `core.autocrlf=false`; never switch branches with `autocrlf=true`.

## Session pause — 2026-12-20 (historical)

- Full delegation: parent never edits files; workers write; parent commits and runs PostgreSQL and Kubernetes.
- PostgreSQL runner: `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -Command "& ./scripts/Invoke-LocalPostgres.ps1 -Operation { pnpm exec vite-node .temp/pg-debug.ts }"`. The runner and `scripts/local-postgres-ready.mjs` are Git-ignored. The runner selects TRACKED migrations via `git ls-files`; a new migration needs `git add -N` before running.
- Run three passing PostgreSQL runs per candidate before commit. Never run two vitest processes at once. Workers cannot run the PostgreSQL runner or Kubernetes driver (the driver deletes pods/namespace).
- The OneDrive checkout needs `pnpm install --frozen-lockfile --config.node-linker=hoisted`.
- Kubernetes: local minikube profile `ahp-p05` (Kubernetes 1.32, Calico, 6 CPU/8 GiB). Build `docker compose -f examples/host/docker-compose.yaml build tools-a`, load `minikube -p ahp-p05 image load ahp-multi-host-example:local`, then run `AHP_KUBE_CONTEXT=ahp-p05 pnpm exec vite-node examples/host/kubernetes/acceptance.ts --json <file>`. Between runs wait with `kubectl --context ahp-p05 wait --for=delete namespace/ahp-example`. `busybox:1.36.1` is loaded for K12. The user's old `minikube` profile has expired certificates and was stopped, not deleted. K1–K16 last passed 3/3 on the final P06 candidate.
- Keep reply and handoff wording neutral; some investigation phrasings trip a content filter.
