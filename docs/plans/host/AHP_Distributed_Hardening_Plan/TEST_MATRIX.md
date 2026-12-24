# Test and counterexample matrix

The acceptance ledger is authoritative for status. This matrix describes proof design. Test names below are target cases; they are not claims that those tests already exist or passed.

## Required evidence levels

| Code | Meaning |
| --- | --- |
| U | Deterministic unit test against the owning production implementation |
| S | Real socket/protocol integration, including the pinned SDK where applicable |
| DB | Real PostgreSQL, independent connections, actual transactions/clocks |
| MP | Separate host processes with separate registries/caches and a load balancer |
| K | Actual Kubernetes pods/Services/workloads, with the stated CNI/TLS setup |
| R | Source/diff/contract/documentation review; not runtime proof |

## Regression and feature cases

| Test ID | Packet | Scenario and controlled boundary | Required assertion | Evidence |
| --- | --- | --- | --- | --- |
| T01 | P00 | Baseline router diagnostic at pinned hashes | Four expected defects reproduced; explicitly not a full suite pass | U diagnostic |
| T02 | P01 | Revoke a real durable grant; suppress all hints | Post-revocation admission has zero disallowed durable effects; allowed control succeeds | DB+MP |
| T03 | P01 | Reconnect, restart, transfer and adopt after T02 | Revoked grant never reappears; fresh restoration respects current source | DB+MP |
| T04 | P01 | Pause R1 refresh; publish R2; finish R1 before R2 refresh | R1 cannot acknowledge R2 or restore withdrawn rights; R2-ready control succeeds | U+DB+MP |
| T05 | P01 | Mutation admitted before vs after revocation | Permitted earlier effect and prohibited later effect are distinguished; output checked separately | DB+MP |
| T06 | P01 | Expire receiving host's credential with sockets established | Refuse new public/internal/trusted effects without probing readiness | U+S+MP |
| T07 | P01 | Pause relay user setup; replace sender membership | No stale attachment; late preparation disposed exactly once | U+S+DB |
| T08 | P01 | Replace sender after link establishment; drop hints | Old generation cannot mutate through retained link | DB+MP |
| T09 | P01 | Overlapping host key rotation | Valid successor continues; old-only key fails at expiry; no generation resurrection | U+S+MP |
| T10 | P02 | Hold sync; enqueue local action; revoke only resource binding; pause refresh | No output although initial connection authority remains true | U+S |
| T11 | P02 | Unsubscribe/resubscribe same URI while held | Old-generation event absent; new-generation event arrives | U+S |
| T12 | P02 | Same hold with unchanged authority | Event delivered once; fromSeq/replay correct; proof not prematurely disposed | U+S |
| T13 | P02 | Owner produces, ingress holds; revoke before fresh owner disclosure decision; hints dropped | Denied owner decision withholds protected frame, count and cursor | DB+MP |
| T14 | P02 | Snapshot/reply held before disclosure admission while owner/authority changes | No stale success for a dead subscription; permitted reply ordering preserved | S+MP |
| T15 | P02/P07 | Work/tool output held during permission withdrawal | No hint/result disclosure; unresolved execution remains accounted for | S+DB+MP |
| T16 | P02/P06 | Timeout/overflow/abort/close at every queue stage | Exactly-once settlement and released bytes/proofs/timers; no unhandled rejection | U+S |
| T17 | P03 | Subscribe root, then unsubscribe | Remote unsubscribe observed and no subsequent remote root event | U+S+MP |
| T18 | P03 | One root owner unavailable during subscribe/list/initialize | Explicit failure/reset; never a successful apparently complete subset | U+S+MP |
| T19 | P03/P05 | Join a new owner while root client stays connected; drop hints | Current view incorporates new owner or resets explicitly | DB+MP+K |
| T20 | P03/P07 | Child-only locator and multi-scope input through non-owner | Correct canonical resolution or explicit incompatible-scope rejection; no first-scope omission | S+DB+MP |
| T21 | P03 | Commit effect, lose reply, then move owner | No automatic second execution; uncertain result stays uncertain | DB+MP |
| T22 | P03 | Old sticky ID/late response after member generation change | No delivery to successor operation/incarnation; bounded cleanup | U+S+MP |
| T23 | P04 | 129 protected sessions on one owner | Public pagination remains usable; no 128-row hidden failure | S+DB |
| T24 | P04 | 1,001 on one owner plus other owners/hidden rows | Exhaustive stable traversal equals expected allowed set exactly once | S+DB+MP |
| T25 | P04 | Equal sort keys, create/update/retire between pages | Stable basis or explicit reset; no silent skip/duplicate | U+S+DB |
| T26 | P04 | Transfer or URI recreation during traversal | Exact-incarnation deduplication/reset; no stale owner row | DB+MP |
| T27 | P04 | Forged/foreign/reused/expired cursor | Generic contract-consistent refusal with no data/activity leakage | U+S |
| T28 | P04 | Revoke after page construction but before local enqueue or fresh remote owner decision | No unauthorized row, aggregate or cursor; connection authority remains valid | S+DB+MP |
| T29 | P04 | Non-progressing/malformed owner pages and cursor exhaustion | Bounded work, explicit failure, released state | U+S |
| T30 | P05 | Real scale 1→3→10→3; configured link budget then exceeded | Supported configuration complete; exceeded configuration explicit refusal | DB+MP |
| T31 | P05 | Pod scale 1→3→5→3 and replacement | Stable logical IDs/new instance IDs; correct state/owner/grants | K |
| T32 | P05 | B same-ID replicas and D distinct IDs in separately scoped fixtures | B has one active owner; D gains active capacity through distinct IDs | DB+MP |
| T33 | P05 | Unauthorized membership/endpoint/namespace/instance | No join or effect; legitimate new authorized slot succeeds | U+DB+MP |
| T34 | P06 | Concurrent/repeated start while standby/active | One activation/watch/sweep, one matching cleanup | U+S |
| T35 | P06 | Stop during acquisition/recovery; completion arrives late | No resurrected listener/session/member; accurate cleanup result | U+DB |
| T36 | P06 | Drain on established public/internal connections | New effect absent; pre-admitted operation obeys outcome contract | S+DB+MP |
| T37 | P06 | Large frames, slow receiver, opening-link burst | Bounded host/connection bytes and resources; no silent dropped success | U+S+MP |
| T38 | P06 | Custom local sequence supplied in distributed mode | Rejected before side effects or proven compatible shared capability | U+S |
| T39 | P06 | Interleaved owners, cancellation and slow confirmation | Native order; legitimate output progresses/reset explicitly; no renumbering | U+S+MP |
| T40 | P06 | Pause process, kill owner, sever DB; preserve paused lease | Safe fencing; no double owner; observed recovery bounds documented | DB+MP |
| T41 | P06 | Lower outbox ID commits late; notification loss; retention gap | No silent event skip; reset/reconciliation after retention | DB |
| T42 | P07 | Cross-host concurrent claims with old-epoch leases | Namespace cap holds; stale attempts cannot settle/renew | DB+MP |
| T43 | P07 | Lease expires while renewal waits for lock | Database-clock refusal; another owner's progress independently verified | DB |
| T44 | P07 | Caller/executor mismatch, copied lease, foreign namespace | Correct authority denied; positive mapped agent succeeds | S+DB+MP |
| T45 | P07 | Incompatible driver/type/provider target and failed restoration | No silent ready owner; safe reject/suspend/retry with identity preserved | DB+MP |
| T46 | P07 | External effect commits, acknowledgement lost, cleanup late | Idempotency/fencing contract and unresolved accounting proven | S+MP fixture |
| T47 | P08 | TLS positive path and bad CA/name/expiry/endpoint | Real encrypted traffic; unauthorized peer refused before sensitive forwarding | S+MP+K |
| T48 | P08 | Probe from unauthorized network peer/public Service | Internal RPC/control ports/credentials remain inaccessible as configured | MP+K |
| T49 | P08 | SIGTERM, rolling replacement and insufficient grace budget | Correct drain; failure/forced termination visible; no false zero-downtime claim | MP+K |
| T50 | P08 | Clean migration, populated upgrade, backup/restore, old binary | State/identity/authority retained and incompatibility refused explicitly | DB |
| T51 | P08 | Canary secrets in credentials and protected payloads | None appear in logs/events/metrics/errors; diagnostics still useful | U+MP+K |
| T52 | P09 | Mixed load/slow consumers/churn for declared soak | Stable bounds/recovery and explicit refusals; metrics/latency/error totals recorded | MP |
| T53 | P09/P10 | Final candidate source review and status reconciliation | No unresolved required finding; each PASS has current evidence | R |
| T54 | P10 | Archive moves and final response | Links resolve; carryovers retained; user receives complete high-level chat report | R |
| T55 | P02/P04 | Fresh owner disclosure decision finishes, then revocation commits while decision reply is in transit | Only the specific already-admitted delivery may finish within its bound; expired/cancelled/wrong-generation decisions are refused | DB+MP |

T01 is historical baseline evidence: run it only against its verified defective source. It is not a final green-product gate. Corrected behavior is established by the normal regressions in the later cases, including T10/T17/T18/T23/T24.

## How a race test proves the contract

Except for the explicit opposite-order case T55, remote revocation tests place the change before the fresh owner disclosure-admission decision; local tests place it before the final local enqueue check. This avoids implying an atomic transaction across an owner and the ingress socket.

Every critical race uses four phases: arrange valid authority and state; hold the exact boundary; perform the conflicting event; release and assert both state and output. Always include a valid control and cleanup in `finally`.

For T10, do not withdraw the entire initial connection authority—that tests a weaker case already covered by existing races. Revoke only the relevant resource binding while `isSecurityCurrent()` remains true.

For T02, change actual authoritative grant state. Calling only `revokeNamespaceAuthority()` and reconnecting an otherwise permitted user does not prove durable permission revocation. For T04, associate the exact namespace and application-authority revisions: an older completion cannot acknowledge a newer basis by reading a mutable latest-revision variable.

For T13/T28, revoke before the authoritative disclosure decision, not merely before physical ingress enqueue. T55 covers the opposite ordering; an already-admitted remote delivery may finish within its bound, while local generation/cancellation checks still apply. Preparation at producer enqueue must not be renamed admission to pass these tests.

For T21, force uncertainty after a commit and before the response is observed. Refusing before execution is not an uncertain-outcome test.

For T24, use the real protected owner path, not just fake owner pages. The separate 128-row limit makes a router-only 1,001-row test insufficient.

## Evidence quality and test scope

Preserve existing regression assertions. Add focused tests for changed behavior, not assertions mirroring private data structures. Use an isolated minimal-revert control or baseline worktree to show meaningful tests fail without the fix; never reset the user's working tree to obtain it.

Record which process owns each registry/cache/socket, which database connection observes committed effects and which component's clock controls expiry. Fake time is appropriate for local credential/cursor logic; PostgreSQL lease timing requires its clock.

Run the existing pinned SDK paths for initialization, snapshots, subscriptions, listing, actions, reconnect and work/tool client lifetimes. Custom private methods remain private; do not invent public SDK fields to make the tests easier.
