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
import { createExampleGrantAuthority } from "../../../../../examples/host/application-authority";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

/** Independent owner and ingress processes exercise disclosure after ingress ordering. */
export async function assertRemoteDelivery(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-remote-delivery-"));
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
    const authority = createExampleGrantAuthority(sql, namespaceId);
    const nodes = await Promise.all(["delivery-owner", "delivery-ingress"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
    }));
    const membership = createExampleMembership(namespaceId, nodes);
    await save("policy.json", membership.policy);
    const events: { event?: string; name?: string; result?: unknown; hostId?: string; message?: unknown }[] = [];
    const waiters = new Set<() => void>();
    const waitEvent = (predicate: (event: (typeof events)[number]) => boolean, from: number, label: string): Promise<(typeof events)[number]> => new Promise((resolve, reject) => {
      const check = () => {
        const found = events.slice(from).find(predicate);
        if (!found) return;
        clearTimeout(timer);
        waiters.delete(check);
        resolve(found);
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error(`Timed out: ${label}`));
      }, 10_000);
      waiters.add(check);
      check();
    });
    const start = async (config: (typeof nodes)[number], ingress: boolean) => {
      const credential = await save(`${config.hostId}.json`, membership.credentials.get(config.hostId));
      const controlPort = await freePort();
      const entry = ingress ? "src/tests/persistence/adapters/postgres/holdIngressGate.ts" : "examples/host/node.ts";
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), entry], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: config.hostId, AHP_NAMESPACE_ID: namespaceId, AHP_DATABASE_URL: connectionString, AHP_DATABASE_SCHEMA: schema,
          AHP_MEMBERSHIP_DIR: directory, AHP_CREDENTIAL_FILE: credential, AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: config.endpoint,
          AHP_ROUTING_PORT: String(config.routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0", AHP_CONTROL_HOST: "127.0.0.1",
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_LEASE_MS: "1500", AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      cleanup.push(async () => {
        if (child.connected) child.send("release-all");
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      });
      child.on("message", (message: unknown) => {
        if (!message || typeof message !== "object") return;
        events.push(message);
        for (const wake of [...waiters]) wake();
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
        return { child, url: `ws://127.0.0.1:${String(port)}` };
      } finally {
        clearTimeout(timer);
      }
    };
    const ownerConfig = nodes[0];
    const ingressConfig = nodes[1];
    assert.ok(ownerConfig && ingressConfig);
    const owner = await start(ownerConfig, false);
    const ingress = await start(ingressConfig, true);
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
        }
      }
    };
    // Routed calls need both the ingress and the owning host to have installed the current authority basis.
    const bothServing = async () => {
      await waitControl(owner.url);
      await waitControl(ingress.url);
    };
    const command = async (verb: "hold" | "release", name: string) => {
      const from = events.length;
      ingress.child.send(`${verb} ${name}`);
      await waitEvent((event) => event.event === (verb === "hold" ? "armed" : "released") && event.name === name, from, `${verb} ${name}`);
    };
    const waitUntil = async (check: () => Promise<boolean>, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!await check()) assert.ok(Date.now() < deadline, label);
    };
    const withdraw = async (subject: string) => {
      const basis = await authority.basis();
      assert.ok(basis);
      const source = await authority.withdraw({ subject, incarnation: "30000000-0000-4000-8000-000000000001", permission: "review" }, basis.source);
      await waitUntil(() => authority.finishWithdrawal(source), "Withdrawal pending.");
    };
    const ownerSession = "ahp-session:/remote-delivery-owner";
    const ingressSession = "ahp-session:/remote-delivery-ingress";
    let writer = await connect(owner.url, "senior");
    let local = await connect(ingress.url, "senior");
    await writer.call("createSession", { channel: ownerSession });
    await local.call("createSession", { channel: ingressSession });
    await writer.call("subscribe", { channel: ownerSession });
    await local.call("subscribe", { channel: ingressSession });
    assert.deepEqual((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [ownerSession])).rows, [{ owner_host_id: ownerConfig.hostId }]);
    let writerSeq = 0;
    let localSeq = 0;
    const action = (channel: string, title: string, clientSeq: number) => ({ channel, clientSeq, action: { type: "session/titleChanged", title } });
    const titles = (peer: ExamplePeer, title: string) => peer.actions(ownerSession).filter((entry) => entry.action.title === title);
    const commit = async (title: string) => {
      writer.notify("dispatchAction", action(ownerSession, title, ++writerSeq));
      const seen = await writer.wait(() => titles(writer, title)[0], 5_000, `owner action ${title}`);
      assert.equal((await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [ownerSession])).rows[0]?.title, title);
      return seen.serverSeq;
    };
    const reconnectWriters = async () => {
      await bothServing();
      writer = await connect(owner.url, "senior");
      local = await connect(ingress.url, "senior");
      await writer.call("subscribe", { channel: ownerSession });
      await local.call("subscribe", { channel: ingressSession });
    };
    const sync = "reply:x-ahp-host/sync";
    const admit = "reply:x-ahp-host/delivery/admit";
    const watcherFor = async (subject: string) => {
      const watcher = await connect(ingress.url, subject);
      await bothServing();
      await watcher.call("subscribe", { channel: ownerSession });
      await bothServing();
      await watcher.call("subscribe", { channel: ingressSession });
      return watcher;
    };
    const holdAction = async (title: string) => {
      await command("hold", sync);
      const from = events.length;
      local.notify("dispatchAction", action(ingressSession, `Gate ${title}`, ++localSeq));
      await waitEvent((event) => event.event === "reached" && event.name === sync, from, "sync held");
      const notificationFrom = events.length;
      const seq = await commit(title);
      await waitEvent((event) => event.event === "notification" && event.hostId === ownerConfig.hostId
        && JSON.stringify(event.message).includes(title), notificationFrom, "owner notification reached ingress");
      return seq;
    };
    // Positive control: the held action retains the owner's sequence and is delivered once.
    {
      const watcher = await watcherFor("observer");
      const seq = await holdAction("Remote control");
      await command("release", sync);
      const delivered = await watcher.wait(() => titles(watcher, "Remote control")[0], 5_000, "control delivery");
      assert.equal(delivered.serverSeq, seq);
      await delay(300);
      assert.equal(titles(watcher, "Remote control").length, 1);
      await watcher.close();
    }
    // T55: the owner has admitted this exact notification before withdrawal commits.
    {
      const watcher = await watcherFor("observer");
      const seq = await holdAction("Admitted before withdrawal");
      await command("hold", admit);
      const from = events.length;
      await command("release", sync);
      const reply = await waitEvent((event) => event.event === "reply" && event.name === admit, from, "owner admission reply");
      assert.deepEqual(reply.result, { version: 1, admitted: true });
      await waitEvent((event) => event.event === "reached" && event.name === admit, from, "admission reply held");
      await withdraw("observer");
      await command("release", admit);
      await reconnectWriters();
      await commit("After admission withdrawal");
      await delay(300);
      const first = titles(watcher, "Admitted before withdrawal");
      assert.ok(first.length <= 1);
      if (first[0]) assert.equal(first[0].serverSeq, seq);
      assert.equal(titles(watcher, "After admission withdrawal").length, 0);
      await watcher.close();
    }
    // T13: a different still-authorized watcher is revoked at the owner before the owner decides, while the
    // ingress keeps its old authority basis. Nothing tells the ingress; only the owner can refuse.
    {
      await bothServing();
      const watcher = await watcherFor("pm");
      await holdAction("Revoked before decision");
      const basisFrom = events.length;
      await command("hold", "basis");
      // The source publishes the new basis once the withdrawal is finished; hosts then install it by themselves.
      await withdraw("pm");
      const ownerRefuses = async (): Promise<boolean> => {
        let peer: ExamplePeer | undefined;
        try {
          peer = await ExamplePeer.connect(owner.url, "pm");
          await peer.initialize("pm");
        } catch {
          await peer?.close();
          return false;
        }
        try {
          await peer.call("subscribe", { channel: ownerSession });
          return false;
        } catch {
          return true;
        } finally {
          await peer.close();
        }
      };
      await waitUntil(ownerRefuses, "Owner installed the withdrawal.");
      await waitEvent((event) => event.event === "reached" && event.name === "basis", basisFrom, "ingress refresh held");
      assert.equal(titles(watcher, "Revoked before decision").length, 0);
      await command("hold", admit);
      const from = events.length;
      await command("release", sync);
      // The owner answers unless it has already closed the relayed connection; either way nothing may be sent.
      const answered = await Promise.race([
        waitEvent((event) => event.event === "reply" && event.name === admit, from, "owner admission reply").catch(() => undefined),
        delay(1_500).then(() => undefined),
      ]);
      if (answered) assert.deepEqual(answered.result, { version: 1, admitted: false });
      await command("release", admit);
      await delay(300);
      assert.equal(titles(watcher, "Revoked before decision").length, 0);
      await command("release", "basis");
      await watcher.close();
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
