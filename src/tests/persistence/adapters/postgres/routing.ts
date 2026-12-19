import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { parseUnknownJson } from "@jsonrpc";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

/** Routing evidence with independent example-host processes and a fresh PostgreSQL schema. */
export async function assertDistributedRouting(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-routing-"));
  const files: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  const save = async (name: string, data: unknown): Promise<string> => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    files.push(path);
    return path;
  };
  try {
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const nodes = await Promise.all(["routing-owner", "routing-ingress", "routing-joining"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
    }));
    const membership = createExampleMembership(namespaceId, nodes);
    await save("policy.json", membership.policy);
    const credentials = new Map<string, string>();
    const start = async (config: (typeof nodes)[number]) => {
      let credential = credentials.get(config.hostId);
      if (!credential) {
        credential = await save(`${config.hostId}.json`, membership.credentials.get(config.hostId));
        credentials.set(config.hostId, credential);
      }
      const controlPort = await freePort();
      const entry = config.hostId === "routing-joining" ? "examples/host/node.ts" : "src/tests/persistence/adapters/postgres/holdIngressGate.ts";
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), entry], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: config.hostId, AHP_NAMESPACE_ID: namespaceId, AHP_DATABASE_URL: connectionString, AHP_DATABASE_SCHEMA: schema,
          AHP_MEMBERSHIP_DIR: directory, AHP_CREDENTIAL_FILE: credential, AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: config.endpoint,
          AHP_ROUTING_PORT: String(config.routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0", AHP_CONTROL_HOST: "127.0.0.1",
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_LEASE_MS: config.hostId === "routing-owner" ? "8000" : "1500", AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      const stop = async () => {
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
        ready.reject(new Error("Host startup deadline exceeded."));
      }, 30_000);
      try {
        const port = await Promise.race([ready.promise, exited.then(() => {
          throw new Error("Host exited before listening.");
        })]);
        return { url: `ws://127.0.0.1:${String(port)}`, stop, child };
      } finally {
        clearTimeout(timer);
      }
    };
    const ownerConfig = nodes[0];
    const ingressConfig = nodes[1];
    const joiningConfig = nodes[2];
    assert.ok(ownerConfig && ingressConfig && joiningConfig);
    const owner = await start(ownerConfig);
    const ingress = await start(ingressConfig);
    const events: { event?: string; name?: string; hostId?: string }[] = [];
    ingress.child.on("message", (message: unknown) => {
      if (message && typeof message === "object") events.push(message);
    });
    const connect = async (url: string, subject: string): Promise<ExamplePeer> => {
      const peer = await ExamplePeer.connect(url, subject);
      try {
        await peer.initialize(subject);
      } catch (error) {
        await peer.close();
        throw error;
      }
      cleanup.push(() => peer.close());
      return peer;
    };
    const waitControl = async (url: string): Promise<void> => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        let peer: ExamplePeer | undefined;
        try {
          peer = await ExamplePeer.connect(url, "junior");
          await peer.initialize("readiness");
          await peer.close();
          return;
        } catch (error) {
          await peer?.close();
          if (Date.now() >= deadline) throw error;
          await delay(20);
        }
      }
    };
    const bothServing = async () => {
      await waitControl(owner.url);
      await waitControl(ingress.url);
    };
    const waitUntil = async (check: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!await check()) {
        assert.ok(Date.now() < deadline, label);
        await delay(20);
      }
    };
    const session = "ahp-session:/routing-owner";
    const writer = await connect(owner.url, "senior");
    await writer.call("createSession", { channel: session });
    await writer.call("subscribe", { channel: session });
    const watcher = await connect(ingress.url, "observer");
    // T17: remove the logical root on every owner, then rebuild it without duplicates.
    {
      await bothServing();
      await watcher.call("subscribe", { channel: "ahp-root://" });
      const rows = (title: string) => watcher.frames.filter((frame) => frame.method === "root/sessionSummaryChanged" && JSON.stringify(frame.params).includes(title));
      const change = async (seq: number, title: string) => {
        writer.notify("dispatchAction", { channel: session, clientSeq: seq, action: { type: "session/titleChanged", title } });
        await waitUntil(async () => (await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [session])).rows[0]?.title === title, `durable title ${title}`);
      };
      await change(1, "before unsubscribe");
      await watcher.wait(() => rows("before unsubscribe").length === 1 ? true : undefined, 5_000, "initial root frame");
      watcher.notify("unsubscribe", { channel: "ahp-root://" });
      await watcher.call("ping", { channel: "ahp-root://" });
      await change(2, "while unsubscribed");
      await delay(500);
      assert.equal(rows("while unsubscribed").length, 0);
      await bothServing();
      const fresh = await watcher.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      const count = (await sql.query<{ count: number }>("SELECT count(*)::int AS count FROM sessions WHERE lifecycle_status <> 'retired'")).rows[0]?.count;
      assert.equal(fresh.snapshot.state.activeSessions, count);
      await change(3, "after resubscribe");
      await watcher.wait(() => rows("after resubscribe").length > 0 ? true : undefined, 5_000, "fresh root frame");
      await delay(200);
      assert.equal(rows("after resubscribe").length, 1);
    }
    // T19: a join publishes no hint; the next membership sweep resets the existing root.
    {
      const eventsBefore = (await sql.query("SELECT FROM host_events")).rowCount;
      const joining = await start(joiningConfig);
      assert.equal((await sql.query("SELECT FROM host_events")).rowCount, eventsBefore);
      await watcher.wait(() => watcher.closed ? true : undefined, 5_000, "membership reconciliation reset");
      const joinedWriter = await connect(joining.url, "senior");
      const joinedSession = "ahp-session:/routing-joined";
      await joinedWriter.call("createSession", { channel: joinedSession });
      await waitControl(owner.url);
      await waitControl(ingress.url);
      await waitControl(joining.url);
      const reconnected = await connect(ingress.url, "observer");
      const root = await reconnected.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      const count = (await sql.query<{ count: number }>("SELECT count(*)::int AS count FROM sessions WHERE lifecycle_status <> 'retired'")).rows[0]?.count;
      assert.equal(root.snapshot.state.activeSessions, count);
      await waitControl(owner.url);
      await waitControl(ingress.url);
      await waitControl(joining.url);
      const list = await reconnected.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
      assert.ok(list.items.some((item) => item.resource === joinedSession));
      await joining.stop();
      await waitUntil(async () => (await sql.query("SELECT FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [joiningConfig.hostId])).rowCount === 0,
        "joining host lease expired");
    }
    // T20: mixed-owner scopes are rejected; a same-owner selection reaches the owner.
    {
      const localSession = "ahp-session:/routing-local";
      const local = await connect(ingress.url, "senior");
      await local.call("createSession", { channel: localSession });
      const manager = await connect(ingress.url, "pm");
      const selection = (id: string) => ({ resource: { kind: "session", id }, include: true });
      const submit = (requestKey: string, scope: ReturnType<typeof selection>[]) => ({ version: 1, kind: "code.review", requestKey, input: {}, scope });
      await bothServing();
      const mixed = await manager.request("x-ahp/work/submit", submit("routing-mixed", [selection(session), selection(localSession)]));
      await bothServing();
      const unavailable = await manager.request("x-ahp/work/submit", submit("routing-unavailable", [selection(session), selection("ahp-session:/routing-missing")]));
      assert.deepEqual(mixed.error, { code: -32602, message: "Request rejected" });
      assert.deepEqual(mixed.error, unavailable.error);
      assert.equal((await sql.query("SELECT FROM work_items WHERE request_key IN ('routing-mixed','routing-unavailable')")).rowCount, 0);
      await bothServing();
      const accepted = await manager.call<{ workId: string }>("x-ahp/work/submit", submit("routing-same", [selection(session), selection(session)]));
      assert.deepEqual((await sql.query<{ id: string; owner_host_id: string }>(
        "SELECT w.id::text,s.owner_host_id FROM work_items w JOIN sessions s ON s.session_instance_id=w.session_instance_id WHERE w.request_key=$1", ["routing-same"])).rows,
      [{ id: accepted.workId, owner_host_id: ownerConfig.hostId }]);
    }
    // T18: the owner lease lasts 8 seconds; a live unreachable member cannot yield a partial aggregate.
    {
      const reader = await connect(ingress.url, "observer");
      const stored = async (owners: string[]) => (await sql.query<{ session_uri: string }>(
        "SELECT session_uri FROM sessions WHERE owner_host_id=ANY($1::text[]) AND lifecycle_status <> 'retired' ORDER BY session_uri", [owners])).rows.map((row) => row.session_uri);
      await bothServing();
      const list = await reader.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
      assert.deepEqual(list.items.map((item) => item.resource).sort(), await stored([ownerConfig.hostId, ingressConfig.hostId]));
      await bothServing();
      const root = await reader.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      assert.equal(root.snapshot.state.activeSessions, list.items.length);
      reader.notify("unsubscribe", { channel: "ahp-root://" });
      await reader.call("ping", { channel: "ahp-root://" });
      await owner.stop();
      const live = async () => (await sql.query("SELECT FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [ownerConfig.hostId])).rowCount === 1;
      await waitControl(ingress.url);
      assert.equal(await live(), true, "owner lease still live before list");
      assert.deepEqual((await reader.request("listSessions", { channel: "ahp-root://" })).error, { code: -32603, message: "Routed request unavailable" });
      await waitControl(ingress.url);
      assert.equal(await live(), true, "owner lease still live before subscribe");
      assert.deepEqual((await reader.request("subscribe", { channel: "ahp-root://" })).error, { code: -32603, message: "Routed request unavailable" });
      await waitUntil(async () => !await live(), "owner lease expired");
      const recovered = await connect(ingress.url, "observer");
      await waitControl(ingress.url);
      const remaining = await recovered.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
      assert.deepEqual(remaining.items.map((item) => item.resource).sort(), await stored([ingressConfig.hostId]));
      await waitControl(ingress.url);
      const fresh = await recovered.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      assert.equal(fresh.snapshot.state.activeSessions, remaining.items.length);
      await recovered.close();
    }
    let activeOwner: Awaited<ReturnType<typeof start>>;
    // T22: a sticky subscription id is tied to its old link, not a replacement generation.
    {
      const first = await start(ownerConfig);
      await waitControl(first.url);
      await waitControl(ingress.url);
      const oldGeneration = (await sql.query<{ generation: string }>(
        "SELECT generation::text FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [ownerConfig.hostId])).rows[0]?.generation;
      assert.ok(oldGeneration);
      const peer = await connect(ingress.url, "senior");
      const params = { version: 1, resource: { kind: "session", id: session } };
      await waitControl(first.url);
      await waitControl(ingress.url);
      const old = await peer.call<{ subscriptionId: string }>("x-ahp/work/subscribe", params);
      assert.ok(old.subscriptionId);
      await first.stop();
      await waitUntil(async () => (await sql.query("SELECT FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [ownerConfig.hostId])).rowCount === 0,
        "old generation lease expired");
      const successor = await start(ownerConfig);
      activeOwner = successor;
      await waitControl(successor.url);
      await waitControl(ingress.url);
      const generation = (await sql.query<{ generation: string }>(
        "SELECT generation::text FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [ownerConfig.hostId])).rows[0]?.generation;
      assert.ok(generation && generation !== oldGeneration);
      const fresh = await peer.call<{ subscriptionId: string }>("x-ahp/work/subscribe", params);
      assert.ok(fresh.subscriptionId && fresh.subscriptionId !== old.subscriptionId);
      const trace = "trace:x-ahp/work/unsubscribe";
      let from = events.length;
      ingress.child.send(`hold ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "armed" && event.name === trace)), "trace armed");
      from = events.length;
      await waitControl(successor.url);
      await waitControl(ingress.url);
      assert.equal(await peer.call("x-ahp/work/unsubscribe", { version: 1, subscriptionId: old.subscriptionId }), null);
      ingress.child.send(`release ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "released" && event.name === trace)), "trace released");
      assert.equal(events.slice(from).filter((event) => event.event === "forward" && event.name === trace).length, 0);
    }
    // T21: the owner commits, but its reply is held before it reaches the link; loss is not retried.
    {
      const ownerEvents: { event?: string; name?: string }[] = [];
      activeOwner.child.on("message", (message: unknown) => {
        if (message && typeof message === "object") ownerEvents.push(message);
      });
      const gate = "reply:owner-work-submit";
      activeOwner.child.send(`hold ${gate}`);
      await waitUntil(() => Promise.resolve(ownerEvents.some((event) => event.event === "armed" && event.name === gate)), "owner reply gate armed");
      const trace = "trace:x-ahp/work/submit";
      const from = events.length;
      ingress.child.send(`hold ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "armed" && event.name === trace)), "submit trace armed");
      const manager = await connect(ingress.url, "pm");
      await waitControl(activeOwner.url);
      await waitControl(ingress.url);
      const pending = manager.request("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "routing-unknown", input: {},
        scope: [{ resource: { kind: "session", id: session }, include: true }] }, 10_000);
      await waitUntil(() => Promise.resolve(ownerEvents.some((event) => event.event === "reached" && event.name === gate)), "owner reply held");
      assert.equal((await sql.query("SELECT FROM work_items WHERE request_key=$1", ["routing-unknown"])).rowCount, 1);
      await activeOwner.stop();
      assert.deepEqual((await pending).error, { code: -32603, message: "Routed request outcome unknown" });
      ingress.child.send(`release ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "released" && event.name === trace)), "submit trace released");
      assert.equal(events.slice(from).filter((event) => event.event === "forward" && event.name === trace).length, 1);
      assert.equal((await sql.query("SELECT FROM work_items WHERE request_key=$1", ["routing-unknown"])).rowCount, 1);
    }
  } finally {
    try {
      for (const release of cleanup.reverse()) await release();
    } finally {
      await sql.end();
      for (const path of files) await unlink(path);
      await rmdir(directory);
    }
  }
}
