import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { createPostgresDurableStorage } from "@persistence/helpers/adapters/postgres";
import { createPostgresAgentRegistrationRepository } from "@persistence/helpers/adapters/postgres/helpers/agentRegistrations";
import { RepositoryError, type AgentRegistrationRecord, type HostClaim } from "@persistence";
import { schedulingFixture } from "../../conformance/scheduling";

/** T42: capacity is shared across two independent store instances in one process and ownership epochs. */
export async function assertWorkClaims(connectionString: string, schema: string, namespaceId: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
  const claim = (instanceId: string): HostClaim => ({ namespaceId, instanceId, shared: true,
    policy: { revision: 1, digest: "digest-1" }, capabilities: { providers: ["test"] }, leaseMs: 60000 });
  const storage = () => createPostgresDurableStorage({ connectionString, schema, maxConnections: 4 });
  const a = await storage().acquire("claims-a", () => undefined, claim("claims-a-instance"));
  try {
    const b = await storage().acquire("claims-b", () => undefined, claim("claims-b-instance"));
    try {
      assert.ok(a.coordination && b.coordination);
      const register = async (r: AgentRegistrationRecord) => {
        await sql.query("INSERT INTO agent_registrations(id,domain_id,principal_subject,agent_key,execution_epoch,enabled) VALUES($1,$2,$3,$4,$5,$6)",
          [r.id, r.domainId, r.principalSubject, r.agentKey, r.executionEpoch, r.enabled]);
      };
      const first = await schedulingFixture(a, register);
      const second = await schedulingFixture(b, register, first.actor);
      for (let i = 0; i < 3; i++) {
        await first.submit(i);
        await second.submit(i, "other");
      }
      const pages = await Promise.all([a.work.scanCandidates(first.scan), b.work.scanCandidates(second.scan)]);
      const active = async () => {
        const row = (await sql.query<{ count: number }>("SELECT count(*)::int AS count FROM work_items WHERE lease_agent_id=$1 AND status='leased' AND lease_expires_at>clock_timestamp()", [first.actor.registrationId])).rows[0];
        assert.ok(row);
        return row.count;
      };
      const monitoring = { active: true };
      const monitor = (async () => {
        while (monitoring.active) {
          assert.ok(await active() <= 3, "active claims exceeded capacity");
          await delay(10);
        }
      })();
      let results: Awaited<ReturnType<typeof a.work.claimPrepared>>[];
      try {
        results = await Promise.all(Array.from({ length: 6 }, (_, i) => i % 2 === 0
          ? a.work.claimPrepared(first.prepare(pages[0].rows), () => undefined)
          : b.work.claimPrepared(second.prepare(pages[1].rows), () => undefined)));
      } finally {
        monitoring.active = false;
        await monitor;
      }
      const claimed = results.filter((result) => result.status === "claimed");
      assert.equal(claimed.length, 3);
      assert.equal(results.filter((result) => result.status === "capacity").length, 3);
      assert.equal(await active(), 3);
      const old = claimed[0];
      assert.ok(old?.row.lease);
      const owner = old.row.session.instanceId === first.ref.instanceId ? a : b;
      const destination = owner === a ? "claims-b" : "claims-a";
      const before = (await sql.query<{ epoch: string }>("SELECT ownership_epoch::text AS epoch FROM sessions WHERE session_instance_id=$1", [old.row.session.instanceId])).rows[0];
      assert.ok(before && owner.coordination);
      await owner.coordination.transfer(old.row.session, destination);
      const after = (await sql.query<{ epoch: string }>("SELECT ownership_epoch::text AS epoch FROM sessions WHERE session_instance_id=$1", [old.row.session.instanceId])).rows[0];
      assert.ok(after);
      assert.equal(BigInt(after.epoch), BigInt(before.epoch) + 1n);
      const firstHost = old.row.session.instanceId === first.ref.instanceId ? b : a;
      const secondHost = old.row.session.instanceId === second.ref.instanceId ? a : b;
      const firstCandidates = await firstHost.work.scanCandidates(first.scan);
      const remaining = firstCandidates.rows.length ? first : second;
      const remainingHost = remaining === first ? firstHost : secondHost;
      const candidates = remaining === first ? firstCandidates : await secondHost.work.scanCandidates(second.scan);
      assert.ok(candidates.rows.length > 0);
      assert.equal((await remainingHost.work.claimPrepared(remaining.prepare(candidates.rows), () => undefined)).status, "capacity");
      assert.equal(await active(), 3);
      assert.equal((await sql.query("UPDATE work_items SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [old.row.id])).rowCount, 1);
      assert.equal((await remainingHost.work.claimPrepared(remaining.prepare(candidates.rows), () => undefined)).status, "claimed");
      assert.equal(await active(), 3);
    } finally {
      await b.release();
    }
  } finally {
    await a.release();
    await sql.end();
  }
}

/** T43: refused authority must leave the durable work and its result unchanged. */
export async function assertWorkAuthorityFencing(connectionString: string, schema: string, namespaceId: string, otherSchema: string): Promise<void> {
  const sql = new Pool({ connectionString, max: 2, options: `-c search_path=${schema}` });
  const otherSql = new Pool({ connectionString, max: 2, options: `-c search_path=${otherSchema}` });
  const claim = (ns: string, instanceId: string): HostClaim => ({ namespaceId: ns, instanceId, shared: true,
    policy: { revision: 1, digest: "digest-1" }, capabilities: { providers: ["test"] }, leaseMs: 60000 });
  const storage = (target: string) => createPostgresDurableStorage({ connectionString, schema: target, maxConnections: 4 });
  const a = await storage(schema).acquire("fence-a", () => undefined, claim(namespaceId, "fence-a-instance"));
  try {
    const b = await storage(schema).acquire("fence-b", () => undefined, claim(namespaceId, "fence-b-instance"));
    try {
      const other = await storage(otherSchema).acquire("fence-other", () => undefined, claim("ahp-namespace:conformance/fence-other", "fence-other-instance"));
      try {
        const register = (pool: Pool) => async (r: AgentRegistrationRecord) => {
          await pool.query("INSERT INTO agent_registrations(id,domain_id,principal_subject,agent_key,execution_epoch,enabled) VALUES($1,$2,$3,$4,$5,$6)",
            [r.id, r.domainId, r.principalSubject, r.agentKey, r.executionEpoch, r.enabled]);
        };
        const fixture = await schedulingFixture(a, register(sql));
        const foreign = await schedulingFixture(b, register(sql));
        const remote = await schedulingFixture(other, register(otherSql));
        const yes = () => true;
        const admission = () => undefined;
        const snapshot = async () => ({
          work: (await sql.query("SELECT * FROM work_items ORDER BY id")).rows,
          remoteWork: (await otherSql.query("SELECT * FROM work_items ORDER BY id")).rows,
        });
        const refused = async (operation: () => Promise<unknown>) => {
          const before = await snapshot();
          await assert.rejects(operation, (error: unknown) => error instanceof RepositoryError && error.code === "conflict"
            && error.message === "The durable instance or revision is unavailable.");
          assert.deepEqual(await snapshot(), before);
        };
        const take = async (f: typeof fixture, host: typeof a) => {
          await f.submit(0, "review", 3);
          const candidates = await host.work.scanCandidates(f.scan);
          const result = await host.work.claimPrepared(f.prepare(candidates.rows), admission);
          assert.ok(result.status === "claimed" && result.row.lease);
          return { row: result.row, lease: result.row.lease };
        };
        const expired = await take(fixture, a);
        const fence = (item: typeof expired) => ({ id: item.row.id, session: item.row.session, revision: item.row.revision,
          graphRevision: fixture.graph.session.graphRevision, execution: item.lease });
        const settle = { status: "completed" as const, result: { done: true } };
        const expire = async (id: string) => {
          assert.equal((await sql.query("UPDATE work_items SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id])).rowCount, 1);
        };
        await expire(expired.row.id);
        await refused(() => a.work.settle(fence(expired), settle, yes));
        await refused(() => a.work.renewPrepared({ fence: fence(expired), actor: fixture.actor, leaseMs: 60000 }, admission));
        const reclaimed = await a.work.claimPrepared(fixture.prepare([expired.row]), admission);
        assert.ok(reclaimed.status === "claimed" && reclaimed.row.lease);
        assert.equal(reclaimed.row.attemptCount, expired.row.attemptCount + 1);
        assert.notEqual(reclaimed.row.lease.leaseToken, expired.lease.leaseToken);
        const stale = { ...fence(expired), revision: reclaimed.row.revision };
        await refused(() => a.work.settle(stale, settle, yes));
        await refused(() => a.work.renewPrepared({ fence: stale, actor: fixture.actor, leaseMs: 60000 }, admission));
        const current = { row: reclaimed.row, lease: reclaimed.row.lease };
        const foreignFence = { ...fence(current), execution: { ...current.lease, registrationId: foreign.actor.registrationId,
          executionEpoch: foreign.actor.executionEpoch } };
        await refused(() => a.work.settle(foreignFence, settle, yes));
        await refused(() => a.work.renewPrepared({ fence: fence(current), actor: foreign.actor, leaseMs: 60000 }, admission));
        const remoteClaim = await take(remote, other);
        const crossNamespace = { ...fence(current), execution: remoteClaim.lease };
        await refused(() => a.work.settle(crossNamespace, settle, yes));
        await refused(() => a.work.renewPrepared({ fence: crossNamespace, actor: fixture.actor, leaseMs: 60000 }, admission));
        await refused(() => b.work.settle(fence(current), settle, yes));
        await refused(() => b.work.renewPrepared({ fence: fence(current), actor: foreign.actor, leaseMs: 60000 }, admission));
        const renewed = await a.work.renewPrepared({ fence: fence(current), actor: fixture.actor, leaseMs: 60000 }, admission);
        assert.ok(renewed.lease);
        const completed = await a.work.settle({ ...fence(current), revision: renewed.revision, execution: renewed.lease }, settle, yes);
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.result, settle.result);

        const replaced = await take(fixture, a);
        const registrations = createPostgresAgentRegistrationRepository(sql);
        const registration = await registrations.getById(fixture.actor.registrationId, fixture.actor.principal.domainId);
        assert.ok(registration);
        const replacement = await registrations.bindExecution?.(registration);
        assert.ok(replacement?.executionEpoch);
        assert.notEqual(replacement.executionEpoch, registration.executionEpoch);
        await refused(() => a.work.renewPrepared({ fence: fence(replaced), actor: fixture.actor, leaseMs: 60000 }, admission));
        await refused(() => a.work.settle(fence(replaced), settle, yes));
        await fixture.submit(1);
        const fresh = await a.work.scanCandidates(fixture.scan);
        const replacementActor = { ...fixture.actor, executionEpoch: replacement.executionEpoch };
        const freshClaim = await a.work.claimPrepared({ ...fixture.prepare(fresh.rows), actor: replacementActor }, admission);
        assert.equal(freshClaim.status, "claimed");
        assert.notEqual(freshClaim.row.id, replaced.row.id);
      } finally {
        await other.release();
      }
    } finally {
      await b.release();
    }
  } finally {
    await a.release();
    await otherSql.end();
    await sql.end();
  }
}
