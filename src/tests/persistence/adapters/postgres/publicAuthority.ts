import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { parseUnknownJson } from "@jsonrpc";
import WebSocket from "ws";
import { bindDigest, createHostAdmission, generateHostCredential } from "@host";
import { createExampleGrantAuthority } from "../../../../../examples/host/application-authority";
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

/** Two independently launched example hosts with distinct stores of process-local canonical authority. */
export async function assertPublicAuthority(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-authority-"));
  const files: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  const save = async (name: string, data: unknown) => {
    const path = join(directory, name);
    await writeFile(path, JSON.stringify(data), { flag: "wx", mode: 0o600 });
    files.push(path);
    return path;
  };
  try {
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const authority = createExampleGrantAuthority(sql, namespaceId);
    const nodes: { hostId: string; routingPort: number; endpoint: string }[] = [];
    for (const hostId of ["reader-a", "reader-b", "reader-c"]) {
      const routingPort = await freePort();
      nodes.push({ hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` });
    }
    const membership = createExampleMembership(namespaceId, nodes);
    const rotation = generateHostCredential("reader-b-successor");
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await save("policy.json", { ...membership.policy, members: membership.policy.members.map((member) => ({
      ...member, credentials: [...member.credentials.map((key) => ({ ...key, expiresAt })), ...(member.hostId === "reader-b" ? [rotation.verifier] : [])],
    })) });
    const start = async (config: (typeof nodes)[number], credential: string, holdRefresh = false) => {
      const controlPort = await freePort();
      const entry = holdRefresh ? "src/tests/persistence/adapters/postgres/holdAuthorityBasis.ts" : "examples/host/node.ts";
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), entry], {
        windowsHide: true, stdio: ["ignore", "pipe", "ignore", "ipc"], env: { ...process.env, AHP_HOST_MODE: "distributed",
          AHP_HOST_ID: config.hostId, AHP_NAMESPACE_ID: namespaceId, AHP_DATABASE_URL: connectionString, AHP_DATABASE_SCHEMA: schema,
          AHP_MEMBERSHIP_DIR: directory, AHP_CREDENTIAL_FILE: credential, AHP_ROUTING_HOST: "127.0.0.1", AHP_ROUTING_ENDPOINT: config.endpoint,
          AHP_ROUTING_PORT: String(config.routingPort), AHP_PUBLIC_HOST: "127.0.0.1", AHP_PUBLIC_PORT: "0", AHP_CONTROL_HOST: "127.0.0.1",
          AHP_CONTROL_PORT: String(controlPort), AHP_ADOPTION: "manual", AHP_LEASE_MS: "1500", AHP_EVENT_POLL_MS: "100" },
      });
      const exited = once(child, "exit");
      const stop = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      };
      cleanup.push(stop);
      assert.ok(child.stdout);
      const lines = createInterface({ input: child.stdout });
      const ready = Promise.withResolvers<number>();
      lines.on("line", (line) => {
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
        return { url: `ws://127.0.0.1:${String(port)}`, control: `http://127.0.0.1:${String(controlPort)}`, stop, child };
      } finally {
        clearTimeout(timer);
      }
    };
    const [first, second, third] = nodes;
    assert.ok(first && second && third);
    const secretA = await save("a.json", membership.credentials.get(first.hostId));
    const secretB = await save("b.json", membership.credentials.get(second.hostId));
    const a = await start(first, secretA, true);
    const b = await start(second, secretB);
    const connect = async (url: string, subject: string) => {
      const peer = await ExamplePeer.connect(url, subject);
      cleanup.push(() => peer.close());
      await peer.initialize(subject);
      return peer;
    };
    const signals = new Set<string>();
    a.child.on("message", (message: unknown) => {
      if (typeof message === "string") signals.add(message);
    });
    const waitFor = async (check: () => boolean | Promise<boolean>, label: string) => {
      const deadline = Date.now() + 10_000;
      while (!await check()) {
        assert.ok(Date.now() < deadline, label);
        await delay(20);
      }
    };
    const ready = async () => (await fetch(a.url.replace("ws:", "http:") + "/readyz")).ok;
    const r1 = await authority.invalidateNamespace("1");
    assert.ok(await authority.finishWithdrawal(r1.source));
    await waitFor(() => signals.has("held-1"), "First source capture.");
    const r2 = await authority.invalidateNamespace(r1.source);
    assert.ok(await authority.finishWithdrawal(r2.source));
    await waitFor(() => signals.has("held-2"), "Second source capture.");
    a.child.send("1");
    await waitFor(() => signals.has("released-1"), "First source returned.");
    assert.equal(await ready(), false);
    a.child.send("2");
    await waitFor(ready, "Second source installed.");
    await waitFor(async () => (await fetch(b.url.replace("ws:", "http:") + "/readyz")).ok, "Second host installed the source.");
    const hintsBefore = (await sql.query("SELECT FROM host_events WHERE topic='authority'")).rowCount;
    const writable = await connect(a.url, "senior");
    const onB = await connect(b.url, "senior");
    const activeB = () => sql.query<{ generation: string; credential_id: string }>(
      "SELECT generation::text,credential_id FROM host_members WHERE host_id=$1 AND role='active'", [second.hostId]);
    const identity = (await activeB()).rows[0];
    assert.ok(identity && identity.credential_id === membership.credentials.get(second.hostId)?.id);
    const rotatedPath = await save("replacement.json", rotation.credential);
    await rename(rotatedPath, secretB);
    files.splice(files.indexOf(rotatedPath), 1);
    const rotationDeadline = Date.now() + 5_000;
    while ((await activeB()).rows[0]?.credential_id !== rotation.credential.id) {
      assert.ok(Date.now() < rotationDeadline, "Credential rotation was not observed by the store.");
      await delay(50);
    }
    assert.equal((await activeB()).rows[0]?.generation, identity.generation);
    const session = "ahp-session:/authority-control";
    const denied = "ahp-session:/after-withdrawal";
    await writable.call("createSession", { channel: session });
    const routed = await connect(b.url, "senior");
    await routed.call("subscribe", { channel: session });
    await routed.close();
    const stored = async () => (await sql.query<{ session_uri: string; owner_host_id: string }>(
      "SELECT session_uri,owner_host_id FROM sessions WHERE session_uri NOT LIKE 'ahp-session:/t08-%' ORDER BY session_uri")).rows;
    assert.deepEqual(await stored(), [{ session_uri: session, owner_host_id: first.hostId }]);
    // DH01-07 T08: a relay link retained by a replaced sender generation has no durable effect at an independent owner process.
    {
      const secretC = await save("c.json", membership.credentials.get(third.hostId));
      const credentialC = membership.credentials.get(third.hostId);
      assert.ok(credentialC);
      const admissionC = createHostAdmission({ hostId: third.hostId, policy: membership.policy, credential: credentialC });
      const memberC = async () => (await sql.query<{ instance_id: string; generation: string }>(
        "SELECT instance_id,generation::text FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [third.hostId])).rows;
      const forwarded = Buffer.from(JSON.stringify({ v: 1, hop: 1, headers: { "sec-websocket-protocol": "demo-senior" } })).toString("base64url");
      const relay = async (member: { instance_id: string; generation: string }) => {
        const proof = admissionC.sign({ instanceId: member.instance_id, generation: member.generation, audience: first.hostId, purpose: "relay", bind: bindDigest(forwarded) });
        const socket = new WebSocket(first.endpoint, { headers: { "x-ahp-host-proof": proof, "x-ahp-host-forwarded": forwarded } });
        cleanup.push(async () => {
          socket.terminate();
          await Promise.resolve();
        });
        await once(socket, "open");
        const reply = (id: number) => new Promise<{ result?: unknown; error?: unknown } | undefined>((resolve) => {
          const listen = (data: WebSocket.RawData) => {
            const frame = parseUnknownJson((Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data).toString("utf8")) as { id?: number; result?: unknown; error?: unknown };
            if (frame.id !== id) return;
            socket.off("message", listen);
            resolve(frame);
          };
          socket.on("message", listen);
          socket.once("close", () => {
            resolve(undefined);
          });
        });
        const call = async (id: number, method: string, params: unknown) => {
          const answer = reply(id);
          if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
          return await answer;
        };
        assert.equal((await call(1, "initialize", { channel: "ahp-root://", clientId: "t08", protocolVersions: ["1.0.0"] }))?.error, undefined);
        return { socket, call };
      };
      const rows = (uri: string) => sql.query("SELECT FROM sessions WHERE session_uri=$1", [uri]);
      const original = await start(third, secretC);
      await waitFor(async () => (await memberC()).length === 1, "Sender membership joined.");
      const oldMember = (await memberC())[0];
      assert.ok(oldMember);
      const retained = await relay(oldMember);
      const probe = "ahp-session:/t08-probe";
      assert.equal((await retained.call(2, "createSession", { channel: probe }))?.error, undefined);
      assert.equal((await rows(probe)).rowCount, 1);
      // Replace the sender generation. Membership changes publish no host event, so the owner gets no invalidation hint.
      const eventsBefore = (await sql.query("SELECT FROM host_events")).rowCount;
      await original.stop();
      await waitFor(async () => (await memberC()).length === 0, "Old sender lease expired.");
      const successor = await start(third, secretC);
      await waitFor(async () => (await memberC()).length === 1, "Successor sender joined.");
      const newMember = (await memberC())[0];
      assert.ok(newMember && newMember.generation !== oldMember.generation);
      assert.equal((await sql.query("SELECT FROM host_events")).rowCount, eventsBefore);
      assert.equal(retained.socket.readyState, WebSocket.OPEN);
      const stale = "ahp-session:/t08-stale";
      const refused = await retained.call(3, "createSession", { channel: stale });
      assert.ok(refused === undefined || refused.error !== undefined);
      assert.equal((await rows(stale)).rowCount, 0);
      // Negative control: the current generation can perform the same mutation.
      const current = await relay(newMember);
      assert.equal((await current.call(2, "createSession", { channel: stale }))?.error, undefined);
      assert.deepEqual((await sql.query<{ owner_host_id: string }>("SELECT owner_host_id FROM sessions WHERE session_uri=$1", [stale])).rows,
        [{ owner_host_id: first.hostId }]);
      current.socket.close();
      retained.socket.terminate();
      // Leave the two-host topology the remaining scenarios expect.
      await successor.stop();
      await waitFor(async () => (await memberC()).length === 0, "Successor sender lease expired.");
    }
    // Stop the already admitted title write on its session row. Observe each edge of the DB lock queue.
    await writable.call("subscribe", { channel: session });
    const barrier = await sql.connect();
    const blockedBy = async (pid: number): Promise<number> => {
      const deadline = Date.now() + 8_000;
      for (;;) {
        const waiting = await sql.query<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1::int=ANY(pg_blocking_pids(pid)) LIMIT 1", [pid]);
        if (waiting.rows[0]) return waiting.rows[0].pid;
        assert.ok(Date.now() < deadline, "Expected database admission barrier.");
        await delay(20);
      }
    };
    let withdrawal: Promise<string> | undefined;
    try {
      await barrier.query("BEGIN");
      const row = await barrier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid FROM sessions WHERE session_uri=$1 FOR UPDATE", [session]);
      assert.ok(row.rows[0]);
      writable.notify("dispatchAction", { channel: session, clientSeq: 1, action: { type: "session/titleChanged", title: "Admitted before withdrawal" } });
      const admittedWriter = await blockedBy(row.rows[0].pid);
      withdrawal = authority.withdraw({ subject: "senior", incarnation: "30000000-0000-4000-8000-000000000001", permission: "review" }, r2.source);
      withdrawal.catch(() => undefined);
      await blockedBy(admittedWriter);
      await barrier.query("COMMIT");
    } finally {
      await barrier.query("ROLLBACK").catch(() => undefined);
      barrier.release();
    }
    const source = await withdrawal;
    assert.ok(source);
    assert.equal((await sql.query<{ title: string }>("SELECT durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [session])).rows[0]?.title,
      "Admitted before withdrawal");
    assert.ok(await authority.finishWithdrawal(source));
    assert.equal((await sql.query("SELECT FROM host_events WHERE topic='authority'")).rowCount, hintsBefore);
    await assert.rejects(onB.call("createSession", { channel: denied }));
    const expectWithdrawn = async (url: string) => {
      await waitControl(url);
      const senior = await connect(url, "senior");
      await assert.rejects(senior.call("subscribe", { channel: session }));
      await assert.rejects(senior.call("createSession", { channel: denied }));
      const reader = await connect(url, "observer");
      assert.ok((await reader.call<{ snapshot: unknown }>("subscribe", { channel: session })).snapshot);
      assert.equal((await sql.query("SELECT FROM sessions WHERE session_uri=$1", [denied])).rowCount, 0);
    };
    const waitControl = async (url: string) => {
      const deadline = Date.now() + 10_000;
      for (;;) {
        try {
          return await connect(url, "junior");
        } catch (error) {
          if (Date.now() >= deadline) throw error;
          await delay(100);
        }
      }
    };
    const worker = await waitControl(b.url);
    const registration = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: "review-worker-v1" });
    assert.equal((await sql.query("SELECT FROM agent_registrations WHERE id=$1", [registration.agentId])).rowCount, 1);
    // A routed call needs the owner to have installed the withdrawn source as well as the ingress host.
    await waitControl(a.url);
    await expectWithdrawn(b.url);
    const transfer = await fetch(a.control + "/transfer?session=" + encodeURIComponent(session) + "&to=reader-b", { method: "POST" });
    assert.ok(transfer.ok);
    assert.deepEqual(await stored(), [{ session_uri: session, owner_host_id: second.hostId }]);
    await expectWithdrawn(b.url);
    // Restart the current owner while it still owns the incarnation, then stop it for adoption.
    await b.stop();
    const restored = await start(second, secretB);
    await waitControl(restored.url);
    await expectWithdrawn(restored.url);
    assert.deepEqual(await stored(), [{ session_uri: session, owner_host_id: second.hostId }]);
    // A new, valid caller starts normal cross-host setup. Its origin then stops before the destination finishes.
    a.child.send("hold-caller");
    await waitFor(() => signals.has("caller-armed"), "Destination armed for caller setup.");
    const listing = async () => (await connect(restored.url, "pm")).call("listSessions", { channel: "ahp-root://" });
    const outcome = Promise.allSettled([listing()]);
    await waitFor(() => signals.has("caller-held"), "Caller preparation reached the destination source.");
    await restored.stop();
    const deadline = Date.now() + 10_000;
    while ((await sql.query("SELECT FROM host_members WHERE host_id=$1 AND lease_expires_at>clock_timestamp()", [second.hostId])).rowCount) {
      assert.ok(Date.now() < deadline, "Stopped host lease did not expire.");
      await delay(100);
    }
    a.child.send("release-caller");
    assert.equal((await outcome)[0].status, "rejected");
    assert.ok((await fetch(a.control + "/adopt?from=reader-b", { method: "POST" })).ok);
    assert.deepEqual(await stored(), [{ session_uri: session, owner_host_id: first.hostId }]);
    await expectWithdrawn(a.url);
    const replacement = await start(second, secretB);
    await waitControl(replacement.url);
    await expectWithdrawn(replacement.url);
    const localReader = await connect(a.url, "junior");
    const remoteReader = await connect(replacement.url, "observer");
    await remoteReader.call("subscribe", { channel: session });
    a.child.send("advance-clock");
    await waitFor(() => localReader.closed && remoteReader.closed, "Idle connections closed at serving credential expiry.");
    await waitFor(() => a.child.exitCode !== null, "Expired serving process stopped.");
    assert.deepEqual(await stored(), [{ session_uri: session, owner_host_id: first.hostId }]);
    assert.ok(await connect(replacement.url, "junior"));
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
