/**
 * Live acceptance driver for the Kubernetes manifests in this directory.
 *
 * It applies the manifests to the cluster `kubectl` points at, waits for the
 * pods, and then proves through real pods what the manifests claim: probe and
 * readiness behaviour, the pod-name and pod-UID identity mapping, routing
 * between pods, pod replacement, failover of a replicated host and a rolling
 * restart. It needs `kubectl`, a cluster that can run the example image
 * (`ahp-multi-host-example:local`), PostgreSQL, and the `busybox:1.36.1` probe image.
 *
 *   docker compose -f examples/host/docker-compose.yaml build tools-a
 *   minikube image load ahp-multi-host-example:local postgres:17.12-bookworm busybox:1.36.1
 *   pnpm exec vite-node examples/host/kubernetes/acceptance.ts [--keep] [--json <file>]
 *
 * Set AHP_KUBE_CONTEXT to use a context other than the current one. Everything
 * is created in the Kubernetes Namespace `ahp-example` and deleted at the end
 * unless `--keep` is given.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { HOST_HEALTH_LIVE_PATH, HOST_HEALTH_READY_PATH, HOST_HEALTH_STARTUP_PATH, namespaceSchemaName } from "@host";
import { parseUnknownJson } from "@jsonrpc";
import { createExampleMembership, ExamplePeer, sessionUri } from "../support";

const namespace = "ahp-example";
const manifest = (name: string): string => fileURLToPath(new URL(`./${name}`, import.meta.url));
const context = process.env.AHP_KUBE_CONTEXT;
const scope = [...(context === undefined || context === "" ? [] : ["--context", context]), "-n", namespace];
const kubectl = (...args: string[]): Promise<string> => new Promise((resolve, reject) => {
  execFile("kubectl", [...scope, ...args], { maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error) reject(new Error(`kubectl ${args.slice(0, 4).join(" ")} failed: ${stderr.trim().split("\n").at(-1) ?? ""}`));
    else resolve(stdout);
  });
});
const read = async <T>(...args: string[]): Promise<T> => parseUnknownJson(await kubectl(...args, "-o", "json")) as T;
const until = async <T>(probe: () => Promise<T | undefined | false>, label: string, timeoutMs = 120_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await delay(500);
  }
};

interface Pod { readonly name: string; readonly uid: string; readonly ip?: string; readonly ready: boolean; readonly started: boolean; readonly restarts: number; readonly phase: string; readonly terminating: boolean }
interface RawPod {
  metadata: { name: string; uid: string; deletionTimestamp?: string };
  status: { phase: string; podIP?: string; conditions?: { type: string; status: string }[]; containerStatuses?: { restartCount: number; started?: boolean }[] };
}
const pods = async (app: string): Promise<Pod[]> => (await read<{ items: RawPod[] }>("get", "pods", "-l", `app=${app}`)).items.map((pod) => ({
  name: pod.metadata.name, uid: pod.metadata.uid, phase: pod.status.phase, terminating: pod.metadata.deletionTimestamp !== undefined,
  ...(pod.status.podIP === undefined ? {} : { ip: pod.status.podIP }),
  ready: pod.status.conditions?.some((condition) => condition.type === "Ready" && condition.status === "True") === true,
  started: pod.status.containerStatuses?.[0]?.started === true, restarts: pod.status.containerStatuses?.[0]?.restartCount ?? 0,
})).sort((left, right) => left.name.localeCompare(right.name));
/** Pod addresses a Service currently sends new connections to. */
const serviceAddresses = async (service: string): Promise<string[]> => (await read<{ items: { endpoints?: { addresses: string[]; conditions?: { ready?: boolean } }[] }[] }>(
  "get", "endpointslices", "-l", `kubernetes.io/service-name=${service}`)).items.flatMap((slice) => slice.endpoints ?? [])
  .filter((endpoint) => endpoint.conditions?.ready === true).flatMap((endpoint) => endpoint.addresses).sort();

const forwards = new Set<ChildProcess>();
/** `kubectl port-forward` to one pod or Service, on a free local port. */
const forward = (target: string, remotePort: number): Promise<{ readonly port: number; close(): void }> => new Promise((resolve, reject) => {
  const child = spawn("kubectl", [...scope, "port-forward", target, `:${String(remotePort)}`], { stdio: ["ignore", "pipe", "pipe"] });
  forwards.add(child);
  let output = "";
  const timer = setTimeout(() => {
    child.kill();
    reject(new Error(`Port-forward to ${target} did not start.`));
  }, 20_000);
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    const match = /Forwarding from 127\.0\.0\.1:(\d+)/u.exec(output);
    if (match === null) return;
    clearTimeout(timer);
    resolve({ port: Number(match[1]), close: () => {
      forwards.delete(child);
      child.kill();
    } });
  });
  child.on("exit", () => {
    clearTimeout(timer);
    forwards.delete(child);
    reject(new Error(`Port-forward to ${target} ended.`));
  });
});
const through = async <T>(target: string, remotePort: number, use: (port: number) => Promise<T>): Promise<T> => {
  const tunnel = await forward(target, remotePort);
  try {
    return await use(tunnel.port);
  } finally {
    tunnel.close();
  }
};

interface Status {
  mode: string; phase: string; ready: boolean; hostId?: string; namespaceId?: string; instanceId?: string; epoch?: string;
  sessions: { uri: string; title?: string }[]; routing: { connections: number; links: number };
  members: { hostId: string; instanceId: string; role: string; endpoint?: string }[];
}
/** The example's control listener is bound to the pod's loopback, so only a port-forward reaches it. */
const status = (pod: string): Promise<Status> => through(`pod/${pod}`, 9090, async (port) => {
  const response = await fetch(`http://127.0.0.1:${String(port)}/status`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  return await response.json() as Status;
});
const probe = (pod: string, path: string): Promise<{ status: number; body: unknown }> => through(`pod/${pod}`, 8080, async (port) => {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, { signal: AbortSignal.timeout(5_000) });
  return { status: response.status, body: await response.json().catch(() => undefined) };
});
/** One protocol client connected to a pod or a Service for the duration of `use`. */
const client = <T>(target: string, remotePort: number, subject: string, clientId: string, use: (peer: ExamplePeer) => Promise<T>): Promise<T> => through(target, remotePort, async (port) => {
  const peer = await ExamplePeer.connect(`ws://127.0.0.1:${String(port)}/`, subject);
  try {
    await peer.initialize(clientId);
    return await use(peer);
  } finally {
    await peer.close();
  }
});
const owners = async (app: string, uri: string): Promise<{ pod: string; title?: string }[]> => {
  const found: { pod: string; title?: string }[] = [];
  for (const pod of (await pods(app)).filter((candidate) => candidate.ready && !candidate.terminating)) {
    const session = (await status(pod.name)).sessions.find((entry) => entry.uri === uri);
    if (session !== undefined) found.push({ pod: pod.name, ...(session.title === undefined ? {} : { title: session.title }) });
  }
  return found;
};

const tools = ["support-tools-0", "support-tools-1", "support-tools-2"] as const;
const authorizedTools = [...tools, "support-tools-3", "support-tools-4"];
const toolsEndpoint = (hostId: string): string => `wss://${hostId}.support-tools-internal:7000/`;

/** A fresh test CA and a distinct server certificate for each authorized StatefulSet pod. */
const ensureRoutingTls = async (): Promise<void> => {
  if (await kubectl("get", "secret", "support-tools-tls").then(() => true, () => false)) return;
  const directory = mkdtempSync(join(tmpdir(), "ahp-routing-tls-"));
  const path = (name: string): string => join(directory, name);
  const openssl = (...args: string[]): void => {
    execFileSync("openssl", args, { stdio: "ignore" });
  };
  try {
    for (const name of ["ca", "other-ca"]) openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2",
      "-subj", `/CN=ahp-example-${name}`, "-keyout", path(`${name}.key`), "-out", path(`${name}.crt`));
    const files = [`--from-file=ca.crt=${path("ca.crt")}`, `--from-file=other-ca.crt=${path("other-ca.crt")}`];
    for (const [index, host] of authorizedTools.entries()) {
      const dns = `${host}.support-tools-internal`;
      openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-subj", `/CN=${dns}`, "-keyout", path(`${host}.key`), "-out", path(`${host}.csr`));
      writeFileSync(path("extensions.cnf"), `subjectAltName=DNS:${dns}\nextendedKeyUsage=serverAuth\n`);
      openssl("x509", "-req", "-in", path(`${host}.csr`), "-CA", path("ca.crt"), "-CAkey", path("ca.key"), "-set_serial", String(index + 1),
        "-days", "2", "-extfile", path("extensions.cnf"), "-out", path(`${host}.crt`));
      for (const extension of ["key", "crt"]) files.push(`--from-file=${host}.${extension}=${path(`${host}.${extension}`)}`);
    }
    await kubectl("create", "secret", "generic", "support-tools-tls", ...files);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

/** Creates membership once, or publishes new credentials and policy at an explicitly higher revision. */
const ensureMembership = async (name: string, namespaceId: string, hosts: Parameters<typeof createExampleMembership>[1], revision?: number): Promise<void> => {
  if (revision === undefined && await kubectl("get", "secret", `${name}-policy`).then(() => true, () => false)) return;
  const directory = mkdtempSync(join(tmpdir(), "ahp-membership-"));
  try {
    const membership = createExampleMembership(namespaceId, hosts, revision);
    writeFileSync(join(directory, "policy.json"), JSON.stringify(membership.policy));
    const files: string[] = [];
    for (const [hostId, credential] of membership.credentials) {
      writeFileSync(join(directory, `${hostId}.json`), JSON.stringify(credential), { mode: 0o600 });
      files.push(`--from-file=${hostId}.json=${join(directory, `${hostId}.json`)}`);
    }
    const publish = async (secret: string, ...sources: string[]): Promise<void> => {
      if (revision === undefined) {
        await kubectl("create", "secret", "generic", secret, ...sources);
      } else {
        const definition = await kubectl("create", "secret", "generic", secret, ...sources, "--dry-run=client", "-o", "json");
        const path = join(directory, `${secret}.json`);
        writeFileSync(path, definition, { mode: 0o600 });
        await kubectl("apply", "-f", path);
      }
    };
    // During rotation, subPath mounts keep existing pods on their old credential files until replacement.
    if (revision === undefined) await publish(`${name}-policy`, `--from-file=policy.json=${join(directory, "policy.json")}`);
    await publish(`${name}-credentials`, ...files);
    if (revision !== undefined) await publish(`${name}-policy`, `--from-file=policy.json=${join(directory, "policy.json")}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const results: { id: string; title: string; ok: boolean; detail?: string; ms: number }[] = [];
const check = async (id: string, title: string, run: () => Promise<void> | Promise<string>): Promise<void> => {
  const started = Date.now();
  try {
    const detail = await run();
    results.push({ id, title, ok: true, ...(detail === undefined ? {} : { detail }), ms: Date.now() - started });
    process.stdout.write(`PASS ${id} ${title}${detail === undefined ? "" : `\n     ${detail}`}\n`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    results.push({ id, title, ok: false, detail, ms: Date.now() - started });
    process.stdout.write(`FAIL ${id} ${title}\n     ${detail}\n`);
  }
};

const keep = process.argv.includes("--keep");
const jsonAt = process.argv.indexOf("--json");
// Session names are unique per run, so the driver can run again against a kept namespace.
const run = Date.now().toString(36);
const appSession = sessionUri(`k8s-app-${run}`);
const alpha = sessionUri(`k8s-alpha-${run}`);
const beta = sessionUri(`k8s-beta-${run}`);
const files = ["postgres.yaml", "setup.yaml", "single.yaml", "replicated.yaml", "distributed.yaml", "networkpolicy.yaml"];

try {
  await kubectl("apply", "-f", manifest("namespace.yaml"));
  await check("K1", "the API server accepts every manifest under strict schema validation (server-side dry run)", async () => {
    // Strict validation rejects unknown and duplicate fields against the cluster's own API schema.
    for (const file of files) await kubectl("apply", "--dry-run=server", "--validate=strict", "-f", manifest(file));
  });
  await kubectl("apply", "-f", manifest("postgres.yaml"));
  await kubectl("rollout", "status", "deployment/postgres", "--timeout=240s");
  await ensureRoutingTls();
  await ensureMembership("support-tools", "ahp-namespace:support/shared", authorizedTools.map((hostId) => ({ hostId, endpoint: toolsEndpoint(hostId) })));
  await ensureMembership("support-app", "ahp-namespace:support-app/default", [{ hostId: "support-app", maxInstances: 5 }]);
  await kubectl("apply", "-f", manifest("setup.yaml"));
  await kubectl("wait", "--for=condition=complete", "job/ahp-example-migrate", "--timeout=300s");
  for (const file of ["single.yaml", "replicated.yaml", "distributed.yaml", "networkpolicy.yaml"]) await kubectl("apply", "-f", manifest(file));

  await check("K2", "three distinct logical hosts become ready, and each pod name and pod UID is the SDK host and instance identity", async () => {
    await kubectl("rollout", "status", "statefulset/support-tools", "--timeout=300s");
    const running = await until(async () => {
      const current = await pods("support-tools");
      return current.length === 3 && current.every((pod) => pod.ready) ? current : undefined;
    }, "three ready hosts");
    assert.deepEqual(running.map((pod) => pod.name), [...tools]);
    for (const pod of running) {
      const reported = await status(pod.name);
      assert.equal(reported.hostId, pod.name);
      assert.equal(reported.instanceId, pod.uid);
      assert.equal(reported.namespaceId, "ahp-namespace:support/shared");
      assert.deepEqual([reported.mode, reported.phase, reported.ready], ["distributed", "active", true]);
      // The store lists every member with the internal endpoint trusted policy names for it.
      assert.deepEqual(reported.members.map((member) => [member.hostId, member.role, member.endpoint]), tools.map((hostId) => [hostId, "active", toolsEndpoint(hostId)]));
      assert.equal(pod.restarts, 0);
    }
    assert.equal((await serviceAddresses("support-tools")).length, 3);
  });

  await check("K3", "a replicated host runs one ready pod and one healthy standby that the Service never selects", async () => {
    const [active, standby] = await until(async () => {
      const current = await pods("support-app");
      const ready = current.filter((pod) => pod.ready);
      const waiting = current.filter((pod) => !pod.ready && pod.started);
      return current.length === 2 && ready.length === 1 && waiting.length === 1 && ready[0] !== undefined && waiting[0] !== undefined ? [ready[0], waiting[0]] as const : undefined;
    }, "one active and one standby replica");
    // The probes map onto the documented phases: a standby is alive and started, and not ready.
    assert.deepEqual(await probe(standby.name, HOST_HEALTH_LIVE_PATH), { status: 200, body: { status: "ok", phase: "standby" } });
    assert.equal((await probe(standby.name, HOST_HEALTH_STARTUP_PATH)).status, 200);
    assert.deepEqual(await probe(standby.name, HOST_HEALTH_READY_PATH), { status: 503, body: { status: "unavailable", phase: "standby" } });
    assert.equal((await probe(active.name, HOST_HEALTH_READY_PATH)).status, 200);
    // It is not restarting and not crash looping: Kubernetes simply keeps it out of the Service.
    assert.equal(standby.restarts, 0);
    assert.equal(standby.phase, "Running");
    assert.deepEqual(await serviceAddresses("support-app"), [active.ip]);
    const [activeStatus, standbyStatus] = [await status(active.name), await status(standby.name)];
    assert.deepEqual([activeStatus.hostId, standbyStatus.hostId], ["support-app", "support-app"]);
    assert.deepEqual([activeStatus.instanceId, standbyStatus.instanceId], [active.uid, standby.uid]);
    assert.deepEqual([activeStatus.phase, standbyStatus.phase], ["active", "standby"]);
  });

  await check("K11", "distributed hosts scale 1 to 3 to 5 to 3 with transferred sessions and advanced ownership epochs", async () => {
    const original = (await read<{ spec: { replicas: number } }>("get", "statefulset", "support-tools")).spec.replicas;
    const schema = namespaceSchemaName("ahp-namespace:support/shared");
    assert.match(schema, /^[a-z_][a-z0-9_]*$/u);
    type SessionRow = { session_uri: string; owner_host_id: string; ownership_epoch: string };
    const rows = async (): Promise<SessionRow[]> => {
      const query = `SELECT coalesce(json_agg(row_to_json(s)), '[]'::json) FROM (SELECT session_uri, owner_host_id, ownership_epoch::text FROM "${schema}".sessions WHERE lifecycle_status <> 'retired') s`;
      const output = await kubectl("exec", "deployment/postgres", "--", "sh", "-c",
        "psql -X -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At -c \"$1\"", "--", query);
      return parseUnknownJson(output) as SessionRow[];
    };
    const ready = async (count: number): Promise<Pod[]> => until(async () => {
      const current = await pods("support-tools");
      return current.length === count && current.every((pod) => pod.ready && !pod.terminating) ? current : undefined;
    }, `${String(count)} ready distributed hosts`, 300_000);
    const scale = async (count: number): Promise<Pod[]> => {
      await kubectl("scale", "statefulset/support-tools", `--replicas=${String(count)}`);
      const current = await ready(count);
      assert.deepEqual(current.map((pod) => pod.name), authorizedTools.slice(0, count));
      for (const pod of current) {
        const reported = await status(pod.name);
        assert.equal(reported.hostId, pod.name);
        assert.equal(reported.instanceId, pod.uid);
      }
      await until(async () => (await serviceAddresses("support-tools")).length === count, "Service endpoints match scale");
      return current;
    };
    const sessions = new Map<string, string>();
    const catalogue = async (): Promise<void> => {
      await until(async () => {
        await client("service/support-tools", 80, "senior", `k8s-scale-list-${run}`, async (peer) => {
          const resources: string[] = [];
          let cursor: string | undefined;
          do {
            const page: { items: { resource: string }[]; nextCursor?: string } = await peer.call("listSessions", { channel: "ahp-root://", limit: 50, ...(cursor === undefined ? {} : { cursor }) });
            resources.push(...page.items.map((item) => item.resource));
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          assert.equal(new Set(resources).size, resources.length);
          for (const uri of sessions.values()) assert.ok(resources.includes(uri), `catalogue missing ${uri}`);
        });
        return true;
      }, "complete scaled catalogue");
    };
    try {
      for (const count of [1, 3, 5]) {
        const current = await scale(count);
        for (const pod of current) {
          if (sessions.has(pod.name)) continue;
          const uri = sessionUri(`k8s-scale-${pod.name}-${run}`);
          await client(`pod/${pod.name}`, 8080, "senior", `k8s-scale-write-${pod.name}-${run}`, async (peer) => {
            await peer.call("createSession", { channel: uri });
          });
          sessions.set(pod.name, uri);
          assert.deepEqual((await owners("support-tools", uri)).map((owner) => owner.pod), [pod.name]);
        }
        for (const [owner, uri] of sessions) {
          await client("service/support-tools", 80, "senior", `k8s-scale-service-${owner}-${run}`, async (peer) => {
            const result = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: uri });
            assert.equal(result.snapshot.state.lifecycle, "ready");
          });
          const other = current.find((pod) => pod.name !== owner);
          if (other) await client(`pod/${other.name}`, 8080, "senior", `k8s-scale-cross-${owner}-${run}`, async (peer) => {
            const result = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: uri });
            assert.equal(result.snapshot.state.lifecycle, "ready");
          });
        }
        await catalogue();
      }
      for (const pod of authorizedTools.slice(3)) {
        const owned = (await rows()).filter((row) => row.owner_host_id === pod);
        assert.ok(owned.some((row) => row.session_uri === sessions.get(pod)));
        for (const before of owned) {
          assert.equal((await rows()).filter((row) => row.session_uri === before.session_uri).length, 1);
          await through(`pod/${pod}`, 9090, async (port) => {
            const params = new URLSearchParams({ session: before.session_uri, to: "support-tools-0" });
            const response = await fetch(`http://127.0.0.1:${String(port)}/transfer?${params.toString()}`, { method: "POST", signal: AbortSignal.timeout(30_000) });
            assert.equal(response.status, 200, `transfer ${before.session_uri}`);
          });
          const after = (await rows()).filter((row) => row.session_uri === before.session_uri);
          assert.equal(after.length, 1);
          const moved = after[0];
          assert.ok(moved);
          assert.equal(moved.owner_host_id, "support-tools-0");
          assert.ok(BigInt(moved.ownership_epoch) > BigInt(before.ownership_epoch));
          await until(async () => {
            const found = await owners("support-tools", before.session_uri);
            return found.length === 1 && found[0]?.pod === "support-tools-0" ? true : undefined;
          }, `one new owner of ${before.session_uri}`);
        }
      }
      await scale(3);
      await catalogue();
      for (const uri of sessions.values()) await client("service/support-tools", 80, "senior", `k8s-scale-final-${run}`, async (peer) => {
        const result = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: uri });
        assert.equal(result.snapshot.state.lifecycle, "ready");
      });
    } finally {
      await scale(original);
    }
  });

  await check("K4", "a client on one pod reaches a session owned by another pod over the headless Service", async () => {
    await client("pod/support-tools-0", 8080, "senior", "k8s-owner", async (peer) => {
      await peer.call("createSession", { channel: alpha });
    });
    await client("pod/support-tools-1", 8080, "senior", "k8s-ingress", async (peer) => {
      const subscribed = await peer.call<{ snapshot: { fromSeq: number; state: { lifecycle: string } } }>("subscribe", { channel: alpha });
      assert.equal(subscribed.snapshot.state.lifecycle, "ready");
      peer.notify("dispatchAction", { channel: alpha, clientSeq: 1, action: { type: "session/titleChanged", title: "Routed between pods" } });
      const action = await peer.wait(() => peer.actions(alpha).find((envelope) => envelope.action.title === "Routed between pods"), 10_000, "routed action");
      assert.ok(action.serverSeq > subscribed.snapshot.fromSeq);
      assert.ok((await status("support-tools-1")).routing.links >= 1);
    });
    assert.deepEqual(await owners("support-tools", alpha), [{ pod: "support-tools-0", title: "Routed between pods" }]);
  });

  await check("K5", "the public Service shows one merged catalogue whichever pod answers", async () => {
    await client("pod/support-tools-2", 8080, "senior", "k8s-second-owner", async (peer) => {
      await peer.call("createSession", { channel: beta });
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await client("service/support-tools", 80, "senior", `k8s-catalogue-${String(attempt)}`, async (peer) => {
        const listed = await peer.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
        const resources = listed.items.map((item) => item.resource);
        assert.ok(resources.includes(alpha) && resources.includes(beta));
        assert.equal(new Set(resources).size, resources.length);
      });
    }
  });

  await check("K6", "a replaced pod keeps its host name, gets a new instance identity, and its session stays with exactly one owner", async () => {
    const before = (await pods("support-tools")).find((pod) => pod.name === "support-tools-0");
    assert.ok(before);
    // A graceful delete: SIGTERM, drain within the termination grace period, then the StatefulSet recreates the pod.
    await kubectl("delete", "pod", "support-tools-0", "--wait=true", "--timeout=120s");
    const after = await until(async () => {
      const pod = (await pods("support-tools")).find((candidate) => candidate.name === "support-tools-0");
      return pod !== undefined && pod.ready && pod.uid !== before.uid ? pod : undefined;
    }, "replacement pod ready");
    const reported = await status(after.name);
    assert.equal(reported.hostId, "support-tools-0");
    assert.equal(reported.instanceId, after.uid);
    assert.notEqual(reported.instanceId, before.uid);
    // Nothing durable was retired by the drain. One member serves the session, with its committed state.
    const serving = await until(async () => {
      const found = await owners("support-tools", alpha);
      return found.length === 1 ? found : undefined;
    }, "exactly one owner after the replacement");
    assert.equal(serving[0]?.title, "Routed between pods");
    await client("pod/support-tools-0", 8080, "observer", "k8s-after-replacement", async (peer) => {
      const subscribed = await peer.call<{ snapshot: { state: { title: string; lifecycle: string } } }>("subscribe", { channel: alpha });
      assert.deepEqual([subscribed.snapshot.state.title, subscribed.snapshot.state.lifecycle], ["Routed between pods", "ready"]);
    });
    assert.deepEqual((await status("support-tools-1")).members.map((member) => member.hostId), [...tools]);
  });

  await check("K7", "deleting the active replica makes the standby ready, with the session restored and the ownership epoch advanced", async () => {
    const current = await pods("support-app");
    const active = current.find((pod) => pod.ready);
    const standby = current.find((pod) => !pod.ready);
    assert.ok(active && standby);
    const uri = appSession;
    await client(`pod/${active.name}`, 8080, "senior", "k8s-app-writer", async (peer) => {
      await peer.call("createSession", { channel: uri });
      await peer.call("subscribe", { channel: uri });
      peer.notify("dispatchAction", { channel: uri, clientSeq: 1, action: { type: "session/titleChanged", title: "Before failover" } });
      await peer.wait(() => peer.actions(uri).find((envelope) => envelope.action.title === "Before failover"), 10_000, "title");
    });
    const epoch = BigInt((await status(active.name)).epoch ?? "0");
    await kubectl("delete", "pod", active.name, "--wait=false");
    await until(async () => (await pods("support-app")).find((pod) => pod.name === standby.name)?.ready === true, "standby promoted", 90_000);
    const promoted = await status(standby.name);
    assert.deepEqual([promoted.phase, promoted.ready, promoted.instanceId], ["active", true, standby.uid]);
    assert.ok(BigInt(promoted.epoch ?? "0") > epoch);
    assert.deepEqual(promoted.sessions.filter((session) => session.uri === uri), [{ uri, title: "Before failover" }]);
    // The Service follows readiness: new connections now reach the promoted pod only.
    await until(async () => JSON.stringify(await serviceAddresses("support-app")) === JSON.stringify([standby.ip]), "Service moved to the promoted pod");
    await client("service/support-app", 80, "observer", "k8s-app-reader", async (peer) => {
      const subscribed = await peer.call<{ snapshot: { state: { title: string } } }>("subscribe", { channel: uri });
      assert.equal(subscribed.snapshot.state.title, "Before failover");
    });
    // The Deployment's replacement pod joins as the new standby.
    await until(async () => {
      const replicas = (await pods("support-app")).filter((pod) => !pod.terminating);
      return replicas.length === 2 && replicas.filter((pod) => pod.ready).length === 1 && replicas.some((pod) => !pod.ready && pod.started);
    }, "replacement standby", 120_000);
  });

  await check("K8", "a rolling restart of every host completes and leaves each session with one owner and its state", async () => {
    const before = new Set((await pods("support-tools")).map((pod) => pod.uid));
    await kubectl("rollout", "restart", "statefulset/support-tools");
    await kubectl("rollout", "status", "statefulset/support-tools", "--timeout=420s");
    const after = await until(async () => {
      const current = await pods("support-tools");
      return current.length === 3 && current.every((pod) => pod.ready && !pod.terminating && !before.has(pod.uid)) ? current : undefined;
    }, "three replaced, ready pods", 180_000);
    assert.deepEqual(after.map((pod) => pod.name), [...tools]);
    for (const uri of [alpha, beta]) {
      const serving = await until(async () => {
        const found = await owners("support-tools", uri);
        return found.length === 1 ? found : undefined;
      }, `exactly one owner of ${uri}`);
      if (uri === alpha) assert.equal(serving[0]?.title, "Routed between pods");
    }
    await client("service/support-tools", 80, "senior", "k8s-after-rollout", async (peer) => {
      const subscribed = await peer.call<{ snapshot: { fromSeq: number; state: { title: string } } }>("subscribe", { channel: alpha });
      assert.equal(subscribed.snapshot.state.title, "Routed between pods");
      peer.notify("dispatchAction", { channel: alpha, clientSeq: 1, action: { type: "session/titleChanged", title: "After the rollout" } });
      const action = await peer.wait(() => peer.actions(alpha).find((envelope) => envelope.action.title === "After the rollout"), 10_000, "write after the rollout");
      assert.ok(action.serverSeq > subscribed.snapshot.fromSeq);
    });
  });

  await check("K10", "a rolling update of the replicated host replaces every replica and ends with one active pod and the session intact", async () => {
    const before = (await pods("support-app")).filter((pod) => !pod.terminating);
    const previous = new Set(before.map((pod) => pod.uid));
    const active = before.find((pod) => pod.ready);
    assert.ok(active);
    const epoch = BigInt((await status(active.name)).epoch ?? "0");
    await kubectl("rollout", "restart", "deployment/support-app");
    // `kubectl rollout status` never completes for this workload, because a standby is never ready.
    // The update is complete when every pod is new, one is active and the other waits as a standby.
    const [promoted, standby] = await until(async () => {
      const current = (await pods("support-app")).filter((pod) => !pod.terminating);
      const ready = current.filter((pod) => pod.ready);
      const waiting = current.filter((pod) => !pod.ready && pod.started);
      // The Deployment's own record agrees: every replica is from the new template and none is left over.
      const deployment = await read<{ status: { replicas?: number; updatedReplicas?: number; readyReplicas?: number } }>("get", "deployment", "support-app");
      return current.length === 2 && current.every((pod) => !previous.has(pod.uid)) && ready[0] !== undefined && waiting[0] !== undefined
        && deployment.status.replicas === 2 && deployment.status.updatedReplicas === 2 && deployment.status.readyReplicas === 1
        ? [ready[0], waiting[0]] as const
        : undefined;
    }, "two new replicas, one active and one standby", 300_000);
    const reported = await status(promoted.name);
    assert.deepEqual([reported.phase, reported.ready, reported.instanceId], ["active", true, promoted.uid]);
    assert.ok(BigInt(reported.epoch ?? "0") > epoch);
    assert.deepEqual(reported.sessions.filter((session) => session.uri === appSession), [{ uri: appSession, title: "Before failover" }]);
    assert.equal((await status(standby.name)).phase, "standby");
    assert.equal(standby.restarts, 0);
    await until(async () => JSON.stringify(await serviceAddresses("support-app")) === JSON.stringify([promoted.ip]), "Service follows the new active pod");
    await client("service/support-app", 80, "observer", "k8s-app-after-update", async (peer) => {
      const subscribed = await peer.call<{ snapshot: { state: { title: string } } }>("subscribe", { channel: appSession });
      assert.equal(subscribed.snapshot.state.title, "Before failover");
    });
  });

  await check("K9", "the single-host manifest runs one ready host with its derived namespace", async () => {
    await kubectl("rollout", "status", "deployment/support-single", "--timeout=180s");
    const [pod] = await pods("support-single");
    assert.ok(pod?.ready);
    const reported = await status(pod.name);
    assert.deepEqual([reported.mode, reported.phase, reported.hostId, reported.namespaceId, reported.instanceId],
      ["single", "active", "support-single", "ahp-namespace:support-single/default", pod.uid]);
    await client("service/support-single", 80, "senior", "k8s-single", async (peer) => {
      await peer.call("createSession", { channel: sessionUri(`k8s-single-${run}`) });
      const subscribed = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: sessionUri(`k8s-single-${run}`) });
      assert.equal(subscribed.snapshot.state.lifecycle, "ready");
    });
  });

  await check("K13", "routing uses verified TLS and rejects plaintext, an untrusted CA and a mismatched name", async () => {
    const uri = sessionUri(`k8s-tls-${run}`);
    await client("pod/support-tools-0", 8080, "senior", "k8s-tls-owner", async (peer) => {
      await peer.call("createSession", { channel: uri });
    });
    await client("pod/support-tools-1", 8080, "senior", "k8s-tls-ingress", async (peer) => {
      const result = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: uri });
      assert.equal(result.snapshot.state.lifecycle, "ready");
      assert.ok((await status("support-tools-1")).routing.links >= 1);
    });
    const dns = "support-tools-0.support-tools-internal";
    const tlsProbe = `const tls=require('node:tls'),fs=require('node:fs'); const s=tls.connect({host:process.argv[1],port:7000,servername:process.argv[2],ca:fs.readFileSync(process.argv[3])}); s.setTimeout(5000,()=>process.exit(2)); s.on('secureConnect',()=>{console.log('verified');s.end()}); s.on('error',e=>{console.log(e.code);process.exit(0)});`;
    const probe = (...args: string[]): Promise<string> => kubectl("exec", "support-tools-1", "--", "node", "-e", tlsProbe, dns, ...args);
    assert.equal((await probe(dns, "/var/run/ahp/tls/ca.crt")).trim(), "verified");
    for (const [name, ca, expected] of [[dns, "other-ca.crt", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"], ["wrong.support-tools-internal", "ca.crt", "ERR_TLS_CERT_ALTNAME_INVALID"]]) {
      assert.ok(name && ca && expected);
      assert.equal((await probe(name, `/var/run/ahp/tls/${ca}`)).trim(), expected);
    }
    const plain = `const WebSocket=require('ws');const s=new WebSocket('ws://'+process.argv[1]+':7000/',{handshakeTimeout:5000});s.on('open',()=>process.exit(1));s.on('error',()=>{console.log('refused');process.exit(0)});`;
    assert.equal((await kubectl("exec", "support-tools-1", "--", "node", "-e", plain, dns)).trim(), "refused");
  });

  await check("K14", "a distributed rolling restart preserves readiness and complete-or-error client results", async () => {
    const replicas = (await read<{ spec: { replicas: number } }>("get", "statefulset", "support-tools")).spec.replicas;
    const initialPods = await pods("support-tools");
    assert.equal(initialPods.filter((pod) => pod.ready && !pod.terminating).length, replicas);
    const pdb = await read<{ status: { disruptionsAllowed: number; currentHealthy: number } }>("get", "pdb", "support-tools");
    assert.equal(pdb.status.currentHealthy, replicas);
    assert.ok(pdb.status.disruptionsAllowed >= 0 && pdb.status.disruptionsAllowed <= 1);

    // Start one session per host and subscribe to all three; ownership may move during the rollout.
    const created: string[] = [];
    for (const pod of initialPods) {
      const uri = sessionUri(`k8s-rollout-${pod.name}-${run}`);
      await client(`pod/${pod.name}`, 8080, "senior", `k14-create-${pod.name}`, async (peer) => {
        await peer.call("createSession", { channel: uri });
      });
      assert.deepEqual((await owners("support-tools", uri)).map((owner) => owner.pod), [pod.name]);
      created.push(uri);
    }
    const list = async (peer: ExamplePeer): Promise<string[]> => {
      const resources: string[] = [];
      let cursor: string | undefined;
      do {
        const page: { items: { resource: string }[]; nextCursor?: string } = await peer.call("listSessions", { channel: "ahp-root://", limit: 50, ...(cursor === undefined ? {} : { cursor }) });
        resources.push(...page.items.map((item) => item.resource));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return resources.sort();
    };
    const states = new Map<string, unknown>();
    const catalogue = await client("service/support-tools", 80, "senior", `k14-before-${run}`, async (peer) => {
      const resources = await list(peer);
      assert.equal(new Set(resources).size, resources.length);
      for (const uri of created) assert.ok(resources.includes(uri));
      for (const uri of resources) {
        const result = await peer.call<{ snapshot: { state: unknown } }>("subscribe", { channel: uri });
        states.set(uri, result.snapshot.state);
      }
      return resources;
    });
    const attempts: { result: string; detail?: string }[] = [];
    const samples: number[] = [];
    let running = true;
    let samplingError: unknown;
    const sample = async (): Promise<void> => {
      try {
        while (running) {
          samples.push((await pods("support-tools")).filter((pod) => pod.ready && !pod.terminating).length);
          await delay(200);
        }
      } catch (error) { samplingError = error; }
    };
    const exercise = async (): Promise<void> => {
      while (running) {
        try {
          await client("service/support-tools", 80, "senior", `k14-loop-${run}`, async (peer) => {
            const resources = await list(peer);
            // Keep assertions outside the error classification: partial success is never an allowed error.
            assert.deepEqual(resources, catalogue, "partial or duplicate catalogue");
            for (const uri of created) await peer.call("subscribe", { channel: uri });
          });
          attempts.push({ result: "success" });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (error instanceof assert.AssertionError || !/(?:failed: -?\d+ |ECONNREFUSED|ECONNRESET|socket hang up|WebSocket is not open|Port-forward to .* ended|closed)/iu.test(detail)) {
            attempts.push({ result: "invalid", detail });
          } else attempts.push({ result: "error", detail });
        }
        await delay(200);
      }
    };
    const sampler = sample();
    const clients = exercise();
    try {
      await kubectl("rollout", "restart", "statefulset/support-tools");
      await kubectl("rollout", "status", "statefulset/support-tools", "--timeout=420s");
    } finally {
      running = false;
      await Promise.all([sampler, clients]);
    }
    process.stdout.write(`K14 attempts: ${JSON.stringify(attempts)}; failed attempts: ${String(attempts.filter((attempt) => attempt.result === "error").length)}\n`);
    if (samplingError !== undefined) throw new Error("K14 readiness sampling failed", { cause: samplingError });
    assert.ok(samples.length > 0 && attempts.length > 0, "rollout must have readiness samples and client attempts");
    assert.ok(samples.every((count) => count >= replicas - 1), `ready samples: ${samples.join(",")}`);
    assert.deepEqual(attempts.filter((attempt) => attempt.result === "invalid"), []);

    const schema = namespaceSchemaName("ahp-namespace:support/shared");
    assert.match(schema, /^[a-z_][a-z0-9_]*$/u);
    const query = `SELECT coalesce(json_agg(row_to_json(s)), '[]'::json) FROM (SELECT session_uri, owner_host_id FROM "${schema}".sessions WHERE lifecycle_status <> 'retired') s`;
    const output = await kubectl("exec", "deployment/postgres", "--", "sh", "-c",
      "psql -X -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At -c \"$1\"", "--", query);
    const rows = parseUnknownJson(output) as { session_uri: string; owner_host_id: string }[];
    await client("service/support-tools", 80, "senior", `k14-after-${run}`, async (peer) => {
      assert.deepEqual(await list(peer), catalogue);
      for (const uri of catalogue) {
        const matching = rows.filter((row) => row.session_uri === uri);
        assert.equal(matching.length, 1, `database owner of ${uri}`);
        const serving = await owners("support-tools", uri);
        assert.equal(serving.length, 1, `serving owner of ${uri}`);
        assert.equal(serving[0]?.pod, matching[0]?.owner_host_id);
        const result = await peer.call<{ snapshot: { state: unknown } }>("subscribe", { channel: uri });
        assert.deepEqual(result.snapshot.state, states.get(uri), `state of ${uri}`);
      }
    });
  });

  await check("K15", "a root watcher reconciles scale-up and scale-down without new durable events", async () => {
    const schema = namespaceSchemaName("ahp-namespace:support/shared");
    assert.match(schema, /^[a-z_][a-z0-9_]*$/u);
    const workload = await read<{ spec: { replicas: number; template: { spec: { containers: { name: string; env: { name: string; value?: string }[] }[] } } } }>("get", "statefulset", "support-tools");
    assert.equal(workload.spec.replicas, 3);
    const env = workload.spec.template.spec.containers.find((container) => container.name === "host")?.env;
    const lease = Number(env?.find((entry) => entry.name === "AHP_LEASE_MS")?.value);
    const poll = Number(env?.find((entry) => entry.name === "AHP_EVENT_POLL_MS")?.value);
    assert.ok(lease > 0 && poll > 0);
    // The host sweep is fixed at 2 s; allow one lease, two sweeps and polling/transport slack.
    const bound = lease + 2 * 2_000 + 4 * poll + 5_000;
    const sql = async (query: string): Promise<string> => (await kubectl("exec", "deployment/postgres", "--", "sh", "-c",
      "psql -X -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At -c \"$1\"", "--", query)).trim();
    const maxEvent = (): Promise<string> => sql(`SELECT coalesce(max(seq),0)::text FROM "${schema}".host_events`);
    const count = async (): Promise<number> => Number(await sql(`SELECT count(*) FROM "${schema}".sessions WHERE lifecycle_status <> 'retired'`));
    const ready = async (size: number): Promise<void> => {
      await until(async () => {
        const current = await pods("support-tools");
        return current.length === size && current.every((pod) => pod.ready && !pod.terminating);
      }, `${String(size)} ready hosts`, 300_000);
    };
    const tunnel = await forward("pod/support-tools-0", 8080);
    let watcher: ExamplePeer | undefined;
    const connect = async (): Promise<void> => {
      await until(async () => {
        const candidate = await ExamplePeer.connect(`ws://127.0.0.1:${String(tunnel.port)}/`, "senior");
        try {
          await candidate.initialize(`k15-${run}`);
          const root = await candidate.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
          assert.equal(root.snapshot.state.activeSessions, await count());
          watcher = candidate;
          return true;
        } catch (error) {
          await candidate.close();
          if (error instanceof assert.AssertionError) throw error;
          return undefined;
        }
      }, "complete root snapshot after membership change", 120_000);
    };
    const transferOwned = async (): Promise<string[]> => {
      const owned = parseUnknownJson(await sql(`SELECT coalesce(json_agg(session_uri), '[]'::json) FROM "${schema}".sessions WHERE lifecycle_status <> 'retired' AND owner_host_id='support-tools-3'`)) as string[];
      for (const uri of owned) await through("pod/support-tools-3", 9090, async (port) => {
        const params = new URLSearchParams({ session: uri, to: "support-tools-0" });
        const response = await fetch(`http://127.0.0.1:${String(port)}/transfer?${params.toString()}`, { method: "POST", signal: AbortSignal.timeout(30_000) });
        assert.equal(response.status, 200, `transfer ${uri}`);
      });
      return owned;
    };
    try {
      await connect();
      const change = async (size: number): Promise<void> => {
        assert.ok(watcher);
        const current = watcher;
        const before = await maxEvent();
        const started = Date.now();
        await kubectl("scale", "statefulset/support-tools", `--replicas=${String(size)}`);
        await current.wait(() => current.closed ? true : undefined, bound, "root watcher reset");
        assert.ok(Date.now() - started <= bound, "membership reset exceeded bound");
        assert.equal(await maxEvent(), before, "durable event appeared during reset window");
        await current.close();
        watcher = undefined;
        await ready(size);
        await connect();
      };
      await change(4);
      const uri = sessionUri(`k8s-watch-scale-${run}`);
      await client("pod/support-tools-3", 8080, "senior", `k15-create-${run}`, async (peer) => {
        await peer.call("createSession", { channel: uri });
      });
      assert.ok((await transferOwned()).includes(uri), "new host must own its session before transfer");
      // Transfers may invalidate the watcher; establish a fresh root before removing the member.
      await watcher?.close();
      watcher = undefined;
      await connect();
      await change(3);
    } finally {
      await watcher?.close();
      tunnel.close();
      // Never remove a host with sessions still assigned to it, including on failure.
      await transferOwned();
      await kubectl("scale", "statefulset/support-tools", "--replicas=3");
    }
  });

  await check("K16", "policy revision rollout fences old members; measure disruption and preserve complete results and state", async () => {
    const schema = namespaceSchemaName("ahp-namespace:support/shared");
    assert.match(schema, /^[a-z_][a-z0-9_]*$/u);
    const sql = async (query: string): Promise<string> => (await kubectl("exec", "deployment/postgres", "--", "sh", "-c",
      "psql -X -v ON_ERROR_STOP=1 -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\" -At -c \"$1\"", "--", query)).trim();
    const replicas = (await read<{ spec: { replicas: number } }>("get", "statefulset", "support-tools")).spec.replicas;
    assert.equal((await pods("support-tools")).filter((pod) => pod.ready && !pod.terminating).length, replicas);
    const previous = Number(await sql(`SELECT policy_revision FROM "${schema}".host_namespaces`));
    const revision = Math.max(Date.now(), previous + 1);
    assert.ok(Number.isSafeInteger(previous) && Number.isSafeInteger(revision) && revision > previous);
    // Replace-one overlap: see "Size maxInstances for a rollout" in docs/guides/multi-host.md.
    // Membership capacity does not permit two active owners of the same host ID.
    const maxInstances = 2;
    const list = async (peer: ExamplePeer): Promise<string[]> => {
      const resources: string[] = [];
      let cursor: string | undefined;
      do {
        const page: { items: { resource: string }[]; nextCursor?: string } = await peer.call("listSessions", { channel: "ahp-root://", limit: 50, ...(cursor === undefined ? {} : { cursor }) });
        resources.push(...page.items.map((item) => item.resource));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return resources.sort();
    };
    const states = new Map<string, unknown>();
    const catalogue = await client("service/support-tools", 80, "senior", `k16-before-${run}`, async (peer) => {
      const resources = await list(peer);
      assert.equal(new Set(resources).size, resources.length);
      for (const uri of resources) states.set(uri, (await peer.call<{ snapshot: { state: unknown } }>("subscribe", { channel: uri })).snapshot.state);
      return resources;
    });
    const samples: { at: number; ready: number }[] = [];
    const instanceCounts: number[] = [];
    const attempts: string[] = [];
    let running = true;
    let samplingError: unknown;
    const sample = async (): Promise<void> => {
      try {
        while (running) {
          samples.push({ at: Date.now(), ready: (await pods("support-tools")).filter((pod) => pod.ready && !pod.terminating).length });
          await delay(200);
        }
      } catch (error) { samplingError = error; }
    };
    const sampleMembers = async (): Promise<void> => {
      try {
        while (running) {
          const count = Number(await sql(`SELECT coalesce(max(n),0) FROM (SELECT count(*) AS n FROM "${schema}".host_members WHERE lease_expires_at>clock_timestamp() GROUP BY host_id) m`));
          instanceCounts.push(count);
          await delay(200);
        }
      } catch (error) { samplingError = error; }
    };
    const exercise = async (): Promise<void> => {
      while (running) {
        try {
          await client("service/support-tools", 80, "senior", `k16-loop-${run}`, async (peer) => {
            assert.deepEqual(await list(peer), catalogue, "partial or duplicate catalogue");
          });
          attempts.push("success");
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          attempts.push(error instanceof assert.AssertionError || !/(?:failed: -?\d+ |ECONNREFUSED|ECONNRESET|socket hang up|WebSocket is not open|Port-forward to .* ended|closed)/iu.test(detail) ? `invalid: ${detail}` : "error");
        }
        await delay(200);
      }
    };
    const workers = [sample(), sampleMembers(), exercise()];
    try {
      await ensureMembership("support-tools", "ahp-namespace:support/shared", authorizedTools.map((hostId) => ({ hostId, endpoint: toolsEndpoint(hostId), maxInstances })), revision);
      await kubectl("rollout", "restart", "statefulset/support-tools");
      await kubectl("rollout", "status", "statefulset/support-tools", "--timeout=420s");
    } finally {
      running = false;
      await Promise.all(workers);
    }
    if (samplingError !== undefined) throw new Error("K16 sampling failed", { cause: samplingError });
    assert.ok(samples.length > 0 && instanceCounts.length > 0 && attempts.length > 0);
    assert.deepEqual(attempts.filter((attempt) => attempt.startsWith("invalid:")), []);
    assert.ok(instanceCounts.every((count) => count <= maxInstances), `membership counts: ${instanceCounts.join(",")}`);
    const unavailable = Math.max(...samples.map((sample) => Math.max(0, replicas - sample.ready)));
    // Sum only intervals bracketed by zero-ready samples; brief outages between samples are not observed.
    const outageMs = samples.slice(1).reduce((total, sample, index) => total + (sample.ready === 0 && samples[index]?.ready === 0 ? sample.at - samples[index].at : 0), 0);
    const members = parseUnknownJson(await sql(`SELECT coalesce(json_agg(row_to_json(m)), '[]'::json) FROM (SELECT host_id, policy_revision FROM "${schema}".host_members WHERE role='active' AND lease_expires_at>clock_timestamp()) m`)) as { host_id: string; policy_revision: number }[];
    assert.equal(members.length, replicas);
    assert.ok(members.every((member) => member.policy_revision === revision));
    const rows = parseUnknownJson(await sql(`SELECT coalesce(json_agg(row_to_json(s)), '[]'::json) FROM (SELECT session_uri, owner_host_id FROM "${schema}".sessions WHERE lifecycle_status <> 'retired') s`)) as { session_uri: string; owner_host_id: string }[];
    assert.equal(rows.length, catalogue.length, "every non-retired session is in the catalogue");
    await client("service/support-tools", 80, "senior", `k16-after-${run}`, async (peer) => {
      assert.deepEqual(await list(peer), catalogue);
      for (const uri of catalogue) {
        const matching = rows.filter((row) => row.session_uri === uri);
        assert.equal(matching.length, 1, `database owner of ${uri}`);
        const serving = await owners("support-tools", uri);
        assert.equal(serving.length, 1, `serving owner of ${uri}`);
        assert.equal(serving[0]?.pod, matching[0]?.owner_host_id);
        assert.deepEqual((await peer.call<{ snapshot: { state: unknown } }>("subscribe", { channel: uri })).snapshot.state, states.get(uri));
      }
    });
    return `max unavailable=${String(unavailable)}; sampled zero-ready duration=${String(outageMs)}ms; list attempts=${String(attempts.length)}; max instances=${String(Math.max(...instanceCounts))}/${String(maxInstances)}; revision=${String(revision)}`;
  });

  await check("K12", "network policy blocks unauthorized peers from routing and PostgreSQL while allowing a host-set peer", async () => {
    const host = (await pods("support-tools")).find((pod) => pod.ready && pod.ip !== undefined);
    const database = (await pods("postgres")).find((pod) => pod.ready && pod.ip !== undefined);
    assert.ok(host?.ip && database?.ip);
    const denied = `network-denied-${run}`;
    const allowed = `network-allowed-${run}`;
    try {
      for (const [name, label] of [[denied, "app=network-probe"], [allowed, "app=support-tools"]]) {
        assert.ok(name && label);
        await kubectl("run", name, "--image=busybox:1.36.1", "--image-pull-policy=IfNotPresent", `--labels=${label}`, "--", "sleep", "3600");
        await kubectl("wait", "--for=condition=ready", `pod/${name}`, "--timeout=120s");
      }
      const connect = async (name: string, address: string, port: string): Promise<string> => (await kubectl(
        "exec", name, "--", "sh", "-c", "command -v nc >/dev/null || { echo no-nc >&2; exit 2; }; if nc -z -w 3 \"$1\" \"$2\" >/dev/null 2>&1; then echo open; else echo blocked rc=$?; fi",
        "probe", address, port,
      )).trim();
      const allowedRouting = await connect(allowed, host.ip, "7000");
      assert.equal(allowedRouting, "open", `allowed host-set peer must reach routing: ${allowedRouting}`);
      const deniedRouting = await connect(denied, host.ip, "7000");
      assert.match(deniedRouting, /^blocked rc=[1-9]/u, `unauthorized peer must not reach routing: ${deniedRouting}`);
      const deniedDatabase = await connect(denied, database.ip, "5432");
      assert.match(deniedDatabase, /^blocked rc=[1-9]/u, `unauthorized peer must not reach PostgreSQL: ${deniedDatabase}`);
    } finally {
      await kubectl("delete", "pod", denied, allowed, "--ignore-not-found", "--wait=false");
    }
  });
} finally {
  for (const child of forwards) child.kill();
  if (!keep) await kubectl("delete", "namespace", namespace, "--wait=false").catch(() => undefined);
}

const failed = results.filter((result) => !result.ok);
process.stdout.write(`\n${String(results.length - failed.length)} of ${String(results.length)} Kubernetes checks passed.\n`);
if (jsonAt !== -1) writeFileSync(process.argv[jsonAt + 1] ?? "kubernetes-acceptance.json", JSON.stringify({ at: new Date().toISOString(), results }, undefined, 2));
process.exitCode = failed.length === 0 && results.length === 16 ? 0 : 1;
