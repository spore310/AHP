import { createHash, randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import type { Pool } from "pg";
import { withTransaction } from "@persistence/helpers/adapters/postgres/helpers/connection";
import type { NamespaceActivation, PreparedNamespaceAuthority } from "@websocket";

export interface ExampleActivation {
  readonly hostId: string;
  readonly instanceId: string;
  readonly generation: string;
}
export interface ExampleGrant {
  readonly subject: string;
  readonly incarnation: string;
  readonly permission: string;
}

/** Application authority for one example namespace. The pool's search path selects its schema. */
export function createExampleGrantAuthority(pool: Pool, namespaceId: string) {
  const grantKey = (grant: ExampleGrant) => [grant.subject, grant.incarnation, grant.permission];
  const memberKey = (activation: ExampleActivation) => [activation.hostId, activation.instanceId, activation.generation];
  const activeMember = `SELECT FROM host_members m JOIN host_namespaces n ON n.policy_revision=m.policy_revision
    WHERE m.host_id=$1 AND m.instance_id=$2 AND m.generation=$3::bigint AND n.namespace_id=$4
      AND m.role='active' AND m.lease_expires_at>clock_timestamp()
      AND NOT EXISTS (SELECT FROM example_terminated_activations t WHERE t.host_id=m.host_id
        AND t.instance_id=m.instance_id AND t.member_generation=m.generation)`;
  const grantExists = "SELECT FROM example_resource_grants WHERE subject=$1 AND incarnation=$2 AND permission=$3";
  return {
    /** Read the current review-role subjects separately from permission to connect to this service. */
    async reviewSubjects(source: string): Promise<readonly string[] | undefined> {
      const result = await pool.query<{ subjects: string[] }>(`SELECT ARRAY(
        SELECT subject FROM example_resource_grants WHERE permission='review' AND incarnation='30000000-0000-4000-8000-000000000001'
        ORDER BY subject LIMIT 7) AS subjects FROM example_authority a JOIN host_namespaces n ON n.authority_revision=a.namespace_revision
        WHERE n.namespace_id=$1 AND a.revision=$2 AND NOT a.withdrawing`, [namespaceId, source]);
      const subjects = result.rows[0]?.subjects;
      return subjects && subjects.length <= 6 ? subjects : undefined;
    },
    /** This example's outer service grant is checked in addition to normal canonical resource permissions. */
    async prepareNamespace(activation: NamespaceActivation): Promise<PreparedNamespaceAuthority | undefined> {
      const basis = await this.basis();
      if (activation.namespaceId !== namespaceId || !basis || basis.namespace !== String(activation.namespaceRevision)) return undefined;
      const serviceGrant = (subject: string) => ({ subject, incarnation: "30000000-0000-4000-8000-000000000001", permission: "service" });
      return { activation, sourceRevision: basis.source, install: () => true,
        registerReply: (context, _method, _params, encoded) => context.actor.principal.domainId === "demo"
          ? this.registerSend(serviceGrant(context.actor.principal.subject), basis.source, activation, encoded)
          : Promise.resolve(undefined),
        confirm: (context) => context.actor.principal.domainId === "demo"
          ? this.permits(serviceGrant(context.actor.principal.subject), basis.source)
          : Promise.resolve(false) };
    },
    /** The two revision values come from one statement snapshot and have distinct meanings. */
    async basis() {
      const result = await pool.query<{ namespace: string; source: string }>(`SELECT n.authority_revision::text AS namespace,
        a.revision::text AS source FROM host_namespaces n CROSS JOIN example_authority a
        WHERE n.namespace_id=$1 AND n.authority_revision=a.namespace_revision AND NOT a.withdrawing`, [namespaceId]);
      return result.rows[0];
    },
    async permits(grant: ExampleGrant, source: string): Promise<boolean> {
      const result = await pool.query(`SELECT FROM example_authority a CROSS JOIN host_namespaces n WHERE NOT a.withdrawing
        AND a.revision=$4::bigint AND n.namespace_id=$5 AND n.authority_revision=a.namespace_revision
        AND EXISTS (${grantExists})`, [...grantKey(grant), source, namespaceId]);
      return result.rowCount === 1;
    },
    /** Refresh the demo service without changing its grants. Existing pending sends still require settlement. */
    async invalidateNamespace(expectedSource: string): Promise<{ namespace: string; source: string }> {
      return withTransaction(pool, async (client) => {
        const ns = await client.query<{ revision: string }>(
          "SELECT authority_revision::text AS revision FROM host_namespaces WHERE namespace_id=$1 FOR UPDATE", [namespaceId]);
        const next = await client.query<{ namespace: string; source: string }>(`UPDATE example_authority
          SET revision=revision+1, namespace_revision=namespace_revision+1, withdrawing=true
          WHERE NOT withdrawing AND revision=$1 AND namespace_revision=$2
          RETURNING namespace_revision::text AS namespace, revision::text AS source`, [expectedSource, ns.rows[0]?.revision]);
        const result = next.rows[0];
        if (!result) throw new Error("Application authority unavailable.");
        await client.query("UPDATE host_namespaces SET authority_revision=$1, updated_at=clock_timestamp() WHERE namespace_id=$2",
          [result.namespace, namespaceId]);
        await client.query("INSERT INTO host_events (topic,kind,revision) VALUES ('authority','revoked',$1)", [result.namespace]);
        return result;
      }, true);
    },
    /** Confirm registration before enqueue. A failed or unknown registration must never authorize a send. */
    async registerSend(grant: ExampleGrant, source: string, activation: ExampleActivation, encodedFrame: string) {
      const id = randomUUID();
      const digest = createHash("sha256").update(encodedFrame).digest();
      const registered = await withTransaction(pool, async (client) => {
        // Serialize the capacity check and registration with both withdrawal and termination cleanup.
        const namespace = await client.query<{ revision: string }>(
          "SELECT authority_revision::text AS revision FROM host_namespaces WHERE namespace_id=$1 FOR SHARE", [namespaceId]);
        const basis = await client.query("SELECT FROM example_authority WHERE revision=$1 AND namespace_revision=$2 AND NOT withdrawing FOR UPDATE",
          [source, namespace.rows[0]?.revision]);
        if (!basis.rowCount) return false;
        if (!(await client.query(activeMember, [...memberKey(activation), namespaceId])).rowCount) return false;
        if (!(await client.query(grantExists, grantKey(grant))).rowCount) return false;
        const inserted = await client.query(`INSERT INTO example_pending_sends
          (delivery_id,host_id,instance_id,member_generation,source_revision,payload_digest)
          SELECT $1,$2,$3,$4,$5,$6 WHERE (SELECT count(*) FROM example_pending_sends)<1024`,
        [id, ...memberKey(activation), source, digest]);
        return inserted.rowCount === 1;
      }, true);
      if (!registered) return undefined;
      let consumed = false;
      return {
        enqueue(write: (frame: string) => boolean): boolean {
          if (consumed) return false;
          consumed = true;
          return write(encodedFrame);
        },
        async settle(): Promise<void> {
          consumed = true;
          await pool.query("DELETE FROM example_pending_sends WHERE delivery_id=$1", [id]);
        },
      };
    },
    /** Starts or resumes a withdrawal of this grant. New admissions close at this transaction's commit. */
    async withdraw(grant: ExampleGrant, expectedSource: string): Promise<string> {
      return withTransaction(pool, async (client) => {
        const ns = await client.query<{ revision: string }>("SELECT authority_revision::text AS revision FROM host_namespaces WHERE namespace_id=$1 FOR UPDATE", [namespaceId]);
        if (!ns.rowCount) throw new Error("Application namespace unavailable.");
        const basis = await client.query<{ revision: string }>("SELECT revision::text FROM example_authority WHERE namespace_revision=$1 FOR UPDATE", [ns.rows[0]?.revision]);
        if (!basis.rowCount) throw new Error("Application namespace basis changed.");
        if (basis.rows[0]?.revision !== expectedSource && (await client.query(grantExists, grantKey(grant))).rowCount) {
          throw new Error("Application grant basis changed.");
        }
        const removed = await client.query("DELETE FROM example_resource_grants WHERE subject=$1 AND incarnation=$2 AND permission=$3", grantKey(grant));
        if (removed.rowCount) {
          await client.query("UPDATE host_namespaces SET authority_revision=authority_revision+1, updated_at=clock_timestamp()");
          await client.query("UPDATE example_authority SET revision=revision+1, namespace_revision=namespace_revision+1, withdrawing=true");
        }
        const revision = await client.query<{ revision: string }>("SELECT revision::text FROM example_authority");
        const result = revision.rows[0]?.revision;
        if (result === undefined) throw new Error("Application authority unavailable.");
        return result;
      }, true);
    },
    /** False means withdrawal is still pending. Retrying this check is safe after a disconnect. */
    async finishWithdrawal(source: string): Promise<boolean> {
      return withTransaction(pool, async (client) => {
        const state = await client.query<{ withdrawing: boolean; revision: string }>(
          `SELECT withdrawing, revision::text FROM example_authority
           WHERE EXISTS (SELECT FROM host_namespaces WHERE namespace_id=$1) FOR UPDATE`, [namespaceId]);
        const row = state.rows[0];
        if (!row || BigInt(row.revision) < BigInt(source)) return false;
        if (!row.withdrawing) return true;
        if ((await client.query("SELECT FROM example_pending_sends LIMIT 1")).rowCount) return false;
        await client.query("UPDATE example_authority SET withdrawing=false");
        return true;
      }, true);
    },
    /** The trusted launcher binds its live child to that child's authenticated membership tuple. */
    superviseActivation(child: ChildProcess, activation: ExampleActivation): () => Promise<void> {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error("A live supervised child is required.");
      const member = memberKey(activation);
      return async () => {
        if (child.exitCode === null && child.signalCode === null) throw new Error("Host termination has not been observed.");
        await withTransaction(pool, async (client) => {
        // First remove admission for this exact generation, including delayed registration commands.
          const ns = await client.query(`SELECT FROM example_authority WHERE EXISTS
          (SELECT FROM host_namespaces WHERE namespace_id=$1) FOR UPDATE`, [namespaceId]);
          if (!ns.rowCount) throw new Error("Application namespace unavailable.");
          await client.query("INSERT INTO example_terminated_activations VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", member);
          await client.query("DELETE FROM example_pending_sends WHERE host_id=$1 AND instance_id=$2 AND member_generation=$3::bigint", member);
        }, true);
      };
    },
  };
}
