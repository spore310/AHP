# P05 — Horizontal host scaling and namespace allocation

**Status:** NOT STARTED. **Depends on:** P03, P04.  
**Primary owner:** @host topology/admission and deployment configuration; existing ownership coordination.  
**Handoff:** [P05.md](../handoffs/P05.md). **Acceptance:** [DH05](../ACCEPTANCE.md#dh05).

## Outcome

Make the existing distributed model elastic within an explicit, secure capacity envelope. Preserve active-passive semantics for instances sharing one host ID.

## Read set

- `src/host/helpers/topology/helpers.ts`
- `src/host/helpers/namespace/helpers.ts`
- `src/host/helpers/admission/helpers.ts`
- `src/host/types.ts`
- `src/persistence/helpers/adapters/postgres/helpers/coordination/helpers.ts`
- `examples/host/membership.ts`
- `examples/host/node.ts`
- `examples/host/kubernetes/distributed.yaml`
- `examples/host/kubernetes/replicated.yaml`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing host topology/configuration helpers where needed`
- `Examples and membership generation`
- `Host configuration/lifecycle/deployment/integration tests`
- `Multi-process acceptance driver`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Provide a documented app-name/prefix configuration path using existing hostId and namespaceId. Derive stable distinct host IDs for active owners from trusted deployment configuration, without rewriting stored identities.
2. Configure a bounded pre-authorized set of host IDs, per-host credentials and exact endpoints. Scaling within that set changes the replica count, not trusted policy. Do not add wildcard join or self-signed dynamic enrollment.
3. Keep each pod's runtime instance distinct and replacement-safe. Validate duplicate instances and rolling overlap against maxInstances without admitting a second logical owner.
4. Make declared cluster capacity consistent with link/connection/cursor/pool budgets. Exercise more than eight remote owners where the configured profile supports it; exceeding a bound fails explicitly.
5. Reconcile current clients' root catalogues/counts when owners join, drain, disappear or are replaced. Membership hints may be dropped.
6. Prove that newly created sessions/connections can use added owners. Do not claim that an existing long-lived WebSocket is automatically rebalanced by a Service.
7. Scale down via drain/transfer or safe orphan adoption. Preserve exact session identity, state, work and authority; stop new effects while allowing already admitted outcomes. Use only live compatible destinations.
8. Document policy revision rollout/credential rotation for expanding the pre-authorized capacity ceiling. Current revisions can fence old members, so do not promise a zero-disruption configuration change without a tested protocol.
9. Preserve A/B/C alongside D and keep namespaces under consuming-application control.

## Tests and proof

Required process sequence: 1 → 3 → 10 → 3 active logical hosts in one namespace, with real PostgreSQL and a load balancer. Configure enough routing capacity for success, then deliberately lower it to prove explicit refusal. Required pod sequence: 1 → 3 → 5 → 3 if the local cluster capacity permits the declared profile; unavailable mandatory pod evidence leaves that profile unverified. Also test same-host active-passive replicas and two namespaces sharing public IDs.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH05-01 | Scale-out uses stable distinct logical hosts in one application-chosen namespace. | Identity/state records show one owner per session and stable host IDs across replacement. | T30, T31 |
| DH05-02 | Same-host replicas remain active-passive and separate from D's scale-out. | Two same-ID instances produce one active owner; different-ID distributed members can serve simultaneously. | T32 |
| DH05-03 | Bounded authorized membership expands without wildcard admission. | Pre-authorized unused slot joins; foreign/unlisted/over-limit/wrong-key/namespace cases cannot join or mutate. | T33 |
| DH05-04 | The real process topology scales 1→3→10→3 under declared limits. | Public operations, complete catalogue and state assertions at each size; over-limit control fails explicitly. | T30 |
| DH05-05 | Existing root subscribers reconcile added/removed/replaced owners. | Dropped hints and generation changes cause complete view or explicit reset, never a stale complete count. | T19 |
| DH05-06 | New capacity is used without inventing automatic session rebalance. | New connections/sessions reach added owners; existing sessions preserve placement until transfer/adoption. | T30 |
| DH05-07 | Scale-down and pod replacement preserve data and authority. | Drain/transfer/adoption checks exact incarnation, epoch, state and fresh grants; stale writers refused. | T31, T40 |
| DH05-08 | Rolling overlap and policy/credential rollout are explicit and tested. | MaxInstances calculation, no second owner, valid rotation and documented disruption/reconnect boundary. | T09, T31 |
| DH05-09 | A/B/C defaults and namespace isolation remain intact. | Single host needs no distributed service; standby health and cross-namespace denial still pass. | T32, T33 |

## Completion and handoff

Do not implement multiple active writers under one logical host ID. If the requested deployment profile cannot be exercised locally, complete the implementation and mark its live verification incomplete; do not silently replace ten hosts with two in-process objects.

Update the acceptance rows, [packet handoff](../handoffs/P05.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
