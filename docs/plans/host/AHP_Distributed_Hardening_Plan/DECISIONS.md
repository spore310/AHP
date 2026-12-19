# Decisions and implementation defaults

## Status vocabulary

**Established user intent** is the requested outcome. **Plan default** is the selected implementation direction within that outcome. P00 records a specific API/flow before dependent edits. A local agent may refine ordinary implementation details with source evidence; it may not weaken these requirements, silently add infrastructure or treat an unresolved security boundary as completed.

| ID | Status | Decision | Record before |
| --- | --- | --- | --- |
| D01 | Established intent | Keep `@host` and existing capability/module names; single host remains dependency-light | P00 |
| D02 | Plan default | Scale D with unique stable logical host IDs within one explicit namespace; keep one active lease per logical ID | P05 |
| D03 | Plan default | Pre-authorize a bounded set of host IDs/credentials/endpoints for elastic scale within a deployment; no runtime wildcard self-enrollment | P05 |
| D04 | Plan default | Reuse existing security composition with an explicit application-owned authoritative revision/fresh-admission capability; no duplicate policy engine | P01 |
| D05 | Plan default | Hold/reconstruct delivery authority until final public enqueue, with exactly-once settlement and preserved producer cursors | P02 |
| D06 | Plan default | Complete-or-explicit-failure aggregation; membership changes reconcile or reset existing views | P03 |
| D07 | Plan default | Opaque, bounded, authority-bound distributed cursor using stable pagination basis or explicit reset | P04 |
| D08 | Plan default | Single-flight start; terminal stop; operation-level drain; shared sequence contract enforced before startup | P06 |
| D09 | Plan default | New private-protocol capabilities are negotiated/versioned and old incompatible peers fail safely | P01–P03 |
| D10 | Plan default | Existing WebSocket adapter remains default; extend current capacity/diagnostic contracts for byte and host-wide bounds | P06 |
| D11 | Established intent | Production examples use real identity checks, encrypted remote host transport and documented operating limits | P08 |
| D12 | Established intent | Preserve old evidence and carry unresolved criteria forward before retirement; leave unfinished provider milestones active | P00/P10 |
| D13 | Established intent | Coding agent's last message is a high-level chat report of all completed work, checks and limitations | P10 |

## Decisions that must be made concrete in P00/P01

### Application authority and revocation ordering

Name the actual authoritative adapter used by the conformance fixture, the consuming-application obligation, the revision it returns and how an admission is ordered against a change. Reuse `SecurityComposition`, `FreshnessPort`, `InitialAuthoritySource` and restoration hooks before creating a new interface.

Prefer an application-owned durable source in the fixture, independent from the SDK's session ownership tables. If grant changes and namespace revision updates cannot be atomic, define a fail-closed transition or authoritative admission check. A polling invalidation callback plus automatic acknowledgement is not sufficient.

The choice must show: revoked grant persistence after reconnect/restart/transfer; no premature acknowledgement; genuine zero-effect denial with dropped hints; no coupling of the portable SDK to one policy database. Record which application-authority basis each namespace revision requires. If refresh R1 pauses, R2 arrives and R1 completes, that completion cannot acknowledge R2 or reopen R1 rights; its result must be bound to its requested basis and current host lifetime.

### Deferred delivery lifetime and remote output

Choose the smallest internal settlement contract that works for both native and work/tool producers. Document cursor advancement and proof disposal. For remote frames, choose owner-retained proof/revalidation or an equivalent authority-bound mechanism. Demonstrate its final-admission semantics rather than using TTL as proof.

Remote disclosure admission linearizes at the authoritative owner's fresh decision for this specific pending payload, requested after prior buffer/order waits clear. Revocation completed before that decision denies it; a decision completed first may authorize a bounded delivery afterwards. Ingress still checks local connection/subscription identity, cancellation and admission lifetime before enqueue. Test both orders. Cached producer-time permission is preparation, not this fresh decision.

For U1, the producing view retains the exact frame's proof and guard until the ordering gate reports one terminal outcome: delivered, refused, timed out, or closed. The gate owns its queue position and timer while pending; terminal settlement releases these and the producer's retained proof exactly once. A queue admission is not delivery: the producer advances `fromSeq` when the ordering gate accepts the item. An item refused by the retained guard at final enqueue is permanently skipped for that watcher, without redelivery or renumbering. The remote owner-decision mechanism and its authority-bound result are deferred to U4; local proof objects must never be serialized.

### Cursor basis

Choose whether owner/catalogue changes invalidate a traversal or can be continued against a stable basis. Default: explicit reset when the basis cannot remain valid. Explain sort ties, permission changes, transfer deduplication and bounded continuation state. Retain native response shapes.

### Supported scaling capacity

Choose and record the configuration used for the required 10-owner test, including link budget, pool sizes, maximum pre-authorized IDs and rolling replacement overlap. A default limit of eight remote links cannot silently yield an incomplete ten-owner catalogue. Bounds may be configurable; exceeding them must be explicit.

## P00 implementation decisions for this checkout

These decisions describe the work P01–P05 must implement and test. Application authority belongs to the consuming application. The conformance fixture will keep its grants, monotonic application revision, and required namespace-to-application revision association in application-owned PostgreSQL tables separate from SDK ownership data.

- **D04, authority.** The application fixture owns one PostgreSQL transaction for revisioned grant changes and their namespace/source association. Add a coordination adapter transaction hook for the namespace fence where needed. Calling a separately committed public revocation method is insufficient. Prepare with the existing evaluator, then conditionally confirm the exact operation or remote payload against that revision at the authoritative source after all required waits. The confirmed decision is its admission point. On an uncertain outcome, refuse. Keep the existing SDK lock order and ownership fence on durable effects.
- **D04, local disclosure.** Persist a pending authorization for the exact frame and host activation in a short application transaction serialized against the grant writer. Only a confirmed registration may reach the final local enqueue. Recheck local resource, subscription, cancellation and activation there. Settle the registration after enqueue or definite refusal. The writer durably closes new admissions first and reports revocation complete only after all earlier pending registrations have settled or the exact producing process is positively fenced from further enqueue. Database disconnect, TTL, an expired lease and a replacement generation alone cannot prove fencing. Keep ambiguous registrations pending across restart and partition. The consuming app must tolerate delayed revocation completion or refuse this configuration. Test both orderings, including unobserved loss of the registration reply and death of the producing process. This stronger local protocol leaves the separate remote owner-decision contract intact.
- **D04, readiness.** Extend the existing security composition with the distributed capability only for shared protected deployment. Preserve canonical evaluation and initial/restoration interfaces. At acquisition, promotion, revocation, reconnect and restoration, close affected admission until the host obtains the required source basis and withdraws stale authority. Acknowledge only an exact tuple of activation, live lease/member generation, namespace revision and associated source revision. Compare the tuple again when installing the result. An older completion cannot reopen a newer or stopped host. Connection closure alone cannot advance acknowledgement.
- **D05, delivery.** The producing view owns its proof until one terminal settlement. Queueing for ordering is intermediate. Advance its public cursor when the ordering gate accepts the item; a later guarded refusal is permanently skipped for that watcher without redelivery or renumbering. Refusal, close, timeout and cancellation release proof, timer, bytes and queue position once. After ordering clears, ask the authoritative remote owner to decide on the exact pending payload and incarnation. Bind a single-use, deadline-limited result to caller, link, owner and subscription generations. Ingress rechecks those identities and cancellation synchronously at enqueue. Accepted bytes do not establish receipt by the client.
- **D05a, remote owner decision (as built).** The owner keeps, per relayed connection, a bounded process-local entry for every relayed notification it can name, guarded or not; a notification is named by its method, its `channel` or `subscriptionId`, and its numeric `serverSeq`, all fields the frame already carries, so no frame changes and nothing local crosses the link. The entry holds the producer guard and the producer settlement callback and expires after the routing order timeout; at most 1,024 are kept per connection. An ingress item that actually waited in the order gate asks the source link `x-ahp-host/delivery/admit` `{version, method, scope, serverSeq}` before enqueue; the owner consumes the entry (single use), reruns the guard and replies `{version, admitted}`. Missing or expired entry, guard failure, no answer within half the order timeout (so the gate's own stall deadline cannot win the race and end the connection), malformed reply, link loss, or a peer that does not know the request all refuse; the gate then advances without renumbering. After `admitted`, the ingress repeats its own open, security and local guard checks synchronously. The producer is settled exactly once: at the admit answer, at expiry, or when the relayed connection closes. A timed-out admit request does not close the link. Items released without waiting, and notifications with no nameable identity, keep the local checks only. Costs accepted: every sequenced action from another owner waits for the local confirmation, so each costs one admit request and answer on the link; for a relayed notification that never waited, the owner keeps the producer proof until the order timeout (10 s by default) and then reports it as refused although it was sent. Rejected alternatives: an explicit per-notification delivery id (needs a frame change), a settlement message for every relayed notification (doubles relay traffic), and never buffering remote output at ingress (drops valid delayed events, DH02-03).
- **D06/D07, views.** Keep bounded per-owner page positions and a merge frontier in an opaque server-held continuation bound to actor, connection, namespace, query, authority revisions, catalogue basis and member generations. Claim a continuation atomically on use. Sort by modified time descending then public session URI ascending and check resource incarnation and current owner for duplicates. Revalidate all contributing owners, including counts. On a changed basis, owner failure, repeated cursor, exhausted budget or interrupted delivery, release staged state and fail/reset the traversal. Expire idle cursors and clear them at disconnect. For an omitted limit preserve the complete-result contract when within the response byte/work budget and explicitly refuse excess. Bounded explicit pages remain available. Update both protected catalogue projections and the distributed merge.
- **D09, private compatibility.** Authenticate the version/capability in the private handshake before caller setup, stateful attach, initialize or publishing the link. Refuse incompatible peers in both directions. Public SDK fields and standalone setup are outside this extension.
- **D02/D03/D10, conformance envelope.** Pre-authorize ten distinct logical IDs/endpoints, nine remote links per public connection, one rolling replacement at a time and at most two instances per listed ID. A distributed replacement retries after the old lease retires. Replicated standby uses its existing separate path. For the distributed fixture reserve four SDK pool clients, two application pool clients and one retained ownership client per process. Eleven process slots including overlap consume at most 77 clients under that accounting. Reserve an additional 16 for drivers, watchers beyond those pools, migrations and inspection. Check the actual database connection budget and refuse fixture startup below that requirement; measure real usage in P05. These are fixture settings, not new SDK defaults or measured capacity.

The independent P00 reviewer requested explicit initial/promotion acknowledgement, local enqueue lifetime, cursor replay and omitted-limit semantics, old-peer rejection before attach, and replacement/pool accounting. The decisions above incorporate those findings. These contracts still require implementation and runtime proof.

## Rejected shortcuts

- One namespace secret shared as every host identity, wildcard admission or client-selected owner addresses.
- Removing the logical-host lease to let multiple instances write as the same host.
- Renaming durable namespaces, generating host identity from each random process startup, or using application names as user permissions.
- Calling `acknowledgeAuthority` immediately after closing sockets and calling that durable grant revocation.
- Rechecking only initial connection authorization for buffered resource output.
- Reusing a deferred guard after its producer disposed the proof, or treating an advanced cursor as a substitute for final authority checks.
- Raising 128/1,000/8 limits without fixing paging/completeness and capacity accounting.
- Retrying unknown-outcome mutations, reporting partial owner data as complete, or swallowing final cleanup failures.
- Adding a broker, control-plane service, scheduler, Kubernetes operator or model runtime to solve this scope.
- Marking historical PASS rows as new proof, or archiving unfinished provider milestones.
