# Focused baseline diagnostic

## Candidate and scope

- Remote commit: `6e9aab27a6ebc315b017558954d0c59eb533ea0f` on `feature/ahp-v1`.
- Review runtime: Node `24.22.3`, Linux.
- Date: November 28, 2026, America/New_York.
- Result: four expected defective outcomes reproduced; process exit 0.
- Scope: router/order-gate function bodies from the pinned source, TypeScript syntax stripped by Node and boundary dependencies supplied as fakes. This is not a build of the whole repository or a real-host/database test.

The harness fakes protocol-error constants, error/JSON helpers, admission/signing, transport links and coordinator responses. It executes the actual router and order-gate logic. It does not prove cryptography, transport authentication, complete protected-view behavior or PostgreSQL semantics.

## Exact executed command

Working directory: `/workspace/scratch/7dfc25ab6b04`.

```sh
node --disable-warning=ExperimentalWarning deliverables/AHP_Distributed_Hardening_Plan/evidence/router-review-probes.mjs review/AHP-6e9aab2
```

The repository snapshot was read-only; no product source or remote files were changed.

## Observed output

```json
{"case":"root-unsubscribe","localUnsubscribes":1,"remoteUnsubscribes":0,"remoteStillSubscribed":true}
{"case":"catalogue-truncation","available":1001,"returned":1000,"pages":10,"hasNextCursor":false}
{"case":"catalogue-owner-failure","returned":0,"success":true,"hasNextCursor":false}
{"case":"queued-final-admission","guardNowAllows":false,"guardEvaluations":1,"delivered":1}
```

## Interpretation

1. Root unsubscribe reaches only the local handler.
2. A fake owner with 1,001 authorized rows yields only 1,000 through repeated router pages, with no continuation.
3. A fake owner list failure becomes a successful empty list.
4. A held action is sent after its original guard changes to false; the guard ran once at enqueue.

These are counterexamples, not successful feature tests. Normal repository regressions must assert the corrected behavior and use real protected/public paths. In particular, the existing protected catalogue's separate 128-row limit must be covered before claiming the 1,001-row endpoint works.

## Source hashes

| File | SHA-256 of LF source |
| --- | --- |
| `src/host/helpers/routing/router.ts` | `1218bcdc9326b28ffbc9e32d0f85516d321494a3ca74c6ccd7e7c60896118aaa` |
| `src/host/helpers/routing/order.ts` | `d1d38a434c9c3ec3521e5fd654611b5d561b5515c1debd5022bd2a3babcf766a` |
| `src/host/constants.ts` | `9e83fc4e61fd018a97007c2e0940dc83e9e1873e43c4dad6c6636966b87bea18` |

The packaged harness checks these source hashes before running. Line endings are normalized to LF for portability. If the functions changed, it refuses; do not revise hashes without inspecting the new candidate.

## What was not executed

No fresh full repository validation, PostgreSQL conformance, Compose acceptance or Kubernetes acceptance. Historical H9 results remain separately labeled in SOURCES.md. All hardening implementation criteria remain NOT RUN.
