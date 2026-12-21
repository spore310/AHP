# Overall handoff

## Current state

- Branch `feature/ahp-v1`; paused at `2fabffa` (test: read routed work across processes and keep a refused renewal inert).
- P01 VERIFIED; P02–P06 PARTIAL by user decisions, with open rows carried forward. See [ACCEPTANCE](ACCEPTANCE.md) and [P09](handoffs/P09.md), [P07](handoffs/P07.md), and [P08](handoffs/P08.md) handoffs.
- P07 IN PROGRESS (paused); P08–P10 NOT STARTED. P00's DH00-03 remains open by user decision. [Acceptance](ACCEPTANCE.md) owns individual outcomes; [ledger](LEDGER.md) and older handoffs retain historical evidence and may not yet reflect this pause.

## P07 progress

- `01b953b` + `163c6fb`: DH07-01 socket matrix through a non-owner covers session/scope/workId/child/announceTo locators, forged/retired/foreign-namespace refusals, permission filtering (a caller without permission gets a filtered empty list, not a leak), and mixed-owner rejection. DH02-06 cross-host tool runs once and returns one result after a quiet period. The header documents router-only `route.origin` and nested `work.workId`, which no public request can route; an unrouted field returns `-32602` 'Invalid params'.
- `2fabffa` (HEAD): DH07-01 multi-process routed read and T43 lock-wait refused renewal leaving the whole work row unchanged. PostgreSQL runs `e666b9f2…`, `929c6af6…`, `388bc824…` passed. All these tests passed on unchanged product code.

## Next action — P07 unit 2 (unfinished)

Write `src/tests/persistence/adapters/postgres/workClaims.ts` with `assertWorkClaims(connectionString, schema, namespaceId)`, wired from `hostCoordination.ts` with a fresh schema; use process helpers from `rotation.ts`/`takeover.ts` and test-only controls in `support/rotationHost.ts`.

- **T42:** One registration R (cap 3) claims six items concurrently through two host processes. Sample SQL about every 25 ms and assert no more than three active unexpired claims for R; excess receives the API's capacity outcome. An unexpired claim under an old ownership epoch, after its session moves, still counts until expiry or release.
- **T43:** Expired, stale-generation, foreign (other agent, other namespace), and copied-token settle/renew attempts produce the exact API error and leave whole SQL rows unchanged. The lock-wait refused-renewal case is already covered at HEAD.

The settled contract: capacity is per registered identity across all sessions, kinds and binding epochs in a namespace, default 3; old-epoch unexpired leases count. See `src/work/README.md`, `src/agents/README.md`, `docs/architecture/agent-task-lifecycle.md`, and the [P07 packet](packets/P07_Work_Tools_Recovery.md). Three successive writer attempts stopped without writing these tests; no technical blocker was found. Keep the next attempt narrow: T42 alone first.

## Remaining P07 units

3. Caller vs executor identity, copied authority and foreign namespace (T44, S+DB+MP).
4. Output withheld after withdrawal, unresolved remote execution counted, and external effects exactly once with lost acknowledgement (T15/T46; carried DH02-05/06/08 and P06 T46). Product changes are most likely in `toolInvocation.ts`, work senders and router admission.
5. Incompatible/failed restoration at DB+MP (T45, carried from P06).
6. Regression and T53 import/ownership review; then P07 records and audit.

## Later packet decisions

P08: opt-in mutual TLS for routing links, with client certificate bound to membership host ID and a rotation test. Revision-overlap design: a new-version host writes an approved-members list and fixed deadline; revocation is immediate; a grace period has a default fallback, explicit values override it, and 0 disables it. Prototype cross-version routing proofs and obtain independent security review.
