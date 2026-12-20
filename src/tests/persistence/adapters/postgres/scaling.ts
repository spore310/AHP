import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { parseUnknownJson } from "@jsonrpc";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

/** Independent-process scaling evidence in a fresh PostgreSQL schema. */
export async function assertHorizontalScaling(connectionString: string, schema: string, namespaceId: string, sequence = false,
  other?: { schema: string; namespaceId: string }): Promise<void> {
  const leaseMs = 1_500;
  // The shared-host sweep and membership cache each run for 2,000 ms (server/helpers.ts, routing/router.ts).
  const sweepMs = 2_000;
  const joinBoundMs = 2 * sweepMs;
  const resetBoundMs = leaseMs + joinBoundMs;
  const sql = new Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-scaling-"));
  const directories = [directory];
  const files: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  const scenario = async (id: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      throw new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  const until = async (check: () => Promise<boolean>, label: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, label);
      await delay(20);
    }
  };
  const waitPort = async (port: number): Promise<void> => {
    await until(async () => new Promise<boolean>((resolve) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      socket.setTimeout(500);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.once("error", () => {
        socket.destroy();
        resolve(false);
      });
    }), `port ${String(port)} ready`);
  };
  const save = async (name: string, data: unknown, targetDirectory = directory): Promise<string> => {
    const path = join(targetDirectory, name);
    await writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    files.push(path);
    return path;
  };
  try {
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const ids = sequence ? Array.from({ length: 10 }, (_, index) => `sequence-${String(index)}`) : ["scale-a", "scale-b", "scale-c"];
    const nodes = await Promise.all(ids.map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/`, maxInstances: hostId === "scale-b" ? 1 : 2 };
    }));
    const membership = createExampleMembership(namespaceId, nodes);
    await save("policy.json", membership.policy);
    const credentials = new Map<string, string>();
    for (const node of nodes) credentials.set(node.hostId, await save(`${node.hostId}.json`, membership.credentials.get(node.hostId)));
    const local = { schema, namespaceId, directory, credentials, nodes, sql };
    type NamespaceFixture = typeof local;
    const start = async (node: (typeof nodes)[number], maxLinks?: number, target: NamespaceFixture = local, retainOwned = false) => {
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "examples/host/node.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: node.hostId, AHP_NAMESPACE_ID: target.namespaceId, AHP_DATABASE_URL: connectionString, AHP_DATABASE_SCHEMA: target.schema,
          AHP_MEMBERSHIP_DIR: target.directory, AHP_CREDENTIAL_FILE: target.credentials.get(node.hostId), AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: node.endpoint,
          AHP_ROUTING_PORT: String(node.routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0", AHP_CONTROL_HOST: "127.0.0.1",
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_DATABASE_POOL: "4", AHP_LEASE_MS: String(leaseMs), AHP_EVENT_POLL_MS: "100",
          // DH05-01 needs a same-owner restart; DH05-05 needs B's sessions to remain unavailable while B is away.
          ...(retainOwned ? { AHP_DRAIN_HAND_OVER: "0" } : {}),
          ...(maxLinks === undefined ? {} : { AHP_EXAMPLE_MAX_LINKS: String(maxLinks) }) },
      });
      const exited = once(child, "exit");
      const stop = async (graceful = false) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          await exited;
          return;
        }
        if (!sequence && !graceful) {
          child.kill();
          await exited;
          return;
        }
        const fallback = setTimeout(() => child.kill(), 10_000);
        try {
          if (child.connected) child.send("drain");
          await exited;
          assert.equal(child.exitCode, 0, `host ${node.hostId} drain exited with signal ${String(child.signalCode)}`);
        } finally {
          clearTimeout(fallback);
        }
      };
      cleanup.push(stop);
      assert.ok(child.stdout);
      const ready = Promise.withResolvers<number>();
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.startsWith("{")) return;
        const record = parseUnknownJson(line) as { event?: string; port?: number };
        if (record.event === "listening" && record.port) ready.resolve(record.port);
      });
      const timer = setTimeout(() => {
        ready.reject(new Error("Host startup deadline exceeded."));
      }, 30_000);
      try {
        const port = await Promise.race([ready.promise, exited.then(() => {
          throw new Error("Host exited before listening.");
        })]);
        await waitPort(port);
        await waitPort(node.routingPort);
        await waitPort(controlPort);
        return { url: `ws://127.0.0.1:${String(port)}`, control: `http://127.0.0.1:${String(controlPort)}`, stop };
      } finally { clearTimeout(timer); }
    };
    const connect = async (url: string, subject: string): Promise<ExamplePeer> => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        let peer: ExamplePeer | undefined;
        try {
          peer = await ExamplePeer.connect(url, subject);
          await peer.initialize(subject);
          const connected = peer;
          cleanup.push(() => connected.close());
          return connected;
        } catch (error) {
          await peer?.close();
          if (Date.now() >= deadline) throw error;
          await delay(20);
        }
      }
    };
    const refused = async (id: string, hostId: string, credentialId: string, configuredNamespace = namespaceId, wrongEndpoint = false,
      target: NamespaceFixture = local, credentialFile = target.credentials.get(credentialId)): Promise<void> => {
      const instanceId = `refused-${id}`;
      const publicPort = await freePort();
      const routingPort = await freePort();
      const controlPort = await freePort();
      const counts = async () => (await target.sql.query<{ members: number; events: number; sessions: number; hosts: number; namespaces: number; event_max: string; policy_revision: string | null }>(
        `SELECT (SELECT count(*)::int FROM host_members) AS members, (SELECT count(*)::int FROM host_events) AS events,
          (SELECT count(*)::int FROM sessions) AS sessions, (SELECT count(*)::int FROM host_state) AS hosts,
          (SELECT count(*)::int FROM host_namespaces) AS namespaces, (SELECT coalesce(max(seq),0)::text FROM host_events) AS event_max,
          (SELECT policy_revision::text FROM host_namespaces) AS policy_revision`)).rows[0];
      const before = await counts();
      const configured = target.nodes.find((node) => node.hostId === hostId);
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "examples/host/node.ts"], {
        windowsHide: true, stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: hostId, AHP_INSTANCE_ID: instanceId, AHP_NAMESPACE_ID: configuredNamespace, AHP_DATABASE_URL: connectionString,
          AHP_DATABASE_SCHEMA: target.schema, AHP_MEMBERSHIP_DIR: target.directory, AHP_CREDENTIAL_FILE: credentialFile,
          AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: wrongEndpoint ? `ws://127.0.0.1:${String(routingPort)}/` : configured?.endpoint ?? `ws://127.0.0.1:${String(routingPort)}/`,
          AHP_ROUTING_PORT: String(routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: String(publicPort),
          AHP_CONTROL_HOST: "127.0.0.1", AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_DATABASE_POOL: "4",
          AHP_LEASE_MS: String(leaseMs), AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      cleanup.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      });
      const result = await Promise.race([exited, delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error(`${id} did not exit`);
      })]);
      assert.notEqual(result[0], 0, `${id} refused`);
      assert.equal((await target.sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND instance_id=$2 AND role='active' AND lease_expires_at>clock_timestamp()", [hostId, instanceId])).rowCount, 0);
      await assert.rejects(ExamplePeer.connect(`ws://127.0.0.1:${String(publicPort)}`, "senior"));
      assert.deepEqual(await counts(), before, `${id} leaves durable row counts unchanged`);
    };
    if (other !== undefined) {
      await scenario("DH05-09 scenario C", async () => {
        const otherDirectory = await mkdtemp(join(tmpdir(), "ahp-scaling-c-"));
        directories.push(otherDirectory);
        const otherSql = new Pool({ connectionString, max: 3, options: `-c search_path=${other.schema}` });
        cleanup.push(() => otherSql.end());
        await otherSql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
        const otherNodes = await Promise.all(nodes.slice(0, 2).map(async (node) => {
          const routingPort = await freePort();
          return { ...node, hostId: `namespace-b-${node.hostId}`, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
        }));
        const otherMembership = createExampleMembership(other.namespaceId, otherNodes);
        await save("policy.json", otherMembership.policy, otherDirectory);
        const otherCredentials = new Map<string, string>();
        for (const node of otherNodes) otherCredentials.set(node.hostId, await save(`${node.hostId}.json`, otherMembership.credentials.get(node.hostId), otherDirectory));
        const remote: NamespaceFixture = { ...other, directory: otherDirectory, credentials: otherCredentials, nodes: otherNodes, sql: otherSql };
        const [a1, a2] = nodes;
        const [b1, b2] = otherNodes;
        assert.ok(a1 && a2 && b1 && b2);
        const hostA1 = await start(a1);
        await start(a2);
        const hostB1 = await start(b1, undefined, remote);
        await start(b2, undefined, remote);
        const writerA = await connect(hostA1.url, "senior");
        const writerB = await connect(hostB1.url, "senior");
        const channel = "ahp-session:/scenario-c-shared";
        for (const writer of [writerA, writerB]) {
          await writer.call("createSession", { channel });
          await writer.call("subscribe", { channel });
          await writer.call("createSession", { channel: "ahp-session:/scenario-c-page" });
        }
        const change = async (writer: ExamplePeer, target: Pool, seq: number, title: string) => {
          writer.notify("dispatchAction", { channel, clientSeq: seq, action: { type: "session/titleChanged", title } });
          await until(async () => (await target.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.title === title, `title ${title}`);
        };
        await change(writerA, sql, 1, "namespace A title");
        await change(writerB, otherSql, 1, "namespace B title");
        // A's existing connection and the shared URI act only on A, not on B's namesake session.
        const bBefore = (await otherSql.query("SELECT session_instance_id,owner_host_id,ownership_epoch,durable_state FROM sessions WHERE session_uri=$1", [channel])).rows;
        await change(writerA, sql, 2, "namespace A isolated update");
        assert.deepEqual((await otherSql.query("SELECT session_instance_id,owner_host_id,ownership_epoch,durable_state FROM sessions WHERE session_uri=$1", [channel])).rows, bBefore);
        for (const [pool, expectedNamespace, expectedHosts] of [[sql, namespaceId, nodes], [otherSql, other.namespaceId, otherNodes]] as const) {
          assert.deepEqual((await pool.query<{ namespace_id: string }>("SELECT namespace_id FROM host_namespaces")).rows, [{ namespace_id: expectedNamespace }]);
          const hostIds = expectedHosts.map((node) => node.hostId).sort();
          const members = (await pool.query<{ host_id: string }>("SELECT host_id FROM host_members WHERE role='active' AND lease_expires_at>clock_timestamp() ORDER BY host_id")).rows;
          assert.deepEqual(members.map((row) => row.host_id), hostIds.slice(0, 2).sort());
          const owners = (await pool.query<{ owner_host_id: string; ownership_epoch: string }>("SELECT owner_host_id,ownership_epoch::text FROM sessions")).rows;
          assert.equal(owners.length, 2);
          assert.ok(owners.every((row) => hostIds.includes(row.owner_host_id) && BigInt(row.ownership_epoch) > 0n));
          const states = (await pool.query<{ host_id: string }>("SELECT host_id FROM host_state")).rows;
          assert.ok(states.every((row) => hostIds.includes(row.host_id)));
        }
        const ownerA = (await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [channel])).rows[0];
        const ownerB = (await otherSql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [channel])).rows[0];
        assert.notEqual(ownerA?.owner_host_id, ownerB?.owner_host_id);
        const instances = await Promise.all([sql, otherSql].map(async (pool) => (await pool.query<{ id: string }>("SELECT session_instance_id::text AS id FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.id));
        assert.ok(instances[0] && instances[1]);
        assert.notEqual(instances[0], instances[1]);
        await delay(sweepMs + 100);
        type Page = { items: { resource: string; title: string }[]; nextCursor?: string };
        for (const [writer, title] of [[writerA, "namespace A isolated update"], [writerB, "namespace B title"]] as const) {
          const page = await writer.call<Page>("listSessions", { channel: "ahp-root://" });
          assert.deepEqual(page.items.map((item) => item.resource).sort(), ["ahp-session:/scenario-c-page", channel].sort());
          assert.equal(page.items.find((item) => item.resource === channel)?.title, title);
          assert.ok(!JSON.stringify(page).includes(title === "namespace A isolated update" ? "namespace B title" : "namespace A isolated update"));
        }
        const watcher = await connect(hostA1.url, "observer");
        await watcher.call("subscribe", { channel });
        await change(writerA, sql, 3, "namespace A update");
        await watcher.wait(() => watcher.actions(channel).find((frame) => frame.action.title === "namespace A update"), 5_000, "namespace A update");
        const before = watcher.frames.length;
        await change(writerB, otherSql, 2, "namespace B update");
        await delay(500);
        assert.equal(watcher.closed, false);
        assert.ok(!JSON.stringify(watcher.frames.slice(before)).includes("namespace B update"));
        const first = await writerA.call<Page>("listSessions", { channel: "ahp-root://", limit: 1 });
        assert.ok(first.nextCursor);
        const otherA = await connect(hostA1.url, "senior");
        for (const peer of [otherA, writerB]) {
          const reply = await peer.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor });
          assert.deepEqual(reply.error, { code: -32602, message: "Cursor expired" }, `foreign cursor reply ${JSON.stringify(reply)}`);
          assert.equal(reply.result, undefined);
        }
        await refused("foreign-credential", b1.hostId, a1.hostId, other.namespaceId, false, remote, credentials.get(a1.hostId));
      });
      return;
    }
    if (sequence) {
      await scenario("DH05-04", async () => {
        const budget = await sql.query<{ available: number }>(
          "SELECT current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int AS available");
        assert.ok((budget.rows[0]?.available ?? 0) >= 93, "database must reserve at least 93 connections");
        const running: { config: (typeof nodes)[number]; host: Awaited<ReturnType<typeof start>> }[] = [];
        const add = async (config: (typeof nodes)[number]): Promise<void> => {
          const host = await start(config, 9);
          running.push({ config, host });
          const writer = await connect(host.url, "senior");
          const channel = `ahp-session:/${config.hostId}`;
          await writer.call("createSession", { channel });
          assert.equal((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.owner_host_id, config.hostId);
        };
        const catalogue = async (): Promise<void> => {
          const first = running[0];
          assert.ok(first);
          // Allow the existing two-second membership cache to observe the new topology.
          await delay(sweepMs + 100);
          const peer = await connect(first.host.url, "senior");
          const members = (await sql.query<{ host_id: string }>("SELECT host_id FROM host_members WHERE role='active' AND lease_expires_at>clock_timestamp() ORDER BY host_id")).rows.map((row) => row.host_id);
          assert.deepEqual(members, running.map(({ config }) => config.hostId).sort());
          const expected = (await sql.query<{ session_uri: string }>("SELECT session_uri FROM sessions WHERE lifecycle_status <> 'retired' ORDER BY session_uri")).rows.map((row) => row.session_uri);
          const root = await peer.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
          assert.equal(root.snapshot.state.activeSessions, expected.length);
          const resources: string[] = [];
          let cursor: string | undefined;
          do {
            const page: { items: { resource: string }[]; nextCursor?: string } = await peer.call("listSessions", { channel: "ahp-root://", limit: 50, ...(cursor === undefined ? {} : { cursor }) });
            resources.push(...page.items.map((item) => item.resource));
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          assert.equal(new Set(resources).size, resources.length);
          assert.deepEqual(resources.sort(), expected.sort());
        };
        for (const size of [1, 3, 10]) {
          while (running.length < size) {
            const config = nodes[running.length];
            assert.ok(config);
            await add(config);
          }
          await catalogue();
        }
        const first = running[0];
        assert.ok(first);
        const restart = async (maxLinks: number): Promise<void> => {
          await first.host.stop();
          await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [first.config.hostId])).rowCount === 0, "ingress lease released");
          first.host = await start(first.config, maxLinks);
          await delay(sweepMs + 100);
        };
        await restart(2);
        const limited = await connect(first.host.url, "senior");
        const reply = await limited.request("listSessions", { channel: "ahp-root://", limit: 50 }, 30_000);
        assert.deepEqual(reply.error, { code: -32603, message: "Routed request unavailable" });
        assert.equal(reply.result, undefined);
        await restart(9);
        await catalogue();
        for (const removed of running.slice(3)) {
          const sessions = (await sql.query<{ session_uri: string }>("SELECT session_uri FROM sessions WHERE owner_host_id=$1 AND lifecycle_status <> 'retired'", [removed.config.hostId])).rows;
          for (const { session_uri: session } of sessions) {
            const response = await fetch(`${removed.host.control}/transfer?session=${encodeURIComponent(session)}&to=${encodeURIComponent(first.config.hostId)}`, { method: "POST" });
            assert.ok(response.ok, `transfer ${session}`);
          }
          await removed.host.stop();
        }
        const removedIds = running.splice(3).map(({ config }) => config.hostId);
        await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=ANY($1::text[]) AND role='active' AND lease_expires_at>clock_timestamp()", [removedIds])).rowCount === 0, "removed hosts inactive");
        const owners = (await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE lifecycle_status <> 'retired'")).rows;
        assert.ok(owners.every((row) => running.some(({ config }) => config.hostId === row.owner_host_id)));
        await catalogue();
      });
      return;
    }
    const [aConfig, bConfig, cConfig] = nodes;
    assert.ok(aConfig && bConfig && cConfig);
    let a!: Awaited<ReturnType<typeof start>>;
    let b!: Awaited<ReturnType<typeof start>>;
    let c!: Awaited<ReturnType<typeof start>>;
    let writerA!: ExamplePeer;
    const aSession = "ahp-session:/scale-a";
    const bSession = "ahp-session:/scale-b";
    await scenario("DH05-01", async () => {
      a = await start(aConfig, undefined, local, true);
      b = await start(bConfig, undefined, local, true);
      writerA = await connect(a.url, "senior");
      await writerA.call("createSession", { channel: aSession });
      const writerB = await connect(b.url, "senior");
      await writerB.call("createSession", { channel: bSession });
      const owners = await sql.query<{ session_uri: string; owner_host_id: string; instance_id: string }>(
        `SELECT s.session_uri,s.owner_host_id,m.instance_id FROM sessions s JOIN host_members m ON m.host_id=s.owner_host_id
         WHERE s.session_uri=ANY($1::text[]) AND m.role='active' ORDER BY s.session_uri`, [[aSession, bSession]]);
      assert.equal(owners.rows.length, 2);
      assert.deepEqual(owners.rows.map((row) => row.owner_host_id), [aConfig.hostId, bConfig.hostId]);
      assert.ok(owners.rows.every((row) => row.instance_id.length > 0));
      const before = (await sql.query<{ instance_id: string; generation: string }>("SELECT instance_id,generation::text FROM host_members WHERE host_id=$1 AND role='active'", [bConfig.hostId])).rows[0];
      assert.ok(before);
      await b.stop();
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [bConfig.hostId])).rowCount === 0, "old lease expired");
      b = await start(bConfig, undefined, local, true);
      const after = (await sql.query<{ instance_id: string; generation: string }>("SELECT instance_id,generation::text FROM host_members WHERE host_id=$1 AND role='active'", [bConfig.hostId])).rows[0];
      assert.ok(after);
      assert.notEqual(after.instance_id, before.instance_id);
      assert.notEqual(after.generation, before.generation);
      assert.equal((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [bSession])).rows[0]?.owner_host_id, bConfig.hostId);
    });
    await scenario("DH05-08 maxInstances", async () => {
      const generation = async (): Promise<string> => (await sql.query<{ last_value: string }>("SELECT last_value::text FROM host_member_generation_seq")).rows[0]?.last_value ?? "0";
      const beforeOne = await generation();
      const oneStarted = Date.now();
      await refused("capacity-one", bConfig.hostId, bConfig.hostId);
      assert.equal(await generation(), beforeOne, "capacity one refused before membership insertion");
      assert.ok(Date.now() - oneStarted < 30_000, "capacity-one replacement exits without waiting");
      const beforeTwo = await generation();
      const twoStarted = Date.now();
      await refused("capacity-two", aConfig.hostId, aConfig.hostId);
      assert.ok(BigInt(await generation()) > BigInt(beforeTwo), "capacity two inserted a membership before the ownership lock refused it");
      assert.ok(Date.now() - twoStarted < 30_000, "capacity-two replacement exits without waiting");
      const live = async () => (await sql.query<{ instance_id: string; role: string }>("SELECT instance_id,role FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp() ORDER BY instance_id", [aConfig.hostId])).rows;
      assert.deepEqual((await live()).map((row) => row.role), ["active"]);
      const old = (await live())[0];
      assert.ok(old);
      const releasedAt = Date.now();
      await a.stop(true);
      assert.equal((await live()).length, 0, "drain releases the old membership");
      a = await start(aConfig);
      const replacementAt = Date.now();
      const after = await live();
      assert.equal(after.length, 1);
      assert.equal(after[0]?.role, "active");
      assert.notEqual(after[0].instance_id, old.instance_id);
      process.stdout.write(`DH05-08 replacement gap: ${String(replacementAt - releasedAt)} ms (stop requested to replacement ready)\n`);
      writerA = await connect(a.url, "senior");
    });
    await scenario("DH05-02 distributed", async () => {
      await refused("same-id", aConfig.hostId, aConfig.hostId);
      const writer = await connect(a.url, "senior");
      await writer.call("createSession", { channel: "ahp-session:/scale-after-refusal" });
      const active = (await sql.query<{ host_id: string }>("SELECT host_id FROM host_members WHERE host_id=ANY($1::text[]) AND role='active' AND lease_expires_at>clock_timestamp() ORDER BY host_id", [[aConfig.hostId, bConfig.hostId]])).rows;
      assert.deepEqual(active, [{ host_id: aConfig.hostId }, { host_id: bConfig.hostId }]);
    });
    await scenario("DH05-03", async () => {
      await refused("unknown-id", "scale-unknown", aConfig.hostId);
      await refused("max-instances", bConfig.hostId, bConfig.hostId);
      await refused("wrong-key", aConfig.hostId, bConfig.hostId);
      await refused("namespace", aConfig.hostId, aConfig.hostId, "ahp-namespace:conformance/other");
      await refused("wrong-endpoint", cConfig.hostId, cConfig.hostId, namespaceId, true);
    });
    await scenario("DH05-06", async () => {
      c = await start(cConfig);
      const writerC = await connect(c.url, "senior");
      const cSession = "ahp-session:/scale-c";
      await writerC.call("createSession", { channel: cSession });
      const rows = (await sql.query<{ session_uri: string; owner_host_id: string }>("SELECT session_uri,owner_host_id FROM sessions WHERE session_uri=ANY($1::text[]) ORDER BY session_uri", [[aSession, cSession]])).rows;
      assert.deepEqual(rows, [{ session_uri: aSession, owner_host_id: aConfig.hostId }, { session_uri: cSession, owner_host_id: cConfig.hostId }]);
    });
    await scenario("DH05-05", async () => {
      const watcher = await connect(a.url, "observer");
      await watcher.call("subscribe", { channel: "ahp-root://" });
      const events = (await sql.query<{ count: number; max: string }>("SELECT count(*)::int AS count,coalesce(max(seq),0)::text AS max FROM host_events")).rows[0];
      const before = (await sql.query<{ instance_id: string }>("SELECT instance_id FROM host_members WHERE host_id=$1 AND role='active'", [bConfig.hostId])).rows[0];
      assert.ok(before);
      const removalStarted = Date.now();
      const removalReset = once(watcher.socket, "close").then(() => Date.now());
      await b.stop();
      const removedAt = await Promise.race([removalReset, delay(resetBoundMs, undefined, { ref: false }).then(() => {
        throw new Error("removal reset deadline exceeded");
      })]);
      assert.ok(removedAt - removalStarted <= resetBoundMs, "removal reset within lease and sweep bound");
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [bConfig.hostId])).rowCount === 0, "old lease expired");
      // Let the membership cache expire before building the replacement watcher.
      await delay(sweepMs);
      const absentWatcher = await connect(a.url, "observer");
      const unavailable = await absentWatcher.request("subscribe", { channel: "ahp-root://" });
      assert.deepEqual(unavailable.error, { code: -32603, message: "Routed request unavailable" });
      assert.equal(unavailable.result, undefined);
      const starting = start(bConfig);
      starting.catch(() => undefined);
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND instance_id<>$2 AND role='active' AND lease_expires_at>clock_timestamp()", [bConfig.hostId, before.instance_id])).rowCount === 1, "replacement membership");
      b = await starting;
      await delay(sweepMs + 100);
      const replacement = (await sql.query<{ instance_id: string }>("SELECT instance_id FROM host_members WHERE host_id=$1 AND role='active'", [bConfig.hostId])).rows[0];
      assert.ok(replacement);
      assert.notEqual(replacement.instance_id, before.instance_id);
      const fresh = await connect(a.url, "observer");
      const root = await fresh.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      const count = (await sql.query<{ count: number }>("SELECT count(*)::int AS count FROM sessions WHERE lifecycle_status <> 'retired'")).rows[0]?.count;
      assert.equal(root.snapshot.state.activeSessions, count);
      assert.deepEqual((await sql.query<{ count: number; max: string }>("SELECT count(*)::int AS count,coalesce(max(seq),0)::text AS max FROM host_events")).rows[0], events,
        "no host events throughout removal and rejoin");
      // A joining-watcher reset requires all durable owners to be present. Move C's session before stopping it.
      const transfer = await fetch(`${c.control}/transfer?session=${encodeURIComponent("ahp-session:/scale-c")}&to=${encodeURIComponent(aConfig.hostId)}`, { method: "POST" });
      assert.ok(transfer.ok);
      await c.stop();
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [cConfig.hostId])).rowCount === 0, "C lease expired");
      await delay(sweepMs);
      const joiningWatcher = await connect(a.url, "observer");
      await joiningWatcher.call("subscribe", { channel: "ahp-root://" });
      const joinReset = once(joiningWatcher.socket, "close").then(() => Date.now());
      const joining = start(cConfig);
      joining.catch(() => undefined);
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [cConfig.hostId])).rowCount === 1, "C replacement membership");
      const joinObserved = Date.now();
      c = await joining;
      const joinedAt = await Promise.race([joinReset, delay(joinBoundMs, undefined, { ref: false }).then(() => {
        throw new Error("join reset deadline exceeded");
      })]);
      assert.ok(joinedAt - joinObserved <= joinBoundMs, "join reset within cache and sweep bound");
    });
    await scenario("DH05-07", async () => {
      const writerB = await connect(b.url, "senior");
      const channel = "ahp-session:/scale-transfer";
      await writerB.call("createSession", { channel });
      await writerB.call("subscribe", { channel });
      writerB.notify("dispatchAction", { channel, clientSeq: 1, action: { type: "session/titleChanged", title: "before transfer" } });
      await until(async () => (await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.title === "before transfer", "title committed");
      const query = "SELECT session_uri,session_instance_id::text AS instance_id,owner_host_id,ownership_epoch::text AS epoch,durable_state->>'title' AS title FROM sessions WHERE session_uri=$1";
      type Row = { session_uri: string; instance_id: string; owner_host_id: string; epoch: string; title: string };
      const before = (await sql.query<Row>(query, [channel])).rows[0];
      assert.ok(before);
      assert.equal(before.owner_host_id, bConfig.hostId);
      const transfer = await fetch(`${b.control}/transfer?session=${encodeURIComponent(channel)}&to=${encodeURIComponent(aConfig.hostId)}`, { method: "POST" });
      assert.ok(transfer.ok, "transfer accepted");
      await b.stop();
      const after = (await sql.query<Row>(query, [channel])).rows[0];
      assert.ok(after);
      assert.equal(after.session_uri, before.session_uri);
      assert.equal(after.instance_id, before.instance_id);
      assert.equal(after.title, before.title);
      assert.equal(after.owner_host_id, aConfig.hostId);
      assert.ok(BigInt(after.epoch) > BigInt(before.epoch));
      await writerA.call("subscribe", { channel });
      writerA.notify("dispatchAction", { channel, clientSeq: 1, action: { type: "session/titleChanged", title: "after transfer" } });
      await until(async () => (await sql.query<Row>(query, [channel])).rows[0]?.title === "after transfer", "new owner writes");
      assert.notEqual((await sql.query<Row>(query, [channel])).rows[0]?.epoch, before.epoch);
    });
  } finally {
    for (const close of cleanup.reverse()) await close().catch(() => undefined);
    await sql.end();
    for (const file of files) await unlink(file);
    for (const path of directories.reverse()) await rmdir(path);
  }
}

/** The ten-owner sequence runs in its own migrated schema. */
export async function assertScaleSequence(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  try {
    await assertHorizontalScaling(connectionString, schema, namespaceId, true);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("DH05-04:")) throw error;
    throw new Error(`DH05-04: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Replicas use an exclusive store, so this part has its own migrated schema. */
export async function assertReplicatedScaling(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-replicated-"));
  const files: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  const leaseMs = 1_500;
  const retryMs = 100;
  const until = async (check: () => Promise<boolean>, label: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!await check()) {
      assert.ok(Date.now() < deadline, label);
      await delay(20);
    }
  };
  try {
    const membership = createExampleMembership(namespaceId, [{ hostId: "scale-replica", maxInstances: 2 }]);
    const save = async (name: string, data: unknown): Promise<string> => {
      const path = join(directory, name);
      await writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      files.push(path);
      return path;
    };
    await save("policy.json", membership.policy);
    const credential = await save("replica.json", membership.credentials.get("scale-replica"));
    const start = async (instanceId: string) => {
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "examples/host/node.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "replicated",
          AHP_HOST_ID: "scale-replica", AHP_INSTANCE_ID: instanceId, AHP_NAMESPACE_ID: namespaceId, AHP_DATABASE_URL: connectionString,
          AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory, AHP_CREDENTIAL_FILE: credential,
          AHP_ROUTING_PORT: undefined, AHP_ROUTING_ENDPOINT: undefined, AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0",
          AHP_CONTROL_HOST: "127.0.0.1", AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_DATABASE_POOL: "4",
          AHP_LEASE_MS: String(leaseMs), AHP_STANDBY_RETRY_MS: String(retryMs), AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      const stop = async (): Promise<void> => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      };
      cleanup.push(stop);
      assert.ok(child.stdout);
      const ready = Promise.withResolvers<number>();
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.startsWith("{")) return;
        const record = parseUnknownJson(line) as { event?: string; port?: number };
        if (record.event === "listening" && record.port) ready.resolve(record.port);
      });
      const timer = setTimeout(() => {
        ready.reject(new Error("replica startup deadline exceeded"));
      }, 30_000);
      try {
        const port = await Promise.race([ready.promise, exited.then(() => {
          throw new Error("replica exited before listening");
        })]);
        for (const target of [port, controlPort]) {
          await until(async () => new Promise<boolean>((resolve) => {
            const socket = createConnection({ host: "127.0.0.1", port: target });
            socket.setTimeout(500);
            socket.once("connect", () => {
              socket.destroy();
              resolve(true);
            });
            socket.once("timeout", () => {
              socket.destroy();
              resolve(false);
            });
            socket.once("error", () => {
              socket.destroy();
              resolve(false);
            });
          }), `replica port ${String(target)} ready`);
        }
        return { url: `ws://127.0.0.1:${String(port)}`, stop };
      } finally { clearTimeout(timer); }
    };
    const ready = (url: string): Promise<boolean> => fetch(`${url.replace("ws://", "http://")}/readyz`).then((response) => response.ok, () => false);
    const first = await start("replica-1");
    await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE instance_id='replica-1' AND role='active' AND lease_expires_at>clock_timestamp()")).rowCount === 1 && await ready(first.url), "first replica active");
    const second = await start("replica-2");
    await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE instance_id='replica-2' AND role='standby' AND lease_expires_at>clock_timestamp()")).rowCount === 1, "second replica standby");
    assert.deepEqual((await sql.query<{ instance_id: string; role: string }>("SELECT instance_id,role FROM host_members WHERE host_id='scale-replica' AND lease_expires_at>clock_timestamp() ORDER BY instance_id")).rows,
      [{ instance_id: "replica-1", role: "active" }, { instance_id: "replica-2", role: "standby" }]);
    await assert.rejects(ExamplePeer.connect(second.url, "senior"), /503/u);
    const active = await ExamplePeer.connect(first.url, "senior");
    cleanup.push(() => active.close());
    await active.initialize("replica-active");
    await active.call("createSession", { channel: "ahp-session:/replica-before" });
    await first.stop();
    await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE instance_id='replica-2' AND role='active' AND lease_expires_at>clock_timestamp()")).rowCount === 1 && await ready(second.url), "standby promoted");
    const promoted = await ExamplePeer.connect(second.url, "senior");
    cleanup.push(() => promoted.close());
    await promoted.initialize("replica-promoted");
    const channel = "ahp-session:/replica-after";
    await promoted.call("createSession", { channel });
    const snapshot = await promoted.call<{ snapshot: { resource: string } }>("subscribe", { channel });
    assert.equal(snapshot.snapshot.resource, channel);
    assert.equal((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.owner_host_id, "scale-replica");
  } catch (error) {
    throw new Error(`DH05-02 replicated: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    for (const close of cleanup.reverse()) await close().catch(() => undefined);
    await sql.end();
    for (const file of files) await unlink(file);
    await rmdir(directory);
  }
}
