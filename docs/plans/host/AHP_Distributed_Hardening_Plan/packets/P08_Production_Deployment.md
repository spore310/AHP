# P08 — Production configuration, deployment and observability

**Status:** NOT STARTED. **Depends on:** P04, P05, P06, P07.  
**Primary owner:** Consuming deployment/examples; @host diagnostics; @persistence migrations/runbooks.  
**Handoff:** [P08.md](../handoffs/P08.md). **Acceptance:** [DH08](../ACCEPTANCE.md#dh08).

## Outcome

Produce a reproducible supported deployment profile with encrypted host transport, least-privilege credentials, explicit resource budgets and useful operational evidence.

## Read set

- `examples/host/Dockerfile`
- `examples/host/docker-compose.yaml`
- `examples/host/node.ts`
- `examples/host/kubernetes/README.md`
- `examples/host/kubernetes/distributed.yaml`
- `examples/host/kubernetes/replicated.yaml`
- `docs/guides/multi-host.md`
- `docs/guides/postgresql.md`
- `src/host/types.ts`
- `src/persistence/helpers/adapters/postgres/README.md`

Read directly coupled callers/types and relevant module README files. Use the pinned source as the planning baseline; current code wins for observed behavior.

## Authorized write set and boundaries

- `Scoped production examples/configuration and runbooks`
- `Existing diagnostic/resource-limit contracts if needed`
- `Append-only database migration only if preceding packets require one`
- `Deployment/security tests and acceptance drivers`

The lead owns shared interfaces, migrations and integration. Do not change unowned contracts while another packet depends on them; record and review the change first. No unrelated refactor, dependency upgrade, model runtime or new backend deployment.

## Work

1. Keep local examples convenient, but clearly distinguish test scaffolding from the production profile. Use existing requireTls/routing TLS settings for remote host transport; no disabled certificate verification as a passing test.
2. Prove certificate verification, identity binding, wrong audience/endpoint refusal and rotation with real processes/pods. Public TLS termination must have a documented trusted ingress/boundary and forwarded-header policy.
3. Supply only each host's own secret to its workload. Keep example administrative control on loopback and out of public/internal Services. Separate migration/administrative database credentials from application runtime privileges where the adapter permits it.
4. Declare pool, link, connection, pending-frame, byte, timeout and probe budgets coherently. Document the client-count × owner-count link cost and coordinator connection budget.
5. Exercise SIGTERM, slow drain and rolling updates; align grace periods with the measured bound. Do not claim readiness removes or transfers existing WebSockets.
6. Add/read the appropriate network isolation example; validate it on a CNI that actually enforces it before claiming NetworkPolicy proof. No mandatory service mesh or Kubernetes operator.
7. Use a reproducible pinned toolchain/image build and document whether the shipped artifact is built output or the current TypeScript example runner. Inspect dependency vulnerabilities on the pinned graph; triage reachable findings, and avoid unrelated major upgrades.
8. Expose sanitized existing diagnostics/counters for authority withdrawal, stale routing, reset, queue pressure, cursor pressure, ownership change, recovery and cleanup. Never log caller credentials, host seeds, lease tokens, payloads or arbitrary high-cardinality secret-derived labels.
9. Update all migration/runbook steps, including 0005 and any new migration. Exercise clean install, populated upgrade/refusal, backup/restore and old-binary compatibility. Do not add a fake down migration.
10. Write the supported operating envelope and limitations, including coordinator availability, frozen-owner behavior and any unverified cloud/multi-node paths.

## Tests and proof

Run Compose with real TLS links, public clients and fault controls. Apply manifests to a disposable local cluster; exercise scale, replacement and rollout. Validate secret/control-port/network isolation from an unauthorized peer. Run real PostgreSQL upgrade/restore tests. A YAML text assertion, server dry run or in-process TLS test alone does not satisfy deployment runtime proof.

[TEST_MATRIX.md](../TEST_MATRIX.md) defines the named T cases. [VERIFICATION.md](../VERIFICATION.md) defines actual commands, evidence categories and final gates. Add new tests under `src/tests/` using existing conventions, not beside source.

## Acceptance criteria

| ID | Requirement | Proof that distinguishes a correct implementation | Test cases |
| --- | --- | --- | --- |
| DH08-01 | The production host-to-host path uses verified TLS in independent processes. | Positive traffic plus wrong CA/name/expired certificate/endpoint negatives; no insecure verification bypass. | T47 |
| DH08-02 | Host credentials and administrative surfaces are isolated appropriately. | Each workload receives its own secret; control ports and private RPCs are unreachable publicly; sanitized errors/logs. | T48, T51 |
| DH08-03 | Limits, pools, probes and shutdown budgets form one documented profile. | Executable configuration checks and runtime counters validate the declared capacity. | T37, T49, T52 |
| DH08-04 | Pod scale, replacement and rollout run against real Kubernetes workloads. | Public traffic/state/authority checks during transitions; observed downtime/reconnect behavior recorded. | T31, T49 |
| DH08-05 | Network isolation claims are backed by actual enforcement or explicitly remain unverified. | Unauthorized-peer probe on a policy-capable cluster; no PASS from YAML alone. | T48 |
| DH08-06 | Build/dependency inputs are reproducible and security findings are triaged. | Frozen lockfile, recorded runtime/image identifiers and reachable-advisory disposition; no unreviewed major upgrades. | T53 |
| DH08-07 | Diagnostics explain failures without secrets or sensitive payloads. | Canary secret/redaction tests and operational counters for denied authority, reset, pressure and recovery. | T51 |
| DH08-08 | Migration and restore paths preserve ownership, grants and durable state. | Clean install/populated upgrade/refusal/backup restore; only append-only migration changes. | T50 |
| DH08-09 | Fresh-clone database instructions run without ignored private scripts. | Tracked conformance entry point and complete migration list; documented manual or automated provisioning works. | T50 |
| DH08-10 | The final profile states its exact verified availability and capacity limits. | Measurements and remaining environment limits; no universal production-readiness claim. | T52, T53 |

## Completion and handoff

The demo control listener and plaintext examples are not production controls. If TLS, network-policy enforcement or required deployment proof cannot run, mark those profile criteria incomplete and state exactly what was exercised.

Update the acceptance rows, [packet handoff](../handoffs/P08.md), [LEDGER.md](../LEDGER.md) and [HANDOFF.md](../HANDOFF.md). Record changed paths, actual candidate, tests/commands/results, any stale evidence, review findings and the next safe action. Preserve honest NOT RUN/BLOCKED statuses.
