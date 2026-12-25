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
import { createExampleMembership, ExamplePeer, freePort } from "../../../../../examples/host/support";

const label = "DH06-09:";
async function until(check: () => Promise<boolean>, description: string, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error(`${label} timed out: ${description}`);
}

/** Independent hosts: queued transfer and fencing after loss of the predecessor lease. */
export async function assertTakeoverFencing(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const base = new URL(connectionString);
  base.searchParams.delete("options");
  const sql = new Pool({ connectionString: base.href, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-dh06-"));
  const children: Array<() => Promise<void>> = [];
  const peers: ExamplePeer[] = [];
  let monitorError: Error | undefined;
  const monitoring = { active: true };
  let monitor: Promise<void> | undefined;
  try {
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const nodes = await Promise.all(["fence-a", "fence-b"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
    }));
    const [xConfig, yConfig] = nodes;
    assert.ok(xConfig && yConfig, `${label} host configuration`);
    const membership = createExampleMembership(namespaceId, nodes);
    await writeFile(join(directory, "policy.json"), JSON.stringify(membership.policy), { mode: 0o600 });
    for (const node of nodes) await writeFile(join(directory, `${node.hostId}.json`), JSON.stringify(membership.credentials.get(node.hostId)), { mode: 0o600 });
    const start = async (node: typeof xConfig) => {
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "src/tests/persistence/adapters/postgres/support/rotationHost.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env,
          AHP_HOST_ID: node.hostId, AHP_INSTANCE_ID: `${node.hostId}-${randomUUID()}`, AHP_NAMESPACE_ID: namespaceId,
          AHP_DATABASE_URL: base.href, AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory,
          AHP_CREDENTIAL_FILE: join(directory, `${node.hostId}.json`), AHP_ROUTING_PORT: String(node.routingPort),
          AHP_ROUTING_ENDPOINT: node.endpoint, AHP_LEASE_MS: "1500", SAMPLE_CONTROL_PORT: String(controlPort), SAMPLE_FENCING: "1", SAMPLE_DROP_HINTS: "0" },
      });
      const exited = once(child, "exit");
      let stderr = "";
      const stdout = child.stdout;
      assert.ok(stdout, `${label} child stdout`);
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      const ready = new Promise<number>((resolve) => createInterface({ input: stdout }).on("line", (line) => {
        try {
          const record = parseUnknownJson(line) as { event?: string; port?: number };
          if (record.event === "listening" && record.port) resolve(record.port);
        } catch { /* Ignore diagnostics. */ }
      }));
      const control = `http://127.0.0.1:${String(controlPort)}`;
      children.push(async () => {
        await fetch(`${control}/release-writes`, { method: "POST" }).catch(() => undefined);
        await fetch(`${control}/release-writes`, { method: "POST" }).catch(() => undefined);
        if (child.exitCode === null && child.signalCode === null) {
          if (child.connected) child.send("drain");
          else child.kill();
          const timer = setTimeout(() => child.kill(), 10_000);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        }
      });
      const port = await Promise.race([ready, exited.then(([code]) => {
        throw new Error(`${label} ${node.hostId} exited ${String(code)}: ${stderr.replace(/postgres(?:ql)?:\/\/\S+/gu, "[database-url]")}`);
      }), delay(30_000).then(() => {
        throw new Error(`${label} startup timeout`);
      })]);
      const url = `ws://127.0.0.1:${String(port)}`;
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [node.hostId])).rowCount === 1, `${node.hostId} active`);
      return { child, url, control };
    };
    const x = await start(xConfig);
    const y = await start(yConfig);
    const connect = async (url: string) => {
      const peer = await ExamplePeer.connect(url, "senior");
      peers.push(peer);
      await peer.initialize(`fencing-${randomUUID()}`);
      return peer;
    };
    const px = await connect(x.url);
    const post = (control: string, path: string) => fetch(`${control}${path}`, { method: "POST" });
    const state = async (control = x.control, session = "") => await (await fetch(`${control}/write-state?session=${encodeURIComponent(session)}`)).json() as {
      reached: boolean; outcome: string; error?: string; phase: string; transferPending: boolean; localSession: boolean;
    };
    type Row = { session_instance_id: string; owner_host_id: string; ownership_epoch: string; title: string };
    const rows = async (uri: string) => (await sql.query<Row>("SELECT session_instance_id,owner_host_id,ownership_epoch::text,durable_state->>'title' AS title FROM sessions WHERE session_uri=$1 AND lifecycle_status<>'retired'", [uri])).rows;
    const one = async (uri: string) => {
      const found = await rows(uri);
      assert.equal(found.length, 1, `${label} one active incarnation ${uri}`);
      const row = found[0];
      assert.ok(row);
      return row;
    };
    const diagnosticUntil = async (check: () => Promise<boolean>, description: string, session: string): Promise<void> => {
      try {
        await until(check, description);
      } catch (error) {
        const diagnostic = await Promise.allSettled([state(x.control, session), state(y.control, session), rows(session)]);
        throw new Error(`${label} ${description}: ${error instanceof Error ? error.message : String(error)}; X state, Y state (including localSession), SQL rows: ${JSON.stringify(diagnostic)}`, { cause: error });
      }
    };
    const channels = ["ahp-session:/fence-transfer", "ahp-session:/fence-loss"];
    monitor = (async () => {
      while (monitoring.active) {
        try {
          for (const uri of channels) assert.ok((await rows(uri)).length <= 1, `${label} multiple active instances ${uri}`);
        } catch (error) {
          monitorError = error instanceof Error ? error : new Error(String(error));
          return;
        }
        await delay(25);
      }
    })();
    const checkMonitor = () => {
      if (monitorError) throw monitorError;
    };
    const dispatch = (peer: ExamplePeer, channel: string, title: string, clientSeq: number) => {
      peer.notify("dispatchAction", { channel, clientSeq, action: { type: "session/titleChanged", title } });
    };
    const [first, second] = channels;
    assert.ok(first && second);
    await px.call("createSession", { channel: first });
    await px.call("subscribe", { channel: first });
    const before = await one(first);
    assert.equal(before.owner_host_id, xConfig.hostId, `${label} initial owner`);
    assert.equal((await post(y.control, `/adopt?from=${encodeURIComponent(xConfig.hostId)}`)).status, 409, `${label} live predecessor adoption refused`);
    assert.deepEqual(await one(first), before, `${label} refused adoption unchanged`);
    assert.equal((await post(x.control, "/hold-writes")).status, 204);
    dispatch(px, first, "held-transfer", 1);
    await until(async () => (await state()).reached, "transfer write reached gate");
    let transferred = false;
    const transfer = post(x.control, `/transfer?session=${encodeURIComponent(first)}&to=${encodeURIComponent(yConfig.hostId)}`).then((response) => {
      transferred = true;
      return response;
    });
    await until(async () => (await state()).transferPending, "transfer entered host control");
    await delay(500);
    assert.equal(transferred, false, `${label} transfer waits for write`);
    assert.deepEqual(await one(first), before, `${label} held transfer does not change SQL`);
    await post(x.control, "/release-writes");
    await until(async () => (await state()).outcome === "committed", "held write committed");
    const committed = await one(first);
    assert.equal(committed.title, "held-transfer", `${label} held write durable`);
    assert.equal(committed.owner_host_id, xConfig.hostId, `${label} write committed under X`);
    assert.equal(committed.ownership_epoch, before.ownership_epoch, `${label} write used predecessor epoch`);
    await post(x.control, "/release-writes");
    assert.equal((await transfer).status, 204, `${label} transfer completes`);
    const moved = await one(first);
    assert.equal(moved.session_instance_id, before.session_instance_id, `${label} same incarnation`);
    assert.equal(moved.owner_host_id, yConfig.hostId, `${label} transfer owner`);
    assert.equal(BigInt(moved.ownership_epoch), BigInt(before.ownership_epoch) + 1n, `${label} transfer epoch`);
    await diagnosticUntil(async () => (await state(y.control, first)).localSession, "Y restores transferred session locally", first);
    assert.equal((await state(y.control, first)).outcome, "idle", `${label} Y write gate is not armed`);
    const transferWriter = await connect(y.url);
    await transferWriter.call("subscribe", { channel: first });
    dispatch(transferWriter, first, "fresh-transfer", 1);
    await diagnosticUntil(async () => (await one(first)).title === "fresh-transfer", "fresh transfer write", first);
    const lossWriter = await connect(x.url);
    await lossWriter.call("createSession", { channel: second });
    await lossWriter.call("subscribe", { channel: second });
    const prior = await one(second);
    assert.equal(prior.owner_host_id, xConfig.hostId, `${label} loss initial owner`);
    await post(x.control, "/hold-writes");
    dispatch(lossWriter, second, "stale-loss", 2);
    await until(async () => (await state()).reached, "loss write reached gate");
    const terminated = await sql.query<{ terminated: boolean }>("SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity WHERE application_name=$1 AND pid<>pg_backend_pid()", [xConfig.hostId]);
    assert.ok(terminated.rows.length > 0 && terminated.rows.every((row) => row.terminated), `${label} X backends terminated`);
    await until(async () => (await state()).phase === "stopped", "X host stopped after lease loss");
    assert.equal(x.child.exitCode, null, `${label} X process remains alive`);
    await until(() => Promise.resolve(lossWriter.closed), "X closes existing connection");
    const assertAdmissionClosed = async (stage: string): Promise<void> => {
      await assert.rejects(ExamplePeer.connect(x.url, "senior"), (error: unknown) => {
        // The listener can still be closing: it rejects upgrades with 503 before TCP stops listening.
        return error instanceof Error && (error.message === "Upgrade refused with status 503"
          || ("code" in error && error.code === "ECONNREFUSED"));
      }, `${label} new connection refused ${stage}`);
      const response = await lossWriter.request("ping", { channel: "ahp-root://" });
      assert.deepEqual(response.error, { code: -1, message: "closed" }, `${label} existing connection request refused ${stage}`);
      assert.equal(response.result, undefined);
    };
    await assertAdmissionClosed("before adoption");
    await until(async () => (await post(y.control, `/adopt?from=${encodeURIComponent(xConfig.hostId)}`)).status === 204, "Y adopts after lease loss");
    await assertAdmissionClosed("after adoption");
    const adopted = await one(second);
    assert.equal(adopted.session_instance_id, prior.session_instance_id, `${label} adopted incarnation`);
    assert.equal(adopted.owner_host_id, yConfig.hostId, `${label} adopted owner`);
    assert.equal(BigInt(adopted.ownership_epoch), BigInt(prior.ownership_epoch) + 1n, `${label} adoption epoch`);
    await post(x.control, "/release-writes");
    await until(async () => (await state()).outcome !== "pending", "stale write settles");
    const result = await state();
    assert.equal(result.outcome, "failed", `${label} SECURITY: stale write succeeded`);
    assert.ok(result.error, `${label} stale store error recorded`);
    console.log(`${label} stale store refusal: ${result.error}`);
    assert.equal(x.child.exitCode, null, `${label} X alive at refusal`);
    assert.deepEqual(await one(second), adopted, `${label} stale write left durable state unchanged`);
    await diagnosticUntil(async () => (await state(y.control, second)).localSession, "Y restores adopted session locally", second);
    assert.equal((await state(y.control, second)).outcome, "idle", `${label} Y write gate is not armed`);
    const adoptionWriter = await connect(y.url);
    await adoptionWriter.call("subscribe", { channel: second });
    dispatch(adoptionWriter, second, "fresh-adoption", 1);
    await diagnosticUntil(async () => (await one(second)).title === "fresh-adoption", "fresh adopted write", second);
    checkMonitor();
  } catch (error) {
    throw new Error(`${label} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    monitoring.active = false;
    await monitor;
    for (const peer of peers.reverse()) await peer.close().catch(() => undefined);
    for (const stop of children.reverse()) await stop();
    await sql.end();
    await rm(directory, { recursive: true, force: true });
  }
}

export async function assertFailedRestoreRecovery(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const label = "T45:";
  const base = new URL(connectionString);
  base.searchParams.delete("options");
  const sql = new Pool({ connectionString: base.href, max: 3, options: `-c search_path=${schema}` });
  const directory = await mkdtemp(join(tmpdir(), "ahp-dh06-"));
  const children: Array<() => Promise<void>> = [];
  const peers: ExamplePeer[] = [];
  try {
    await sql.query(await readFile(new URL("../../../../../examples/host/application-authority.sql", import.meta.url), "utf8"));
    const nodes = await Promise.all(["fence-a", "fence-b"].map(async (hostId) => {
      const routingPort = await freePort();
      return { hostId, routingPort, endpoint: `ws://127.0.0.1:${String(routingPort)}/` };
    }));
    const [xConfig, yConfig] = nodes;
    assert.ok(xConfig && yConfig, `${label} host configuration`);
    const membership = createExampleMembership(namespaceId, nodes);
    await writeFile(join(directory, "policy.json"), JSON.stringify(membership.policy), { mode: 0o600 });
    for (const node of nodes) await writeFile(join(directory, `${node.hostId}.json`), JSON.stringify(membership.credentials.get(node.hostId)), { mode: 0o600 });
    const start = async (node: typeof xConfig) => {
      const controlPort = await freePort();
      const child = spawn(process.execPath, [createRequire(import.meta.url).resolve("vite-node/cli"), "src/tests/persistence/adapters/postgres/support/rotationHost.ts"], {
        windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env,
          AHP_HOST_ID: node.hostId, AHP_INSTANCE_ID: `${node.hostId}-${randomUUID()}`, AHP_NAMESPACE_ID: namespaceId,
          AHP_DATABASE_URL: base.href, AHP_DATABASE_SCHEMA: schema, AHP_MEMBERSHIP_DIR: directory,
          AHP_CREDENTIAL_FILE: join(directory, `${node.hostId}.json`), AHP_ROUTING_PORT: String(node.routingPort),
          AHP_ROUTING_ENDPOINT: node.endpoint, AHP_LEASE_MS: "1500", SAMPLE_CONTROL_PORT: String(controlPort), SAMPLE_FENCING: "1", SAMPLE_DROP_HINTS: "0",
          ...(node.hostId === yConfig.hostId ? { ROTATION_FAIL_RESTORE: "ahp-session:/failed-transfer-restore" } : {}) },
      });
      const exited = once(child, "exit");
      let stderr = "";
      const stdout = child.stdout;
      assert.ok(stdout, `${label} child stdout`);
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
      });
      const ready = new Promise<number>((resolve) => createInterface({ input: stdout }).on("line", (line) => {
        try {
          const record = parseUnknownJson(line) as { event?: string; port?: number };
          if (record.event === "listening" && record.port) resolve(record.port);
        } catch { /* Ignore diagnostics. */ }
      }));
      const control = `http://127.0.0.1:${String(controlPort)}`;
      children.push(async () => {
        await fetch(`${control}/release-writes`, { method: "POST" }).catch(() => undefined);
        await fetch(`${control}/release-writes`, { method: "POST" }).catch(() => undefined);
        if (child.exitCode === null && child.signalCode === null) {
          if (child.connected) child.send("drain");
          else child.kill();
          const timer = setTimeout(() => child.kill(), 10_000);
          try {
            await exited;
          } finally {
            clearTimeout(timer);
          }
        }
      });
      const port = await Promise.race([ready, exited.then(([code]) => {
        throw new Error(`${label} ${node.hostId} exited ${String(code)}: ${stderr.replace(/postgres(?:ql)?:\/\/\S+/gu, "[database-url]")}`);
      }), delay(30_000).then(() => {
        throw new Error(`${label} startup timeout`);
      })]);
      const url = `ws://127.0.0.1:${String(port)}`;
      await until(async () => (await sql.query("SELECT 1 FROM host_members WHERE host_id=$1 AND role='active' AND lease_expires_at>clock_timestamp()", [node.hostId])).rowCount === 1, `${node.hostId} active`);
      return { child, url, control };
    };
    const x = await start(xConfig);
    const y = await start(yConfig);
    const connect = async (url: string) => {
      const peer = await ExamplePeer.connect(url, "senior");
      peers.push(peer);
      await peer.initialize(`fencing-${randomUUID()}`);
      return peer;
    };
    const post = (control: string, path: string) => fetch(`${control}${path}`, { method: "POST" });
    type Row = { session_instance_id: string; owner_host_id: string; ownership_epoch: string; title: string };
    const rows = async (uri: string) => (await sql.query<Row>("SELECT session_instance_id,owner_host_id,ownership_epoch::text,durable_state->>'title' AS title FROM sessions WHERE session_uri=$1 AND lifecycle_status<>'retired'", [uri])).rows;
    const one = async (uri: string) => {
      const found = await rows(uri);
      assert.equal(found.length, 1, `${label} one active incarnation ${uri}`);
      const row = found[0];
      assert.ok(row);
      return row;
    };
    // T45: a failed restore must remain unavailable until a later recovery succeeds.
    const failedUri = "ahp-session:/failed-transfer-restore";
    const restoreSource = await connect(x.url);
    await restoreSource.call("createSession", { channel: failedUri });
    await restoreSource.call("subscribe", { channel: failedUri });
    restoreSource.notify("dispatchAction", { channel: failedUri, clientSeq: 1, action: { type: "session/titleChanged", title: "Before restore" } });
    await until(async () => (await one(failedUri)).title === "Before restore", "T45 initial title");
    const priorRestore = await one(failedUri);
    assert.equal(priorRestore.owner_host_id, xConfig.hostId);
    assert.equal((await post(x.control, `/transfer?session=${encodeURIComponent(failedUri)}&to=${encodeURIComponent(yConfig.hostId)}`)).status, 204);
    type RestoreRow = Row & { lifecycle_status: string };
    const restoreRows = async () => (await sql.query<RestoreRow>("SELECT session_instance_id,owner_host_id,ownership_epoch::text,lifecycle_status,durable_state->>'title' AS title FROM sessions WHERE session_uri=$1", [failedUri])).rows;
    await until(async () => (await restoreRows()).some((row) => row.lifecycle_status === "suspended"), "T45 suspended after restore failure");
    const suspended = await restoreRows();
    assert.equal(suspended.length, 1);
    assert.deepEqual(suspended[0], { ...priorRestore, owner_host_id: yConfig.hostId, ownership_epoch: String(BigInt(priorRestore.ownership_epoch) + 1n), lifecycle_status: "suspended" });
    const restoreReader = await connect(y.url);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const listing = await restoreReader.request("listSessions", { channel: "ahp-root://" });
      if (listing.error) assert.equal(listing.result, undefined);
      else {
        const page = listing.result as { items: { resource: string }[] };
        assert.equal(page.items.filter((item) => item.resource === failedUri).length, 0, `${label} T45 not listed during failure`);
      }
      await delay(100);
    }
    assert.deepEqual(await restoreRows(), suspended, `${label} T45 failure preserves durable state`);
    assert.equal((await post(y.control, "/recover-restore")).status, 204);
    await until(async () => (await restoreRows())[0]?.lifecycle_status === "active", "T45 recovery active");
    const recovered = await restoreRows();
    assert.deepEqual(recovered, [{ ...suspended[0], lifecycle_status: "active" }]);
    const listed = await restoreReader.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
    assert.equal(listed.items.filter((item) => item.resource === failedUri).length, 1);
    await restoreReader.call("subscribe", { channel: failedUri });
    restoreReader.notify("dispatchAction", { channel: failedUri, clientSeq: 1, action: { type: "session/titleChanged", title: "After restore" } });
    await until(async () => (await one(failedUri)).title === "After restore", "T45 recovered write");
    assert.equal((await one(failedUri)).session_instance_id, priorRestore.session_instance_id);
  } catch (error) {
    throw new Error(`${label} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  } finally {
    for (const peer of peers.reverse()) await peer.close().catch(() => undefined);
    for (const stop of children.reverse()) await stop();
    await sql.end();
    await rm(directory, { recursive: true, force: true });
  }
}
