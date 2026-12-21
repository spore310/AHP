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
import WebSocket from "ws";
import { bindDigest, createHostAdmission } from "@host";
import { parseUnknownJson } from "@jsonrpc";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

/** Routing evidence with independent example-host processes and a fresh PostgreSQL schema. */
export async function assertDistributedRouting(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-routing-"));
  const files: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  const scenario = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };
  const waitPort = async (port: number, label: string): Promise<void> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await new Promise<void>((resolve, reject) => {
          const socket = createConnection({ host: "127.0.0.1", port });
          socket.setTimeout(500);
          socket.once("connect", () => {
            socket.destroy();
            resolve();
          });
          socket.once("timeout", () => {
            socket.destroy();
            reject(new Error("TCP readiness probe timed out."));
          });
          socket.once("error", reject);
        });
        return;
      } catch (error) {
        if (Date.now() >= deadline) throw new Error(`${label} port ${String(port)} not ready`, { cause: error });
        await delay(20);
      }
    }
  };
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
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_EXAMPLE_AUTHZ_CAPS: "1024",
          AHP_LEASE_MS: config.hostId === "routing-owner" ? "8000" : "1500", AHP_EVENT_POLL_MS: "100" },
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
        await waitPort(port, `${config.hostId} public`);
        await waitPort(config.routingPort, `${config.hostId} relay`);
        await waitPort(controlPort, `${config.hostId} control`);
        return { url: `ws://127.0.0.1:${String(port)}`, control: `http://127.0.0.1:${String(controlPort)}`, stop, child };
      } finally {
        clearTimeout(timer);
      }
    };
    const ownerConfig = nodes[0];
    const ingressConfig = nodes[1];
    const joiningConfig = nodes[2];
    assert.ok(ownerConfig && ingressConfig && joiningConfig);
    const owner = await scenario("T17 setup", () => start(ownerConfig));
    const ingress = await scenario("T17 setup", () => start(ingressConfig));
    const events: { event?: string; name?: string; hostId?: string }[] = [];
    ingress.child.on("message", (message: unknown) => {
      if (message && typeof message === "object") events.push(message);
    });
    const connect = async (url: string, subject: string): Promise<ExamplePeer> => {
      await waitControl(url);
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
    const { writer, watcher } = await scenario("T17 setup", async () => {
      const writer = await connect(owner.url, "senior");
      await writer.call("createSession", { channel: session });
      await writer.call("subscribe", { channel: session });
      return { writer, watcher: await connect(ingress.url, "observer") };
    });
    // T17: remove the logical root on every owner, then rebuild it without duplicates.
    await scenario("T17", async () => {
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
    });
    // T19: a join publishes no hint; the next membership sweep resets the existing root.
    await scenario("T19", async () => {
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
      const transfer = await fetch(`${joining.control}/transfer?session=${encodeURIComponent(joinedSession)}&to=${ingressConfig.hostId}`, { method: "POST" });
      assert.ok(transfer.ok, "transfer joining host's session before stopping it");
      assert.deepEqual((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [joinedSession])).rows,
        [{ owner_host_id: ingressConfig.hostId }]);
      await joining.stop();
      await waitUntil(async () => (await sql.query("SELECT FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [joiningConfig.hostId])).rowCount === 0,
        "joining host lease expired");
    });
    // T20 DH03-05: a child-only work read goes to its canonical session owner.
    await scenario("T20 DH03-05", async () => {
      const response = await fetch(`${owner.control}/test-chat`, { method: "POST" });
      assert.ok(response.ok, "test child creation");
      const child = await response.json() as { kind: string; id: string; instanceId: string };
      assert.equal(child.kind, "chat");
      const senior = await connect(ingress.url, "senior");
      const direct = await connect(owner.url, "senior");
      const params = { version: 1, resource: { kind: child.kind, id: child.id, instanceId: child.instanceId } };
      const trace = "trace:x-ahp/work/subscribe";
      const from = events.length;
      ingress.child.send(`hold ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "armed" && event.name === trace)), "child trace armed");
      await bothServing();
      const routed = await senior.call<{ items: unknown[] }>("x-ahp/work/subscribe", params);
      const local = await direct.call<{ items: unknown[] }>("x-ahp/work/subscribe", params);
      assert.deepEqual(routed.items, local.items);
      assert.deepEqual(routed.items, []);
      const missing = { version: 1, resource: { kind: "chat", id: "ahp-chat:/routing-missing" } };
      await bothServing();
      const unknown = await senior.request("x-ahp/work/subscribe", missing);
      const localUnknown = await direct.request("x-ahp/work/subscribe", missing);
      assert.deepEqual(unknown.error, localUnknown.error);
      assert.ok(unknown.error);
      ingress.child.send(`release ${trace}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "released" && event.name === trace)), "child trace released");
      assert.deepEqual(events.slice(from).filter((event) => event.event === "forward" && event.name === trace).map((event) => event.hostId), [ownerConfig.hostId]);
      await bothServing();
      const job = await senior.call<{ workId: string }>("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "routing-child-scope", input: {},
        scope: [{ resource: { kind: "session", id: "ahp-session:/review" }, include: true }, { resource: { kind: child.kind, id: child.id }, include: true }] });
      assert.deepEqual((await sql.query<{ id: string; owner_host_id: string }>(
        "SELECT w.id::text,s.owner_host_id FROM work_items w JOIN sessions s ON s.session_instance_id=w.session_instance_id WHERE w.request_key=$1", ["routing-child-scope"])).rows,
      [{ id: job.workId, owner_host_id: ownerConfig.hostId }]);
      const getTrace = "trace:x-ahp/work/get";
      const getFrom = events.length;
      ingress.child.send(`hold ${getTrace}`);
      await waitUntil(() => Promise.resolve(events.slice(getFrom).some((event) => event.event === "armed" && event.name === getTrace)), "work read trace armed");
      await bothServing();
      const detail = await senior.call<{ work: { id: string; status: string } | null }>("x-ahp/work/get", { version: 1, workId: job.workId });
      assert.equal(detail.work?.id, job.workId);
      assert.equal(detail.work.status, "queued");
      assert.deepEqual(detail, await direct.call("x-ahp/work/get", { version: 1, workId: job.workId }));
      ingress.child.send(`release ${getTrace}`);
      await waitUntil(() => Promise.resolve(events.slice(getFrom).some((event) => event.event === "released" && event.name === getTrace)), "work read trace released");
      assert.deepEqual(events.slice(getFrom).filter((event) => event.event === "forward" && event.name === getTrace).map((event) => event.hostId), [ownerConfig.hostId]);
      await direct.call("disposeSession", { channel: "ahp-session:/review" });
    });
    // DH03-10 T14: a routed snapshot precedes actions committed while its reply is held.
    await scenario("DH03-10 T14", async () => {
      const channel = "ahp-session:/routing-order";
      const sender = await connect(owner.url, "senior");
      await sender.call("createSession", { channel });
      await sender.call("subscribe", { channel });
      const receiver = await connect(ingress.url, "observer");
      const commit = async (seq: number, title: string) => {
        sender.notify("dispatchAction", { channel, clientSeq: seq, action: { type: "session/titleChanged", title } });
        return sender.wait(() => sender.actions(channel).find((action) => action.action.title === title), 5_000, title);
      };
      await commit(1, "ordering before");
      const gate = "reply:subscribe";
      const from = events.length;
      ingress.child.send(`hold ${gate}`);
      await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "armed" && event.name === gate)), "subscribe gate armed");
      try {
        await bothServing();
        const pending = receiver.request("subscribe", { channel }, 10_000);
        await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "reached" && event.name === gate)), "subscribe reply held");
        await commit(2, "ordering during 1");
        await commit(3, "ordering during 2");
        assert.equal(receiver.actions(channel).length, 0);
        ingress.child.send(`release ${gate}`);
        await waitUntil(() => Promise.resolve(events.slice(from).some((event) => event.event === "released" && event.name === gate)), "subscribe gate released");
        const reply = await pending;
        assert.equal(reply.error, undefined);
        const snapshot = (reply.result as { snapshot: { fromSeq: number; state: { title: string } } }).snapshot;
        assert.equal(snapshot.state.title, "ordering before");
        await receiver.wait(() => receiver.actions(channel).find((action) => action.action.title === "ordering during 2"), 5_000, "held actions delivered");
        await commit(4, "ordering after");
        await receiver.wait(() => receiver.actions(channel).find((action) => action.action.title === "ordering after"), 5_000, "last action delivered");
        const actions = receiver.actions(channel);
        const replyAt = receiver.frames.findIndex((frame) => frame.id === reply.id && frame.method === undefined);
        assert.ok(replyAt >= 0);
        let previous = snapshot.fromSeq;
        for (const action of actions) {
          assert.ok(action.serverSeq > previous);
          assert.ok(receiver.frames.findIndex((frame) => frame.method === "action" && frame.params?.serverSeq === action.serverSeq) > replyAt);
          previous = action.serverSeq;
        }
        assert.deepEqual(actions.map((action) => action.serverSeq), sender.actions(channel).filter((action) => action.serverSeq > snapshot.fromSeq).map((action) => action.serverSeq));
        assert.equal(actions.at(-1)?.action.title, (await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [channel])).rows[0]?.title);
      } finally {
        if (ingress.child.connected) ingress.child.send(`release ${gate}`);
      }
    });
    // DH03-09 T07/T33: the public and private listeners enforce the relay boundary.
    await scenario("DH03-09 T07/T33", async () => {
      await waitPort(ownerConfig.routingPort, "owner relay");
      const refused = new WebSocket(ownerConfig.endpoint, { handshakeTimeout: 5_000 });
      cleanup.push(async () => {
        refused.terminate();
        await Promise.resolve();
      });
      const refusal = await new Promise<{ kind: "close" | "http"; code: number }>((resolve, reject) => {
        let opened = false;
        const timer = setTimeout(() => {
          reject(new Error("Unproved relay deadline exceeded."));
        }, 10_000);
        refused.once("open", () => {
          opened = true;
          refused.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { channel: "ahp-root://", clientId: "probe", protocolVersions: ["1.0.0"] } }));
        });
        refused.on("message", () => {
          clearTimeout(timer);
          reject(new Error("Unproved relay delivered a message."));
        });
        refused.once("close", (code) => {
          clearTimeout(timer);
          if (!opened) reject(new Error("Unproved relay closed before opening."));
          else resolve({ kind: "close", code });
        });
        refused.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        refused.once("unexpected-response", (_request, response) => {
          clearTimeout(timer);
          response.resume();
          resolve({ kind: "http", code: response.statusCode ?? 0 });
        });
      });
      if (refusal.kind === "close") assert.equal(refusal.code, 1008);
      else assert.ok(refusal.code >= 400);
      const publicPeer = await connect(owner.url, "senior");
      assert.ok((await publicPeer.request("x-ahp-host/unsubscribe", { version: 1, channel: session })).error);
      const credential = membership.credentials.get(ingressConfig.hostId);
      assert.ok(credential);
      const member = (await sql.query<{ instance_id: string; generation: string }>(
        "SELECT instance_id,generation::text FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [ingressConfig.hostId])).rows[0];
      assert.ok(member);
      const forwarded = Buffer.from(JSON.stringify({ v: 1, hop: 1, headers: { "sec-websocket-protocol": "demo-senior" } })).toString("base64url");
      const admission = createHostAdmission({ hostId: ingressConfig.hostId, policy: membership.policy, credential });
      const proof = admission.sign({ instanceId: member.instance_id, generation: member.generation, audience: ownerConfig.hostId, purpose: "relay", bind: bindDigest(forwarded) });
      await bothServing();
      await waitPort(ownerConfig.routingPort, "owner relay");
      const socket = new WebSocket(ownerConfig.endpoint, { handshakeTimeout: 5_000, headers: { "x-ahp-host-proof": proof, "x-ahp-host-forwarded": forwarded } });
      cleanup.push(async () => {
        socket.terminate();
        await Promise.resolve();
      });
      await once(socket, "open");
      const call = (id: number, method: string, params: unknown) => new Promise<{ result?: unknown; error?: unknown }>((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.off("message", receive);
          reject(new Error(`Relay ${method} deadline exceeded.`));
        }, 5_000);
        const receive = (data: WebSocket.RawData) => {
          const frame = parseUnknownJson((Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data).toString("utf8")) as { id?: number; result?: unknown; error?: unknown };
          if (frame.id !== id) return;
          clearTimeout(timer);
          socket.off("message", receive);
          resolve(frame);
        };
        socket.on("message", receive);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
      assert.equal((await call(1, "initialize", { channel: "ahp-root://", clientId: "private-boundary", protocolVersions: ["1.0.0"] })).error, undefined);
      assert.ok((await call(2, "x-ahp-host/delivery/admit", { version: 2, method: "action", scope: session, serverSeq: 1 })).error);
      assert.deepEqual((await call(3, "x-ahp-host/sync", { version: 1 })).result, { version: 1 });
      assert.equal(socket.readyState, WebSocket.OPEN);
      socket.terminate();
    });
    // T20: mixed-owner scopes are rejected; a same-owner selection reaches the owner.
    await scenario("T20", async () => {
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
    });
    // P04 pagination checks use both live owners before T18 deliberately stops one.
    const pageReader = await connect(ingress.url, "observer");
    const pageParams = { channel: "ahp-root://", limit: 1 };
    type Page = { items: { resource: string; modifiedAt: string }[]; nextCursor?: string };
    const walk = async (): Promise<Page["items"]> => {
      const items: Page["items"] = [];
      let cursor: string | undefined;
      do {
        const reply = await pageReader.request("listSessions", { ...pageParams, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
        let diagnostic = "";
        if (reply.error?.code === -32603) {
          const owners = (await sql.query("SELECT DISTINCT owner_host_id FROM sessions WHERE lifecycle_status <> 'retired' ORDER BY owner_host_id")).rows;
          const members = (await sql.query(`SELECT host_id, role, endpoint, policy_revision FROM host_members
            WHERE role='active' AND lease_expires_at>clock_timestamp() ORDER BY host_id`)).rows;
          diagnostic = `; durable owners=${JSON.stringify(owners)}; active members=${JSON.stringify(members)}`;
        }
        assert.equal(reply.error, undefined, `listSessions failed: ${JSON.stringify(reply.error)}${diagnostic}`);
        const page = reply.result as Page;
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return items;
    };
    const storedSessions = async () => (await sql.query<{ session_uri: string }>(
      "SELECT session_uri FROM sessions WHERE owner_host_id=ANY($1::text[]) AND lifecycle_status <> 'retired' ORDER BY modified_at DESC, session_uri COLLATE \"C\" ASC",
      [[ownerConfig.hostId, ingressConfig.hostId]])).rows.map((row) => row.session_uri);
    const expired = { code: -32602, message: "Cursor expired" };
    // Eight bindings per review session bound each owner to 128 sessions at 1,024 bindings.
    // Leave one remote slot for the T25 catalogue change.
    await scenario("T23/T24 bounded walk", async () => {
      const remoteWriter = await connect(owner.url, "senior");
      const localWriter = await connect(ingress.url, "senior");
      for (const [config, peer, target] of [[ownerConfig, remoteWriter, 127], [ingressConfig, localWriter, 128]] as const) {
        const count = (await sql.query<{ count: number }>(
          "SELECT count(*)::int AS count FROM sessions WHERE owner_host_id=$1 AND lifecycle_status <> 'retired'", [config.hostId])).rows[0]?.count;
        assert.ok(count !== undefined);
        for (let index = count; index < target; index += 1) {
          await peer.call("createSession", { channel: `ahp-session:/routing-page-${config.hostId}-${String(index)}` }, 10_000);
        }
      }
      const items = await walk();
      const resources = items.map((item) => item.resource);
      assert.deepEqual(resources, await storedSessions());
      assert.equal(new Set(resources).size, resources.length);
      assert.equal(resources.length, 255);
    });
    // T25: mutate the remote owner's catalogue after obtaining a continuation.
    await scenario("T25", async () => {
      await bothServing();
      const first = await pageReader.call<Page>("listSessions", pageParams);
      assert.ok(first.nextCursor);
      const added = "ahp-session:/routing-page-new";
      const ownerWriter = await connect(owner.url, "senior");
      await ownerWriter.call("createSession", { channel: added });
      const reply = await pageReader.request("listSessions", { ...pageParams, cursor: first.nextCursor });
      assert.deepEqual(reply.error, expired);
      assert.equal(reply.result, undefined);
      const fresh = await walk();
      assert.ok(fresh.some((item) => item.resource === added));
      assert.deepEqual(fresh.map((item) => item.resource), await storedSessions());
    });
    // T27: continuations cannot be forged, transferred, or used twice.
    await scenario("T27", async () => {
      const first = await pageReader.call<Page>("listSessions", pageParams);
      assert.ok(first.nextCursor);
      const other = await connect(ingress.url, "observer");
      for (const [peer, cursor] of [[other, first.nextCursor], [pageReader, "forged-cursor"]] as const) {
        const reply = await peer.request("listSessions", { ...pageParams, cursor });
        assert.deepEqual(reply.error, expired);
        assert.equal(reply.result, undefined);
      }
      await pageReader.call<Page>("listSessions", { ...pageParams, cursor: first.nextCursor });
      const replay = await pageReader.request("listSessions", { ...pageParams, cursor: first.nextCursor });
      assert.deepEqual(replay.error, expired);
      assert.equal(replay.result, undefined);
    });
    // T29: an omitted limit must return the complete in-budget catalogue.
    await scenario("T29 omitted limit", async () => {
      const listed = await pageReader.call<Page>("listSessions", { channel: "ahp-root://" });
      assert.equal(listed.nextCursor, undefined);
      assert.deepEqual(listed.items.map((item) => item.resource), await storedSessions());
      assert.equal(new Set(listed.items.map((item) => item.resource)).size, listed.items.length);
    });
    // T28: remove only pm's binding on one remote session between pages.
    await scenario("T28 selective withdrawal", async () => {
      const reader = await connect(ingress.url, "pm");
      const first = await reader.call<Page>("listSessions", pageParams);
      assert.ok(first.nextCursor);
      const withdrawn = "ahp-session:/routing-page-new";
      const response = await fetch(`${owner.control}/test-remove-binding?session=${encodeURIComponent(withdrawn)}&subject=pm`, { method: "POST" });
      assert.ok(response.ok);
      assert.deepEqual(await response.json(), { removed: true });
      const reply = await reader.request("listSessions", { ...pageParams, cursor: first.nextCursor });
      assert.deepEqual(reply.error, expired);
      assert.equal(reply.result, undefined);
      const items: Page["items"] = [];
      let cursor: string | undefined;
      do {
        const page: Page = await reader.call("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor === undefined ? {} : { cursor }) });
        items.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      const expected = await storedSessions();
      assert.ok(expected.includes(withdrawn));
      assert.deepEqual(items.map((item) => item.resource), expected.filter((resource) => resource !== withdrawn));
      assert.equal(new Set(items.map((item) => item.resource)).size, items.length);
    });
    // Make room for both catalogues on one host before testing adoption.
    await scenario("T18 paging cleanup", async () => {
      const rows = (await sql.query<{ session_uri: string; owner_host_id: string }>(
        "SELECT session_uri,owner_host_id FROM sessions WHERE lifecycle_status <> 'retired' ORDER BY session_uri")).rows;
      const count = Math.max(0, rows.length - 127);
      const paging = rows.filter((row) => row.session_uri.startsWith("ahp-session:/routing-page-")).slice(0, count);
      assert.equal(paging.length, count, "enough paging sessions to leave capacity for adoption");
      const ownerWriter = await connect(owner.url, "senior");
      const ingressWriter = await connect(ingress.url, "senior");
      for (const row of paging) {
        assert.ok(row.owner_host_id === ownerConfig.hostId || row.owner_host_id === ingressConfig.hostId);
        const peer = row.owner_host_id === ownerConfig.hostId ? ownerWriter : ingressWriter;
        await peer.call("disposeSession", { channel: row.session_uri }, 10_000);
      }
      const retired = (await sql.query<{ session_uri: string }>(
        "SELECT session_uri FROM sessions WHERE session_uri=ANY($1::text[]) AND lifecycle_status='retired' ORDER BY session_uri",
        [paging.map((row) => row.session_uri)])).rows.map((row) => row.session_uri);
      assert.deepEqual(retired, paging.map((row) => row.session_uri));
    });
    // T18: the owner lease lasts 8 seconds; a live unreachable member cannot yield a partial aggregate.
    await scenario("T18", async () => {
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
      const unavailable = await recovered.request("listSessions", { channel: "ahp-root://" });
      assert.deepEqual(unavailable.error, { code: -32603, message: "Routed request unavailable" });
      assert.equal(unavailable.result, undefined);
      const expected = await stored([ownerConfig.hostId, ingressConfig.hostId]);
      assert.ok((await fetch(`${ingress.control}/adopt?from=${ownerConfig.hostId}`, { method: "POST" })).ok);
      await waitUntil(async () => (await stored([ownerConfig.hostId])).length === 0, "departed owner's sessions adopted");
      const remaining = await recovered.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
      assert.deepEqual(remaining.items.map((item) => item.resource).sort(), expected);
      const fresh = await recovered.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
      assert.equal(fresh.snapshot.state.activeSessions, remaining.items.length);
      await recovered.close();
    });
    // T22: a sticky subscription id is tied to its old link, not a replacement generation.
    const activeOwner = await scenario("T22", async () => {
      const first = await start(ownerConfig);
      await waitControl(first.url);
      await waitControl(ingress.url);
      assert.ok((await fetch(`${ingress.control}/transfer?session=${encodeURIComponent(session)}&to=${ownerConfig.hostId}`, { method: "POST" })).ok);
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
      return successor;
    });
    // T21: the owner commits, but its reply is held before it reaches the link; loss is not retried.
    await scenario("T21", async () => {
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
    });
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
