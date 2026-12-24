# Review feeding the hardening plan

**Verdict:** targeted changes and new verification are required before claiming the distributed production baseline. The architecture is worth preserving.

## What the implementation handled well

The implementation placed composition in `@host` while retaining capability ownership. It separated logical identity, runtime instance, namespace and epochs; used host-specific cryptographic credentials; kept application authorization at the owner; fenced durable ownership; treated the outbox as durable state and notifications as hints; and preserved a dependency-light single host. Session recovery, transfer and adoption include substantial failure-path work. These are the foundations this plan extends.

The review is scoped to the distributed baseline and its directly coupled authorization, views, persistence, work/tools, lifecycle and deployment paths. It is not a claim that every repository feature has been audited.

## Findings and evidence

| ID | Priority | Evidence | Finding | Packet |
| --- | --- | --- | --- | --- |
| F01 | P1 | Focused router reproduction plus source trace | Held output can be sent after the supplied producer guard becomes false; connection security alone omits resource/subscription authority | P01–P02 |
| F02 | P2 | Focused router reproduction | Root unsubscribe invokes the local handler but sends no unsubscribe to remote owners; remote subscriptions remain active | P03 |
| F03 | P1 contract | Focused router reproduction; lower-layer source inspection | Router returns only 1,000 of 1,001 owner rows with no next cursor; protected catalogues separately have a 128-row basis ceiling | P04 |
| F04 | P1 contract | Focused router reproduction | A remote owner listing error becomes a successful empty contribution, so incomplete results can be represented as complete | P03–P04 |
| F05 | P1 proof gap | Source-confirmed mechanism, application-dependent effect | Closing sockets and acknowledging `authority_revision` does not prove a revoked application grant stays revoked across reconnect, recovery or transfer | P01 |
| F06 | P1 authority boundary | Source-confirmed checks; integration regression required | Host credentials/membership are not bound through asynchronous relay setup and the entire established connection lifetime | P01 |
| F07 | P2 feature | Source-confirmed routing flow | Invalidating member caches does not add newly joined owners to existing root subscriptions | P03, P05 |
| F08 | P2 feature | Documented current limitation | Child-resource-only work/operations and multi-scope routing need complete owner resolution without weakening owner authorization | P03, P07 |
| F09 | P2 lifecycle | Source-inferred resource leak; reproduce first | Repeated start can reinstall coordination listeners/timers whose handles are overwritten | P06 |
| F10 | P2 configuration | Source-confirmed bypass path | Custom local sequence injection is accepted in distributed mode despite its namespace-wide allocator requirement | P06 |
| F11 | P2 capacity | Source-observed gap; pressure proof required | Item-count limits alone do not establish aggregate bytes, sockets, pending work and cleanup bounds across distributed queues | P06, P08 |
| F12 | P2 readiness | Historical evidence limitation | Fixed-size, plaintext live examples do not prove encrypted elastic operation, scale-down or production resource limits | P05, P08–P09 |
| F13 | P2 documentation | Confirmed factual drift | The PostgreSQL setup guide omits migration 0005 and describes four migrations | P00, P08, P10 |

P1 denotes an authority/public-contract blocker for the declared profile. It does not mean an exploit was demonstrated against a deployed server. F05/F06 have distinct evidence limits and must not be added to the reproduced-failure count.

### F01: the exact lifetime problem

`src/host/helpers/routing/router.ts`, `emit`, checks `admission()` before queueing, then releases with connection checks and no producer guard. In `src/websocket/helpers/ahp/helpers/views/helpers.ts`, the producer's guard includes `views.current`, resource proofs and subscription generation. The producer advances `fromSeq` after a successful send return. Work views may also release proofs after an immediate send.

Consequently, “call the old closure again” is not the complete fix: it can incorrectly reject every legitimately queued event once its own producer advances state. P02 introduces a coherent pending-delivery lifetime using the existing owning modules.

### F03/F04: what the focused test does and does not prove

The diagnostic supplies 1,001 authorized rows through a fake owner boundary to the actual router. Ten pages return 1,000 rows and terminate. A separate case makes that owner fail and receives `{ items: [] }`. In the complete protected host, the 128-row catalogue limit can fail earlier. P04 therefore requires real public-path tests at 129 rows and more than 1,000 rows, with permission filtering and the original limits unmodified in the baseline control.

### F05: invalidation is not a durable grant source

The PostgreSQL namespace revision orders fenced transactions correctly. However, host composition acknowledges after closing connections. Existing tests demonstrate invalidation and reconnection of a still-authorized caller; they do not demonstrate removal of an actual grant from an application-owned durable authority source. P01 must define and test that source through the existing security interfaces. This does not authorize a second policy engine or require an SDK-owned SQL grant system.

### F06: host and caller authority are both required

A sender proof and membership are checked before awaiting the destination's caller authentication. The returned setup contains caller currentness without a final sender-generation check. The receiving host's own credential expiry mainly affects readiness. Test stale setup and established sockets independently, with durable-state assertions and invalidation hints suppressed.

## Documentation Drift

1. **`docs/guides/postgresql.md`.** Documented: apply/check four migrations. Implementation: migration 0005 and `testHostCoordination` are present. Impact: a fresh clone can follow an incomplete database setup. Update the executable setup and guide together.
2. **`src/host/README.md`, ordering.** Documented: shared storage allocates every native sequence. Implementation: a custom `sessions.sequence` takes precedence. Resolve the configuration contract and update examples/tests before describing it as universally enforced.
3. **`src/host/README.md`, routing.** Documented: merged listing/root views across owners. Implementation: owner errors are swallowed and collection is capped; no partial-result indicator exists. P03/P04 must establish the complete-or-explicit-failure contract, then document actual limits.

The README accurately describes the current weakened queued-notification guard. That statement is an intentional current design description, not factual drift; this plan changes the target security contract. Keep that distinction when superseding old D04.

The user requested scoped plan/documentation updates for the local agent. No additional approval question is needed for those updates. Unrelated provider plans and archived history stay outside the change.
