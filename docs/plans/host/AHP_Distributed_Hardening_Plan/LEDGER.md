# Execution ledger

**P01 verified. P02 partial (DH02-01, 02, 03, 04, 09, 10 pass). P03 partial (DH03-03, 05, 06, 07, 09 open); P04 is partial (DH04-01, 03, 04 and 07 pass; DH04-02, 05, 06, 08, 09 and 10 retain proof gaps); P05 is partial (DH05-07 open and carried to P06; all other DH05 rows pass). DH02-07 root-catalogue cursor evidence is covered; other open P02 parts remain.** DH00-03 remains open by explicit user decision.

## Packet progress

| Packet | State | Candidate | Evidence | Required findings/blockers | Next action |
| --- | --- | --- | --- | --- | --- |
| [P00](packets/P00_Baseline_Reconciliation.md) | BLOCKED on DH00-03 | BASE-ENV | [P00 evidence](evidence/P00_INSPECTION.md) | Historical source hash mismatch | P01 exception granted |
| [P01](packets/P01_Authority_Freshness.md) | VERIFIED | e54f308245dd | [P01 handoff](handoffs/P01.md) | None | Start P02 (record D05 first) |
| [P02](packets/P02_Buffered_Delivery.md) | PARTIAL | 36a10c6d1ad2 | [P02 handoff](handoffs/P02.md) | Open parts of DH02-05, 06, 07, 08 | P03 exception granted; close the open parts in P04, P06, P07 |
| [P03](packets/P03_Routing_Subscriptions.md) | PARTIAL | 07407249328e + 982adb7 | [P03 handoff](handoffs/P03.md) | DH03-03, 05, 06, 07, 09 proof remains open | P04 next; retain open P03 proof |
| [P04](packets/P04_Authorized_Pagination.md) | PARTIAL | 509d30e plus later committed changes; product SHA-256 e9b4182368927602c050c9a4d976c38b7cc1204426f8ac902e4c39d3f5ef5c22 | [P04 handoff](handoffs/P04.md) | DH04-01, 03, 04 and 07 pass; DH04-02, 05, 06, 08, 09 and 10 retain proof gaps | User decision: carry the open P04 proof gaps to P09; start P05 next |
| [P05](packets/P05_Horizontal_Scaling.md) | PARTIAL | 291313e | [P05 handoff](handoffs/P05.md) | DH05-07 fresh grant and stale-writer refusal remain open | P06 next; carry DH05-07, catalogue race and count-refresh cost; P08 carries opt-in mTLS and revision overlap design |
| [P06](packets/P06_Lifecycle_Capacity_Ordering.md) | NOT STARTED | Not yet captured locally | — | See REVIEW.md and packet | Wait for dependencies; read packet |
| [P07](packets/P07_Work_Tools_Recovery.md) | NOT STARTED | Not yet captured locally | — | See REVIEW.md and packet | Wait for dependencies; read packet |
| [P08](packets/P08_Production_Deployment.md) | NOT STARTED | Not yet captured locally | — | See REVIEW.md and packet | Wait for dependencies; read packet |
| [P09](packets/P09_Conformance_Review.md) | NOT STARTED | Not yet captured locally | [P09 handoff](handoffs/P09.md) | Carried P03 and P04 proof gaps | Wait for dependencies; address carried gaps and read packet |
| [P10](packets/P10_Archive_Final_Handoff.md) | NOT STARTED | Not yet captured locally | — | See REVIEW.md and packet | Wait for dependencies; read packet |

## Finding disposition

| Finding | State | Owner | Evidence/disposition |
| --- | --- | --- | --- |
| F01 | Local and remote held paths fixed and tested; replies and root counts remain | P01/P02 | Held output is rechecked at release (DH02-01, DH02-02) and remote held output needs the owner's answer (DH02-04). [P02 handoff](handoffs/P02.md) |
| F02 | VERIFIED | P03 | T17: unsubscribe silence and fresh SQL count. Root unsubscribe is acknowledged by every participating owner or the connection is reset. [P03 handoff](handoffs/P03.md) |
| F03 | PARTLY FIXED; proof gaps remain | P04 | Single-owner paging and bounded multi-owner snapshots replace the catalogue cuts; large router walks pass, but required process and other acceptance proof remains open. [P04 handoff](handoffs/P04.md) |
| F04 | VERIFIED | P03 | T18: stopped owner fails root/list during live lease, recovers after expiry. A failed owner or malformed page fails the aggregate explicitly. [P03 handoff](handoffs/P03.md) |
| F05 | Verified for the example review-role grant | P01/P02 | [Grant withdrawal, canonical restoration and acknowledgement](evidence/P01_VERIFICATION.md). Held unsolicited output awaits P02. |
| F06 | VERIFIED | P01 | [Host expiry, rotation, caller setup, durable generation fencing and the T08 retained-link proof](evidence/P01_VERIFICATION.md). |
| F07 | VERIFIED | P03 | T19: third host joins; watcher resets and reconnects. Existing root subscriptions are reset when the eligible owner set changes, found by the existing sweep. [P03 handoff](handoffs/P03.md) |
| F08 | VERIFIED | P03 | T20: child routes to owner; cross-owner submission rejected without a row. Child references resolve to the session owner; submissions spanning owners are rejected. [P03 handoff](handoffs/P03.md) |
| F09 | REPRODUCE FIRST | P06 | Repeated activation/watch resource lifetime |
| F10 | OPEN, source configuration gap | P06 | Distributed local sequence override |
| F11 | VERIFY BOUNDS | P06/P08 | Aggregate queue/resource budget |
| F12 | LOCALLY EVIDENCED; NOT PRODUCTION | P05/P08/P09 | Encrypted elastic profile evidenced locally: server-authenticated TLS, NetworkPolicy, 1→3→5→3 and rolling restart; production proof remains. [P05 handoff](handoffs/P05.md) |
| F13 | CORRECTED | P00/P08/P10 | [Tracked guide applied through 0005](evidence/P00_INSPECTION.md) |
| F14 | FIXED | P03 | A relayed connection the owner refuses during setup fails while the link is being established, before the caller's request is written; the router now reports that as route unavailable instead of outcome unknown. [P03 handoff](handoffs/P03.md) |
| F15 | FIXED for the reproduced case; two related paths open | P02 (found), P03/P06 (remaining) | A root watcher was disconnected when another caller created a session on its host: the root catalogue basis moved while its refreshed proof was being built (registry fence, recipient currentness and fence unchanged, no newer refresh pending), and the stale proof was treated as a denial. The root snapshot now rebuilds against the newer inputs, at most three attempts inside the existing 5 s deadline, then denies; the send-path currentness check is unchanged. Tests: `F15 keeps a root watcher connected when another caller creates a session`, `F15 closes after bounded retries`. Independent read-only review found no defect. Open: a captured row whose record disappears before its check (a concurrent session removal) still denies and closes; the registry-fence retry branch, the recipient-not-live exclusion and a retry that succeeds with reduced access have no deterministic test. |
| F16 | OPEN, by inspection only | P06 | The native view pipeline subtracts an update's bytes from the 2 MiB per-peer bound when `deliver` returns (src/websocket/helpers/ahp/helpers/views/helpers.ts:176-207), although the order gate may still hold that update. Held output is then bounded only by the gate's 1,024 items (src/host/helpers/routing/order.ts), not by bytes. Not reproduced on a socket. Relates to F11. |
| F17 | FIXED | P03 (found) | `agent workflow native hook > runs the configured hook command and returns native session-start output` gives its child process ten seconds but ran under the runner's five-second default, so it timed out in several full runs under load (8,989 ms in one). The test now has a fifteen-second limit; no assertion changed. |
| F18 | PARTLY FIXED | P04/P06 | A 300-session root refresh cost about 1.7 s idle before the 9c94e4b authorization index and roughly half afterward. Remaining O(rows) work per refresh is P06 capacity territory. |
| F19 | FIXED in c17773d; related race and cost open | P05/P06 | K14 exposed partial `listSessions` during rolling restart: restarting owner's sessions missing, once an empty list and once only the answering pod's local sessions. Aggregation used active members only; an adopted session that failed to load was absent from the runtime list; a closed route fell through to the local handler; readiness did not wait for the first membership read. Distributed list, root snapshot and root count now fail with `-32603 Routed request unavailable` if a live session names a noncontributing owner, an owned durable session is absent from the runtime catalogue, or the route is closed; readiness waits for the first membership read per generation. Independent review found no blocking defects. P06 carries the durable-scan/runtime-list race during concurrent ownership change and unthrottled remote-owner listing on every count refresh. The refusal exposes a one-bit signal to any caller that some session of an absent host exists; accepted as a consequence of the decision. |
| F20 | OBSERVATION; no fix needed | P05 | PostgreSQL membership changes emit no membership host event; reconciliation relies on the 2 s sweep. The drop path is proven with synthetic hints in `rotation.ts`. Documented observation. |

## Execution evidence index

| Evidence ID | Acceptance IDs | Exact candidate | Command / assertion | Result | Artifact / limits |
| --- | --- | --- | --- | --- | --- |
| P05-SCALING | DH05-01 through DH05-06, DH05-08, DH05-09 PASS; DH05-07 OPEN | 291313e | Independent-process PostgreSQL `scaling.ts` and `rotation.ts`; K15/K16; `docs/guides/multi-host.md` sizing | Latest PG runs 20d56856db3648acbf71f9353123ff89, de1a16d06cd140dfb2094ca2dfa07ec6, 460cd992a67a4909a47106ec6922c5e8 passed; earlier Kubernetes 14/14 in three runs and 884 Vitest tests passed | [P05 handoff](handoffs/P05.md): checkpoint and isolation limits, rollout measurements and earlier evidence |
| P04-PAGINATION-MP | DH04-01 through DH04-10 (partial); DH02-07 cursors | 509d30e plus later committed changes; product SHA-256 e9b4182368927602c050c9a4d976c38b7cc1204426f8ac902e4c39d3f5ef5c22 | PostgreSQL 17.12 independent owner and ingress processes, routing.ts: ordered walks, creation and selective withdrawal, cursor rejection | Runs e72927cdb81943bfae05d15c7bab3f98, 5ef58c5032cb4848a7eac680f684c9a2, ab5af119c6b54f5186cfe992a2f328cb passed | [P04 handoff](handoffs/P04.md); process walks above 1,000 unavailable in example host; acceptance gaps remain |
| P03-ROUTING-MP | DH03-01 through DH03-10 (partial where noted) | 07407249328e0e99c125f97e2f58fb7e7981478235a9e96ceec2e2dfe3e89b9e on 1f39c20 plus 982adb7 | Independent-process routing fixture, PostgreSQL 17.12, T17–T22 and DH03-09/10 | Five consecutive full passes: 0b4bedfef68c4a839316aad521a9bcff, 57bf90398a78491d833949bd5e847f54, d27f5fd5add64de4aee8c8dde60cabd5, e6cfbd6b2f25472d8f679d4c9ebf3a8a, c473c5afeea84f24a7b5a5551700ed23 | [P03 handoff](handoffs/P03.md); pre-P03 sensitivity stops at first failure; individual proof gaps remain |
| BASELINE-ROUTER | Planning evidence only | Reviewed remote SHA + source hashes | Focused diagnostic in evidence/BASELINE.md | Four defective outcomes reproduced | Boundary fakes; not a feature PASS |

| BASE-ENV, BASE-GATE | DH00-01, DH00-02 | Original checkout and 47 untracked plan files | Git inventory, pnpm validate and individual stages | Initial lint failed. The independent baseline suite passed 1,741 tests. | [Original evidence](evidence/LOCAL_BASELINE.md) |
| MAP-107, PG-MANUAL, CAT-129 | DH00-03 through DH00-07 | P00 source at 6e9aab27 | Compared 107 original criterion texts and statuses, ran the tracked guide on a fresh database, measured 128/129 catalogue behavior | All 107 claims matched, five migrations applied, public listing refused at 129 | [P00 inspection](evidence/P00_INSPECTION.md) and [mapping](evidence/RECONCILIATION.md) |
| CANDIDATE-GATE, CANDIDATE-DB, AUTH-PUBLIC, AUTH-REFRESH, AUTH-ORDER, AUTH-SETTLE, AUTH-HOST, AUTH-RELAY, AUTH-DISPATCH | DH01-01 through DH01-10 | d61c3ebbe0dbd329a6f5b4643d1d6b49999fd55339207074c426c22925697694 | Repository validation, disposable PostgreSQL, independent hosts, supervised sender and old/current verifier comparison | 1,748 tests and full PostgreSQL conformance passed. T08 remains open. | [Candidate, commands and proof boundaries](evidence/P01_VERIFICATION.md) |
| AUTH-RETAINED, AUTH-RETAINED-CONTROL, SOCKET-RETAINED | DH01-07, DH01-10 | e54f308245dd4f8e3315c178abd4078c3353a881ab1df63008535ff32ce9036e | Two independent host processes on PostgreSQL 17.12, retained relay after sender generation replacement, sabotage of both receiver fences; `pnpm validate` | 1,749 tests and PostgreSQL run 6118d687534a4bebbe10209d109d3225 passed; sabotage failed at the T08 assertion | [T08 proof](evidence/P01_VERIFICATION.md#t08-retained-link-proof) |

## Prior-plan carryovers

[MAP-107](evidence/RECONCILIATION.md) accounts for all 107 rows. Prior multi-host plan pending P10. ProvidersPlan remains active.

## Rules

One authoritative status row per criterion is in ACCEPTANCE.md. Packet handoffs contain detail. Update both after evidence changes; a packet cannot be VERIFIED if a mandatory row is NOT RUN, BLOCKED, FAIL or STALE. Required DEFERRED work remains incomplete.
