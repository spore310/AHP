import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { Pool } from "pg";
import { parseUnknownJson } from "@jsonrpc";
import type { HostCredential, NamespacePolicy } from "@host";
import type { DurableStorage } from "@persistence";
import { createPostgresPersistenceProvider } from "@persistence/helpers/adapters/postgres";
import { mockProvider } from "@sessions/mock";
import { createExampleNode } from "../../../../../../examples/host/support";
import { createExampleGrantAuthority } from "../../../../../../examples/host/application-authority";

const required = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const hostId = required("AHP_HOST_ID");
const namespaceId = required("AHP_NAMESPACE_ID");
const schema = required("AHP_DATABASE_SCHEMA");
if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(schema)) throw new Error("Invalid schema");
const databaseUrl = new URL(required("AHP_DATABASE_URL"));
if (process.env.SAMPLE_FENCING === "1") databaseUrl.searchParams.set("application_name", hostId);
const connectionString = databaseUrl.href;
const directory = required("AHP_MEMBERSHIP_DIR");
const policy = parseUnknownJson(readFileSync(join(directory, "policy.json"), "utf8")) as NamespacePolicy;
const credential = parseUnknownJson(readFileSync(required("AHP_CREDENTIAL_FILE"), "utf8")) as HostCredential;
const provider = await createPostgresPersistenceProvider({ connectionString, schema, maxConnections: 4, eventPollMs: 100 });
if (!provider.durability) throw new Error("Missing durable storage");
let dropped = 0;
let droppedMembership = 0;
const underlying = provider.durability;
let gate: { release: () => void; wait: Promise<void>; finish: () => void; finished: Promise<void>; reached: boolean; outcome: string; error?: string } | undefined;
const fixtureStorage: DurableStorage = {
  async acquire(id, onLost, claim) {
    const lease = await underlying.acquire(id, onLost, claim);
    const coordination = lease.coordination;
    if (!coordination) throw new Error("Missing host coordination");
    return { ...lease, sessions: { ...lease.sessions,
      async commitState(input, admission) {
        const held = gate;
        if (!held || held.reached) return lease.sessions.commitState(input, admission);
        held.reached = true;
        await held.wait;
        try {
          const result = await lease.sessions.commitState(input, admission);
          held.outcome = "committed";
          await held.finished;
          return result;
        } catch (error) {
          held.outcome = "failed";
          held.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          throw error;
        }
      },
    }, coordination: process.env.SAMPLE_DROP_HINTS !== "1"
      ? coordination
      : { ...coordination,
          subscribeEvents: () => coordination.subscribeEvents((delivery) => {
            dropped += 1;
            if (delivery.type === "event" && delivery.event.topic === "membership") droppedMembership += 1;
          }) } };
  },
};
const authorityPool = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
authorityPool.on("error", () => undefined);
const authority = createExampleGrantAuthority(authorityPool, namespaceId);
const endpoint = required("AHP_ROUTING_ENDPOINT");
let failRestore = process.env.ROTATION_FAIL_RESTORE;
const fixtureProvider = { ...mockProvider, restoreSession: (input: Parameters<NonNullable<typeof mockProvider.restoreSession>>[0]) => {
  if (input.sessionUri === failRestore) return Promise.reject(new Error("fixture restore unavailable"));
  if (!mockProvider.restoreSession) throw new Error("Missing mock restoration");
  return mockProvider.restoreSession(input);
} };
const node = createExampleNode({
  hostId, namespaceId, instanceId: required("AHP_INSTANCE_ID"), mode: "distributed",
  storage: process.env.SAMPLE_DROP_HINTS === "1" || process.env.SAMPLE_FENCING === "1"
    ? fixtureStorage
    : underlying,
  persistence: provider,
  membership: { policy, credentials: new Map([[hostId, credential]]) }, provider: fixtureProvider,
  routing: { host: "127.0.0.1", port: Number(required("AHP_ROUTING_PORT")), endpoint },
  leaseMs: Number(process.env.AHP_LEASE_MS ?? 1500), adoption: "manual",
  reviewSubjects: authority.reviewSubjects.bind(authority),
  initialAuthority: { prepareNamespace: authority.prepareNamespace.bind(authority),
    prepare: ({ signal }) => Promise.resolve({ signal, scopes: [], allowGlobalSequence: true, validUntil: Date.now() + 60_000,
      isCurrent: () => !signal.aborted, release() {} }) },
});
const host = node.host;
let transferPending = false;
const control = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (process.env.SAMPLE_FENCING === "1") {
    if (request.method === "GET" && url.pathname === "/write-state") {
      const session = url.searchParams.get("session");
      const localSession = session !== null && host.sessions.getSessionSnapshot(session) !== undefined;
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ reached: gate?.reached ?? false, outcome: gate?.outcome ?? "idle", error: gate?.error, phase: host.status().phase, transferPending, localSession }));
      return;
    }
    if (request.method === "POST" && url.pathname === "/hold-writes" && (!gate || gate.outcome !== "pending")) {
      let release: () => void = () => undefined;
      let finish: () => void = () => undefined;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      gate = { release, wait, finish, finished, reached: false, outcome: "pending" };
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && url.pathname === "/release-writes" && gate) {
      gate.release();
      if (gate.outcome === "committed") gate.finish();
      response.writeHead(204).end();
      return;
    }
    if (request.method === "POST" && url.pathname === "/adopt") {
      const from = url.searchParams.get("from");
      if (from) {
        void host.adoptSessions(from).then(() => response.writeHead(204).end(), () => response.writeHead(409).end());
        return;
      }
    }
  }
  if (process.env.ROTATION_FAIL_RESTORE && request.method === "POST" && url.pathname === "/recover-restore") {
    failRestore = undefined;
    const durability = host.sessions.durability;
    if (!durability) {
      response.writeHead(500).end();
      return;
    }
    void durability.recoverOwned().then(() => response.writeHead(204).end(), () => response.writeHead(500).end());
    return;
  }
  if (request.method === "GET" && url.pathname === "/dropped") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ dropped, droppedMembership }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/transfer") {
    const session = url.searchParams.get("session");
    const to = url.searchParams.get("to");
    if (session && to) {
      transferPending = true;
      void host.transferSession(session, to).then(() => response.writeHead(204).end(), () => response.writeHead(500).end()).finally(() => {
        transferPending = false;
      });
      return;
    }
  }
  response.writeHead(404).end();
});
let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await host.drain().catch(() => undefined);
  await new Promise<void>((resolve) => {
    control.close(() => {
      resolve();
    });
  });
  await authorityPool.end();
  await provider.dispose();
}
process.on("message", (message) => {
  if (message === "drain") void stop().then(() => {
    if (process.connected) process.disconnect();
  }, () => {
    process.exitCode = 1;
    if (process.connected) process.disconnect();
  });
});
process.on("SIGTERM", () => {
  void stop();
});
try {
  const address = await host.start();
  await new Promise<void>((resolve, reject) => {
    control.once("error", reject);
    control.listen(Number(required("SAMPLE_CONTROL_PORT")), "127.0.0.1", resolve);
  });
  process.stdout.write(`${JSON.stringify({ event: "listening", port: address.port })}\n`);
  const watch = setInterval(() => {
    if (stopping || host.status().phase !== "stopped") return;
    clearInterval(watch);
    process.stdout.write(`${JSON.stringify({ event: "store-stopped" })}\n`);
    if (process.env.SAMPLE_FENCING === "1") return;
    void stop().then(() => {
      if (process.connected) process.disconnect();
    }, () => {
      process.exitCode = 1;
      if (process.connected) process.disconnect();
    });
  }, 50);
  watch.unref();
} catch (error) {
  await authorityPool.end();
  await provider.dispose();
  throw error;
}
