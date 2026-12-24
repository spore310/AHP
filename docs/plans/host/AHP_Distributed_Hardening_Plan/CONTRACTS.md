# Contracts to preserve and strengthen

These are target requirements for this hardening effort. Current behavior is separately recorded in [CURRENT_STATE.md](CURRENT_STATE.md). Reuse existing exported names and capability boundaries. New internal state is justified only when it owns a necessary lifetime or invariant.

## 1. Capability ownership

| Owner | Responsibility |
| --- | --- |
| `@host` | Composition, host authority lifetime, topology, owner routing, distributed aggregation and lifecycle |
| `@authorization` | Canonical resource/binding identity, evaluation, currentness and least privilege |
| `@sessions` | Session lifecycle, resource graph, recovery, action sequence and authorized native views |
| `@persistence` | Portable durable contracts, namespace scope, membership/ownership fencing, transactions and outbox |
| `@websocket` | Connection setup, request/reply settlement, wire validation, transport queues and socket boundaries |
| `@work` / `@agents` | Work authority, exact agent registration, execution epochs, quotas and work subscriptions |
| `@tool` | Tool execution, caller/executor separation, negotiation, leases and cleanup |
| Consuming application | Authentication, authoritative policy/grant source, namespace policy, provider placement/recovery and deployment credentials |

Extend these owners. No new scheduler service, duplicate authorization registry, broker, cluster runtime, server-side model execution or mandatory Kubernetes dependency.

## 2. Identity and horizontal serving

Keep the existing namespace format and durable identities. Do not rename `hostId`, introduce a competing `hostName` identity, or treat pod UID as a credential.

- A: single host remains the default, without required PostgreSQL, membership credentials or internal routing.
- B: instances share one logical `hostId` and have different `instanceId` values; one active owner, healthy standbys.
- C: applications choose distinct namespaces; identical public resource identifiers remain isolated.
- D: multiple logical `hostId` values share one explicit namespace; each session incarnation has one current authoritative owner.
- Kubernetes pod names/ordinals may supply stable logical IDs; pod UIDs supply replacement instance IDs. Prefix generation is a configuration convenience, not authorization.
- Scaling within a pre-authorized set of logical IDs must not require changing a namespace policy revision for each replica-count change.
- Unlisted IDs, namespace substitution, credential mismatch, excess instances and unsupported endpoints fail closed.
- Increasing active owners distributes new connections/new sessions. Existing sessions move only by explicit transfer or configured orphan adoption; automatic rebalancing remains out of scope.
- Adding replicas with the same logical host ID is not an active-active implementation. Do not remove the existing logical-host lease to pretend it is.

## 3. Distributed application authority

Retain the existing evaluator. `FreshnessPort` explicitly does not currently promise distributed revocation; no implementation may silently assume it does.

For distributed mode, define how the consuming application's authoritative grant/policy source yields current state and a revision across processes. Prefer extending existing identity, bindings, freshness, initial-authority and restoration contracts. Add the smallest optional capability only if those contracts cannot express the necessary revision/fence. A second general policy engine or mandatory SDK SQL grant store is excluded.

Required behavior:

1. An actual permission change is committed to its authoritative source. Every protected admission obtains authority that is current for its defined admission boundary; invalidation events accelerate refresh but are never the sole correctness mechanism.
2. The namespace revision is an invalidation/fencing value. It is not itself a grant, proof that an external source changed, or permission to reinstall old bindings.
3. A host acknowledges a new namespace fencing revision only after stale local authority has been withdrawn and the subsequent-admission path is tied to the application-authority basis required for that revision. Record the exact association: namespace revision and application-source revision are different values. A refresh result is bound to its requested basis and host lifetime; an older result cannot acknowledge a newer observed revision or reopen state withdrawn by it.
4. Delayed refresh keeps affected admission closed. A callback resolving, socket closure, microtask completion or readiness probe is not sufficient evidence.
5. Reconnect, restart, transfer and adoption must obtain fresh authority. Revoked grants must not reappear from startup configuration.
6. Keep namespace membership-policy revision, application authority revision, local evaluator epoch and session ownership epoch distinct.
7. If authority storage is external to coordination storage, document the update/admission ordering. Do not use an unprotected “change grants, then eventually bump a counter” gap. Use authoritative reads/fences or a fail-closed staged invalidation/refresh protocol that covers the transition.
8. Trusted in-process work and tool entrypoints obey the same relevant withdrawal and ownership boundaries as socket entrypoints.

Do not infer distributed correctness from two hosts sharing a JavaScript registry. The acceptance fixture must have independent processes and an application-owned authoritative source.

## 4. Admission, mutation and disclosure boundaries

Define these separately:

| Boundary | Guarantee |
| --- | --- |
| Operation admission | Caller, host, namespace, current owner/incarnation and applicable grants are valid at admission |
| Durable effect | The existing transaction fences ownership and authority in its documented lock order |
| Local disclosure admission | The producer's current resource/permission fence and subscription/connection identity are checked synchronously at the final local enqueue boundary |
| Remote disclosure admission | After prior buffering/ordering waits are resolved, the authoritative owner makes a fresh decision for this exact pending payload; that decision is the remote authority linearization point |
| Ingress enqueue after remote admission | Recheck local connection/subscription generation, cancellation, owner/link binding and the single-use admission lifetime; a delivery admitted before a later revocation may finish within that lifetime |
| Bytes accepted for transport | No claim that revocation recalls bytes already admitted/enqueued for delivery |

An operation correctly admitted before revocation may commit under the existing ordering contract. A response/notification whose separate disclosure admission occurs after the applicable revocation is withheld. A remote disclosure admitted before that revocation may finish afterwards, subject to its bounded lifetime and final ingress identity/cancellation checks. Tests must inspect both persisted effects and public output; suppressing the reply does not prove a forbidden mutation did not happen.

There is no atomic transaction spanning an external policy system, PostgreSQL and a TCP socket. For remote output, revocation completed before the authoritative owner's fresh disclosure-admission decision must defeat it. Test the complementary order too: a decision completed first may authorize one bounded delivery even if revocation follows while the reply is in transit. Do not promise that every revocation completed before physical ingress enqueue defeats a previously admitted remote delivery. That stronger contract would require an additional pending-delivery/revocation-completion protocol with explicit partition behavior and is not this plan's default.

For remote output held at ingress, connection/link liveness alone cannot prove resource authorization. Preserve an owner-side pending delivery/proof or a narrowly scoped internal revalidation mechanism, bound to the payload, namespace, actor, resource incarnation, owner/member generation and subscription generation. Request the fresh owner decision only after prior ordering/reply holds have cleared and ingress is ready to deliver; merely renaming the producer's original enqueue decision is prohibited. Bind the result to a single pending payload and a bounded lifetime. If another substantial wait is introduced or that lifetime expires, cancel/revalidate instead of retaining permission indefinitely. At enqueue, ingress rechecks its local generation, cancellation and owner/link binding. No serialized callback, WeakMap receipt or caller-provided claim becomes authority. If a required freshness check cannot finish, fail closed.

Internal delivery control may be batched within a proven shared fence, but a short TTL or signed old decision alone is not fresh permission. Version the private protocol as necessary; never silently weaken guarantees to interoperate with an older peer.

## 5. Pending output is an owned lifetime

A successful enqueue is not the same event as successful public delivery.

Preserve public APIs where feasible and extend internal transport/view contracts together. Every pending delivery has one owner and a terminal outcome: delivered, refused, cancelled or failed. That owner releases retained proofs, payload bytes, timers and completion callbacks exactly once.

- Capture subscription generation and resource incarnation when creating the delivery.
- Preserve or reconstruct valid proof state until final admission; do not release it merely because an intermediate queue accepted the message.
- Advance the appropriate public-delivery cursor only at the agreed completion point, while retaining per-source FIFO and native `serverSeq` order.
- A later unsubscribe/resubscribe must not revive an old queued delivery.
- A denied/cancelled item must not leave the order gate waiting forever or make an unrelated authorized item disappear.
- Replies, initialization snapshots, root counts, catalogue rows/cursors, native actions, work events and tool outputs all need the applicable final guard.
- Preserve positive-path tests: valid delayed messages arrive once, and snapshot-before-notification ordering still holds.

An internal contract sketch, to adapt within existing owning files rather than expose as an unnecessary new public API:

```ts
// ./src/websocket/types.ts — target internal semantics, not an implemented API.
type DeliveryOutcome = "delivered" | "refused" | "cancelled" | "failed";

interface PendingDelivery {
  // Freshness preparation may await the owning authority.
  prepare(signal: AbortSignal): Promise<void>;
  // Last synchronous checks cover the prepared fence and current local identity.
  current(): boolean;
  // Runs exactly once, including every timeout/close/cancellation path.
  settle(outcome: DeliveryOutcome): void;
}
```

The actual implementation may use existing settlement hooks instead. The contract and tests matter; this sketch is not permission for a wholesale transport rewrite.

## 6. Routing and subscriptions

- Owner selection resolves canonical namespace-scoped identity. A child resource resolves through its stored session relationship. Client-supplied owner IDs/endpoints are never trusted.
- Sticky call/continuation/subscription IDs are bound to the correct connection, namespace, owner generation and resource incarnation, with bounded cleanup.
- Requests are forwarded at most once. Preserve definite refusal versus uncertain transport outcome. Never retry a mutation merely because a socket failed or an application error happened after an effect.
- Unsubscribe covers all owners that participated in the logical subscription. Partial cleanup closes/resets the affected logical subscription; it is not a successful complete unsubscribe with hidden remote streams.
- A root subscription includes all eligible relevant owners, or fails/resets explicitly. No swallowed owner failure, link exhaustion or changed membership becomes an apparently complete count.
- Membership changes and dropped hints trigger authoritative reconciliation for existing distributed subscriptions. Old-generation links cannot serve a replacement generation.
- Multi-resource operations preserve their defined atomicity. Do not split a mutation across owners unless the existing contract expressly supports it; reject incompatible multi-owner mutation scopes explicitly. Read subscriptions may partition by owner with complete aggregation and cleanup.
- Public clients do not see private routing, delivery permits or host proof fields.

## 7. Distributed pagination

The native `listSessions` response shape and ordering remain compatible with the pinned SDK. Preserve permission filtering before pagination and counting.

A distributed cursor must be issued by the server and bound to its namespace, caller/connection, relevant authority, query, catalogue/membership basis and owner generations. Opaque server-held cursors fit the existing protected-view pattern; authenticated stateless cursors are acceptable only if they establish the same provenance and bounds.

Use a stable frozen basis or explicit invalidation/reset. Rebuilding a mutable global catalogue and applying an old offset is prohibited. A changed owner/catalogue/permission basis that cannot be continued consistently must reject the cursor or require restart; it must not silently duplicate/skip items.

Required properties:

- More than 128 owner rows and more than 1,000 rows remain reachable under the documented supported profile.
- Bound page size, concurrent owner requests, retained cursor bytes/count/lifetime and total request work. Do not hide a total-result cap as exhaustion.
- Use bounded owner pagination and merge state. Avoid repeatedly fetching/materializing every owner's full catalogue for every client page.
- Deterministic tie-breaking uses established public ordering plus exact resource identity; transferred/recreated resources cannot appear twice under stale identities.
- Hidden rows do not affect disclosed counts/cursors. A row becoming hidden before its applicable disclosure-admission decision is withheld; if that invalidates a page/cursor, return the documented reset/failure. The remote admitted-before-revocation rule in section 4 still applies.
- An unavailable owner, link-budget failure, malformed page or non-progressing cursor does not produce a false complete list.
- Root counts and root notifications follow the same authorized completeness contract.
- Permission, membership or owner changes invalidate/revalidate held pages, not just the initial request.

## 8. Host authority, lifecycle and capacity

Combine host credential validity, current namespace policy, exact live member generation and lease with caller authority at protected boundaries. Recheck asynchronous relay setup before attaching and retain host currentness afterwards. Rotation through overlapping valid keys must work; expiry/revocation without replacement must withdraw established admission without needing an HTTP probe.

Make start single-flight or explicitly reject duplicates before side effects; the chosen compatible default is single-flight with a terminal stop. Start/stop/drain races must not install listeners after disposal. Drain closes new operation admission on existing sockets as well as upgrades, lets already admitted work follow its outcome contract, then completes bounded cleanup without retiring durable sessions.

Reuse existing transport capacity controls. Account for frames and bytes across ingress, relay, ordering, pending replies and socket buffers; add host-wide bounds where per-connection multiplication escapes the intended budget. Every limit has a safe overflow outcome and observable counters. Do not “fix” pressure by unbounded limits or silent data loss.

In distributed mode, the shared namespace allocator remains authoritative. Reject incompatible custom local sequence injection before side effects, or explicitly support a verifiable shared allocation capability. Preserve standalone injection where it remains valid.

## 9. Storage, recovery and work/tools

Keep migrations append-only; never edit applied migration 0005 to disguise an upgrade. Preserve stable identities, ownership epochs, lock ordering, unknown-commit handling and namespace isolation.

Transfer/adoption cannot create a second live owner or resurrect old execution rights. Compatibility must cover the provider/driver/type versions needed for recovery; test known incompatibility and the approved suspension fallback. External side effects still require provider idempotency/fencing; database epochs alone do not kill an already-running external process.

Preserve namespace-wide registration capacity, old-epoch lease counting, exact caller/executor distinction, tool negotiation, foreign namespace rejection and bounded outstanding execution accounting. Do not release execution capacity as if remote work stopped merely because a socket closed.
