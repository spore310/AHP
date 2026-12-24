# P03 — Complete owner routing and subscription lifecycle

**Status:** NOT STARTED. **Depends on:** P01, P02.  
**Primary owner:** @host routing; existing session/resource ownership lookup; @websocket protocol boundary.  
**Handoff:** [P03.md](../handoffs/P03.md). **Acceptance:** [DH03](../ACCEPTANCE.md#dh03).

## Outcome

Complete distributed routing semantics without introducing a second dispatcher or trusting client owner hints.

## Read set

- `src/host/helpers/routing/router.ts`
- `src/host/helpers/routing/listener.ts`
- `src/host/helpers/routing/link.ts`
- `src/host/helpers/routing/types.ts`
- `src/persistence/helpers/durability/types.ts`
- `src/persistence/helpers/adapters/postgres/helpers/coordination/helpers.ts`
- `src/tests/host/router.test.ts`
- `src/tests/host/relay.integration.test.ts`
- `src/tests/host/distributed.integration.test.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing routing/coordination helpers and portable contracts`
- `Memory/PostgreSQL owner-resolution implementation if needed`
- `Host routing, relay and distributed tests`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Separate cohesive helpers inside the existing routing owner only where needed: owner resolution, link lifetime, subscription aggregation and private protocol validation. Preserve public exports and avoid a directory-only rewrite.
2. Add symmetric root unsubscribe fanout and clear rootSubscribed/counts/sticky state. If one owner cannot confirm cleanup, terminate/reset the logical stream rather than report complete cleanup while it still emits.
3. Reconcile existing root subscriptions against authoritative live membership and generations. Reuse durable events as hints plus a bounded recovery path; cache invalidation alone is insufficient.
4. Represent aggregate completeness explicitly internally. Any failed owner, exhausted link budget or incompatible peer must cause a public failure/reset, not a fabricated complete count or catalogue.
5. Resolve child-resource locators to their exact session through namespace-scoped canonical storage. Inspect all relevant scopes; do not choose only the first scope as a general multi-owner rule.
6. Keep single-owner mutation atomicity. Reject incompatible multi-owner scope combinations with the existing sanitized error contract; support owner-partitioned read subscriptions only where the service contract allows them.
7. Bind sticky operations and link reuse to the exact owner/member generation. On transfer/replacement, clear or re-resolve stale state before it can address the successor incorrectly.
8. Preserve one-hop routing, caller reauthentication, public/internal separation and uncertain-outcome semantics. Inspect all error paths before allowing a retry; an application error is not automatically proof that no effect occurred.
9. Ensure both remote root initial subscriptions and later subscriptions obey the reply hold and P02 final delivery lifetime.

## Tests and proof

Extend the router fixture with unsubscribe, complete owner failure and dynamic membership. Then prove the same behavior through real hosts. Assert remote subscription removal and post-unsubscribe silence, not just a successful local response. For routing failures, inspect durable state and a controlled “effect committed, reply lost” case.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH03-01 | Root unsubscribe removes every participating remote subscription. | Regression fails baseline: remote unsubscribe calls/state and no later root notifications. | T17 |
| DH03-02 | Unsubscribe/resubscribe and partial cleanup cannot leak old root state. | Old counts/generations cleared; failed remote cleanup forces documented reset/close. | T11, T17 |
| DH03-03 | Existing roots include newly joined eligible owners or explicitly reset. | Live membership changes with dropped hints; new owner's session/count becomes visible after reconciliation. | T19 |
| DH03-04 | Aggregate owner failure or link exhaustion is never silent success. | Root/initialize/list paths return explicit failure/reset with no false complete total. | T18 |
| DH03-05 | Child-resource-only operations route to their canonical owner. | Authorized child request succeeds through a non-owner; forged/foreign/retired incarnation fails. | T20 |
| DH03-06 | Multi-scope inputs have defined complete semantics. | Mixed owners/permissions tested; mutations stay single-owner or reject; reads do not omit scopes silently. | T20 |
| DH03-07 | Stale links and sticky IDs cannot target replacement generations. | Transfer, member replacement, ID reuse and late replies use exact fences and clean stale state. | T22 |
| DH03-08 | Unknown-outcome effects are never retried automatically. | Commit then sever reply; one durable effect, uncertain result, no second-owner replay. | T21 |
| DH03-09 | Private transport remains bounded, authenticated and one-hop. | Public x-ahp-host methods refused; bad fields/hops/versions sanitized; no caller authority forwarding. | T07, T33 |
| DH03-10 | Subscription establishment and remote replies preserve ordering and final guards. | Owner loss/revocation before public settlement cannot return success for a dead subscription. | T14 |

## Completion and handoff

Routing is complete only when the public connection observes correct outcomes and remote resources are cleaned up. A successful local handler or mocked owner lookup is insufficient for final verification.

Update the acceptance rows, [packet handoff](../handoffs/P03.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
