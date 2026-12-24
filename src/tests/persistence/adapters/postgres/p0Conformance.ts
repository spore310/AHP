import { testHostCoordination } from "./hostCoordination";
import { assertDurableResourceConformance } from "../../conformance/helpers";
import { createPostgresDurableStorage } from "@persistence/helpers/adapters/postgres";
import { testPublicLifecycle } from "./publicLifecycle";
import { verifyInitialClaimAuthority } from "./p3InitialAuthority";
import { verifyWorkSubscription } from "./p4Subscription";
import { testWorkAuthorityStorage } from "./p2Work";
import { assertSqlViewFences } from "./p4Views";
import { testPostgresScheduling } from "./p3Work";
import { verifyAgentEpochs } from "./p3Epochs";
import { verifyWorkClock } from "./p3Clock";
import { testWorkSettlement } from "./p1Work";
import { testP1Schema } from "./p1Schema";
import { assertWorkDataConformance } from "../../conformance/work";
import { assertFiniteWorkPages, assertWorkPageProjection } from "../../conformance/workPages";
import { assertTypeManifestPinning, assertWorkGraphRevisions } from "../../conformance/workGraph";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { Pool, type PoolClient, type QueryResultRow } from "pg";

import { acquirePostgresOwnership } from "@persistence/helpers/adapters/postgres/helpers/ownership";
import { withTransaction } from "@persistence/helpers/adapters/postgres/helpers/connection";
import { testDurableAdapter } from "./durableAdapter";
import { createPostgresAgentRegistrationRepository } from "@persistence/helpers/adapters/postgres/helpers/agentRegistrations";
import { assertRegistrationQuotaConformance } from "../../conformance/helpers";
import { createPersistence } from "@persistence";
import { createPostgresPersistenceProvider } from "@persistence/helpers/adapters/postgres";

const migrations = ["0001_session_tool_baseline", "0002_agent_work", "0003_durable_session_resources", "0004_work_policy_scheduling", "0005_host_coordination", "0006_catalogue_version"];
const migration = (name: string): Promise<string> => readFile(
  new URL(`../../../../../database/migrations/${name}.sql`, import.meta.url), "utf8",
);

const rejectsCheck = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "23514";

const sessionId = randomUUID();
const typeId = randomUUID();
const insertSession = (client: PoolClient, id = sessionId) => client.query(`INSERT INTO sessions
  (session_instance_id, domain_id, session_uri, session_type_id, provider_id, owner_principal_subject)
  VALUES ($1, 'example', $2, $3, 'provider', 'owner')`, [id, `ahp-session:/${id}`, typeId]);
const insertRoot = (client: PoolClient, id = sessionId, owner = "owner") => client.query(`INSERT INTO canonical_resources
  (session_instance_id, domain_id, kind, resource_id, instance_id, owner_principal_subject, provider_id,
   runtime_driver_key, runtime_driver_version, registration_data)
  VALUES ($1, 'example', 'session', $2, $1::uuid::text, $3, 'provider', 'session', 1, '{}')`,
[id, `ahp-session:/${id}`, owner]);

const rootAndDataLocks = async (pool: Pool): Promise<void> => {
  const client = await pool.connect();
  try {
    await client.query("INSERT INTO session_types (id, type_key, version, provider_id) VALUES ($1, 'sample', 1, 'provider')", [typeId]);
    await client.query("BEGIN");
    await insertSession(client);
    await assert.rejects(client.query("COMMIT"), rejectsCheck);
    await client.query("BEGIN");
    await insertSession(client);
    await insertRoot(client, sessionId, "wrong-owner");
    await assert.rejects(client.query("COMMIT"), rejectsCheck);
    for (const rootFirst of [false, true]) {
      const id = rootFirst ? randomUUID() : sessionId;
      await client.query("BEGIN");
      if (rootFirst) await insertRoot(client, id);
      await insertSession(client, id);
      if (!rootFirst) await insertRoot(client, id);
      await client.query("COMMIT");
      await client.query("BEGIN");
      await client.query("SELECT session_instance_id FROM sessions WHERE session_instance_id = $1 FOR UPDATE", [id]);
      const activateSession = "UPDATE sessions SET lifecycle_status = 'active' WHERE session_instance_id = $1";
      const activateRoot = "UPDATE canonical_resources SET lifecycle_status = 'active' WHERE session_instance_id = $1";
      await client.query(rootFirst ? activateRoot : activateSession, [id]);
      await client.query(rootFirst ? activateSession : activateRoot, [id]);
      await client.query("COMMIT");
    }
    await client.query(`INSERT INTO canonical_resources
      (session_instance_id, domain_id, kind, resource_id, instance_id, owner_principal_subject, provider_id,
       parent_resource_pk, runtime_driver_key, runtime_driver_version, registration_data)
      SELECT session_instance_id, domain_id, 'chat', child_id, child_id, owner_principal_subject, provider_id,
        resource_pk, 'chat', 1, '{}'::jsonb FROM canonical_resources CROSS JOIN unnest(ARRAY['left', 'right']) child_id
      WHERE session_instance_id = $1 AND kind = 'session'`, [sessionId]);

    const other = await pool.connect();
    try {
      await Promise.all([client.query("BEGIN"), other.query("BEGIN")]);
      const lock = "SELECT 1 FROM sessions WHERE session_instance_id = $1 FOR SHARE";
      await Promise.all([client.query(lock, [sessionId]), other.query(lock, [sessionId])]);
      const replace = "UPDATE canonical_resources SET data_revision = data_revision + 1 WHERE session_instance_id = $1 AND resource_id = $2";
      await Promise.all([client.query(replace, [sessionId, "left"]), other.query(replace, [sessionId, "right"])]);
      await Promise.all([client.query("COMMIT"), other.query("COMMIT")]);
      const written = await client.query("SELECT 1 FROM canonical_resources WHERE session_instance_id = $1 AND data_revision = 2", [sessionId]);
      assert.equal(written.rowCount, 2);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
};

const waitForBlocker = async (pool: Pool, pid: number): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const waiting = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
    if (waiting.rowCount === 1) return;
    await setTimeout(10);
  }
  assert.fail("Expected database operation did not reach the held lock.");
};

async function parkedRegistration(url: URL, sql: Pool): Promise<void> {
  const provider = createPersistence(await createPostgresPersistenceProvider({ connectionString: url.href, maxConnections: 1 }));
  const blocker = await sql.connect();
  try {
    assert.ok(provider.durability);
    await provider.durability.acquire("p0-conformance", () => {});
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE agent_registrations IN ACCESS EXCLUSIVE MODE");
    const { rows: [row] } = await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    assert.ok(row);
    const registration = Promise.allSettled([provider.registrations.register({ domainId: "test", principalSubject: "parked", agentKey: "blocked" })]);
    await waitForBlocker(sql, row.pid);
    const queued = assert.rejects(provider.registrations.getById(randomUUID(), "test"), { code: "database" });
    const draining = provider.dispose();
    await Promise.race([
      queued,
      setTimeout(10_000, undefined, { ref: false }).then(() => assert.fail("A queued read exceeded the checkout deadline.")),
    ]);
    await waitForBlocker(sql, row.pid);
    await Promise.race([
      Promise.all([registration, draining]).then(([writes]) => {
        assert.equal(writes[0].status, "rejected");
      }),
      setTimeout(40_000, undefined, { ref: false }).then(() => assert.fail("Provider shutdown did not bound the parked registration.")),
    ]);
    const successor = await acquirePostgresOwnership(url.href, "p0-conformance");
    await successor.release();
    const remaining = await blocker.query("SELECT 1 FROM agent_registrations WHERE principal_subject = 'parked'");
    assert.equal(remaining.rowCount, 0);
  } finally {
    await blocker.query("ROLLBACK");
    blocker.release();
    await provider.dispose();
  }
}

const ownership = async (url: string, first: Pool, second: Pool): Promise<void> => {
  const lost = Promise.withResolvers<undefined>();
  const owner = await acquirePostgresOwnership(url, "p0-conformance", () => {
    lost.resolve(undefined);
  });
  try {
    await assert.rejects(acquirePostgresOwnership(url, "p0-conformance"));
    await assert.rejects(acquirePostgresOwnership(url, "different-host"));
    await Promise.all([first, second].map((pool) => withTransaction(pool, (client) => owner.lock(client))));
    const limits = { maxPerPrincipal: 1, maxTotal: 2 };
    await assertRegistrationQuotaConformance(
      createPostgresAgentRegistrationRepository(first, limits, () => owner),
      createPostgresAgentRegistrationRepository(second, limits, () => owner),
    );
    const old = await first.connect();
    const delayed = await first.connect();
    const allowQuery = Promise.withResolvers<undefined>();
    const entered = Promise.withResolvers<undefined>();
    let matched: number | null = null;
    await delayed.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    // The old worker is admitted locally before takeover but has not locked the host row.
    const stale = assert.rejects(owner.lock({
      async query<T extends QueryResultRow>(statement: string, values?: readonly unknown[]) {
        entered.resolve(undefined);
        await allowQuery.promise;
        const result = await delayed.query<T>(statement, values && [...values]);
        matched = result.rowCount;
        return result;
      },
    }));
    try {
      await entered.promise;
      await old.query("BEGIN");
      await owner.lock(old);
      const { rows: [transaction] } = await old.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      assert.ok(transaction);
      // Scope termination to our isolated schema's exact logical-host lease: (lease slot, relation).
      const killed = await second.query<{ killed: boolean }>(`SELECT pg_terminate_backend(pid) AS killed FROM pg_locks
        WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND classid = (SELECT lease_slot FROM host_state WHERE host_id = 'p0-conformance')::oid
        AND objid = 'host_state'::regclass::oid AND objsubid = 1 AND granted`);
      assert.deepEqual(killed.rows, [{ killed: true }]);
      await Promise.race([lost.promise, setTimeout(5000, null, { ref: false }).then(() => assert.fail("Ownership loss did not close admission."))]);
      assert.equal(owner.isOpen(), false);
      await assert.rejects(withTransaction(second, (client) => owner.lock(client)));
      const pending = acquirePostgresOwnership(url, "p0-conformance");
      try {
        await waitForBlocker(second, transaction.pid);
      } finally {
        await old.query("COMMIT");
      }
      const replacement = await pending;
      try {
        assert.equal(BigInt(replacement.epoch), BigInt(owner.epoch) + 1n);
        allowQuery.resolve(undefined);
        await stale;
        assert.equal(matched, 0);
        await withTransaction(second, (client) => replacement.lock(client, true));
      } finally {
        await replacement.release();
      }
      await assert.rejects(acquirePostgresOwnership(url, "different-host"));
    } finally {
      allowQuery.resolve(undefined);
      await stale.catch(() => undefined);
      await delayed.query("ROLLBACK");
      delayed.release();
      await old.query("ROLLBACK");
      old.release();
    }
  } finally {
    await owner.release();
  }
};

/** H2-09: 0005 keeps a populated P0–P5 store intact, attributes it to its one host and excludes pre-0005 writers. */
const hostCoordinationUpgrade = async (first: Pool, second: Pool, upgrade: string): Promise<void> => {
  const strip = (rows: Record<string, unknown>[]) => rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column]) => column !== "owner_host_id" && column !== "ownership_epoch")));
  const sessionsBefore = await first.query("SELECT * FROM sessions ORDER BY session_instance_id");
  const resourcesBefore = await first.query("SELECT * FROM canonical_resources ORDER BY resource_pk");
  assert.ok(sessionsBefore.rowCount && resourcesBefore.rowCount);
  const client = await first.connect();
  const legacy = await second.connect();
  try {
    await assert.rejects(client.query(upgrade), /cannot attribute existing sessions/);
    await client.query("ROLLBACK");
    await client.query("INSERT INTO host_state (host_id, ownership_epoch, server_seq) VALUES ('p0-conformance', 3, 0)");
    // A pre-0005 owner retains this session lock for as long as it runs.
    await legacy.query("SELECT pg_advisory_lock('host_state'::regclass::oid::bigint)");
    await assert.rejects(client.query(upgrade), /every existing host of this store to be stopped/);
    await client.query("ROLLBACK");
    await legacy.query("SELECT pg_advisory_unlock_all()");
    await client.query(upgrade);
    const sessionsAfter = await client.query("SELECT * FROM sessions ORDER BY session_instance_id");
    assert.deepEqual(strip(sessionsAfter.rows as Record<string, unknown>[]), sessionsBefore.rows);
    assert.ok(sessionsAfter.rows.every((row: { owner_host_id: string; ownership_epoch: string }) => row.owner_host_id === "p0-conformance" && row.ownership_epoch === "1"));
    assert.deepEqual((await client.query("SELECT * FROM canonical_resources ORDER BY resource_pk")).rows, resourcesBefore.rows);
    assert.deepEqual((await client.query("SELECT namespace_id, store_mode, policy_revision::int AS revision FROM host_namespaces")).rows,
      [{ namespace_id: null, store_mode: "exclusive", revision: 0 }]);
    assert.deepEqual((await client.query("SELECT is_called FROM host_server_seq")).rows, [{ is_called: false }]);
    // The exact acquisition statement of a pre-0005 binary is refused and leaves the epoch alone.
    await assert.rejects(client.query(`INSERT INTO host_state (host_id, ownership_epoch) VALUES ($1, 1)
      ON CONFLICT (host_id) DO UPDATE SET ownership_epoch = host_state.ownership_epoch + 1, updated_at = clock_timestamp()
      RETURNING ownership_epoch::text AS epoch, server_seq::text AS seq`, ["p0-conformance"]), /host coordination protocol 2/);
    assert.deepEqual((await client.query("SELECT ownership_epoch::int AS epoch FROM host_state")).rows, [{ epoch: 3 }]);
    // Without a fenced host identity nobody can move or rewrite a session, even with direct SQL.
    await client.query("BEGIN");
    await client.query("SELECT set_config('ahp.host_id','intruder',true)");
    await assert.rejects(client.query("UPDATE sessions SET owner_host_id='intruder'"), /Only the current owning host/);
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
    legacy.release();
  }
};

const catalogueVersionUpgrade = async (first: Pool, second: Pool, upgrade: string): Promise<void> => {
  const client = await first.connect();
  const legacy = await second.connect();
  try {
    await legacy.query("SELECT pg_advisory_lock((lease_slot::bigint << 32) | 'host_state'::regclass::oid::bigint) FROM host_state WHERE host_id='p0-conformance'");
    await assert.rejects(client.query(upgrade), /every existing host of this store to be stopped/);
    await client.query("ROLLBACK");
    await legacy.query("SELECT pg_advisory_unlock_all()");
    await client.query(upgrade);
    const before = (await client.query("SELECT ownership_epoch FROM host_state ORDER BY host_id")).rows;
    await client.query("BEGIN");
    await client.query("SELECT set_config('ahp.host_protocol','2',true)");
    await assert.rejects(client.query("UPDATE host_state SET ownership_epoch=ownership_epoch+1 WHERE host_id='p0-conformance'"), /host coordination protocol 3/);
    await client.query("ROLLBACK");
    assert.deepEqual((await client.query("SELECT ownership_epoch FROM host_state ORDER BY host_id")).rows, before);
    await client.query("BEGIN");
    await client.query("SELECT set_config('ahp.host_protocol','3',true)");
    assert.equal((await client.query("UPDATE host_state SET ownership_epoch=ownership_epoch WHERE host_id='p0-conformance'")).rowCount, 1);
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await legacy.query("SELECT pg_advisory_unlock_all()");
    client.release();
    legacy.release();
  }
};

/** Run only against an explicitly supplied, migrated disposable PostgreSQL 17 database. */
export const runP0PostgresConformance = async (input: string): Promise<void> => {
  const url = new URL(input);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname));
  const admin = new Pool({ connectionString: url.href });
  try {
    const versions = await admin.query<{ version: string }>("SELECT version FROM public.schema_migrations ORDER BY version");
    assert.deepEqual(versions.rows.map((row) => row.version), migrations);
    const server = await admin.query<{ version: number }>("SELECT current_setting('server_version_num')::int / 10000 AS version");
    assert.equal(server.rows[0]?.version, 17);
    const schema = `p0_test_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    // Raw fixtures act as the conformance host: 0005 attributes every session write to a fenced host identity.
    url.searchParams.set("options", `-c search_path=${schema} -c statement_timeout=10000 -c ahp.host_id=p0-conformance`);
    const first = new Pool({ connectionString: url.href });
    const second = new Pool({ connectionString: url.href });
    try {
      const client = await first.connect();
      try {
        await client.query(await migration("0001_session_tool_baseline"));
        await client.query(await migration("0002_agent_work"));
        await client.query("INSERT INTO agent_registrations (principal_subject, agent_key) VALUES ('legacy', 'agent')");
        const script = await migration("0003_durable_session_resources");
        await assert.rejects(client.query(script), /requires empty legacy/);
        await client.query("ROLLBACK");
        assert.equal((await client.query("DELETE FROM agent_registrations WHERE principal_subject = 'legacy'")).rowCount, 1);
        await client.query(script);
      } finally {
        client.release();
      }
      await rootAndDataLocks(first);
      const upgrade = await migration("0004_work_policy_scheduling");
      const before = await first.query("SELECT * FROM sessions ORDER BY session_instance_id");
      const resourcesBefore = await first.query("SELECT * FROM canonical_resources ORDER BY resource_pk");
      const client4 = await first.connect();
      try {
        await client4.query("INSERT INTO agent_registrations(principal_subject,agent_key) VALUES ('ambiguous','legacy')");
        await assert.rejects(client4.query(upgrade), /explicit application mapping/);
        await client4.query("ROLLBACK");
        assert.equal((await client4.query("DELETE FROM agent_registrations WHERE principal_subject='ambiguous'")).rowCount, 1);
        await client4.query(`INSERT INTO work_items(session_instance_id,domain_id,request_key,kind,input)
          VALUES ($1,'example','ambiguous','legacy','{}')`, [sessionId]);
        await assert.rejects(client4.query(upgrade), /explicit application mapping/);
        await client4.query("ROLLBACK");
        assert.equal((await client4.query("DELETE FROM work_items WHERE request_key='ambiguous'")).rowCount, 1);
        await client4.query(upgrade);
        assert.deepEqual((await client4.query("SELECT * FROM sessions ORDER BY session_instance_id")).rows, before.rows);
        assert.deepEqual((await client4.query("SELECT * FROM canonical_resources ORDER BY resource_pk")).rows, resourcesBefore.rows);
      } finally {
        client4.release();
      }
      await hostCoordinationUpgrade(first, second, await migration("0005_host_coordination"));
      await catalogueVersionUpgrade(first, second, await migration("0006_catalogue_version"));
      await testP1Schema(first);
      await ownership(url.href, first, second);
      const providerUrl = new URL(url);
      providerUrl.searchParams.set("options", `-c search_path=${schema}`);
      await parkedRegistration(providerUrl, first);
      await testDurableAdapter(url.href, first);
      await testPublicLifecycle(url.href, first);
      await assertDurableResourceConformance(createPostgresDurableStorage({ connectionString: url.href }), "p0-conformance");
      await assertTypeManifestPinning(createPostgresDurableStorage({ connectionString: url.href }), "p0-conformance");
      const provider = createPersistence(await createPostgresPersistenceProvider({ connectionString: url.href }));
      try {
        assert.ok(provider.durability);
        const host = await provider.durability.acquire("p0-conformance", () => {});
        try {
          await assertWorkDataConformance(host);
          await assertFiniteWorkPages(host);
          await assertWorkPageProjection(host);
          await assertSqlViewFences(host, first, waitForBlocker);
          await assertWorkGraphRevisions(host);
          await testWorkSettlement(host, first);
          await testWorkAuthorityStorage(host, first, waitForBlocker);
          const registration = await provider.registrations.register({ domainId: "test", principalSubject: "conformance", agentKey: "worker" });
          const other = await provider.registrations.register({ domainId: "other", principalSubject: "conformance", agentKey: "worker" });
          assert.notEqual(other.id, registration.id);
          assert.equal(other.executionEpoch, "0");
          assert.equal(await provider.registrations.getById(registration.id, "other"), undefined);
          assert.equal(await provider.registrations.getById(registration.id), undefined);
          await assert.rejects(provider.registrations.register({ principalSubject: "conformance", agentKey: "worker" }), { code: "unauthorized" });
          assert.equal((await provider.registrations.getById(registration.id, "test"))?.id, registration.id);
        } finally {
          await host.release();
        }
        await assert.rejects(provider.registrations.register({ domainId: "test", principalSubject: "conformance", agentKey: "late" }));
      } finally {
        await provider.dispose();
      }
      await testPostgresScheduling(url.href, first, second, waitForBlocker);
      await verifyAgentEpochs(url.href);
      await verifyWorkClock(url.href, first);
      await verifyInitialClaimAuthority(url.href, first, waitForBlocker);
      await verifyWorkSubscription(url.href);
    } finally {
      await Promise.all([first.end(), second.end()]);
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  } finally {
    await admin.end();
  }
};

if (process.argv[1]?.endsWith("p0Conformance.ts")) {
  const url = process.env.AHP_TEST_DATABASE_URL;
  assert.ok(url, "Set AHP_TEST_DATABASE_URL to a migrated, disposable loopback PostgreSQL 17 database.");
  await runP0PostgresConformance(url);
  await testHostCoordination(url);
  process.stdout.write("PostgreSQL 17 session, resource, work and host coordination conformance passed with migrations 0001–0006.\n");
}
