# P02 — Permission-safe buffered delivery

**Status:** NOT STARTED. **Depends on:** P01.  
**Primary owner:** @websocket delivery/settlement, @sessions and @work proof owners, @host ordering.  
**Handoff:** [P02.md](../handoffs/P02.md). **Acceptance:** [DH02](../ACCEPTANCE.md#dh02).

## Outcome

Keep resource, caller, subscription and ownership authority valid at the defined disclosure-admission point, without losing valid events or corrupting cursors. Local admission coincides with local enqueue; remote authority admission is the fresh owner decision after buffering, followed by final ingress identity/cancellation checks.

## Read set

- `src/host/helpers/routing/router.ts`
- `src/host/helpers/routing/order.ts`
- `src/host/helpers/routing/link.ts`
- `src/websocket/types.ts`
- `src/websocket/helpers/connection.ts`
- `src/websocket/helpers/ahp/helpers/views/helpers.ts`
- `src/sessions/helpers/views/helpers.ts`
- `src/work/helpers/views/helpers.ts`
- `src/tests/host/races.integration.test.ts`
- `src/tests/host/order.test.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing delivery/view/routing types and helpers`
- `src/tests/host/races.integration.test.ts`
- `src/tests/host/order.test.ts`
- `src/tests/host/router.test.ts`
- `Focused existing native/work/tool delivery tests`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Trace every producer calling send with a final guard. Record when its proof is released and when its cursor advances. Cover native actions, snapshots, root notifications, work hints, tool output and replies.
2. Implement D05's pending-delivery ownership and settlement semantics. Reuse existing reply-settlement mechanisms where appropriate. Preserve ordinary immediate-send behavior and compatibility.
3. Retain/reconstruct the relevant proof until release. Capture exact subscription generation, connection generation, namespace/resource incarnation and source generation. A successful intermediate queue acceptance must not masquerade as completed public delivery.
4. Integrate fresh authority preparation and the synchronous local enqueue guard from P01. For remote payloads request a fresh owner disclosure decision only after ordering/reply holds clear; bind it to the pending payload and a bounded lifetime. That owner decision is the remote authority linearization point. Recheck local ingress generation/cancellation at enqueue. Test revocation before the owner decision and the complementary admitted-before-revocation outcome; do not serialize local proof objects.
5. Coordinate fromSeq advancement, source FIFO and namespace sequence ordering with delivery settlement. Test a valid delayed action; a guard replay that rejects it is an incorrect fix.
6. Cancel queued items on unsubscribe, resubscribe, resource retirement/recreation, ownership withdrawal, connection loss and stop. Release proof state, timers, byte reservations and completion callbacks exactly once.
7. Preserve snapshot-reply-before-later-notification ordering. A timed-out hold ends/resets the appropriate stream; it cannot release unverified output.
8. Ensure denied output includes no hidden count, cursor, resource name, tool value or work hint. A cursor itself can disclose activity.

## Tests and proof

Use controlled barriers for owner sync, view refresh, remote output and public enqueue. Mandatory negative control: connection initial authority stays current while only the resource binding changes. Add an unchanged-authority positive control and unsubscribe/resubscribe to the identical URI. Re-run existing ordering, replay, SDK client lifetime and protected output tests.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH02-01 | The queued local-resource revocation counterexample no longer discloses payload. | Hold ordering, enqueue, remove resource binding, pause refresh, release; initial connection authority stays valid; no frame. | T10 |
| DH02-02 | Old queued events cannot cross subscription generations. | Unsubscribe then resubscribe same URI; old event absent and new valid event delivered. | T11 |
| DH02-03 | Valid queued output arrives exactly once with correct cursors. | Positive control catches disposed-proof/advanced-fromSeq false rejection; subsequent replay reconciles correctly. | T12 |
| DH02-04 | Remote buffered output receives a fresh owner disclosure decision after buffering, with final ingress identity checks. | Independent processes: revoke before the fresh owner decision and deny; in the complementary order, only an already-admitted bounded delivery may finish. | T13, T55 |
| DH02-05 | Replies and initial snapshots retain disclosure-admission guards and final local identity checks. | Delay before applicable disclosure admission, revoke/change incarnation, then assert no protected reply or stale subscription success. | T14 |
| DH02-06 | Work and tool output obey the same defined disclosure-admission and lifetime rules. | Withdraw before local enqueue or fresh remote owner decision; no leak; valid execution accounting remains intact. | T15 |
| DH02-07 | Root counts, rows and cursors obey the defined current-authority admission boundary. | Revoke before local enqueue or fresh remote owner disclosure decision; no unauthorized aggregate/cursor escapes. | T28 |
| DH02-08 | Pending delivery releases resources exactly once on every terminal path. | Counters/proof disposal callbacks verified for delivery, denial, timeout, abort, close and stop. | T16 |
| DH02-09 | Ordering remains native and source-consistent after refusal/cancellation. | No renumbering, descending output, stuck gate or skipped unrelated authorized message. | T12, T16, T39 |
| DH02-10 | Single-host/immediate delivery and public SDK behavior remain compatible. | Existing client tests plus new delayed positive/negative cases pass through real sockets. | T12, T14 |

## Completion and handoff

Do not close this packet with only the original guard called twice. The positive delayed-event test, producer proof lifetime and public enqueue outcome must all agree. Real remote-buffered revocation proof remains mandatory even when unit tests pass.

Update the acceptance rows, [packet handoff](../handoffs/P02.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
