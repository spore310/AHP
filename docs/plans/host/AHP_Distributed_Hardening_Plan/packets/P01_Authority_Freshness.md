# P01 — Distributed authority and host identity freshness

**Status:** PARTIAL. **Depends on:** P00.  
**Primary owner:** @authorization and existing application authority interfaces; @host composition; @persistence fences.  
**Handoff:** [P01.md](../handoffs/P01.md). **Acceptance:** [DH01](../ACCEPTANCE.md#dh01).

## Outcome

Make distributed authorization and host identity current at their actual admission boundaries. Preserve the canonical evaluator and independent caller authentication.

## Read set

- `src/authorization/types.ts`
- `src/authorization/helpers/evaluate/helpers.ts`
- `src/websocket/helpers/security/types.ts`
- `src/websocket/helpers/security/helpers.ts`
- `src/host/helpers/admission/helpers.ts`
- `src/host/helpers/routing/listener.ts`
- `src/host/helpers/server/helpers.ts`
- `src/persistence/helpers/adapters/postgres/helpers/ownership/helpers.ts`
- `src/persistence/helpers/adapters/postgres/helpers/coordination/helpers.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `The same owning modules and their types/README files`
- `src/tests/host/admission.test.ts`
- `src/tests/host/relay.integration.test.ts`
- `src/tests/host/ownership.integration.test.ts`
- `src/tests/persistence/conformance/hostCoordination.ts`
- `src/tests/persistence/adapters/postgres/hostCoordination.ts`
- `Application-owned durable authority fixture under examples/tests`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Implement D04 using existing security composition/initial-authority/restoration ports. State which application-owned source persists mutable grants, which revision each preparation covers, and how an admission is ordered against revocation.
2. Replace automatic acknowledgement-after-socket-close with a verified refresh/fresh-admission transition. Capture the exact namespace-revision/application-authority association and host lifetime for each refresh. Remove stale canonical rights before reopening affected entrypoints. If R2 overtakes a paused R1 refresh, R1 completion cannot acknowledge R2 or reopen stale rights. Freshness failure keeps affected admission closed.
3. Keep the transaction fence's valid pre-revocation admission semantics. If source and coordinator cannot share a transaction, implement the defined fail-closed transition or authoritative admission check; notifications alone are insufficient.
4. Compose host authority from own credential validity, trusted namespace policy, current member generation and lease. Apply withdrawal to existing public/internal connections, trusted commands, new effects and delayed disclosure.
5. Recheck the sender after asynchronous relay user setup and bind sender authority to the prepared connection's ongoing currentness. Release any late setup result after cancellation/replacement.
6. Define overlapping key rotation and membership credential metadata changes without reviving an old generation. Preserve current database-clock lease behavior and local monotonic failure deadlines.
7. Validate any new private fields at the trust boundary, negotiate incompatible private-protocol changes and keep them inaccessible on the public listener.
8. Add an actual durable grant-revocation fixture. Do not use a shared JavaScript Map/registry between processes as its evidence.

## Tests and proof

Focused tests: host admission, relay, ownership and existing security/authorization suites. Real proof: two or more independent processes plus PostgreSQL, with barriers at initial-authority preparation, refresh acknowledgement, mutation fence and response admission. Suppress every invalidation hint in one case. Use an authorized control caller alongside the revoked caller and independently query committed state.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH01-01 | Actual application grant removal prevents new forbidden durable effects with all invalidation hints dropped. | Multi-process durable-state assertion; valid control caller succeeds. | T02 |
| DH01-02 | Revocation survives reconnect, owner restart, transfer and adoption. | Same revoked subject remains denied after each transition, without losing unrelated valid grants. | T03 |
| DH01-03 | Authority refresh cannot acknowledge/reopen admission prematurely, including an older refresh overtaken by a newer revision. | Hold refresh R1, publish R2, then complete R1: no R2 acknowledgement or stale reopening; R2-ready authorized control succeeds. | T04 |
| DH01-04 | The pre-admission/post-admission mutation boundary remains explicit. | One pre-revocation admitted operation may commit; a later denied one has zero durable effects; disclosure is separately checked. | T05 |
| DH01-05 | Own host credential expiry withdraws established admission without a probe. | Public and relay sockets remain open at expiry; new effects are refused and cleanup/diagnostics occur. | T06 |
| DH01-06 | Stale sender setup cannot attach after asynchronous authentication. | Replace/expire member while prepare is paused; no attachment and exactly-once resource release. | T07 |
| DH01-07 | Established relays cannot exercise replaced/expired sender generations. | Dropped-hint generation-change test checks state, not just the returned error. | T08 |
| DH01-08 | Credential rotation supports valid overlap and rejects old-only use after expiry. | Current replacement key continues; expired/revoked key fails; membership cannot revive its predecessor. | T09 |
| DH01-09 | Distributed freshness stays portable and separate from user/host identity. | Conformance for memory/PostgreSQL and an application-owned authority adapter; no mandatory second policy engine. | T02, T03, T53 |
| DH01-10 | New authority/private-protocol behavior is documented and fails safely with old peers. | Malformed/replayed/wrong-namespace fields rejected; incompatible peer refuses instead of silently falling back. | T07, T08 |

## Completion and handoff

No PASS based solely on closing a connection, bumping a revision or observing a generic error. The durable grant fixture and zero-effect negative assertions are mandatory. If an external authority provider cannot meet the contract, report that configuration as unsupported/blocked rather than claiming revocation correctness.

Update the acceptance rows, [packet handoff](../handoffs/P01.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
