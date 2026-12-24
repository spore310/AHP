# P07 — Cross-host work, tools and recovery compatibility

**Status:** NOT STARTED. **Depends on:** P01, P02, P03, P06.  
**Primary owner:** @work/@agents/@tool retain authority; @sessions recovery; @host only composes/routes.  
**Handoff:** [P07.md](../handoffs/P07.md). **Acceptance:** [DH07](../ACCEPTANCE.md#dh07).

## Outcome

Close cross-host authority and compatibility gaps while preserving the earlier work scheduling and tool contracts.

## Read set

- `src/host/helpers/work/helpers.ts`
- `src/host/helpers/routing/router.ts`
- `src/work/README.md`
- `src/work/helpers/views/helpers.ts`
- `src/tool/README.md`
- `src/tool/helpers/execution/README.md`
- `src/sessions/helpers/recovery/helpers.ts`
- `src/persistence/helpers/adapters/postgres/helpers/coordination/helpers.ts`
- `src/tests/host/work.integration.test.ts`
- `src/tests/host/tools.integration.test.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing work/tool/agent and recovery owners only as required`
- `Placement capability metadata if justified`
- `Focused cross-host work/tool/recovery tests`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Inventory public/private work and tool methods and their routing keys. Test child-only locators, multiple scopes, subscriptions, sticky continuations and caller/executor separation through a non-owner.
2. Preserve registration-wide capacity within one namespace, including unexpired old-epoch leases. Check concurrent claims from multiple owners and durable outcomes after lock waits.
3. Revalidate executor presence, registration epoch and execution authority after relay replacement, owner transfer and revocation. A copied lease or host credential must not become user/tool authority.
4. Apply P02 settlement to work events and tool output. Do not free unresolved remote execution capacity just because its transport disappeared.
5. Define provider placement eligibility with the information actually needed to restore the session. Prefer existing provider/driver/type metadata over a new scheduler registry. Reject known incompatibility before destructive withdrawal, or explicitly prove the approved suspend/recover fallback.
6. Preserve recovery idempotency keys and fresh restoration approval. Test one compatible destination, a mismatched driver/type version and unavailable external state.
7. Keep external side-effect fencing an explicit provider responsibility. Add an acceptance fixture demonstrating idempotency/late cleanup; do not claim SQL rollback undoes external work.
8. Audit the changed module boundaries and remove only duplication introduced/touched by this effort. Keep tool behavior in @tool, work behavior in @work and routing in @host.

## Tests and proof

Reuse existing work/tool tests and PostgreSQL P0–P5 conformance. Add independent-process tests for concurrent claims, old epochs, transfer during work, lost acknowledgements and post-revocation disclosure. Check registration/storage rows, provider side-effect counts and live execution accounting, not response codes alone.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH07-01 | Authorized work/tool operations work through a non-owner for all supported locator shapes. | Method/locator matrix with positive controls and explicit unsupported multi-owner mutation errors. | T20 |
| DH07-02 | Namespace-wide capacity remains correct under cross-host contention. | Independent simultaneous claims never exceed the configured cap; old unexpired epochs still consume capacity. | T42 |
| DH07-03 | Expired/stale/foreign/copied execution authority cannot settle or renew. | Durable-state assertions after expiry, member replacement, registration change and namespace substitution. | T43, T44 |
| DH07-04 | Caller and executor authority remain distinct across relay and transfer. | Correct caller/agent mapping, negotiation and current registration enforced; host proof confers no application right. | T44 |
| DH07-05 | Buffered work/tool output follows final-disclosure and accounting rules. | Revocation/close while output is queued reveals nothing; unresolved executions remain accurately counted. | T15, T46 |
| DH07-06 | Placement/recovery compatibility has a tested failure contract. | Mismatched provider/driver/type target cannot silently become a ready owner; safe restore/suspension verified. | T45 |
| DH07-07 | External side effects remain idempotent/fenced where the provider contract promises it. | Crash/ack-loss fixture counts effects and late cleanup; limits are documented. | T46 |
| DH07-08 | Affected work/tool boundaries remain modular and compatible. | Existing P0–P5/tool regression suites and import/public API review show no competing authority owner. | T44, T53 |

## Completion and handoff

Do not add a full distributed scheduler, provider runtime or cross-owner transaction system. A durable lease's presence does not prove a tool executor stopped; preserve that distinction in metrics and final reporting.

Update the acceptance rows, [packet handoff](../handoffs/P07.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
