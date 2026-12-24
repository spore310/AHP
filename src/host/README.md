# Host

`@host` composes one Agent Hosting Protocol host: the session factory, the AHP
binding, the WebSocket transport, optional agent work, and the topology the
host runs in. `createAHPServer` is the only server factory.

Without a `topology` option the host behaves exactly as the single-process
host always has: no membership, no probes, no routing and no coordination
beyond the durable store's own ownership lease.

## Files

| File | Responsibility |
| --- | --- |
| `index.ts` | Public surface: `createAHPServer`, topology and admission types, namespace helpers, routing primitives and constants. |
| `types.ts` | `AHPServerOptions`, `AHPServerHandle`, `HostTopologyOptions`, `HostRoutingOptions`, `HostStatus` and agent-work options. |
| `constants.ts` | Namespace scheme, internal protocol version and headers, probe paths, lease and routing defaults. |
| `helpers/server/index.ts` | Entry point for the server factory. |
| `helpers/server/helpers.ts` | `createAHPServer`: validates composition, wires sessions, binding, transport, routing, lifecycle phases, probes, drain and shutdown. |
| `helpers/work/index.ts` | Entry point for hosted work composition. |
| `helpers/work/helpers.ts` | Composes work authorization, exact agent mappings, lease-loss handling and private tool guards. |
| `helpers/topology/index.ts` | Entry point for topology capture. |
| `helpers/topology/helpers.ts` | `captureHostTopology`: resolves mode, namespace and instance identity, rejects unsafe combinations and builds the storage membership claim. |
| `helpers/namespace/index.ts` | Entry point for namespace identifiers. |
| `helpers/namespace/helpers.ts` | Canonical namespace identifiers: slug validation, formatting, parsing, default resolution and the derived schema name. |
| `helpers/admission/index.ts` | Entry point for host admission. |
| `helpers/admission/types.ts` | `NamespacePolicy`, `HostCredential`, proof claims and the `HostAdmission` contract. |
| `helpers/admission/helpers.ts` | `createHostAdmission` and `generateHostCredential`: trusted policy capture, Ed25519 proofs, validity windows, revocation and replay refusal. |
| `helpers/routing/index.ts` | Entry point for host-to-host routing. |
| `helpers/routing/types.ts` | `HostLink`, `HostLinkFactory`, router options and the forwarded-handshake shape. |
| `helpers/routing/link.ts` | `openHostLink`: one bounded JSON-RPC link to another host over WebSocket, with deadlines and in-order frame handling. |
| `helpers/routing/listener.ts` | `createRelayListener`: the internal endpoint that admits relayed connections after verifying the sending host and the original caller. |
| `helpers/routing/router.ts` | `createHostRouter`: resolves a session's owner, forwards requests, merges catalogue views and feeds the order gate. |
| `helpers/routing/order.ts` | `createOrderGate`: releases notifications from several owners in ascending namespace sequence. |

## Identities

These terms are distinct and are never substituted for one another.

| Term | Meaning |
| --- | --- |
| `host` (option) | Network interface the public listener binds. |
| `topology.hostId` | Stable logical host name, such as `support-app`. Replicas share it. It equals `sessions.durability.hostId`. |
| `topology.instanceId` | One running process. Defaults to a random value. It is never a credential. |
| Membership generation | Store-assigned value, unique per join. A restarted instance never reuses one. |
| Host namespace | Application-chosen scope that a logical store, its hosts and its sessions belong to. |
| Policy namespace | `NamespaceRef` in `@authorization`: a grouping of admitted policy definitions. Unrelated to host namespaces. |
| Security domain | `domainId` of principals and resources. Unchanged by topology. |
| Ownership epoch | Fencing counter of a logical host's lease. Advances on every activation and on adoption. |
| Session ownership epoch | Counter on one session that advances when its owning host changes. |

Session incarnations, connection generations and work execution epochs keep
their existing meanings in `@sessions`, `@websocket` and `@work`.

## Namespaces

A namespace identifier has one canonical form:
`ahp-namespace:<application>/<name>`. Both segments are lowercase slugs of at
most 63 characters. Validation never rewrites its input, so two different
strings cannot become one identity.

- With no namespace option the host uses `ahp-namespace:<hostId>/default`.
- `namespace: "production"` expands under the host's own name.
- `namespaceId` is used verbatim, which is how different host names share one
  namespace.
- Supplying both, or any non-string value, is rejected.
- A host name that is not a slug needs an explicit `namespaceId`. An existing
  opaque durable host identity is never turned into a slug.

One public connection belongs to the namespace of the host it reached. A
process that serves several namespaces runs one `createAHPServer` per
namespace, each with its own endpoint, store and security composition.

A namespace's logical store is bound to it on first use. PostgreSQL stores use
one schema per namespace; `namespaceSchemaName` derives it. A host configured
for another namespace cannot acquire the store.

## Topology modes

| Mode | Store | Behaviour |
| --- | --- | --- |
| `single` | Exclusive | One host. Admission is optional. Storage is optional. |
| `replicated` | Exclusive | Replicas share `hostId`. One holds the lease; the others wait as standbys. |
| `partitioned` | Exclusive | One host serves one explicitly named namespace. |
| `distributed` | Shared | Several host names are active. Each session has exactly one owning host. |

`captureHostTopology` rejects, before any listener exists: a mode other than
`single` without durable storage or admission; `partitioned` without an
explicit namespace; routing outside `distributed`; `distributed` without
routing or protected connection setup; a host name that differs from the
durable host identity; a policy for another namespace; and an advertised
endpoint the policy does not list.

Only one instance of a host name is active at a time, in every mode. In
`distributed` mode a second instance with the same `hostId` is refused while
the first is live; only `replicated` mode waits as a standby. Scale out with
distinct host names.

The policy must permit a host to `serve` before it can start, and
`transferSession` refuses a target the policy does not permit to serve.

## Admission

Membership policy is application configuration and the only root of trust. A
`NamespacePolicy` lists each member host, its public verifiers, optional
validity windows, an instance limit, permitted infrastructure operations and
the exact internal endpoints it may advertise. Every member is configured with
the same policy and its own secret.

- A host credential is an Ed25519 seed. Only its host holds it, so no member
  can impersonate another.
- `revision` orders configurations. The store records the highest revision and
  its digest. A lower revision cannot join. A different policy with the same
  revision is refused. A higher revision supersedes, and members still on the
  older one are fenced at their next transaction or heartbeat.
- The digest also covers `admission.configuration`, so application settings
  that every member must share, such as work kinds and capacity limits, cannot
  differ within one revision.
- Rotation lists an old and a new verifier with overlapping windows. A
  credential function is read on every use. PostgreSQL records the selected key
  ID on the next renewal of that generation. The example process reloads its
  own mounted secret at most once per 250 milliseconds.
- `revokedCredentialIds` refuses a credential. A host whose own credential is
  expired or revoked cannot start. If its credential expires without a valid
  replacement, an active host withdraws admission and shuts down.

A verified host is an infrastructure fact only. It carries no user, agent,
role or session authority.

## Lifecycle and probes

`status()` reports the phase: `idle`, `starting`, `standby`, `recovering`,
`active`, `draining` or `stopped`.

- In every mode except `replicated`, `start()` acquires ownership, restores
  owned sessions, then binds the listener.
- In `replicated` mode `start()` binds the listener first and resolves while
  the instance may still be a standby. Activation continues in the background.
- Concurrent and repeated `start()` calls share one startup result. Once shutdown
  begins, `start()` rejects; `stop()` waits up to 5,000 ms for an in-flight
  activation and reports a timeout or lease cleanup failure. A lease acquired
  after the timeout is still released, but a later release failure cannot be
  included in the already-settled stop result. Shutdown reports unresolved
  tool executions (provider and remote combined) after the tool drain budget,
  and unresolved remote delivery-admission requests at the end of cleanup.
  A delivery request's local lifetime is not proof that remote settlement has
  completed; these counts do not cover every kind of pending work.
  `toolExecutionStats()` retains the separate execution counts.
- With a topology, the public listener answers `GET /livez`, `/startupz` and
  `/readyz`. A standby and a recovering host are alive and unready. Only a
  stopped host fails liveness.
- A host that loses its database ownership connection stops, in any phase,
  because it can no longer prove membership or ownership.
- Upgrades are refused with `503` unless the host is ready.
- Losing ownership, an expired membership lease, or a superseded policy
  revision stops the host. A supervisor starts a fresh instance.
- Once draining starts, newly dispatched public and relayed operations are
  refused with JSON-RPC `-32603`, `Routed request unavailable`. Internal
  `x-ahp-host/` operations remain available for host coordination: existing
  relay links use private sync, unsubscribe and delivery-admit requests to
  settle or clean up earlier work, and agent attachment shares that private
  protocol. The exemption covers the prefix rather than a partially verified
  subset. New public WebSocket upgrades are refused with HTTP 503.
- `drain()` reports unready and marks the member draining. Distributed hosts
  hand sessions sequentially to active, capable peers by default, spreading
  them round-robin. `drain({ handOver: false })` opts out;
  `drain({ transferTo: "host-id" })` overrides the opt-out and selects one
  target using the local snapshots without a start deadline. If drain starts
  before acquisition returns, the host has no installed coordination handle:
  it skips hand-over and stops, releasing any lease that arrives later. Single
  and replicated hosts keep their existing behavior.
- The optional `handOverDeadlineMs` automatic hand-over start deadline defaults
  to 20,000 ms and accepts integer values from 1 through 300,000 ms. Once
  reached, no more transfers start; an in-flight transfer is awaited, so the
  hand-over can exceed the deadline by that one transfer and its store write
  wait. Membership, catalogue reads, and shutdown are also awaited outside
  this bound. Refusals are diagnosed and leave ownership unchanged: if a
  selected peer leaves before accepting a session, that session remains owned
  by the draining host. A lost commit acknowledgement can instead leave the
  outcome unknown. No session is retired. A process killed mid-transfer leaves
  an atomically committed or rolled-back ownership transaction; rolled-back
  sessions remain owned by the departing host.
- A fenced or stopped host does not start another drain transfer; a transfer
  already started can still settle. Clients of moved sessions may need to
  reconnect and subscribe again.
- `stop()` and `drain()` are idempotent.

## Routing

In `distributed` mode a request for a session that another host owns is
forwarded to that owner over an internal link and the reply returns on the
caller's original connection.

- The owner is read from the store. Aggregation includes only active members
  with policy-allowed endpoints on the current policy revision; other members
  are omitted by design.
- The ingress signs a proof for that exact destination and binds the
  caller's original handshake headers into it.
- The owner verifies the proof and checks the sender's exact member generation
  before and after authenticating the original caller. If the sender leaves
  during caller setup, the owner releases the prepared caller and refuses the
  connection.
- The owner consults the membership store before dispatching each relay request
  or notification, and again when a request handler finishes. Relayed durable
  writes also check the sender generation in their receiving lease's mutation
  fence. A custom shared storage adapter supplies `withSender` for this path. Unsolicited
  outbound notifications use synchronous checks of the prepared caller, local
  host lifetime and credentials. A sender generation change becomes visible to
  that path when a membership check detects it.
- Custom admission implementations used with `createRelayListener` must
  implement `isCredentialCurrent(hostId, credentialId)`. The built-in
  implementation checks the validity window of the credential in the original
  proof, including during overlapping key rotations.
- A relayed connection is served by the unwrapped method table, so a request
  is forwarded at most once.
- `x-ahp-host/*` methods exist only on the internal listener.
- A definite refusal triggers one fresh owner lookup and at most one retry on
  a new owner. Failure while establishing a link is reported as `Routed request
  unavailable`: the caller's request has not yet been sent. A transport failure
  after the caller's request left the process is reported as an unknown outcome
  and is never retried.
- Sticky call, continuation and subscription IDs are bound to the link that
  produced them. When that link closes, those IDs no longer select its host;
  subsequent requests follow ordinary routing rules.
- Each link has a bounded pending table and one deadline per request. A
  missed deadline closes the link.
- When an owner's link closes while a caller holds a subscription through it,
  the caller's connection is closed so it reconnects and reconciles. The same
  happens when the link closes before a subscription's answer has been handed
  to the caller: the answer is dropped, never delivered for a subscription
  that no longer exists on the owner.
- `initialize` subscriptions, `subscribe`, `listSessions` and the root
  session count are merged across owners. Each owner filters by its own
  current authority first. An unavailable owner, exhausted link budget, or malformed
  owner page fails a distributed list with `Routed request unavailable`, rather than
  returning a partial result. A root subscription fails with the same error if an
  eligible owner cannot subscribe; the local root and attempted remote subscriptions
  are removed. If an initialization subscription batch fails, the original error is
  sent before the connection and its owner links close; the caller must reconnect and
  initialize again. Root unsubscribe uses an acknowledged private request to each
  participating owner. Failed cleanup closes the connection for reconciliation and
  can prevent an error reply. Held root notifications from the previous subscription are discarded.
  The shared-host sweep checks existing root subscriptions against fresh eligible membership every
  2,000 ms; if the owner set changed, it closes the connection so the client can reconnect and
  rebuild its view. Detection takes at most one sweep period plus a membership read when the read
  succeeds and root operations are not in flight. In-flight root operations finish first; a failed
  read leaves connections unchanged and is retried on the next sweep. A distributed host stays
  unready until its first membership read for the current generation succeeds; a failed initial read
  is retried by the sweep. No root reconciliation read is made when there are no root subscriptions.

Distributed `listSessions` with more than one eligible owner re-lists each owner
completely on every page and compares the caller-visible results and member
generations. The ingress retains a sorted snapshot behind an opaque, single-use
cursor; changed results or membership, owner failure, expiry, replay or use on
another connection reset the traversal with `Cursor expired`. Cursors expire after
30 seconds, are limited to eight per connection and 1,024 per host, and are cleared
on disconnect or by the existing reconciliation sweep after expiry. At the host-wide
cap, a new traversal fails with `List budget exceeded; use an explicit limit` rather
than evicting another connection's cursor. If multiple owners list the same session,
the router uses a fresh coordination location lookup to select the current owner's
row; an unavailable or inconsistent location fails the first page with `Routed request
unavailable` and resets a continuation with `Cursor expired`. A change in that
selection also resets the continuation.
Each owner enforces its 1,024-visible-row complete-list budget after authorization;
hidden catalogue rows do not consume it. Owner scans stop authorizing further rows
after their five-second deadline; unsettled work retains an admission slot. The merged snapshot is
limited to 4,096 rows. Exceeding a budget returns an explicit error, never a
truncated list. If there are no eligible remote owners, the router delegates
pagination unchanged to the local owner. Every routed page also reads the distinct
owners of non-retired durable sessions and fails with `Routed request unavailable`
when any owner did not contribute, or the owner set reaches 1,025 entries. Active
owners' authorized pages remain authoritative even when they are empty. This costs
one additional coordination-store query per page; the PostgreSQL query can use the
partial `sessions_owner_host_idx` but may scan non-retired session index entries.
Each contributing host also checks its durable owned sessions against its local
runtime catalogue and refuses the list while an owned session is missing. This
uses pages of 64 durable rows, up to 4,096 rows per host. A host owning more
than 4,096 sessions cannot serve a distributed list; the list returns JSON-RPC
error `-32603` (`Routed request unavailable`). Root snapshots and
count updates apply these checks too; each count refresh also requests an authorized
complete page from each remote owner and resets the connection on failure. Routed
lists and root snapshots read the namespace catalogue version before and after
aggregation. Any catalogue change anywhere in the namespace, even unrelated to
the list, can trigger up to two retries, then JSON-RPC error `-32603` (`Routed
request unavailable`).
Count refreshes also bracket their checks with the version; if their cached counts
cannot be reconciled safely, or the version changes during the refresh, the watcher
connection resets and the client must resubscribe for a fresh snapshot. An ordinary
transfer resets root-count watchers. An ordinary local count change can continue when the remote authorized page counts still match.
Each attempt uses at least two small version reads (one additional verification
read); a changed continuation digest or held remote count may need another read. The previous ingress
owned-set fingerprint recheck is removed. The ingress still performs one owned-session
completeness scan inside each attempt, in addition to the pre-dispatch scan; each
remote owner's runtime completeness check remains. Every catalogue change in a namespace updates
one counter row, so concurrent catalogue writes contend on that row. Listings may
use membership up to two seconds old; a joining owner is picked up within that window, and the existing
reconciliation sweep resets root watchers when membership changes.

`routing.tls` makes the internal listener a TLS listener and
`routing.clientTls` sets what this host trusts when it dials another member.
With `admission.requireTls`, a `ws:` endpoint in the policy and an internal
listener without TLS are refused at construction. A link whose certificate
cannot be verified is never opened: the caller's request is not sent and the
caller receives the generic routing error.

Agent presence stays with the host that owns the socket. The ingress attaches
that presence to the owner for the relayed connection. The owner accepts it
only when the caller it authenticated is that agent and the claimed execution
epoch equals the durable registration's current one.

Work requests are routed by their session locator or work identifier. A work
request that names only a non-session resource is handled locally.

## Ordering

In a shared namespace the store allocates every native sequence value, so a
later allocation on any host is greater than every earlier one. A host
obtains its values inside its ordered write slot. Distributed hosts reject
`sessions.sequence` and `sessions.nextServerSeq` during construction, before
startup, with `TypeError: Invalid host topology: distributed mode does not support custom session sequence allocation.`
Single and replicated hosts retain custom sequence injection. A future
verifiable shared-allocation capability could permit distributed injection;
no such capability is currently supported.

A connection that has a link to another owner passes actions through an
order gate. An action is released only after every other source confirms it
has already sent everything it committed, and no other source holds a lower
value. No action is renumbered. This ordering is connection-wide, not per session:
an earlier held action from one owner delays later actions for other sessions on
the same connection. A source that cannot confirm within
`orderTimeoutMs` (10 seconds by default) ends the connection. Each gate holds at most
1,024 notifications and 2 MiB of serialized notification bytes; exceeding either
limit closes the connection and discards held notifications. In addition,
`transportLimits.maxRetainedBytes` bounds native-view and routing gate bytes
across this host (64 MiB by default). The connection adding an excess is closed;
other connections remain active. `status().retainedBytes` reports the total and
`capacityExceeded` diagnostics identify the exceeded connection or host bound.

A notification from another owner that waited in the gate is sent only after
that owner answers the private request
`x-ahp-host/delivery/admit` for that exact notification. It is named by its method,
its `channel` or `subscriptionId`, and its `serverSeq`; a root catalogue row
(`root/sessionAdded`, `root/sessionSummaryChanged`) has no `serverSeq` and is
named by its method and a SHA-256 digest of its serialized parameters. The owner keeps a
bounded entry per relayed notification (at most 1,024 per relayed connection,
expiring after `orderTimeoutMs`), reruns the producer's guard and answers once.
A missing or expired entry, a refusal, no answer within half of
`orderTimeoutMs`, a malformed answer, a lost
link or a peer that does not know the request all mean the notification is not
sent; later notifications keep their sequence values. Notifications that did
not wait, and other unsequenced notifications (a work reset, a tool cancellation
or assignment change), are sent on the local checks alone.
For a relayed notification that never waited, the owner holds the producer's
proof until the entry expires.
Every sequenced action from another owner waits for the local confirmation, so
each one costs one such request and answer on the link.

A routed subscribe reply is not rechecked with the owner: a reply sent before
the caller's access was removed can still arrive once. When the owner processes
the removal, it closes the relayed connection and the ingress resets the caller,
so no later output arrives.

A confirmation waits behind that owner's in-flight relayed request on the
same link and behind its ordered writes, so one slow request on an owner can
delay, and after the timeout disconnect, callers that also receive from other
owners.

As a final check, an action whose value is not above the last one sent on the
connection is never delivered. The connection is closed and the caller
reconciles from snapshots.

A notification held by the gate is admitted by its producer's final guard at
the moment it is produced. On release only the connection's current security
is checked again.

## Ownership changes

- `transferSession` withdraws the session locally, then moves durable
  ownership in one transaction. A refused move restores the session locally.
- `adoptSessions` takes over a host's sessions only when its lease is free and
  it has no live member. Only sessions whose provider the adopter declares are
  taken. `adoption: "automatic"` runs this for orphaned owners. After a crash
  the previous owner's membership stays live until its lease expires, so
  adoption and a restart with the same instance identity wait that long.
- A transfer validates its target before anything is torn down. If it fails
  after the local withdrawal, the session is restored on its owner.
- Retirement and transfer exclude each other. A session whose retirement has
  started is not moved, and a session that is being moved is not retired
  until the move ends. A retirement that started always completes.
- A transfer whose acknowledgement is lost rejects. The store decides the
  owner: if it committed the move the new owner restores the session,
  otherwise the previous owner does. The caller reads the location to learn
  which.
- A restore callback that exceeds `callbackDeadlineMs` suspends the session
  on its owner. A result that arrives later is disposed and publishes
  nothing. The next reconciliation or restart tries again.
- A distributed host reconciles what it owns with what it serves every two
  seconds after a failed restoration, so a transient failure is retried. Each
  session is read again immediately before it is restored, so a session that
  was retired or moved while another one was being restored is skipped. One
  session that cannot be restored does not hold back the others.
- A transfer that fails restores the session on its owner. If that
  restoration fails too, the reconciliation above restores it.
- A reconciliation pass announces every session it restored, even when it
  ends with a failure for another one. A restoration interrupted by a storage
  failure leaves nothing half built behind, so the next pass tries it again.
- A transfer holds the host's write slot only while it withdraws the session.
  Releasing provider handles and the durable move run outside it, so a slow
  provider does not delay other sessions' writes.
- The receiving host restores a session from durable facts and fresh
  restoration approval. No grant, proof or handle is copied.
- Distributed mode requires `security.initialAuthority.prepareNamespace`.
  The host supplies its namespace, revision, logical ID, instance and member generation.
  The application stages its source revision and returns a synchronous `install`
  and an authoritative `confirm` for connection setup and each incoming method.
  The host checks the live member and revision again before installation.
  Acquisition, including promotion, and subsequent refreshes keep the store fence
  closed until that installation succeeds. A superseded refresh loses its right
  to install. Failed refresh on a running host is retried by reconciliation.
- `revokeNamespaceAuthority` advances the SDK fence. An application with mutable
  grants must order grant changes and the associated namespace revision together.
  The PostgreSQL example stores separate service and review-role grants. A caller
  whose review role was withdrawn can still authenticate. Each host removes its
  affected canonical bindings before acknowledgement and filters restored bindings
  through the installed source revision.
- The example registers the encoded bytes of each JSON-RPC reply with the application
  store. Withdrawal waits for earlier registrations to settle after enqueue or
  definite refusal. An unknown registration or settlement can keep withdrawal pending
  until the supervisor observes the exact sender exit. This reply path does not
  cover unsolicited notifications buffered by the distributed order gate.
- Signed host proofs use version 2. Both ends of a private link must support
  that version before caller setup. A host checks its own credential during
  dispatch and on a timer, including when established connections are idle.

## Limits

- Hostile-member isolation is out of scope. Members of a namespace share a
  store and are trusted components of one deployment.
- A caller's handshake credential is forwarded to the owning host.
- Forwarded handshake headers are limited to 8 KiB encoded.
- The WebSocket adapter is the only link transport provided.
- Work reads by child resource resolve its canonical session owner. Work submissions
  resolve every scope entry and reject scopes spanning owners; unresolved entries
  are left to the selected owner's normal validation (or the local handler when
  no entry resolves). These routing lookups do not grant access. A request forwarded
  to another host can take longer than a local answer. A submission spanning owners
  is rejected like an unavailable selection.
- Sessions are not rebalanced automatically.
- A provider must be able to restore a session on another host for transfer
  or adoption to succeed. A failed restoration suspends the session.

## Related documentation

- [Multi-host guide](../../docs/guides/multi-host.md)
- [Persistence](../persistence/README.md)
- [WebSocket transport](../websocket/README.md)
- [Multi-host plan and acceptance](../../docs/plans/host/AHP_Multi_Host_Plan/README.md)
