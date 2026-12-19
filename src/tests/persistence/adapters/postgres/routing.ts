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
    const start = async (config: (typeof nodes)[number]) => {
      const credential = await save(`${config.hostId}.json`, membership.credentials.get(config.hostId));
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "examples/host/node.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: config.hostId, AHP_NAMESPACE_ID: namespaceId, AHP_DATABASE_URL: connectionString, AHP_DATABASE_SCHEMA: schema,
          AHP_MEMBERSHIP_DIR: directory, AHP_CREDENTIAL_FILE: credential, AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: config.endpoint,
          AHP_ROUTING_PORT: String(config.routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0", AHP_CONTROL_HOST: "127.0.0.1",
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_LEASE_MS: "1500", AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      cleanup.push(async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      });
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
        return { url: `ws://127.0.0.1:${String(port)}` };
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
