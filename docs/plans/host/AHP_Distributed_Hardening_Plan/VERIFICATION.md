# Verification runbook

## Evidence categories and status

Source inspection, the supplied focused diagnostic, repository tests, real PostgreSQL conformance, independent-process acceptance and actual pod execution are separate kinds of evidence. Record each accurately. No required environment may silently skip and still produce PASS.

Use the toolchain in the actual manifest/lockfile. At the reviewed source: Node `24.x` (Volta `24.21.0`), pnpm `10.34.6`, TypeScript `5.9.3` and `@microsoft/agent-host-protocol` `1.0.0`. Re-read before execution; do not upgrade major versions as part of baseline setup.

## 1. Candidate and offline gates

From repository root:

```sh
git status --short
git rev-parse HEAD
git diff --stat
git diff --cached --stat
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm validate
```

If dependencies already match the pinned lockfile, avoid a redundant install. Record staged/unstaged/untracked relevant changes in the candidate fingerprint. Do not print credentials or environment dumps.

Focused commands already supported by the repository:

```sh
pnpm exec vitest run src/tests/host
pnpm exec vitest run src/tests/host/router.test.ts src/tests/host/races.integration.test.ts src/tests/host/order.test.ts
pnpm exec vitest run src/tests/host/admission.test.ts src/tests/host/relay.integration.test.ts src/tests/host/ownership.integration.test.ts
pnpm exec vitest run src/tests/host/lifecycle.integration.test.ts src/tests/host/link.test.ts src/tests/host/recovery.integration.test.ts
pnpm exec vitest run src/tests/host/clients.integration.test.ts src/tests/host/namespaces.integration.test.ts src/tests/host/work.integration.test.ts src/tests/host/tools.integration.test.ts
```

The agent adds the exact new focused-test filenames/commands to packet handoffs as they are created. The final `pnpm validate` includes lint, typecheck, all configured tests, documentation mapping and build. It does not by itself run every real-database/process/pod proof.

The supplied diagnostic intentionally asserts old defects and refuses changed hashes. Record its baseline result separately; do not run it against the repaired candidate or count its exit 0 as a final product pass.

## 2. Real PostgreSQL

Use an owned disposable PostgreSQL database on loopback with synthetic data. Record version, schema, isolation, connection/pool limits and fixture seed. Never aim the conformance runner at production.

The optional `scripts/Invoke-LocalPostgres.ps1` is intentionally ignored by Git. If present and already authorized locally, use it; its absence is not a reason to waive the database gate. The tracked fallback is the documented disposable database setup plus:

```sh
pnpm exec vite-node examples/postgresql-conformance.ts
```

The environment variable `AHP_TEST_DATABASE_URL` must identify the disposable migrated local database; avoid echoing it. At the baseline, apply these single-shot migrations in order on an empty database:

```sh
psql "$AHP_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0001_session_tool_baseline.sql
psql "$AHP_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0002_agent_work.sql
psql "$AHP_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0003_durable_session_resources.sql
psql "$AHP_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0004_work_policy_scheduling.sql
psql "$AHP_TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f database/migrations/0005_host_coordination.sql
```

Append any new migration from this effort; do not reapply old scripts to populated schemas or edit their recorded history. The agent must track a reproducible local provisioning/cleanup route if the current manual instructions are insufficient for a fresh clone.

Required live checks include per-session ownership, revision fencing, application-grant refresh, delayed transactions, database-clock expiry after lock waits, deadlock avoidance, late outbox commits, retention reset, lost hints, uncertain commits, clean/populated upgrades and restore. Inspect migration versions and resulting durable rows through a separate connection.

Clean up only the uniquely named test resources owned by this run. Do not copy the old blanket `down -v` command into an existing user's stack without establishing ownership.

## 3. Independent-process topology and production TLS

Existing entry points:

```sh
docker compose -f examples/host/docker-compose.yaml up --build -d
pnpm exec vite-node examples/host/acceptance.ts
```

Inspect those files before running. The baseline fixture has fixed ports/resources and plaintext internal links; P05/P08 must extend or parameterize it for owned isolated runs, the 10-owner scale test and real TLS. Record the final exact command and configuration rather than pretending the unchanged old driver proves new criteria.

Use separate host processes and registries. Include an independently read application-owned authority source. Verify old/new owner state and effects from storage. Suppress notifications independently from the authoritative store; do not simulate a partition by disabling both the event and correctness mechanism.

Repeat on a fresh fixture and the same retained fixture to catch migration/idempotency/recovery mistakes. Cleanup belongs in a finally/owned-resource path.

## 4. Kubernetes

Use an explicitly selected disposable local cluster/context. Do not switch or mutate an unknown production context. Record cluster, version, node count, CNI and policy enforcement.

Existing driver:

```sh
pnpm exec vite-node examples/host/kubernetes/acceptance.ts
```

P05/P08 extend the driver/manifests to the declared scale/TLS profile. The exact updated commands, image build/load steps and owned Namespace belong in its handoff.

Required evidence is traffic/state/authority through actual pods and Services during scale, replacement and rollout. Strict server-side manifest validation is useful schema evidence, not runtime behavior. NetworkPolicy requires a real unauthorized-peer probe on an enforcing CNI.

If cluster resources cannot support the declared test, record the missing case. Do not mark five-pod scaling passed after a static YAML check or substitute two objects in one process.

## 5. Pressure and soak

Run the declared profile: default 10 minutes, at least 32 public connections and 16 concurrent operations, with slow consumers, permission changes and periodic owner churn. Use deterministic fixture seeds and bounded resource limits.

Record latency percentiles available from the driver, allowed/rejected/error/reset counts, memory trend, held bytes/items, open/pending links, cursor count/bytes, active/retained tool executions, PostgreSQL connections and recovery times. Expected explicit limit refusals are separate from defects; data/authority corruption is never an acceptable overload outcome.

No universal latency target is invented here. Record the workload and measured performance; investigate a material regression against the same setup before accepting the baseline.

## 6. Final review and exact candidate

Required sequence: freeze candidate → focused tests → `pnpm validate` → real PostgreSQL → process acceptance → pod/profile acceptance → final source-first review → repair and affected rerun if needed.

A review can begin while independent gates execute, but its final verdict covers the same integrated tree. Hash source, database, examples, scripts, dependency and compiler/build configuration and relevant test files; record staged/unstaged state. If the final candidate changes, mark affected evidence STALE and rerun it.

Documentation/archive-only moves still require links and `pnpm docs:check`; the repository's `pnpm validate` completion requirement remains. Record the final docs state separately if source evidence is retained unchanged.

## Evidence record template

```text
Evidence ID:
Acceptance IDs:
Candidate commit + worktree/fingerprint:
Command and working directory:
Toolchain/environment/process boundaries:
Fixture seed and configured limits:
Exact assertions / negative control:
Exit/result:
Sanitized log or artifact path:
Limitations and unexecuted paths:
Date:
```

Store sanitized evidence under this plan's evidence directory or an established repository gate location, and link it from the handoff. Never paste host seeds, user credentials, lease tokens, database secrets or protected payloads.

## Completion verdicts

- **VERIFIED for the declared profile:** all mandatory applicable criteria and final gates passed on the identified tree, with no unresolved required review finding.
- **IMPLEMENTED / VALIDATION INCOMPLETE:** code exists but one or more required gates are unavailable, failed, skipped or stale.
- **BLOCKED / PARTIAL:** a concrete required contract, environment or permission remains missing; preserve completed work and the next safe action.
- **PLAN READY:** this package's current status only; no feature or production validation is implied.
