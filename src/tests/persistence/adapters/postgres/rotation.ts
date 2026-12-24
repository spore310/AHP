import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { parseUnknownJson } from "@jsonrpc";
import { generateHostCredential, type HostCredential, type NamespacePolicy } from "@host";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

const leaseMs = 1_500;
// Both the router membership cache and the reconciliation sweep can take 2 s.
const reconcileBoundMs = leaseMs + 2 * 2_000;

async function until(check: () => Promise<boolean>, label: string, timeout = 10_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`${label}: deadline exceeded`);
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`${label}: deadline exceeded`));
      }, ms);
    })]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Independent PostgreSQL processes, with A's coordination events deliberately discarded. */
export async function assertDroppedMembershipHints(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  if (!connectionString) throw new Error("DH05-05 dropped hints: missing PostgreSQL connection string");
  const base = new URL(connectionString);
  base.searchParams.delete("options");
  const sql = new Pool({ connectionString: base.href, max: 3, options: `-c search_path=${schema}` });
  let directory: string | undefined;
  const children: Array<() => Promise<void>> = [];
  const peers: ExamplePeer[] = [];
  let pendingStart: Promise<void> | undefined;
  let failure: Error | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "ahp-dh05-sample-"));
    const fixtureDirectory = directory;
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const nodes = await Promise.all(["sample-a", "sample-b", "sample-c"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
    }));
    const [aConfig, bConfig, cConfig] = nodes;
    assert.ok(aConfig && bConfig && cConfig);
    const membership = createExampleMembership(namespaceId, nodes);
    await writeFile(join(directory, "policy.json"), JSON.stringify(membership.policy), { mode: 0o600 });
    for (const node of nodes) {
      await writeFile(join(directory, `${node.hostId}.json`), JSON.stringify(membership.credentials.get(node.hostId)), { mode: 0o600 });
    }
    const start = async (node: typeof aConfig, drop: boolean) => {
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "src/tests/persistence/adapters/postgres/support/rotationHost.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env,
          AHP_HOST_ID: node.hostId, AHP_INSTANCE_ID: `${node.hostId}-${randomUUID()}`, AHP_NAMESPACE_ID: namespaceId,
          AHP_DATABASE_URL: base.href, AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory,
          AHP_CREDENTIAL_FILE: join(fixtureDirectory, `${node.hostId}.json`), AHP_ROUTING_PORT: String(node.routingPort),
          AHP_ROUTING_ENDPOINT: node.endpoint, AHP_LEASE_MS: String(leaseMs), SAMPLE_CONTROL_PORT: String(controlPort),
          SAMPLE_DROP_HINTS: drop ? "1" : "0" },
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      const exited = once(child, "exit");
      let stopped: Promise<void> | undefined;
      const stop = (): Promise<void> => {
        stopped ??= (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            if (child.connected) child.send("drain");
            else child.kill();
            const fallback = setTimeout(() => {
              child.kill();
            }, 10_000);
            try {
              await within(exited, 15_000, `${node.hostId} exit`);
            } finally {
              clearTimeout(fallback);
            }
          } else await exited;
        })();
        return stopped;
      };
      children.push(stop);
      const stdout = child.stdout;
      assert.ok(stdout);
      const ready = new Promise<number>((resolve) => {
        createInterface({ input: stdout }).on("line", (line) => {
          try {
            const record = parseUnknownJson(line) as { event?: string; port?: number };
            if (record.event === "listening" && record.port) resolve(record.port);
          } catch { /* Example host may write non-JSON diagnostic output. */ }
        });
      });
      const port = await within(Promise.race([ready, exited.then(([code, signal]) => {
        // Child stderr can contain paths; never include the database URL.
        throw new Error(`${node.hostId} exited before readiness (${String(code)}, ${String(signal)}): ${stderr.replace(/postgres(?:ql)?:\/\/\S+/gu, "[database-url]")}`);
      })]), 30_000, `${node.hostId} startup`);
      const url = `ws://127.0.0.1:${String(port)}`;
      const control = `http://127.0.0.1:${String(controlPort)}`;
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [node.hostId])).rowCount === 1
        && await fetch(`${url.replace("ws://", "http://")}/readyz`).then((response) => response.ok, () => false), `${node.hostId} active`);
      return { url, control, stop };
    };
    const connect = async (url: string, subject: string): Promise<ExamplePeer> => {
      let connected: ExamplePeer | undefined;
      await until(async () => {
        let peer: ExamplePeer | undefined;
        try {
          peer = await ExamplePeer.connect(url, subject);
          await peer.initialize(`${subject}-${randomUUID()}`);
          connected = peer;
          peers.push(peer);
          return true;
        } catch {
          await peer?.close();
          return false;
        }
      }, `${subject} connection`);
      assert.ok(connected);
      return connected;
    };
    const dropped = async (control: string): Promise<{ dropped: number; droppedMembership: number }> => {
      const response = await fetch(`${control}/dropped`);
      assert.ok(response.ok, "DH05-05: dropped counter endpoint");
      return await response.json() as { dropped: number; droppedMembership: number };
    };
    // PostgreSQL membership changes currently emit no host_events; inject an identifier-only
    // membership hint after each observed change to verify that the wrapper drops it.
    const hint = async (kind: string): Promise<void> => {
      await sql.query("INSERT INTO host_events (topic, kind, origin_host_id, entity_id) VALUES ('membership',$1,$2,$2)", [kind, cConfig.hostId]);
      await sql.query("SELECT pg_notify('ahp_host_events', 'host_events'::regclass::oid::text)");
    };
    const root = async (url: string): Promise<ExamplePeer> => {
      const peer = await connect(url, "observer");
      const snapshot = await peer.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      const count = (await sql.query<{ count: number }>("SELECT count(*)::int AS count FROM sessions WHERE lifecycle_status <> 'retired'")).rows[0]?.count;
      assert.equal(snapshot.snapshot.state.activeSessions, count, "DH05-05: root count equals SQL");
      return peer;
    };
    const a = await start(aConfig, true);
    const b = await start(bConfig, false);
    for (const [host, name] of [[a, "a"], [b, "b"]] as const) {
      const writer = await connect(host.url, "senior");
      await writer.call("createSession", { channel: `ahp-session:/sample-${name}` });
    }
    // Allow the initial membership cache to settle before installing the watcher.
    await delay(2_100);
    const joinWatcher = await root(a.url);
    const beforeJoin = await dropped(a.control);
    const joinClosed = once(joinWatcher.socket, "close").then(() => Date.now());
    const starting = start(cConfig, false);
    // Track startup through cleanup even if the membership query fails first.
    pendingStart = starting.then(() => undefined, () => undefined);
    await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [cConfig.hostId])).rowCount === 1, "DH05-05: C joins");
    const joinObserved = Date.now();
    await hint("sample-joined");
    const c = await starting;
    const joinedReset = await within(joinClosed, reconcileBoundMs, "DH05-05: join watcher reset");
    assert.ok(joinedReset - joinObserved <= reconcileBoundMs, "DH05-05: join reset bound");
    await until(async () => (await dropped(a.control)).droppedMembership > beforeJoin.droppedMembership, "DH05-05: join membership hint dropped");
    await delay(2_100);
    await root(a.url);
    const writerC = await connect(c.url, "senior");
    const cSession = "ahp-session:/sample-c";
    await writerC.call("createSession", { channel: cSession });
    const transfer = await fetch(`${c.control}/transfer?session=${encodeURIComponent(cSession)}&to=${encodeURIComponent(bConfig.hostId)}`, { method: "POST" });
    assert.ok(transfer.ok, "DH05-05: transfer C session before removal");
    assert.equal((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [cSession])).rows[0]?.owner_host_id, bConfig.hostId);
    await delay(2_100);
    const removalWatcher = await root(a.url);
    const beforeRemoval = await dropped(a.control);
    const removalClosed = once(removalWatcher.socket, "close").then(() => Date.now());
    const removalStarted = Date.now();
    await c.stop();
    await hint("sample-removed");
    const removedReset = await within(removalClosed, reconcileBoundMs, "DH05-05: removal watcher reset");
    assert.ok(removedReset - removalStarted <= reconcileBoundMs, "DH05-05: removal reset bound");
    await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [cConfig.hostId])).rowCount === 0, "DH05-05: C removed");
    await until(async () => (await dropped(a.control)).droppedMembership > beforeRemoval.droppedMembership, "DH05-05: removal membership hint dropped");
    await delay(2_100);
    await root(a.url);
    assert.ok((await dropped(a.control)).dropped > 0, "DH05-05: hints were dropped");
  } catch (error) {
    failure = new Error(`DH05-05 dropped hints: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    const errors: unknown[] = [];
    await pendingStart;
    for (const peer of peers.reverse()) {
      await peer.close().catch((error: unknown) => {
        errors.push(error);
      });
    }
    for (const stop of children.reverse()) {
      await stop().catch((error: unknown) => {
        errors.push(error);
      });
    }
    await sql.end().catch((error: unknown) => {
      errors.push(error);
    });
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        errors.push(error);
      });
    }
    if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "DH05-05 dropped hints: cleanup failed");
  }
  if (failure) throw failure;
}

/** Policy revision changes fence old members; credential changes use the overlapping policy. */
export async function assertCredentialRotation(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  if (!connectionString) throw new Error("DH05-08 credential rotation: missing PostgreSQL connection string");
  const base = new URL(connectionString);
  base.searchParams.delete("options");
  const sql = new Pool({ connectionString: base.href, max: 4, options: `-c search_path=${schema}` });
  const processes: Array<() => Promise<void>> = [];
  const peers: ExamplePeer[] = [];
  let directory: string | undefined;
  const state = { finished: false };
  let monitorFailure: Error | undefined;
  let monitor: Promise<void> | undefined;
  let clientMonitor: Promise<void> | undefined;
  let failure: Error | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "ahp-dh05-rotation-"));
    const fixtureDirectory = directory;
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const nodes = await Promise.all(["rotation-a", "rotation-b", "rotation-c"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/`, maxInstances: 1 };
    }));
    const oldKeys = new Map(nodes.map(({ hostId }) => [hostId, generateHostCredential(`${hostId}-old`)]));
    const newKeys = new Map(nodes.map(({ hostId }) => [hostId, generateHostCredential(`${hostId}-new`)]));
    const from = new Date(Date.now() - 60_000).toISOString();
    const to = new Date(Date.now() + 3_600_000).toISOString();
    const policyFor = (revision: number): NamespacePolicy => ({ namespaceId, revision, members: nodes.map((node) => {
      const oldKey = oldKeys.get(node.hostId);
      const newKey = newKeys.get(node.hostId);
      assert.ok(oldKey && newKey);
      const window = (verifier: typeof oldKey.verifier) => ({ ...verifier, notBefore: from, expiresAt: to });
      return { hostId: node.hostId, endpoints: [node.endpoint], maxInstances: node.maxInstances,
        credentials: revision === 1
          ? [window(oldKey.verifier)]
          : revision === 2
            ? [window(oldKey.verifier), window(newKey.verifier)]
            : [window(newKey.verifier)] };
    }) });
    const publish = (revision: number): Promise<void> => writeFile(join(fixtureDirectory, "policy.json"), JSON.stringify(policyFor(revision)), { mode: 0o600 });
    const saveKey = (node: typeof nodes[number], credential: HostCredential, label: string): Promise<void> =>
      writeFile(join(fixtureDirectory, `${node.hostId}-${label}.json`), JSON.stringify(credential), { mode: 0o600 });
    await publish(1);
    for (const node of nodes) {
      const oldKey = oldKeys.get(node.hostId);
      const newKey = newKeys.get(node.hostId);
      assert.ok(oldKey && newKey);
      await saveKey(node, oldKey.credential, "old");
      await saveKey(node, newKey.credential, "new");
    }
    type Running = { url: string; stop: () => Promise<void>; storeStopped: () => boolean };
    const running = new Map<string, Running>();
    const start = async (node: typeof nodes[number], key: "old" | "new"): Promise<Running> => {
      const control = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "src/tests/persistence/adapters/postgres/support/rotationHost.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env,
          AHP_HOST_ID: node.hostId, AHP_INSTANCE_ID: `${node.hostId}-${randomUUID()}`, AHP_NAMESPACE_ID: namespaceId,
          AHP_DATABASE_URL: base.href, AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory,
          AHP_CREDENTIAL_FILE: join(fixtureDirectory, `${node.hostId}-${key}.json`), AHP_ROUTING_PORT: String(node.routingPort),
          AHP_ROUTING_ENDPOINT: node.endpoint, AHP_LEASE_MS: String(leaseMs), SAMPLE_CONTROL_PORT: String(control), SAMPLE_DROP_HINTS: "0" },
      });
      const exited = once(child, "exit");
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      let stoppedByStore = false;
      const ready = new Promise<number>((resolve) => {
        assert.ok(child.stdout);
        createInterface({ input: child.stdout }).on("line", (line) => {
          try {
            const record = parseUnknownJson(line) as { event?: string; port?: number };
            if (record.event === "store-stopped") stoppedByStore = true;
            if (record.event === "listening" && record.port) resolve(record.port);
          } catch { /* Ignore non-JSON diagnostics. */ }
        });
      });
      let stopped: Promise<void> | undefined;
      const stop = (): Promise<void> => {
        stopped ??= (async () => {
          if (child.exitCode === null && child.signalCode === null) {
            if (child.connected) child.send("drain");
            else child.kill();
            const fallback = setTimeout(() => {
              child.kill();
            }, 10_000);
            try {
              await within(exited, 15_000, `${node.hostId} exit`);
            } finally {
              clearTimeout(fallback);
            }
          } else await exited;
        })();
        return stopped;
      };
      processes.push(stop);
      const port = await within(Promise.race([ready, exited.then(([code, signal]) => {
        throw new Error(`${node.hostId} startup exit ${String(code)}/${String(signal)}: ${stderr.replace(/postgres(?:ql)?:\/\/\S+/gu, "[database-url]")}`);
      })]), 30_000, `${node.hostId} startup`);
      const url = `ws://127.0.0.1:${String(port)}`;
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [node.hostId])).rowCount === 1
        && await fetch(`${url.replace("ws://", "http://")}/readyz`).then((response) => response.ok, () => false), `${node.hostId} active`);
      return { url, stop, storeStopped: () => stoppedByStore };
    };
    const connect = async (url: string): Promise<ExamplePeer> => {
      const peer = await ExamplePeer.connect(url, "senior");
      try {
        await peer.initialize(`rotation-${randomUUID()}`);
      } catch (error) {
        await peer.close();
        throw error;
      }
      peers.push(peer);
      return peer;
    };
    for (const node of nodes) running.set(node.hostId, await start(node, "old"));
    for (const node of nodes) {
      const host = running.get(node.hostId);
      assert.ok(host);
      const writer = await connect(host.url);
      const channel = `ahp-session:/${node.hostId}`;
      const title = `title-${node.hostId}`;
      await writer.call("createSession", { channel });
      await writer.call("subscribe", { channel });
      writer.notify("dispatchAction", { channel, clientSeq: 1, action: { type: "session/titleChanged", title } });
      await until(async () => (await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.title === title, `${node.hostId} title`);
    }
    const expected = (await sql.query<{ session_uri: string; owner_host_id: string; title: string }>("SELECT session_uri,owner_host_id,durable_state->>'title' AS title FROM sessions WHERE lifecycle_status<>'retired' ORDER BY session_uri")).rows;
    assert.equal(expected.length, 3, "DH05-08: three sessions");
    const expectedSessions = nodes.map(({ hostId }) => ({ session_uri: `ahp-session:/${hostId}`, title: `title-${hostId}` }))
      .sort((a, b) => a.session_uri.localeCompare(b.session_uri));
    assert.deepEqual(expected.map(({ session_uri, title }) => ({ session_uri, title })), expectedSessions, "DH05-08: initial session titles");
    type Metrics = { restarts: number; maxUnavailable: number; failedLists: number; completeLists: number; unavailableConnections: number; ownerChanges: number };
    let metrics: Metrics = { restarts: 0, maxUnavailable: 0, failedLists: 0, completeLists: 0, unavailableConnections: 0, ownerChanges: 0 };
    const assertMonitor = (): void => {
      if (monitorFailure) throw monitorFailure;
    };
    monitor = (async () => {
      for (;;) {
        if (state.finished) break;
        try {
          const sample = metrics;
          const active = (await sql.query<{ host_id: string; count: number; current: number }>(`SELECT m.host_id,count(*)::int AS count,
            count(*) FILTER (WHERE m.policy_revision=n.policy_revision)::int AS current
            FROM host_members m CROSS JOIN host_namespaces n WHERE m.role='active' AND m.lease_expires_at>clock_timestamp() GROUP BY m.host_id`)).rows;
          assert.ok(active.every((row) => row.count <= 1 && nodes.some((node) => node.hostId === row.host_id)), "DH05-08: maxInstances");
          sample.maxUnavailable = Math.max(sample.maxUnavailable, nodes.length - active.filter((row) => row.current > 0).length);
          const rows = (await sql.query<{ session_uri: string; owner_host_id: string; title: string }>("SELECT session_uri,owner_host_id,durable_state->>'title' AS title FROM sessions WHERE lifecycle_status<>'retired' ORDER BY session_uri")).rows;
          assert.deepEqual(rows.map(({ session_uri, title }) => ({ session_uri, title })), expectedSessions, "DH05-08: sessions and titles preserved");
          assert.equal(new Set(rows.map(({ session_uri }) => session_uri)).size, rows.length, "DH05-08: exactly one owner per session");
          assert.ok(rows.every(({ owner_host_id }) => nodes.some(({ hostId }) => hostId === owner_host_id)), "DH05-08: owners are rotation hosts");
        } catch (error) {
          monitorFailure ??= error instanceof Error ? error : new Error(String(error));
          return;
        }
        await delay(200);
      }
    })();
    clientMonitor = (async () => {
      let cursor = 0;
      for (;;) {
        if (state.finished) break;
        const sample = metrics;
        const node = nodes[cursor++ % nodes.length];
        const host = node && running.get(node.hostId);
        let peer: ExamplePeer | undefined;
        try {
          if (!host) {
            sample.unavailableConnections += 1;
            await delay(200);
            continue;
          }
          try {
            peer = await connect(host.url);
          } catch {
            sample.unavailableConnections += 1;
            await delay(200);
            continue;
          }
          const reply = await peer.request("listSessions", { channel: "ahp-root://", limit: 50 }, 5_000);
          if (reply.error) {
            assert.equal(typeof reply.error.message, "string", "DH05-08: explicit list error");
            assert.equal(reply.result, undefined, "DH05-08: error cannot include partial result");
            sample.failedLists += 1;
          } else {
            const page = reply.result as { items: { resource: string; title: string }[]; nextCursor?: string };
            assert.ok(Array.isArray(page.items) && !page.nextCursor, "DH05-08: complete list page");
            const actual = page.items.map(({ resource, title }) => ({ resource, title })).sort((a, b) => a.resource.localeCompare(b.resource));
            const authoritative = (await sql.query<{ session_uri: string; title: string }>("SELECT session_uri,durable_state->>'title' AS title FROM sessions WHERE lifecycle_status<>'retired' ORDER BY session_uri")).rows;
            assert.deepEqual(actual, authoritative.map(({ session_uri, title }) => ({ resource: session_uri, title })), "DH05-08: list matches SQL");
            sample.completeLists += 1;
          }
        } catch (error) {
          monitorFailure ??= error instanceof Error ? error : new Error(String(error));
          return;
        } finally {
          await peer?.close();
        }
        await delay(200);
      }
    })();
    const step = async (label: string, action: () => Promise<void>): Promise<void> => {
      metrics = { restarts: 0, maxUnavailable: 0, failedLists: 0, completeLists: 0, unavailableConnections: 0, ownerChanges: 0 };
      await action();
      await delay(500);
      assertMonitor();
      console.log(`DH05-08 ${label}: store-stopped=${String(metrics.restarts)} max-unavailable=${String(metrics.maxUnavailable)} failed-lists=${String(metrics.failedLists)} complete-lists=${String(metrics.completeLists)} unavailable-connections=${String(metrics.unavailableConnections)} owner-changes=${String(metrics.ownerChanges)}`);
    };
    const restart = async (node: typeof nodes[number], key: "old" | "new"): Promise<void> => {
      const previous = running.get(node.hostId);
      assert.ok(previous);
      const before = (await sql.query<{ session_uri: string; owner_host_id: string }>("SELECT session_uri,owner_host_id FROM sessions WHERE lifecycle_status<>'retired'")).rows;
      await previous.stop();
      running.delete(node.hostId);
      running.set(node.hostId, await start(node, key));
      const after = (await sql.query<{ session_uri: string; owner_host_id: string }>("SELECT session_uri,owner_host_id FROM sessions WHERE lifecycle_status<>'retired'")).rows;
      const owners = new Map(before.map(({ session_uri, owner_host_id }) => [session_uri, owner_host_id]));
      metrics.ownerChanges += after.filter(({ session_uri, owner_host_id }) => owners.has(session_uri) && owners.get(session_uri) !== owner_host_id).length;
      assertMonitor();
    };
    const revision = async (next: number, key: "old" | "new"): Promise<void> => {
      await publish(next);
      const first = nodes[0];
      assert.ok(first);
      await restart(first, key);
      for (const node of nodes.slice(1)) {
        const old = running.get(node.hostId);
        assert.ok(old);
        await until(() => Promise.resolve(old.storeStopped()), `${node.hostId} fenced by revision ${String(next)}`, 15_000);
        metrics.restarts += 1;
        await restart(node, key);
      }
    };
    await step("revision 1 to 2 (overlap)", () => revision(2, "old"));
    await step("credential roll within revision 2", async () => {
      for (const node of nodes) await restart(node, "new");
    });
    await step("revision 2 to 3 (old verifiers removed)", () => revision(3, "new"));
    const members = (await sql.query<{ host_id: string; policy_revision: string }>("SELECT host_id,policy_revision::text FROM host_members WHERE role='active' AND lease_expires_at>clock_timestamp() ORDER BY host_id")).rows;
    assert.deepEqual(members, nodes.map(({ hostId }) => ({ host_id: hostId, policy_revision: "3" })).sort((a, b) => a.host_id.localeCompare(b.host_id)), "DH05-08: final members on revision 3");
    const beforeCounts = async () => (await sql.query<{ members: number; events: number; sessions: number; event_max: string }>("SELECT (SELECT count(*)::int FROM host_members) AS members,(SELECT count(*)::int FROM host_events) AS events,(SELECT count(*)::int FROM sessions) AS sessions,(SELECT coalesce(max(seq),0)::text FROM host_events) AS event_max")).rows[0];
    const before = await beforeCounts();
    const target = nodes[0];
    assert.ok(target);
    const instanceId = `old-refused-${randomUUID()}`;
    const refused = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "src/tests/persistence/adapters/postgres/support/rotationHost.ts"], {
      windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env: { ...process.env,
        AHP_HOST_ID: target.hostId, AHP_INSTANCE_ID: instanceId, AHP_NAMESPACE_ID: namespaceId,
        AHP_DATABASE_URL: base.href, AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory,
        AHP_CREDENTIAL_FILE: join(directory, `${target.hostId}-old.json`), AHP_ROUTING_PORT: String(await freePort()),
        AHP_ROUTING_ENDPOINT: target.endpoint, SAMPLE_CONTROL_PORT: String(await freePort()), SAMPLE_DROP_HINTS: "0" },
    });
    const refusedExit = once(refused, "exit");
    processes.push(async () => {
      if (refused.exitCode === null && refused.signalCode === null) refused.kill();
      await within(refusedExit, 15_000, "old credential process exit");
    });
    const result: unknown[] = await within(refusedExit, 30_000, "old credential refusal");
    const code = result[0];
    assert.ok(typeof code === "number" && code !== 0, "DH05-08: old credential refused with non-zero exit");
    assert.equal((await sql.query("SELECT 1 FROM host_members WHERE instance_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [instanceId])).rowCount, 0);
    assert.deepEqual(await beforeCounts(), before, "DH05-08: refusal left durable counts unchanged");
    await until(() => {
      assertMonitor();
      return Promise.resolve(metrics.completeLists > 0);
    }, "DH05-08: successful final-revision client list");
  } catch (error) {
    failure = new Error(`DH05-08 credential rotation: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    state.finished = true;
    const errors: unknown[] = [];
    await monitor?.catch((error: unknown) => {
      errors.push(error);
    });
    await clientMonitor?.catch((error: unknown) => {
      errors.push(error);
    });
    if (monitorFailure && !failure) failure = new Error(`DH05-08 credential rotation: ${monitorFailure.message}`, { cause: monitorFailure });
    for (const peer of peers.reverse()) {
      await peer.close().catch((error: unknown) => {
        errors.push(error);
      });
    }
    for (const stop of processes.reverse()) {
      await stop().catch((error: unknown) => {
        errors.push(error);
      });
    }
    await sql.end().catch((error: unknown) => {
      errors.push(error);
    });
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        errors.push(error);
      });
    }
    if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], "DH05-08 credential rotation: cleanup failed");
  }
  if (failure) throw failure;
}
