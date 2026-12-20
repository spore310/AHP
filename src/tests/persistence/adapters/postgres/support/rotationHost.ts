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
const connectionString = required("AHP_DATABASE_URL");
const directory = required("AHP_MEMBERSHIP_DIR");
const policy = parseUnknownJson(readFileSync(join(directory, "policy.json"), "utf8")) as NamespacePolicy;
const credential = parseUnknownJson(readFileSync(required("AHP_CREDENTIAL_FILE"), "utf8")) as HostCredential;
const provider = await createPostgresPersistenceProvider({ connectionString, schema, maxConnections: 4, eventPollMs: 100 });
if (!provider.durability) throw new Error("Missing durable storage");
let dropped = 0;
let droppedMembership = 0;
const underlying = provider.durability;
const storage: DurableStorage = process.env.SAMPLE_DROP_HINTS !== "1"
  ? underlying
  : {
      async acquire(id, onLost, claim) {
        const lease = await underlying.acquire(id, onLost, claim);
        const coordination = lease.coordination;
        if (!coordination) throw new Error("Missing host coordination");
        return { ...lease, coordination: { ...coordination,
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
const node = createExampleNode({
  hostId, namespaceId, instanceId: required("AHP_INSTANCE_ID"), mode: "distributed", storage, persistence: provider,
  membership: { policy, credentials: new Map([[hostId, credential]]) }, provider: mockProvider,
  routing: { host: "127.0.0.1", port: Number(required("AHP_ROUTING_PORT")), endpoint },
  leaseMs: Number(process.env.AHP_LEASE_MS ?? 1500), adoption: "manual",
  reviewSubjects: authority.reviewSubjects.bind(authority),
  initialAuthority: { prepareNamespace: authority.prepareNamespace.bind(authority),
    prepare: ({ signal }) => Promise.resolve({ signal, scopes: [], allowGlobalSequence: true, validUntil: Date.now() + 60_000,
      isCurrent: () => !signal.aborted, release() {} }) },
});
const host = node.host;
const control = createServer((request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/dropped") {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ dropped, droppedMembership }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/transfer") {
    const session = url.searchParams.get("session");
    const to = url.searchParams.get("to");
    if (session && to) {
      void host.transferSession(session, to).then(() => response.writeHead(204).end(), () => response.writeHead(500).end());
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
