import assert from "node:assert/strict";
import { once } from "node:events";
import { Pool } from "pg";
import { createPostgresDurableStorage } from "@persistence/helpers/adapters/postgres";
import { createExampleGrantAuthority } from "../../../../../examples/host/application-authority";
import { loseCommitAcknowledgement } from "./commitAcknowledgement";

// The parent owns this process and gives it a fresh database schema through its environment.
const { AHP_SEND_DATABASE: connectionString, AHP_SEND_SCHEMA: schema, AHP_SEND_RESOURCE: incarnation,
  AHP_SEND_NAMESPACE: namespaceId } = process.env;
assert.ok(connectionString && schema && /^host_[a-f0-9]{32}$/u.test(schema) && incarnation && namespaceId && typeof process.send === "function");
const storage = createPostgresDurableStorage({ connectionString, schema });
const host = await storage.acquire("grant-child", () => undefined, {
  namespaceId, instanceId: "grant-child-instance", shared: true, policy: { revision: 1, digest: "digest-1" },
});
const pool = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
try {
  assert.ok(host.coordination);
  const activation = { hostId: host.coordination.hostId, instanceId: host.coordination.instanceId, generation: host.coordination.generation };
  const authority = createExampleGrantAuthority(pool, namespaceId);
  const basis = await authority.basis();
  assert.ok(basis && await authority.registerSend({ subject: "control", incarnation, permission: "read" }, basis.source, activation, "pending child frame"));
  await loseCommitAcknowledgement("INSERT INTO example_pending_sends", activation.hostId,
    () => authority.registerSend({ subject: "control", incarnation, permission: "read" }, basis.source, activation, "unconfirmed frame"),
    { code: "outcome_unknown" });
  // Drop all application-store connections. The supervisor can still observe this process alive.
  await pool.end();
  const stop = once(process, "message");
  process.send(activation);
  await stop;
} finally {
  await host.release();
  process.disconnect();
}
