# Kubernetes example

These manifests run the multi-host topologies on Kubernetes, and a driver
checks them through real pods. They are examples, not a supported chart.
Nothing in the SDK calls the Kubernetes API.

## Files

| File | What it creates |
| --- | --- |
| [`namespace.yaml`](namespace.yaml) | The Kubernetes Namespace `ahp-example`. |
| [`postgres.yaml`](postgres.yaml) | A throwaway PostgreSQL and its connection Secret. |
| [`setup.yaml`](setup.yaml) | A Job that applies the migrations to one schema per SDK namespace. |
| [`single.yaml`](single.yaml) | Scenario A: one host, one derived namespace. |
| [`replicated.yaml`](replicated.yaml) | Scenario B: two replicas of one host name. One is active, one is a standby. |
| [`distributed.yaml`](distributed.yaml) | Scenario D: a StatefulSet of three hosts active in one shared namespace and a PodDisruptionBudget. |
| [`networkpolicy.yaml`](networkpolicy.yaml) | Ingress restrictions for distributed routing and PostgreSQL. |
| [`acceptance.ts`](acceptance.ts) | Applies everything, creates the membership and routing TLS Secrets, and runs sixteen checks. |

Scenario C, independent namespaces, is the single or replicated manifest
applied once per SDK namespace with a different `AHP_NAMESPACE_ID`.

## How SDK settings map onto Kubernetes

| Kubernetes input | SDK meaning |
| --- | --- |
| StatefulSet pod name | `topology.hostId`. Stable when the pod is replaced. |
| Deployment replicas with one fixed name | Replicas of one `hostId` in `replicated` mode. |
| Pod UID | `topology.instanceId`. New for every pod. Never a credential. |
| Secret `<name>-policy` | The membership policy, the same for every member. |
| Secret `<name>-credentials`, one key per host | Host credentials. Each pod mounts only its own key. |
| Headless Service DNS name of a pod | The internal endpoint listed for that host in the policy. |
| `startupProbe`, `livenessProbe`, `readinessProbe` | `/startupz`, `/livez`, `/readyz`. |
| `terminationGracePeriodSeconds` | Covers `drain()` plus the transport shutdown timeout. |
| `AHP_NAMESPACE_ID` | The SDK namespace. Independent of the Kubernetes Namespace. |

## Run it

You need local `openssl`, `kubectl`, a cluster with a NetworkPolicy-enforcing CNI, and the
example, PostgreSQL and probe images in that cluster. With minikube:

```sh
docker compose -f examples/host/docker-compose.yaml build tools-a
minikube image load ahp-multi-host-example:local postgres:17.12-bookworm busybox:1.36.1
pnpm exec vite-node examples/host/kubernetes/acceptance.ts
```

The driver uses the current `kubectl` context. Set `AHP_KUBE_CONTEXT` to
choose another. It deletes the `ahp-example` Namespace when it finishes. Pass
`--keep` to leave everything running, and run it again to repeat the checks
against the same pods. A namespace kept by an older driver with only three
pre-authorized distributed identities or plaintext endpoints must be deleted before
re-running: the driver initially reuses existing membership Secrets. K16 rotates the
distributed Secrets to a higher policy revision. The driver
also reuses the TLS Secret when the namespace is kept; its two-day certificates
are for short-lived runs only. `--json <file>` writes the results.

| Check | What it proves |
| --- | --- |
| K1 | The API server accepts every manifest in a server-side dry run with strict schema validation: unknown or duplicate fields are rejected. |
| K2 | Three hosts become ready. Each pod name is the host identity and each pod UID is the instance identity. |
| K3 | A replicated host has one ready pod and one standby. The standby is alive, started, not ready, not restarting, and absent from the Service. |
| K4 | A client on one pod reaches a session owned by another pod through the headless Service. |
| K5 | The public Service shows one merged catalogue whichever pod answers. |
| K6 | A replaced pod keeps its host name and gets a new instance identity. Its session keeps exactly one owner. |
| K7 | Deleting the active replica makes the standby ready, with the session restored and the ownership epoch advanced. |
| K8 | A rolling restart of every host completes. Each session keeps one owner and its state. |
| K9 | The single-host manifest runs one ready host with its derived namespace. |
| K10 | A rolling update of the replicated host replaces both replicas and ends with one active pod, one standby and the session intact. |
| K11 | Five pre-authorized identities scale 1→3→5→3; new sessions route and appear in the merged catalogue, and transfers to pod 0 advance their database ownership epochs before scale-down. |
| K12 | An unauthorized pod cannot reach routing or PostgreSQL; a pod with the distributed host-set label can reach routing. |
| K13 | Cross-pod routing works over TLS; plaintext, an untrusted CA and a certificate name mismatch are refused. |
| K14 | During a distributed rolling restart, sample readiness and exercise complete-or-error catalogues and subscriptions; afterwards compare ownership and state, and report failed client attempts. |
| K15 | Hold a root watcher across 3→4→3 scaling, transfer pod 3's sessions before removal, and compare reconnected counts with SQL. Each reset window must have an unchanged `host_events` maximum sequence. This does not inject dropped hints: membership changes can send PostgreSQL `NOTIFY` without adding an event row, and pod-0-only suppression is not implemented. |
| K16 | Rotate the distributed policy revision and credentials and restart the StatefulSet. Sample readiness and membership counts, require complete-or-error lists, and compare session ownership and state afterwards. Report maximum observed unavailability and the sampled zero-ready duration; old-revision hosts are fenced, so this is not a one-unavailable guarantee. Sampling can miss short outages or instance overlaps. Same-revision overlapping-verifier rotation is not tested: the example generates one verifier per host and the store refuses changed policy at the same revision. |

## What to know before adapting these

- To run more than one active host, give each a distinct host name. A
  StatefulSet in `distributed` mode does that. Raising `replicas` on a
  Deployment gives replicas of one name, which are active-passive.
- A standby is never ready. Kubernetes therefore reports a `replicated`
  Deployment as one available replica of two, permanently. `kubectl rollout
  status`, Helm `--wait` and similar checks do not complete for it, and after
  `progressDeadlineSeconds` the Deployment shows `ProgressDeadlineExceeded`.
  The workload is healthy in that state. Judge it by "exactly one ready pod",
  as check K10 does.
- The `replicated` Deployment needs `maxUnavailable: 100%`. With a smaller
  value Kubernetes waits for a new pod to become ready before it removes the
  old active pod, and no new pod can become ready while the old one is active.
  An update then never finishes.
- With that setting Kubernetes replaces both pods without waiting for
  readiness. Expect a few seconds with no ready pod during an update, until a
  new pod has started and taken over.
- Pods that are still terminating are instances of the host too. Set
  `maxInstances` in the policy to at least replicas, plus surge, plus the pods
  that may still be terminating. The example uses five. An instance beyond the
  limit is refused, exits, and is restarted by Kubernetes until one leaves.
- The distributed StatefulSet uses `RollingUpdate` with partition 0; its
  PodDisruptionBudget permits at most one voluntary eviction while all three
  pods are ready. A budget does not constrain StatefulSet rolling updates or
  involuntary failures. K14 samples readiness during the update rather than
  claiming uninterrupted connections: in-flight connections may close.
- `single` mode has no standby. Keep one replica and `strategy: Recreate`.
- The internal Service sets `publishNotReadyAddresses`. The coordination
  store decides which member may be dialled, not Kubernetes readiness.
- The internal port must not be reachable by clients. Do not add it to an
  Ingress or a public Service. The example NetworkPolicy permits routing only
  from pods with the distributed host-set label and PostgreSQL only from host
  pods and the setup Job; it requires an enforcing CNI. Protect the ability to
  create or relabel pods: labels are not authentication. Public port 8080 remains
  open, and these policies do not restrict egress.
- The distributed example uses `wss:` between pods. The driver uses local
  OpenSSL to generate a throwaway CA and per-pod server certificates with pod
  DNS names in an OS temporary directory, creates a Secret, and removes the
  temporary files. Each pod mounts only its own server key and certificate.
  A second CA certificate is mounted only for the negative test. This is
  server-authenticated TLS, not mutual TLS: no client certificate is sent or
  tested; hosts authenticate with membership credentials inside the encrypted
  link. For production TLS policy see the
  [guide](../../../docs/guides/multi-host.md#tls-between-hosts).
- All host credentials are keys of one Secret here, and `subPathExpr` mounts
  one key per pod. The kubelet can read the whole Secret. Use one Secret per
  host or a secrets driver if that matters to you.
- The membership Secrets are initially created once. Creating them again with new keys
  at the same revision makes a conflicting policy, and hosts refuse it. K16 publishes
  a higher revision; members on the old revision are fenced and may become unavailable.
- The control port (`AHP_CONTROL_PORT`) is example scaffolding for the
  driver. It is bound to the pod's loopback. Remove it in a real deployment.
- PostgreSQL here has no persistent volume. Use your own database.
