# Source evidence

## Repository baseline

- Repository: [spore310/AHP](https://github.com/spore310/AHP).
- Latest relevant branch refreshed for this task: `feature/ahp-v1`.
- Immutable source: [`6e9aab27a6ebc315b017558954d0c59eb533ea0f`](https://github.com/spore310/AHP/commit/6e9aab27a6ebc315b017558954d0c59eb533ea0f).
- Local uncommitted work is outside this remote review until P00 records it.

## Implementation and proof sources

| Source | What was inspected |
| --- | --- |
| [Host types](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/types.ts) | Modes, identities, configuration and lifecycle contract |
| [Host composition](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/server/helpers.ts) | Authority acknowledgement, readiness, activation/watch/drain/stop and shared sequence |
| [Topology capture](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/topology/helpers.ts) | Configuration validation, claim and provider IDs |
| [Namespace helpers](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/namespace/helpers.ts) | Canonical naming and schema mapping |
| [Admission](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/admission/helpers.ts) | Host-specific signatures, revisions, expiry, rotation and replay |
| [Router](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/routing/router.ts) | Queued guard loss, root fanout/unsubscribe, owner lookup, list limits/cursors and failure handling |
| [Relay listener](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/routing/listener.ts) | Peer proof/membership check before async caller setup |
| [Link](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/routing/link.ts) · [Order gate](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/helpers/routing/order.ts) | Request uncertainty, reply holds, bounded queues and ordering |
| [Security types](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/websocket/helpers/security/types.ts) · [Setup](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/websocket/helpers/security/helpers.ts) | Initial authority and currentness capture |
| [Connection](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/websocket/helpers/connection.ts) | Final socket/context guards and settlement boundary |
| [Protected native views](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/websocket/helpers/ahp/helpers/views/helpers.ts) | Producer guards, subscription generation, fromSeq and cleanup |
| [Session views](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/sessions/helpers/views/helpers.ts) | Canonical proofs, 128-row basis bound and protected cursor lifetime |
| [Authorization types](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/authorization/types.ts) · [Evaluator](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/authorization/helpers/evaluate/helpers.ts) | Freshness scope, canonical registry stamps and invalidation |
| [Work views](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/work/helpers/views/helpers.ts) | Work proof and pending-output lifetime |
| [Sequence](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/sessions/helpers/sequence/helpers.ts) | Shared reservation versus local allocator |
| [Recovery](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/sessions/helpers/recovery/helpers.ts) | Restore/transfer/retry and provider compatibility |
| [Durable contracts](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/persistence/helpers/durability/types.ts) | Membership/coordination and authority revision interfaces |
| [PostgreSQL ownership](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/persistence/helpers/adapters/postgres/helpers/ownership/helpers.ts) | Lease/epoch/authority fence, renewal, outbox cursor and cleanup |
| [PostgreSQL coordination](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/persistence/helpers/adapters/postgres/helpers/coordination/helpers.ts) | Membership lookup, transfer/adoption, revocation and shared sequence |
| [Migration 0005](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/database/migrations/0005_host_coordination.sql) | Namespace, member, owner, outbox and migration guards |
| [Router tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/router.test.ts) · [Race tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/races.integration.test.ts) | Existing coverage and missing queue/resource-currentness cases |
| [Lifecycle tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/lifecycle.integration.test.ts) · [Configuration tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/configuration.test.ts) | Topology/readiness/stop/configuration proof scope |
| [Ownership tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/ownership.integration.test.ts) · [PostgreSQL host tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/persistence/adapters/postgres/hostCoordination.ts) | Revision invalidation versus actual grant-removal distinction |
| [Public client tests](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/tests/host/clients.integration.test.ts) | Pinned SDK integration and view lifetime regression base |
| [Membership generator](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/examples/host/membership.ts) · [Host process](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/examples/host/node.ts) | Credentials, trusted configuration, control listener and shutdown |
| [Distributed pods](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/examples/host/kubernetes/distributed.yaml) · [Replicated pods](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/examples/host/kubernetes/replicated.yaml) | Stable IDs, instance UIDs, per-host mounts, probes and rollout |
| [Manifest](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/package.json) | Pinned toolchain/dependencies and validate command |

## Plan/documentation evidence

- [Prior H9 results](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/plans/host/AHP_Multi_Host_Plan/handoffs/H9.md): reported 1,741 tests, 16 Compose checks and 10 pod checks; historical, not rerun here.
- [Prior decisions](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/plans/host/AHP_Multi_Host_Plan/DECISIONS.md): D01–D08; D04's current acknowledgement/queued-output boundary needs explicit supersession.
- [Host README](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/src/host/README.md) and [multi-host guide](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/guides/multi-host.md): current declared behavior/limits.
- [PostgreSQL guide](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/guides/postgresql.md): four-migration setup drift; ignored-runner fallback.
- [Plans index](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/plans/README.md), [archive index](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/archive/README.md), [ProvidersPlan](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/plans/ProvidersPlan.md): retirement scope.
- [Repository rules](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/.agents/AGENTS.md) and [CodingRules](https://github.com/spore310/AHP/blob/6e9aab27a6ebc315b017558954d0c59eb533ea0f/docs/CodingRules.md): mode, ownership, styles, evidence and validation.

## Primary external references

- [Kubernetes StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/): stable per-pod identity and workload behavior. It supports the existing name/ordinal configuration approach; it does not replace AHP membership authentication.
- [Kubernetes Pod termination](https://kubernetes.io/docs/concepts/workloads/pods/pod-termination/): endpoint readiness and termination/draining are separate concerns.
- [Kubernetes probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/): liveness/readiness/startup semantics.

These references inform the deployment plan. The exact supported Kubernetes/runtime versions must be recorded by the executing agent, not inferred from a current documentation page.

## Review limitation

The packet author inspected selected source and ran the focused diagnostic. No claim is made that the complete repository or live deployment suites were executed here. All feature acceptance rows start NOT RUN.
