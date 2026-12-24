# Supported production baseline to prove

## What “ready” means here

The final claim is: **the identified candidate passed this declared deployment/workload/failure profile**. It is not a guarantee of unlimited scale, every cloud environment, hostile co-tenant isolation or fault-free operation.

The local coding agent records actual hardware, image/runtime versions, configuration and observed limits. Results from one machine or cluster are measurements of that setup, not universal throughput promises.

## Required profiles

| Profile | Required behavior |
| --- | --- |
| A — default single host | Starts through current and compatibility imports; no required database, host credentials, broker or internal transport |
| B — replicas of one host | One active logical owner; standby alive/started but unready; crash takeover, paused-owner safety, drain and rollout behavior documented |
| C — application namespaces | Independent namespace stores; same public identifiers cannot share authority/data/cursors |
| D — distributed namespace | Distinct stable host IDs; one owner per session; secure routes, complete authorized aggregation and safe transfer/adoption |

## Minimum hardening workload

- Independent-process D topology: 1 → 3 → 10 → 3 owners with real PostgreSQL and a load balancer.
- Real Kubernetes scaling: 1 → 3 → 5 → 3 with stable host identity and replacement instance identity, plus A/B smoke and rolling behavior. Record local resource limitations as missing proof rather than substitute in-process objects.
- Protected catalogue: 1,001 authorized sessions on one owner, at least 129 on another, hidden interleaved resources, equal sort keys and a second namespace reusing public IDs.
- Concurrency: at least 32 public connections and 16 concurrent operations in a default 10-minute mixed-load run, plus deterministic race cases. Set consistent limits before running and report explicit refusals separately from unexpected failures.
- Security: actual durable application grant removal with all invalidation hints suppressed; established host credential expiry; relay generation replacement; queued disclosure; reconnect/restart/transfer/adoption.
- Resource pressure: slow receiver, large frames, pending setup/link bursts, cursor exhaustion, owner outage and coordinator loss.
- Deployment: verified host-to-host TLS, credential isolation, private/control-port isolation, SIGTERM and rollback/restore procedure. NetworkPolicy claims require actual enforcement.

These numbers are acceptance fixtures, not SDK hardcoded quotas or product SLAs. Raising or lowering them requires a recorded reason and cannot silently remove the counterexample being tested (especially >128, >1,000 and >8 remote links).

## Capacity must be a coherent configuration

Document maximum live members, per-host instances during rolling replacement, remote links per public connection, pending requests, queue bytes/items, cursor state, connections per host and PostgreSQL pool/ownership connections.

The current routing approach can create links proportional to public connections multiplied by owners contacted. The chosen profile must measure that cost and refuse excess load predictably. Do not claim that a larger replica count alone improves all existing long-lived client workloads.

## Availability and security boundaries

- Safe unavailability on coordinator loss is acceptable and must be observed. It is not database high availability.
- A paused predecessor retaining its database lease can prevent takeover. Do not steal ownership to improve a benchmark; record the bound/dependency.
- Explicit transfer or orphan adoption handles placement changes. Automatic balancing/scheduling is not added.
- Namespace members remain trusted components of one deployment. Isolation from a malicious member with shared database credentials is outside this model.
- Application auth/provider implementations have obligations. Demonstrate a conforming fixture and reject unsupported distributed freshness configurations rather than claiming every callback is safe.
- Public TLS termination, DNS, certificate issuance, database backup/HA and external provider fencing are deployment responsibilities with tested integration points.
- Test-only control endpoints and synthetic example authentication are not production administration/authentication.
- Cloud load balancers, Ingress, multi-node/network failure tolerance and managed PostgreSQL are claimed only when actually exercised. If not, list them clearly as unverified environments.
- No exactly-once claim for arbitrary external effects; preserve idempotency keys and uncertain outcomes.

## Final profile record

P09/P10 must fill in: candidate fingerprint; runtime/dependencies; process/pod/namespace counts; TLS/certificate setup; authority adapter; database version; CNI/policy enforcement; limits; dataset; concurrency; run length; p50/p95/p99 or available latency percentiles; error/reset/refusal counts; peak resource metrics; failover/recovery observations; cleanup state; and untested environments.
