# P01 candidate and proof boundaries

The repository root is the working directory for these commands. The branch is `feature/ahp-v1` at `6e9aab27a6ebc315b017558954d0c59eb533ea0f`, with uncommitted changes. The candidate SHA-256 is `d61c3ebbe0dbd329a6f5b4643d1d6b49999fd55339207074c426c22925697694`. Run `node docs/plans/host/AHP_Distributed_Hardening_Plan/evidence/fingerprint.mjs` to compare it. The product hash covers tracked and relevant untracked files, including executable plan evidence. The separate workspace hash also includes the changing plan records. The environment used Windows, Node 24.21.0, pnpm 10.34.6 and disposable PostgreSQL 17.12 on local Docker Desktop.

## Commands

| Evidence | Command | Outcome |
| --- | --- | --- |
| CANDIDATE-GATE | `pnpm validate` | Passed lint, typecheck, 1,748 tests in 156 files, documentation coverage of 314 source files and the production build. |
| CANDIDATE-DB | `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File scripts/Invoke-LocalPostgres.ps1` | Exit 0 on disposable PostgreSQL 17.12, run ID `b7db0ad9fab447e582ba3bcb2583cbfd`. Registration, durable lifecycle, work, migrations, ownership and host coordination passed. No recovery record remained. The [tracked PostgreSQL guide](../../../../guides/postgresql.md) provides the fresh-checkout route verified in P00. |
| DIFF | `git -c core.safecrlf=false diff --check` | Exit 0. Branch and upstream still point to the baseline commit. |

## Assertions

| Evidence | Source and assertions |
| --- | --- |
| AUTH-PUBLIC | [Public host conformance](../../../../../src/tests/persistence/adapters/postgres/publicAuthority.ts) starts independent Node processes with PostgreSQL, distinct logical IDs and separate application pools. The authority writer removes the senior caller's actual review-role grant while preserving service login. SQL checks for the denied session URI, the control caller's committed agent registration, and the owner of the original session. The grant withdrawal emits no authority hint. Ordinary reconnect, owner restart, transfer and adoption are checked with independent positive callers. |
| AUTH-REFRESH | [Refresh child](../../../../../src/tests/persistence/adapters/postgres/holdAuthorityBasis.ts) holds the application's two completed SQL reads in one receiving process. After revision two is published, releasing the first result leaves that host unready. Releasing the second permits the authorized control. The socket suite also checks which revision the application installed. |
| AUTH-ORDER | Public-host conformance holds a real PostgreSQL session row, observes the admitted writer waiting, then observes the grant writer waiting behind it. After release, SQL contains the earlier allowed title. The later forbidden session creation leaves no row. |
| AUTH-SETTLE | [SQL conformance](../../../../../src/tests/persistence/adapters/postgres/hostCoordination.ts) checks the digest of the registered bytes, one local enqueue, repeatable settlement and withdrawal remaining pending after a sender database disconnect. [Sender process](../../../../../src/tests/persistence/adapters/postgres/pendingSendProcess.ts) loses a real COMMIT reply. Both the confirmed and uncertain registrations remain in SQL. The supervisor must observe OS process exit before clearing them. |
| AUTH-HOST | [Ownership socket tests](../../../../../src/tests/host/ownership.integration.test.ts) cover idle credential expiry, a trusted create refusal and recovered durable state. The public process fixture changes the mounted credential during overlap and checks the same membership generation in SQL. It also advances only its receiving process's credential-test clock with public and relayed clients open. |
| AUTH-RELAY | [Relay integration](../../../../../src/tests/host/relay.integration.test.ts) covers disposal of a prepared caller after its sender has left and real membership lookups before dispatch and after replies. [Portable store conformance](../../../../../src/tests/persistence/conformance/hostCoordination.ts) checks zero durable session changes under a replaced generation and a successful write under its replacement. The PostgreSQL process fixture also holds a valid caller during setup, stops its origin, waits out its membership and releases the held source read. The original listing fails. |
| AUTH-DISPATCH | [WebSocket guard tests](../../../../../src/tests/websocket/deferred.test.ts) check request and notification handler ordering. The two cases failed before the async guard was awaited. The [packet handoff](../handoffs/P01.md) distinguishes worker checks from integrated results. |

## Signed protocol compatibility

The orchestrator extracted the admission, namespace helper and constants files from commit `6e9aab27` with `git show` into the ignored checkout scratch directory. A local `pnpm exec vite-node` comparison constructed two ordinary trusted members and generated a fresh, normally signed probe for each pairing. The final comparison command was `pnpm exec vite-node .temp/dh-compat-ChIl9y/compare.ts` from the repository root. Both v1/v1 and v2/v2 accepted. Both v1/v2 and v2/v1 refused. Exit 0. This tested the actual old and current verifier code independently of the deployment and transport suites.

## T08 retained-link proof

Candidate: branch `feature/ahp-v1`, commit base `fde0e46ebbeeba07e8ef5f90d0358f5c78273e6a`, product SHA-256 `e54f308245dd4f8e3315c178abd4078c3353a881ab1df63008535ff32ce9036e` (`node docs/plans/host/AHP_Distributed_Hardening_Plan/evidence/fingerprint.mjs`). Windows, Node 24.21.0, pnpm 10.34.6, Docker Desktop 29.8.1, disposable PostgreSQL 17.12. Dependencies were installed with `pnpm install --frozen-lockfile --config.node-linker=hoisted` because OneDrive made reads through pnpm junctions fail with `UNKNOWN`; the lockfile and `.npmrc` are unchanged.

| ID | Evidence |
| --- | --- |
| AUTH-RETAINED | [PostgreSQL process fixture](../../../../../src/tests/persistence/adapters/postgres/publicAuthority.ts) (DH01-07 block). Owner `reader-a` and sender `reader-c` are separately launched `examples/host/node.ts` processes on one schema. The test opens a relay to `reader-a` signed for `reader-c`'s live generation, creates `t08-probe` (row present), stops `reader-c`, waits for its lease to expire and starts a successor with a new generation. `host_events` row count is unchanged (no invalidation hint). The retained socket stays open; its `createSession` for `t08-stale` is refused or closed and SQL shows zero rows. A relay signed for the current generation then creates the same session and SQL shows `owner_host_id = reader-a`. |
| AUTH-RETAINED-CONTROL | Sabotage runs with `src/host/helpers/routing/listener.ts` temporarily patched and restored (`git diff --quiet` afterwards): disabling only the per-request `isCurrentMember` check still passed (run `074334f1b2bf4991bff57bb25f521b20`) because `withSender` also fences the handler; disabling both failed at `publicAuthority.ts:198` (`refused.error` absent; run `e41382654c27411ea8bbf1468ba8da5e`, located by a second runner `-Operation` run with a temporary `.temp/` script that printed the assertion). |
| SOCKET-RETAINED | [Relay integration](../../../../../src/tests/host/relay.integration.test.ts) `rejects mutation through a retained relay after sender replacement and accepts a current sender` covers the same rule over the in-memory cluster. Supplementary only; it shares one registry. |
| T08 gates | `pnpm validate`: exit 0, 1,749 tests in 156 files, documentation gate 314 files, build. `scripts/Invoke-LocalPostgres.ps1`: exit 0, run `6118d687534a4bebbe10209d109d3225`. |

## Limits

These checks exercise two logical hosts with a replacement and loopback WebSockets. The SQL authority example manages separate service and review-role grants and filters both live and restored canonical bindings. A withdrawn senior caller authenticates successfully and loses session subscription and creation rights. An observer can still read the same incarnation. Applications with different grant models supply their own installation, restoration and confirmation logic. The mutable example registers encoded RPC replies. Held unsolicited notifications, remote owner disclosure decisions and producer cursor settlement await P02. A pending or uncertain send can delay revocation indefinitely.

T08 is proven for session creation over a retained relay on loopback; other mutation methods share the same `checkReply`/`requireCurrent` path but were not each exercised. The signed version changed from 1 to 2. No mixed-version deployed cluster, Kubernetes pod traffic, TLS, NetworkPolicy, ten-owner scale or pressure/soak workload was verified on this candidate.
