# Acceptance ledger

**P01 verified. P02 partial: DH02-01, 02, 03, 04, 09, 10 pass; DH02-05, 06, 07, 08 have open parts that map to P04, P06 and P07 (see the P02 handoff).** The user authorized P01 with DH00-03 open. Only rows with candidate-specific evidence may pass.

Use status `NOT RUN` / `IN PROGRESS` / `PASS` / `FAIL` / `BLOCKED` / `STALE` / `DEFERRED`. PASS requires exact evidence for the final candidate. Required deferred/blocked rows prevent a complete VERIFIED result. Record evidence IDs in this table and detail them in the packet handoff; do not replace expected proof with a test-count assertion.

Historical multi-host criteria use H/PF identifiers. This plan uses DH identifiers to keep evidence unambiguous. [TEST_MATRIX.md](TEST_MATRIX.md) defines T identifiers; [VERIFICATION.md](VERIFICATION.md) defines evidence requirements.

## DH00

[P00 — Baseline and prior-plan reconciliation](packets/P00_Baseline_Reconciliation.md) · [Handoff](handoffs/P00.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH00-01 | Pin the actual candidate including staged, unstaged and relevant untracked changes. | Candidate record with commit, diff/snapshot hashes and toolchain; no destructive workspace cleanup. | T01 | PASS | [BASE-ENV](evidence/LOCAL_BASELINE.md) |
| DH00-02 | Record the baseline repository gate exactly as executed. | Command, exit, sanitized output and candidate; pre-existing failures are identified. | T01 | PASS | [BASE-GATE (recorded failure)](evidence/LOCAL_BASELINE.md) |
| DH00-03 | Revalidate the four router counterexamples and their real-public-path limitations. | Diagnostic output/source hashes, plus reproduction tasks tied to F01–F04; no claim of full integration. | T01 | BLOCKED | [hash discrepancy](evidence/LOCAL_BASELINE.md) and [CAT-129](evidence/P00_INSPECTION.md) |
| DH00-04 | Map every old multi-host acceptance row to retained evidence, reopened work or a justified supersession. | A complete 107-row reconciliation; no unresolved row disappears into archive. | T53 | PASS | [MAP-107](evidence/RECONCILIATION.md) |
| DH00-05 | Resolve the security/delivery/paging/scale contract decisions before dependent edits. | Concrete flows and API owners, plan review with counterexamples and disposition. | T53 | PASS | [reviewed decisions](DECISIONS.md#p00-implementation-decisions-for-this-checkout) |
| DH00-06 | Establish runnable validation on a fresh checkout. | Tracked manual/automated PostgreSQL path; ignored local runner is not the only proof route. | T50 | PASS | [PG-MANUAL](evidence/P00_INSPECTION.md) |
| DH00-07 | Install the active plan and preserve unfinished future milestones. | Plans index diff; ProvidersPlan remains active; archive inventory identifies only eligible plans. | T54 | PASS | [active plans](../../README.md) |
| DH00-08 | Initialize truthful execution status and bounded orchestration. | Implementation rows NOT RUN, owned paths and budgets documented, no invented subagents/test passes. | T53 | PASS | Single orchestrator, historical mapping worker and independent contract reviewer. P01 relay work owns disjoint paths. |

## DH01

[P01 — Distributed authority and host identity freshness](packets/P01_Authority_Freshness.md) · [Handoff](handoffs/P01.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH01-01 | Actual application grant removal prevents new forbidden durable effects with all invalidation hints dropped. | Multi-process durable-state assertion; valid control caller succeeds. | T02 | PASS | AUTH-PUBLIC and AUTH-ORDER. The valid control committed. The denied session was absent in SQL. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-02 | Revocation survives reconnect, owner restart, transfer and adoption. | Same revoked subject remains denied after each transition, without losing unrelated valid grants. | T03 | PASS | AUTH-PUBLIC. The withdrawn role remained denied across each transition. The independent observer retained access. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-03 | Authority refresh cannot acknowledge/reopen admission prematurely, including an older refresh overtaken by a newer revision. | Hold refresh R1, publish R2, then complete R1: no R2 acknowledgement or stale reopening; R2-ready authorized control succeeds. | T04 | PASS | AUTH-REFRESH. Finishing the older SQL read left the host unready until the current revision installed. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-04 | The pre-admission/post-admission mutation boundary remains explicit. | One pre-revocation admitted operation may commit; a later denied one has zero durable effects; disclosure is separately checked. | T05 | PASS | AUTH-ORDER and AUTH-SETTLE. The earlier admitted title persisted. The later creation had zero durable effects. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-05 | Own host credential expiry withdraws established admission without a probe. | Public and relay sockets remain open at expiry; new effects are refused and cleanup/diagnostics occur. | T06 | PASS | AUTH-HOST. Expiry withdrew idle listeners and the other host continued serving. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-06 | Stale sender setup cannot attach after asynchronous authentication. | Replace/expire member while prepare is paused; no attachment and exactly-once resource release. | T07 | PASS | AUTH-RELAY. The process fixture held setup across origin expiry. The socket test verified one disposal. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-07 | Established relays cannot exercise replaced/expired sender generations. | Dropped-hint generation-change test checks state, not just the returned error. | T08 | PASS | AUTH-RETAINED: an independent owner process refuses a mutation over a relay retained by a replaced sender generation (no hint emitted); SQL shows no row; the current generation's control write lands. Sabotage control: with both receiver fences disabled the same assertion fails. [Evidence](evidence/P01_VERIFICATION.md#t08-retained-link-proof) |
| DH01-08 | Credential rotation supports valid overlap and rejects old-only use after expiry. | Current replacement key continues; expired/revoked key fails; membership cannot revive its predecessor. | T09 | PASS | AUTH-HOST. The replacement key served in the original membership generation. Old-only admission expired. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-09 | Distributed freshness stays portable and separate from user/host identity. | Conformance for memory/PostgreSQL and an application-owned authority adapter; no mandatory second policy engine. | T02, T03, T53 | PASS | AUTH-PUBLIC, AUTH-REFRESH and AUTH-RELAY cover the application-owned SQL source and portable store contract. [Evidence](evidence/P01_VERIFICATION.md) |
| DH01-10 | New authority/private-protocol behavior is documented and fails safely with old peers. | Malformed/replayed/wrong-namespace fields rejected; incompatible peer refuses instead of silently falling back. | T07, T08 | PASS | Same-version signed probes passed and both mixed-version pairings refused. The T08 retained-link wire proof passed. [Evidence](evidence/P01_VERIFICATION.md) |

## DH02

[P02 — Permission-safe buffered delivery](packets/P02_Buffered_Delivery.md) · [Handoff](handoffs/P02.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH02-01 | The queued local-resource revocation counterexample no longer discloses payload. | Hold ordering, enqueue, remove resource binding, pause refresh, release; initial connection authority stays valid; no frame. | T10 | PASS | LOCAL-GUARD: races.integration DH02-01 holds observer refresh, revokes only the binding; watcher stays open; no frame. Sabotage (guard replay removed) received `Revoked while held` serverSeq 9. Candidate b14b14a35a4b. [U1](handoffs/P02.md) |
| DH02-02 | Old queued events cannot cross subscription generations. | Unsubscribe then resubscribe same URI; old event absent and new valid event delivered. | T11 | PASS | LOCAL-GEN: races.integration DH02-02 RED received `Old generation` serverSeq 9 after resubscribe; GREEN after guard replay. Candidate b14b14a35a4b. [U1](handoffs/P02.md) |
| DH02-03 | Valid queued output arrives exactly once with correct cursors. | Positive control catches disposed-proof/advanced-fromSeq false rejection; subsequent replay reconciles correctly. | T12 | PASS | Delayed valid output arrives once with its original sequence: local session action (races.integration delayed control), remote held action control, and work hints (RED: a valid delayed hint was dropped because its proof was released early; GREEN). Replay: races.integration `DH02-03 reconciles replay after a held action is delivered|refused` — a fresh connection's snapshot shows the title and a cursor at or above the action, nothing is replayed, and a later action arrives once with a higher sequence. Limits: replay cases pass on current code without a sabotage control; remote and PostgreSQL replay not exercised. [P02 handoff](handoffs/P02.md) |
| DH02-04 | Remote buffered output receives a fresh owner disclosure decision after buffering, with final ingress identity checks. | Independent processes: revoke before the fresh owner decision and deny; in the complementary order, only an already-admitted bounded delivery may finish. | T13, T55 | PASS | REMOTE-ADMIT: in-memory two-host RED/GREEN (races.integration DH02-04; delivered `Remote held` before the fix) plus independent owner and ingress processes on PostgreSQL 17.12 (remoteDelivery.ts, own schema): positive control delivered once with the owner serverSeq; T55 owner answered admitted before the withdrawal, at most one delivery, the later action never delivered; T13 ingress held on its old authority basis, owner refusing the subject, nothing delivered. Six clean runs; with the owner request disabled the fixture fails at T55. Limit: T13 accepts either an owner refusal or a closed relay link and does not tell them apart. Candidate 0d85cb205839. [P02 handoff](handoffs/P02.md) |
| DH02-05 | Replies and initial snapshots retain disclosure-admission guards and final local identity checks. | Delay before applicable disclosure admission, revoke/change incarnation, then assert no protected reply or stale subscription success. | T14 | IN PROGRESS | Local subscribe-reply guard proven with sabotage (binding revoked after snapshot construction: no snapshot, title or fromSeq). Incarnation change between snapshot construction and reply admission: races.integration `DH02-05 refuses a snapshot constructed for an earlier session incarnation` — the held reply carries no result, old title or fromSeq and a fresh connection gets the new session; removing the reply guard alone (kernel/helpers.ts:546) did not make it fail because session removal also closes peers with a pending subscription (kernel/helpers.ts:263-265), so the test shows the outcome, not which layer produced it. Local reply-before-notification ordering test passes with unproven sensitivity. Remote path not tested. [P02 handoff](handoffs/P02.md) |
| DH02-06 | Work and tool output obey the same defined disclosure-admission and lifetime rules. | Withdraw before local enqueue or fresh remote owner decision; no leak; valid execution accounting remains intact. | T15 | IN PROGRESS | Proven: work hints (local and remote held), client tool invocations (sent only on delivered settlement; refused or discarded cancels and releases capacity), a held work reset and a held tool cancellation (each delivered once while the connection is current, withheld when its security is not). Not proven: tool assignment-change notifications while held, the discarded path at the invocation send site, and the remote path for tool output (a held invocation refused at the ingress is still accounted as sent at the owner). [P02 handoff](handoffs/P02.md) |
| DH02-07 | Root counts, rows and cursors obey the defined current-authority admission boundary. | Revoke before local enqueue or fresh remote owner disclosure decision; no unauthorized aggregate/cursor escapes. | T28 | IN PROGRESS | Local, real sockets: a held root summary row and a held active-session count are each delivered once when access is unchanged and withheld when the binding is removed while held (sabotage without the release guard delivered the row and its action). Remote owner: RED — a held `root/sessionSummaryChanged` row from another owner still reached the client after that owner removed its access; GREEN after root rows were named by a digest and included in the owner admit request (races.integration `DH02-04 remote held root summary: control|withdrawn`). Not proven: cursors; the remote count case; independent-process PostgreSQL evidence for root rows. [P02 handoff](handoffs/P02.md) |
| DH02-08 | Pending delivery releases resources exactly once on every terminal path. | Counters/proof disposal callbacks verified for delivery, denial, timeout, abort, close and stop. | T16 | IN PROGRESS | Exactly-once settlement proven for the order gate (deliver, refuse, timeout, overflow, close; sync and async), work-hint proofs, owner pending entries (admit, expiry, close, cap, replacement, identical rows), client tool invocations, and a held work reset (delivered while the connection is current, withheld when its security is not). Open: native view queued bytes are released when `deliver` returns, so output held in the order gate is bounded by the gate's 1,024 items and not by the 2 MiB per-peer byte bound (by inspection, F16); the discarded path at the tool invocation send site. [P02 handoff](handoffs/P02.md) |
| DH02-09 | Ordering remains native and source-consistent after refusal/cancellation. | No renumbering, descending output, stuck gate or skipped unrelated authorized message. | T12, T16, T39 | PASS | Gate level: sync and async refusal advance without renumbering; close and timeout discard once (order.test). Router level through real sockets: races.integration `DH02-09 advances after refusing an old subscription generation` — refused action absent, queued same-owner action keeps its writer-observed serverSeq, a further action arrives in order, gate empties, connection open. Sabotage: without the guard at router.ts:177 the old-generation action arrived with serverSeq 13. [P02 handoff](handoffs/P02.md) |
| DH02-10 | Single-host/immediate delivery and public SDK behavior remain compatible. | Existing client tests plus new delayed positive/negative cases pass through real sockets. | T12, T14 | PASS | Single connection, no links: deferred.test `DH02-10 settles immediate guarded delivery and refusal once on a single connection` (frame once and delivered once; refused once with no frame). SDK client lifetime tests unchanged (src/tests/client/lifetime.test.ts, 13 tests). Exported surface since fde0e46 is additive only: optional settlement callback on `send`, optional timeout on `HostLink.request`, optional settlement parameter on the order gate's `push`, new `DeliverySettlement` type; barrel and package entry unchanged. pnpm validate 1,806 tests on candidate 36a10c6d1ad2. Behavior for held output changed by design (D05, D05a). [P02 handoff](handoffs/P02.md) |

## DH03

[P03 — Complete owner routing and subscription lifecycle](packets/P03_Routing_Subscriptions.md) · [Handoff](handoffs/P03.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH03-01 | Root unsubscribe removes every participating remote subscription. | Regression fails baseline: remote unsubscribe calls/state and no later root notifications. | T17 | IN PROGRESS | ROOT-UNSUB: a root unsubscribe is sent to every owner in the logical subscription as the acknowledged private request `x-ahp-host/unsubscribe`. RED: router.test saw no cleanup request; distributed.integration received a root row from the other owner after unsubscribing. GREEN: one request per owner, silence after unsubscribe over a 500 ms window, then one fresh row and a correct count after resubscribing. Missing for T17: independent processes on PostgreSQL, and a direct look at the owner's subscription state. [P03 handoff](handoffs/P03.md) |
| DH03-02 | Unsubscribe/resubscribe and partial cleanup cannot leak old root state. | Old counts/generations cleared; failed remote cleanup forces documented reset/close. | T11, T17 | IN PROGRESS | Counts restart from zero and held root output of the earlier subscription is discarded (RED with the generation guard disabled). Partial cleanup resets the connection: owner error, lost link, malformed reply, an older peer without the request, an owner whose unsubscribe handler fails, and a failing local unsubscribe (thrown or rejected). Root subscribe, unsubscribe and the root part of initialize run one at a time per connection, so a late owner reply cannot leave an owner subscribed after an unsubscribe (RED: the unsubscribe ran while the owner reply was held). Missing for T17/T11: independent-process PostgreSQL evidence. [P03 handoff](handoffs/P03.md) |
| DH03-03 | Existing roots include newly joined eligible owners or explicitly reset. | Live membership changes with dropped hints; new owner's session/count becomes visible after reconciliation. | T19 | IN PROGRESS | MEMBER-RECONCILE: the host's existing 2 s sweep calls `router.reconcile()`; for a connection with a root subscription a fresh member read is compared with the owners the subscription was built on, and an added owner or one that stopped being eligible resets the connection. RED: nine cases (no reset when a third host joined). GREEN: three in-memory hosts over real sockets — the watcher is reset, reconnects, and its fresh count and list include the joining host's session. Controls: unchanged or ineligible members, no root subscription (no read), a failed read (no reset, retried), and a root operation in flight (no premature reset). Missing for T19: independent processes on PostgreSQL with no hint delivered. [P03 handoff](handoffs/P03.md) |
| DH03-04 | Aggregate owner failure or link exhaustion is never silent success. | Root/initialize/list paths return explicit failure/reset with no false complete total. | T18 | IN PROGRESS | AGG-COMPLETE: root subscribe, the root part of initialize and `listSessions` fail with the router's route-unavailable error when an eligible owner fails, has no usable link, hits the link cap or returns a malformed page; nothing is left half-subscribed (acknowledged cleanup, or reset; a failed initialize batch is reset after its error reply). RED: eight router.test cases resolved as if complete; the real-socket case never closed after the initialize error. GREEN plus controls (all healthy; an owner with zero sessions is complete; a local-only initialize failure stays retryable; a local list error passes through unchanged). Missing for T18: independent processes on PostgreSQL, a real elapsed deadline, and record-level validation of list rows (P04). [P03 handoff](handoffs/P03.md) |
| DH03-05 | Child-resource-only operations route to their canonical owner. | Authorized child request succeeds through a non-owner; forged/foreign/retired incarnation fails. | T20 | IN PROGRESS | CHILD-OWNER: a work subscribe or list naming only a child resource is resolved through the new read-only `locateResource` and forwarded to its session's owner; an unresolved, retired or other-domain reference gets the same local unknown answer and is never executed for another owner; a resolved child follows one ownership move. RED: four router cases served locally. GREEN in router.test and over real sockets with two in-memory hosts (work.integration). The lookup passes the shared conformance on both adapters (PostgreSQL in the runner). Missing for T20: independent processes on PostgreSQL with durable-state assertions. [P03 handoff](handoffs/P03.md) |
| DH03-06 | Multi-scope inputs have defined complete semantics. | Mixed owners/permissions tested; mutations stay single-owner or reject; reads do not omit scopes silently. | T20 | IN PROGRESS | MULTI-SCOPE: every scope entry of a work submission is resolved; all on one owner routes there; different owners are rejected before any link is opened with the same error as an unavailable selection (-32602 "Request rejected"; RED showed -32600 versus -32602); a resolved plus an unresolved entry goes to the resolved owner, which rejects the unavailable one. Existing session, origin-route and work-id routing keeps precedence; session entries use the existing location path with no extra read; an oversized scope routes as before. No public read accepts a scope array, so there is no multi-owner read to aggregate. Missing for T20: independent processes on PostgreSQL. [P03 handoff](handoffs/P03.md) |
| DH03-07 | Stale links and sticky IDs cannot target replacement generations. | Transfer, member replacement, ID reuse and late replies use exact fences and clean stale state. | T22 | NOT RUN | — |
| DH03-08 | Unknown-outcome effects are never retried automatically. | Commit then sever reply; one durable effect, uncertain result, no second-owner replay. | T21 | NOT RUN | — |
| DH03-09 | Private transport remains bounded, authenticated and one-hop. | Public x-ahp-host methods refused; bad fields/hops/versions sanitized; no caller authority forwarding. | T07, T33 | NOT RUN | — |
| DH03-10 | Subscription establishment and remote replies preserve ordering and final guards. | Owner loss/revocation before public settlement cannot return success for a dead subscription. | T14 | NOT RUN | — |

## DH04

[P04 — Authorized distributed catalogue and pagination](packets/P04_Authorized_Pagination.md) · [Handoff](handoffs/P04.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH04-01 | The full protected path supports more than 128 rows on one owner. | 129-row real-host test succeeds or returns valid continuation, never an apparently empty owner contribution. | T23 | NOT RUN | — |
| DH04-02 | Every authorized row beyond 1,000 is reachable exactly once on a stable basis. | At least 1,001 owner rows; exhaustive traversal equals expected authorized set and terminates correctly. | T24 | NOT RUN | — |
| DH04-03 | Permission filtering precedes pagination and aggregate disclosure. | Interleaved hidden rows do not appear in items/counts/cursors; valid allowed rows still fill pages where possible. | T24, T28 | NOT RUN | — |
| DH04-04 | Cursors have provenance, recipient/namespace binding and bounded lifetime. | Forged offsets, other connection/namespace, expired and consumed cursors follow the documented rejection contract. | T27 | NOT RUN | — |
| DH04-05 | Concurrent changes cannot silently skip or duplicate rows. | Create/update/retire/transfer between pages produces a consistent basis or explicit reset; deterministic ties. | T25 | NOT RUN | — |
| DH04-06 | Held pages are refused when permission withdrawal precedes their disclosure-admission decision. | Pause before local enqueue or fresh remote owner decision; revoke while socket stays valid; row/count/cursor withheld. Also test the admitted-before-revocation order. | T28, T55 | NOT RUN | — |
| DH04-07 | Owner failure never appears as a complete smaller result. | Unavailable/malformed/non-progressing owner cases yield explicit failure/reset and release state. | T18, T29 | NOT RUN | — |
| DH04-08 | Page work and cursor memory are bounded without hidden total truncation. | Counters show bounded owner concurrency, per-page scanned/retained bytes and timely cursor cleanup. | T29, T52 | NOT RUN | — |
| DH04-09 | Root snapshots/counts match the authorized distributed catalogue. | Independent expected count before/after membership, permission and ownership changes. | T19, T24 | NOT RUN | — |
| DH04-10 | Native client pagination and single-host behavior remain compatible. | Pinned SDK/list tests verify response shape, ordering, errors and reconnect restart semantics. | T24, T27 | NOT RUN | — |

## DH05

[P05 — Horizontal host scaling and namespace allocation](packets/P05_Horizontal_Scaling.md) · [Handoff](handoffs/P05.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH05-01 | Scale-out uses stable distinct logical hosts in one application-chosen namespace. | Identity/state records show one owner per session and stable host IDs across replacement. | T30, T31 | NOT RUN | — |
| DH05-02 | Same-host replicas remain active-passive and separate from D's scale-out. | Two same-ID instances produce one active owner; different-ID distributed members can serve simultaneously. | T32 | NOT RUN | — |
| DH05-03 | Bounded authorized membership expands without wildcard admission. | Pre-authorized unused slot joins; foreign/unlisted/over-limit/wrong-key/namespace cases cannot join or mutate. | T33 | NOT RUN | — |
| DH05-04 | The real process topology scales 1→3→10→3 under declared limits. | Public operations, complete catalogue and state assertions at each size; over-limit control fails explicitly. | T30 | NOT RUN | — |
| DH05-05 | Existing root subscribers reconcile added/removed/replaced owners. | Dropped hints and generation changes cause complete view or explicit reset, never a stale complete count. | T19 | NOT RUN | — |
| DH05-06 | New capacity is used without inventing automatic session rebalance. | New connections/sessions reach added owners; existing sessions preserve placement until transfer/adoption. | T30 | NOT RUN | — |
| DH05-07 | Scale-down and pod replacement preserve data and authority. | Drain/transfer/adoption checks exact incarnation, epoch, state and fresh grants; stale writers refused. | T31, T40 | NOT RUN | — |
| DH05-08 | Rolling overlap and policy/credential rollout are explicit and tested. | MaxInstances calculation, no second owner, valid rotation and documented disruption/reconnect boundary. | T09, T31 | NOT RUN | — |
| DH05-09 | A/B/C defaults and namespace isolation remain intact. | Single host needs no distributed service; standby health and cross-namespace denial still pass. | T32, T33 | NOT RUN | — |

## DH06

[P06 — Host lifecycle, ordering and resource bounds](packets/P06_Lifecycle_Capacity_Ordering.md) · [Handoff](handoffs/P06.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH06-01 | Repeated/concurrent start installs exactly one activation, subscription and sweep. | Instrumented regression including repeated start while active and while standby; one cleanup per resource. | T34 | NOT RUN | — |
| DH06-02 | Start/stop/drain races release late resources without resurrection. | Controlled late acquisition and failure/cleanup rejection tests; terminal stop cannot start again. | T35 | NOT RUN | — |
| DH06-03 | Draining blocks new operations on existing connections and trusted entrypoints. | Hold one admitted write, begin drain, attempt a new write; old outcome allowed, new effect absent. | T36 | NOT RUN | — |
| DH06-04 | Shutdown reports completed versus unresolved cleanup honestly. | Bounded deadline plus late provider/remote settlement accounting; no false zero active count. | T16, T35, T46 | NOT RUN | — |
| DH06-05 | Distributed queues enforce both count and aggregate byte bounds. | Large frames, pending opens, slow receiver and concurrent callers show bounded counters/memory behavior. | T37 | NOT RUN | — |
| DH06-06 | Overflow, timeout and cancellation settle retained authority exactly once. | No leaks, unhandled rejections, timer-triggered unverified release or orphaned callbacks. | T16 | NOT RUN | — |
| DH06-07 | Unsafe distributed sequence overrides fail before side effects. | Local allocator rejected; approved shared allocator case works; single-host injection preserved. | T38 | NOT RUN | — |
| DH06-08 | Global/native ordering and snapshot barriers survive pressure and cancellation. | No renumbered/descending actions; valid delayed streams reconcile through the pinned client. | T39 | NOT RUN | — |
| DH06-09 | Coordinator loss and paused predecessors fail safely. | Real PostgreSQL/process proof; no second owner while predecessor lease is held; new admission closes. | T40 | NOT RUN | — |
| DH06-10 | Recovery/outbox retries remain bounded and correct. | Late-commit lower event, retention reset, interrupted restoration and transferred-session regressions pass. | T41, T45 | NOT RUN | — |

## DH07

[P07 — Cross-host work, tools and recovery compatibility](packets/P07_Work_Tools_Recovery.md) · [Handoff](handoffs/P07.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH07-01 | Authorized work/tool operations work through a non-owner for all supported locator shapes. | Method/locator matrix with positive controls and explicit unsupported multi-owner mutation errors. | T20 | NOT RUN | — |
| DH07-02 | Namespace-wide capacity remains correct under cross-host contention. | Independent simultaneous claims never exceed the configured cap; old unexpired epochs still consume capacity. | T42 | NOT RUN | — |
| DH07-03 | Expired/stale/foreign/copied execution authority cannot settle or renew. | Durable-state assertions after expiry, member replacement, registration change and namespace substitution. | T43, T44 | NOT RUN | — |
| DH07-04 | Caller and executor authority remain distinct across relay and transfer. | Correct caller/agent mapping, negotiation and current registration enforced; host proof confers no application right. | T44 | NOT RUN | — |
| DH07-05 | Buffered work/tool output follows final-disclosure and accounting rules. | Revocation/close while output is queued reveals nothing; unresolved executions remain accurately counted. | T15, T46 | NOT RUN | — |
| DH07-06 | Placement/recovery compatibility has a tested failure contract. | Mismatched provider/driver/type target cannot silently become a ready owner; safe restore/suspension verified. | T45 | NOT RUN | — |
| DH07-07 | External side effects remain idempotent/fenced where the provider contract promises it. | Crash/ack-loss fixture counts effects and late cleanup; limits are documented. | T46 | NOT RUN | — |
| DH07-08 | Affected work/tool boundaries remain modular and compatible. | Existing P0–P5/tool regression suites and import/public API review show no competing authority owner. | T44, T53 | NOT RUN | — |

## DH08

[P08 — Production configuration, deployment and observability](packets/P08_Production_Deployment.md) · [Handoff](handoffs/P08.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH08-01 | The production host-to-host path uses verified TLS in independent processes. | Positive traffic plus wrong CA/name/expired certificate/endpoint negatives; no insecure verification bypass. | T47 | NOT RUN | — |
| DH08-02 | Host credentials and administrative surfaces are isolated appropriately. | Each workload receives its own secret; control ports and private RPCs are unreachable publicly; sanitized errors/logs. | T48, T51 | NOT RUN | — |
| DH08-03 | Limits, pools, probes and shutdown budgets form one documented profile. | Executable configuration checks and runtime counters validate the declared capacity. | T37, T49, T52 | NOT RUN | — |
| DH08-04 | Pod scale, replacement and rollout run against real Kubernetes workloads. | Public traffic/state/authority checks during transitions; observed downtime/reconnect behavior recorded. | T31, T49 | NOT RUN | — |
| DH08-05 | Network isolation claims are backed by actual enforcement or explicitly remain unverified. | Unauthorized-peer probe on a policy-capable cluster; no PASS from YAML alone. | T48 | NOT RUN | — |
| DH08-06 | Build/dependency inputs are reproducible and security findings are triaged. | Frozen lockfile, recorded runtime/image identifiers and reachable-advisory disposition; no unreviewed major upgrades. | T53 | NOT RUN | — |
| DH08-07 | Diagnostics explain failures without secrets or sensitive payloads. | Canary secret/redaction tests and operational counters for denied authority, reset, pressure and recovery. | T51 | NOT RUN | — |
| DH08-08 | Migration and restore paths preserve ownership, grants and durable state. | Clean install/populated upgrade/refusal/backup restore; only append-only migration changes. | T50 | NOT RUN | — |
| DH08-09 | Fresh-clone database instructions run without ignored private scripts. | Tracked conformance entry point and complete migration list; documented manual or automated provisioning works. | T50 | NOT RUN | — |
| DH08-10 | The final profile states its exact verified availability and capacity limits. | Measurements and remaining environment limits; no universal production-readiness claim. | T52, T53 | NOT RUN | — |

## DH09

[P09 — Conformance, fault matrix and integrated code review](packets/P09_Conformance_Review.md) · [Handoff](handoffs/P09.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH09-01 | Every acceptance criterion maps to an executed, meaningful assertion/probe. | Evidence index includes exact test/probe, candidate, command, output and limitations. | T01–T55 | NOT RUN | — |
| DH09-02 | Regression tests distinguish old defective behavior from the fix. | Red/green or minimal-revert controls for F01–F04 and confirmed later findings. | T01, T10–T18, T23–T29 | NOT RUN | — |
| DH09-03 | Real PostgreSQL proves fencing, timing and durable-event failure cases. | Clock/lock/dropped-hint/late-commit/retention/unknown-commit outcomes inspected in state. | T02–T09, T40–T43, T50 | NOT RUN | — |
| DH09-04 | A–D process scenarios pass under the final production configuration. | Independent processes and load balancer, not two wrappers sharing one registry. | T30, T32, T33, T40 | NOT RUN | — |
| DH09-05 | Declared Kubernetes behavior is exercised on actual pods. | Scale/rollout/replacement, TLS and applicable policy enforcement evidence tied to manifests. | T31, T47–T49 | NOT RUN | — |
| DH09-06 | Mixed-load/soak evidence establishes bounded resource behavior. | Recorded latency/reset/error counts, queue/pool/socket/cursor levels and recovery after pressure. | T52 | NOT RUN | — |
| DH09-07 | The complete repository gate passes on the final candidate. | pnpm validate succeeds; skipped live suites remain separately visible; baseline exceptions are not counted as PASS. | T53 | NOT RUN | — |
| DH09-08 | Independent final review has no unresolved required finding for the claimed profile. | Source-first report, scope, evidence, fixes and targeted rechecks; honest independence label. | T53 | NOT RUN | — |
| DH09-09 | Final evidence identifies the exact tree and is reproducible from tracked instructions. | Candidate hashes, toolchain, commands, deterministic fixture seeds and clean/same-environment rerun results. | T53 | NOT RUN | — |

## DH10

[P10 — Archive reconciliation and final chat handoff](packets/P10_Archive_Final_Handoff.md) · [Handoff](handoffs/P10.md)

| ID | Required outcome | Required proof | Tests | Status | Evidence |
| --- | --- | --- | --- | --- | --- |
| DH10-01 | New acceptance status matches actual final evidence. | No unexplained PASS, stale candidate, missing assertion or hidden mandatory failure. | T53 | NOT RUN | — |
| DH10-02 | Every old carryover is resolved or preserved in an active explicitly incomplete record. | Complete reconciliation table; no acceptance requirement lost during retirement. | T54 | NOT RUN | — |
| DH10-03 | Eligible old plans are archived with honest scope and history. | Move/banner diff preserves original evidence and links to corrective work. | T54 | NOT RUN | — |
| DH10-04 | Unfinished provider milestones and unrelated archives remain intact. | Plans/archive index review and narrow diff. | T54 | NOT RUN | — |
| DH10-05 | Current docs match implemented behavior and supported limits. | Scoped drift check with contract/examples/errors/TLS/migration verification. | T53 | NOT RUN | — |
| DH10-06 | All internal and incoming plan/archive links work after moves. | Link validation output; documentation source mapping gate passes. | T54 | NOT RUN | — |
| DH10-07 | Handoffs and ledger let another agent resume without guessing. | Final candidate, results, blockers/limits and next safe action recorded once. | T54 | NOT RUN | — |
| DH10-08 | The coding agent posts the complete high-level final report in chat. | All completed work areas, verification, archive changes, remaining limits and readiness verdict; not just file links. | T54 | NOT RUN | — |

