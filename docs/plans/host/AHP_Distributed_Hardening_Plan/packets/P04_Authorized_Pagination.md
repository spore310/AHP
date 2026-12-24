# P04 — Authorized distributed catalogue and pagination

**Status:** NOT STARTED. **Depends on:** P01, P02, P03.  
**Primary owner:** @sessions protected views and @host catalogue aggregation.  
**Handoff:** [P04.md](../handoffs/P04.md). **Acceptance:** [DH04](../ACCEPTANCE.md#dh04).

## Outcome

Return complete, permission-filtered pages without the current 128-row owner failure, 1,000-row silent truncation or mutable-offset cursor drift.

## Read set

- `src/sessions/helpers/views/helpers.ts`
- `src/sessions/helpers/views/types.ts`
- `src/websocket/helpers/ahp/helpers/views/helpers.ts`
- `src/host/helpers/routing/router.ts`
- `src/tests/host/namespaces.integration.test.ts`
- `src/tests/host/distributed.integration.test.ts`
- `src/tests/host/clients.integration.test.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing protected-view/catalogue contracts and pagination helpers`
- `Host aggregation state/capacity types`
- `Existing view/client tests plus focused catalogue tests under src/tests/host`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Implement D07's page basis and cursor contract across both owner and aggregator. Use the existing protected-view proof model; do not bypass owner permission checks to avoid its size limit.
2. Replace all-at-once protected catalogue authorization with bounded page/scan work or an equivalent bounded authoritative snapshot. Preserve default ordering and native response shapes.
3. Merge bounded owner streams, retaining just the necessary continuation/head state and any explicitly bounded snapshot metadata. Avoid refetching every owner's entire list for each page.
4. Issue opaque cursors bound to namespace, recipient/query, authority, membership/catalogue basis and owner generations. Bound count, bytes, lifetime and consumption/replay semantics; forged or foreign cursors fail generically.
5. Revalidate before page delivery using P02. A permission, ownership or sort-basis change that cannot be continued correctly resets/rejects the cursor. Do not silently restart an offset into a new list.
6. Make every authorized item reachable under the declared profile. An operational limit produces an explicit resource-limit response, not “end of list.”
7. Handle owner failure, malformed/non-progressing owner cursors, repeated rows and ownership transfer without infinite scans, duplication or false completeness.
8. Align root counts and root snapshots with the same authorized catalogue scope. Hidden rows must not change disclosed pagination or totals.

## Tests and proof

Dataset: at least 1,001 authorized sessions on one owner; more than 128 on a second; hidden sessions interleaved in sort order; equal modifiedAt values; recreated public URIs; two namespaces with identical public IDs. Walk every page through the pinned SDK or public JSON-RPC transport. Barrier tests change grants, ordering fields, membership and ownership between page construction and the applicable disclosure-admission decision. For remote pages, also test a decision admitted before a later revocation and its bounded delivery outcome.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH04-01 | The full protected path supports more than 128 rows on one owner. | 129-row real-host test succeeds or returns valid continuation, never an apparently empty owner contribution. | T23 |
| DH04-02 | Every authorized row beyond 1,000 is reachable exactly once on a stable basis. | At least 1,001 owner rows; exhaustive traversal equals expected authorized set and terminates correctly. | T24 |
| DH04-03 | Permission filtering precedes pagination and aggregate disclosure. | Interleaved hidden rows do not appear in items/counts/cursors; valid allowed rows still fill pages where possible. | T24, T28 |
| DH04-04 | Cursors have provenance, recipient/namespace binding and bounded lifetime. | Forged offsets, other connection/namespace, expired and consumed cursors follow the documented rejection contract. | T27 |
| DH04-05 | Concurrent changes cannot silently skip or duplicate rows. | Create/update/retire/transfer between pages produces a consistent basis or explicit reset; deterministic ties. | T25 |
| DH04-06 | Held pages are refused when permission withdrawal precedes their disclosure-admission decision. | Pause before local enqueue or fresh remote owner decision; revoke while socket stays valid; row/count/cursor withheld. Also test the admitted-before-revocation order. | T28, T55 |
| DH04-07 | Owner failure never appears as a complete smaller result. | Unavailable/malformed/non-progressing owner cases yield explicit failure/reset and release state. | T18, T29 |
| DH04-08 | Page work and cursor memory are bounded without hidden total truncation. | Counters show bounded owner concurrency, per-page scanned/retained bytes and timely cursor cleanup. | T29, T52 |
| DH04-09 | Root snapshots/counts match the authorized distributed catalogue. | Independent expected count before/after membership, permission and ownership changes. | T19, T24 |
| DH04-10 | Native client pagination and single-host behavior remain compatible. | Pinned SDK/list tests verify response shape, ordering, errors and reconnect restart semantics. | T24, T27 |

## Completion and handoff

Increasing constants or embedding a mutable offset in an opaque string does not meet this packet. Report the chosen snapshot/reset semantics and measured costs. Do not weaken permission filtering to get a large fixture through.

Update the acceptance rows, [packet handoff](../handoffs/P04.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
