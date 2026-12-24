# P06 — Host lifecycle, ordering and resource bounds

**Status:** NOT STARTED. **Depends on:** P01, P02, P03.  
**Primary owner:** @host lifecycle/routing; @websocket capacity; @sessions sequencing.  
**Handoff:** [P06.md](../handoffs/P06.md). **Acceptance:** [DH06](../ACCEPTANCE.md#dh06).

## Outcome

Make startup, drain, shutdown, failure recovery and distributed buffering predictable under repetition, cancellation and pressure.

## Read set

- `src/host/helpers/server/helpers.ts`
- `src/host/helpers/routing/link.ts`
- `src/host/helpers/routing/order.ts`
- `src/host/helpers/topology/helpers.ts`
- `src/websocket/helpers/server.ts`
- `src/websocket/helpers/connection.ts`
- `src/sessions/helpers/sequence/helpers.ts`
- `src/sessions/helpers/recovery/helpers.ts`
- `src/tests/host/lifecycle.integration.test.ts`
- `src/tests/host/link.test.ts`
- `src/tests/host/recovery.integration.test.ts`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Existing lifecycle, capacity, queue and sequence contracts/helpers`
- `Host lifecycle/order/link/recovery tests`
- `Relevant transport and sequence tests`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Reproduce F09 with instrumented coordination subscriptions and timers. Make host activation/start single-flight before any side effects, preserving replicated-mode's listener-before-activation behavior.
2. Test start/start, start/stop, standby/stop, start failure after partial acquisition, drain/stop, and delayed resource acquisition after stop. Release late results and surface unresolved cleanup accurately.
3. Make drain close new operation admission on established public/internal connections and trusted entrypoints. Preserve permitted in-flight commit/unknown-outcome behavior; durable resources are not retired.
4. Guard coordination subscriptions, sweep/recovery jobs and timers against duplicate installation, overlap and resurrection after disposal. Keep recovery retry bounded and observable.
5. Account for queued bytes as well as counts in links/order gates and total host pressure. Reuse captureTransportLimits/capacity semantics. Include opening links, pending replies, held snapshots, socket buffers and cancellation listeners.
6. Give every limit/deadline a deterministic failure outcome. Overflow and timeout must cancel retained authority and cannot release unverified payload merely because a timer elapsed.
7. Enforce shared sequence allocation at construction in distributed mode. Preserve single-host custom injection; reject an unproven local allocator or require an explicit compatible shared capability.
8. Preserve native order/replay and the existing fail-closed descending-value check. Bound slow-owner interference and report it; avoid a speculative total-order service.
9. Re-run outbox late-commit/pruning reset, ownership loss and recovery-failure regressions. A lost coordinator closes admission without waiting for probes.
10. Keep modules cohesive when extracting logic: existing index/types/helpers/constants conventions, public compatibility and one owner per state machine.

## Tests and proof

Use deterministic barriers/fake clocks for local lifecycle tests; real process pause/kill and PostgreSQL connection loss for fencing. Pressure tests assert retained bytes/entries and cleanup counters, with authorized traffic continuing within the configured budget. Test sequence injection before any socket/database side effect.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH06-01 | Repeated/concurrent start installs exactly one activation, subscription and sweep. | Instrumented regression including repeated start while active and while standby; one cleanup per resource. | T34 |
| DH06-02 | Start/stop/drain races release late resources without resurrection. | Controlled late acquisition and failure/cleanup rejection tests; terminal stop cannot start again. | T35 |
| DH06-03 | Draining blocks new operations on existing connections and trusted entrypoints. | Hold one admitted write, begin drain, attempt a new write; old outcome allowed, new effect absent. | T36 |
| DH06-04 | Shutdown reports completed versus unresolved cleanup honestly. | Bounded deadline plus late provider/remote settlement accounting; no false zero active count. | T16, T35, T46 |
| DH06-05 | Distributed queues enforce both count and aggregate byte bounds. | Large frames, pending opens, slow receiver and concurrent callers show bounded counters/memory behavior. | T37 |
| DH06-06 | Overflow, timeout and cancellation settle retained authority exactly once. | No leaks, unhandled rejections, timer-triggered unverified release or orphaned callbacks. | T16 |
| DH06-07 | Unsafe distributed sequence overrides fail before side effects. | Local allocator rejected; approved shared allocator case works; single-host injection preserved. | T38 |
| DH06-08 | Global/native ordering and snapshot barriers survive pressure and cancellation. | No renumbered/descending actions; valid delayed streams reconcile through the pinned client. | T39 |
| DH06-09 | Coordinator loss and paused predecessors fail safely. | Real PostgreSQL/process proof; no second owner while predecessor lease is held; new admission closes. | T40 |
| DH06-10 | Recovery/outbox retries remain bounded and correct. | Late-commit lower event, retention reset, interrupted restoration and transferred-session regressions pass. | T41, T45 |

## Completion and handoff

A timeout starting cleanup is not cleanup completion. Do not mark PASS from only map sizes if sockets, timers, callbacks or remote executions remain live. Distinguish safe unavailability from promised high availability.

Update the acceptance rows, [packet handoff](../handoffs/P06.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
