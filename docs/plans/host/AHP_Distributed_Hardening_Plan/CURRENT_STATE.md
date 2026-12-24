# Current state and review boundary

## Candidate

The branch inventory was refreshed for this request. `feature/ahp-v1` remains at `6e9aab27a6ebc315b017558954d0c59eb533ea0f`; the named `GLM/agentIdentity` and `develop` branches are older. The review covers committed remote source. The user's local staged, unstaged and untracked changes are unknown until P00 inspects them.

The previous multi-host plan baseline was `324fd60634e3d93aa4af59da98263c1cac0deb3b`. Five implementation commits follow it. Rebase this plan's evidence if the local agent finds a newer candidate; do not reset a worktree to manufacture the reviewed tree.

## Established implementation to preserve

| Capability | Current implementation |
| --- | --- |
| Composition | `createAHPServer` is owned by `src/host/helpers/server/helpers.ts`; old WebSocket import compatibility remains |
| Topologies | `single`, `replicated`, `partitioned` and `distributed` in `src/host/types.ts` |
| Names | `host` is bind address; `topology.hostId` equals durable logical identity; `instanceId` identifies one process |
| Namespaces | `ahp-namespace:<application>/<name>`; strict canonical slugs; explicit shared namespace; no silent durable renaming |
| Membership | Trusted `NamespacePolicy`, host-specific Ed25519 credentials, policy revision/digest, endpoint allowlist, instance limits |
| Persistence | `DurableStorage` / `DurableHost` / `HostCoordination` with memory and PostgreSQL adapters |
| Ownership | Logical-host advisory lease plus epoch; session owner and ownership epoch; explicit transfer/adoption |
| Isolation | PostgreSQL adapter instance selects one namespace schema; domain, namespace and resource incarnation remain distinct |
| Events | Identifier-only durable outbox; notifications are hints; transaction-horizon polling and retention reset |
| Routing | Owner lookup, internal WebSocket link, original caller reauthentication, one-hop forwarding, bounded request table |
| Public ordering | Shared sequence allocator by default; per-source ordering gate; descending output closes the connection |
| Deployment examples | A–D Compose stack; single/replicated/distributed Kubernetes examples; public and internal listeners separated |

Source links are centralized in [SOURCES.md](SOURCES.md).

## Current limits that shape the work

- Router catalogue collection stops after 1,000 items per owner and suppresses remote collection errors. The protected owner catalogue separately rejects a basis above 128 rows. Both layers must be addressed; raising one constant is insufficient.
- Distributed cursors encode a connection ID and offset, while protected local cursors retain a proof. A newly rebuilt merged list is not a stable pagination snapshot.
- Root subscription fanout has no matching root-unsubscribe branch. Existing roots are not reconciled with newly joined owners by `router.invalidate()`.
- Work routed solely by a non-session resource is explicitly unsupported today. `keyOf` examines only session locators and the first scope entry, plus work/sticky IDs.
- A held notification loses the producer's final guard. Producer cursor/proof lifetimes make a naive later callback replay insufficient.
- Namespace authority acknowledgement currently follows connection closure, not proof that application-owned durable permissions have been refreshed.
- Credential currentness controls readiness, but it is not a complete authority lifetime for established public and relay connections.
- `start()` has no host-level single-flight guard around repeated coordination subscriptions/timers. This needs a lifecycle regression, not a claim that every repeat necessarily creates two database owners.
- Distributed mode accepts a caller-supplied `sessions.sequence` ahead of the shared allocator. An unconstrained local allocator can violate the documented shared-sequence contract.
- Ordering and link queues have item limits; their aggregate byte/resource budgets need integration with the existing WebSocket transport limits.
- Provider eligibility advertises provider IDs. Recovery checks versions/manifests later; safe placement must either reject known incompatibility before withdrawal or preserve the explicitly documented suspension/recovery path.
- Existing live examples use plaintext internal WebSockets; TLS is tested elsewhere. The production example needs real encrypted process/pod proof.
- The PostgreSQL guide still lists four migrations although migration 0005 is present and the coordination conformance entry point is wired.
- The local PowerShell PostgreSQL runner is intentionally Git-ignored. A fresh clone must have a tracked, documented manual or automated route to the same tests.

## Evidence actually obtained for this plan

1. Branch and immutable-source inspection.
2. Inspection of affected implementation, tests, current README/guide and accepted decisions.
3. A focused Node diagnostic executing the pinned router and order gate with fake storage, link and admission boundaries: four expected defective outcomes reproduced; see [evidence/BASELINE.md](evidence/BASELINE.md).
4. Bounded independent source review of authorization freshness and delivery lifetimes.

No full dependency install, `pnpm validate`, real PostgreSQL conformance, Compose stack or Kubernetes deployment was executed while authoring this package. Their prior results remain author-reported historical evidence. No production code or remote repository was changed.
