# P00 source and operational checks

Product source at inspection was the Git tree in [LOCAL_BASELINE.md](LOCAL_BASELINE.md). The active records below distinguish source observations from runtime results.

| Finding | Owning source and observation | Destination |
| --- | --- | --- |
| F01 | `createHostRouter.emit` prepares a guard before queuing. The order gate release callback checks the connection. View producers advance cursors and release proofs on the immediate send result. | P02, both local and remote delivery settlement |
| F02 | `wrapHandlers` has root subscribe fanout. Root unsubscribe falls through the ordinary routing path. | P03, subscription teardown |
| F03 | Both protected catalogue source/projection and the distributed collector have ceilings. The collector rebuilds results before applying an offset. | P04, public continuation and both catalogue layers |
| F04 | `list` handles a failed remote contribution with an empty array. | P03/P04, complete-or-explicit-failure |
| F05 | The host queues acknowledgement after closing connections. PostgreSQL initializes its acknowledgement on join/promotion. The example restoration reinstalls grants from configured roles. | P01, authoritative application basis |
| F06 | At baseline relay setup checks generation before caller preparation. Host readiness alone covers credential expiry on upgrades. | P01, sender and receiver lifetimes |
| F07 | Router invalidation clears member/location caches. Existing root subscriptions keep their prior routes. | P03/P05 |
| F08 | `keyOf` considers a session locator and first scope item, plus work and sticky identifiers. | P03/P07 |
| F09 | `start` can enter activation again. Coordination subscription and interval handles are assigned by `watchCoordination`. Duplicate live resources require a lifecycle test. | P06 |
| F10 | An explicit session sequence takes precedence over the shared allocator in host composition. | P06 |
| F11 | Router stats count held items, links and requests. The order gate and transport have their own bounds. Aggregate host memory under load still needs measurement. | P06/P08 |
| F12 | The Compose fixture uses three static distributed IDs and internal ws endpoints. | P05/P08/P09 |
| F13 | The PostgreSQL guide listed four migrations. Conformance requires five. The guide now includes 0005 and the current success message. | P00 guide corrected |

## Fresh executions on the P00 product source

- **CAT-129** — From the repository root, `pnpm exec vite-node docs/plans/host/AHP_Distributed_Hardening_Plan/evidence/catalogue-baseline.ts` exercised one real loopback host with the pinned SDK, protected creator, public session creation and an explicit one-row page. The independent factory count was 128 when the public list returned one row plus a continuation. At 129 the factory still contained all sessions and the public endpoint returned “Protected view unavailable”. Single host and memory storage. This is a baseline measurement for F03.
- **PG-RUNNER** — `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File scripts/Invoke-LocalPostgres.ps1` passed on the local Linux Docker engine, PostgreSQL 17.12, run `aab62fbb44b04c3a86c7b19580ebd165`. The original sandboxed invocation lacked engine access. The approved run exited 0.
- **PG-MANUAL** — Executed the PowerShell example in [the tracked guide](../../../../guides/postgresql.md#fresh-checkout-with-docker-and-powershell) from the repository root on the same local engine. Container `ahp-docs-4e9ab26ff9cd474aa95dca4be022b10a` started with an empty tmpfs, applied 0001–0005 using the container's psql, and passed `pnpm exec vite-node examples/postgresql-conformance.ts`. The final container removal returned its ID and the command exited 0. The test used the current checkout and installed pinned dependencies without using the ignored runner.
- **MAP-107** — The original indices comprise 12 PF and 95 H rows. Checked the original row order, all 95 H requirement/status pairs, current DH references and inline file targets against [the reconciliation](RECONCILIATION.md). Historical verdicts remain dated.
- **REVIEW-00** — An independent, read-only contract reviewer identified the availability issue when an application database releases a lock before the sending process observes disconnect. See [the review dispositions](../DECISIONS.md#p00-implementation-decisions-for-this-checkout). No product readiness verdict follows from this review.

The user explicitly authorized P01 to start while DH00-03 remains open. The exception applies to that dependency only.
