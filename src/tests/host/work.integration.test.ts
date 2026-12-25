import { describe, expect, it } from "vitest";
import { mockProvider } from "@sessions/mock";
import type { RuntimeResourceDriver } from "@sessions";
import { actorFor, backupWorker, reviewWorkerKey } from "../../../examples/advanced/host";
import { sessionUri } from "../../../examples/host/support";
import { createCluster, eventually } from "./cluster";

interface Claimed { status: string; lease: { workId: string; attempt: number; leaseToken: string } }
const execution = ({ workId, attempt, leaseToken }: Claimed["lease"]) => ({ workId, attempt, leaseToken });

describe("agents and work across hosts", () => {
  it("routes child work reads and rejects mixed-owner submissions over sockets", async () => {
    const driver: RuntimeResourceDriver = { key: "routing-chat", kind: "chat", version: 1,
      registration: ({ resource }) => ({ route: { origin: resource, targets: [resource] }, externalAuthority: "none" }),
      captureRecoveryInput: () => ({}), ensure: () => Promise.resolve({ metadata: {}, release() {} }),
      restore: () => Promise.resolve({ metadata: {}, release() {} }), destroy: () => Promise.resolve() };
    const cluster = await createCluster(["review-a", "review-b"], { provider: { ...mockProvider, drivers: [driver] } });
    const owner = cluster.node("review-a");
    await owner.provision();
    const child = await owner.createReviewChat("ahp-chat:/routing-child", driver);
    const local = sessionUri("routing-local");
    const peer = await cluster.peer("review-b", "senior");
    await peer.call("createSession", { channel: local });
    const result = await peer.call<{ items: unknown[] }>("x-ahp/work/subscribe", { version: 1, resource: { kind: child.kind, id: child.id, instanceId: child.instanceId } });
    expect(result.items).toEqual([]);
    expect(cluster.node("review-b").host.routingStats().links).toBe(1);
    const ownerPeer = await cluster.peer("review-a", "senior");
    const ownerSession = sessionUri("review");
    const list = async (client: typeof peer, id: string): Promise<unknown[]> => (await client.call<{ items: unknown[] }>(
      "x-ahp/work/list", { version: 1, session: { kind: "session", id } },
    )).items;
    const beforeOwner = await list(ownerPeer, ownerSession);
    const beforeLocal = await list(peer, local);
    const reply = await peer.request("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "mixed-owner", input: {},
      scope: [{ resource: { kind: child.kind, id: child.id }, include: true }, { resource: { kind: "session", id: local }, include: true }] });
    expect(reply.error).toEqual({ code: -32602, message: "Request rejected" });
    expect(await list(ownerPeer, ownerSession)).toEqual(beforeOwner);
    expect(await list(peer, local)).toEqual(beforeLocal);
  });
  it("H8-01 H8-04 H8-08 H5-01 lets a worker connected to one host claim and settle work owned by another", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const scope = [{ resource: { kind: "session", id: alpha }, include: true }];
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("createSession", { channel: alpha });

    // The worker's only socket is on review-b. The session, its work and its policy live on review-a.
    const worker = await cluster.peer("review-b", "junior", "worker");
    const registered = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const manager = await cluster.peer("review-b", "pm", "manager");
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "cross-host-review", kind: "code.review", input: { topic: "release" },
      targetAgentId: registered.agentId, scope });
    // The same immutable intent is idempotent through a different ingress.
    const managerOnA = await cluster.peer("review-a", "pm", "manager-a");
    const replay = await managerOnA.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "cross-host-review", kind: "code.review", input: { topic: "release" },
      targetAgentId: registered.agentId, scope });
    expect(replay.workId).toBe(job.workId);
    // A worker has no submit permission wherever it connects.
    expect((await worker.request("x-ahp/work/submit", { version: 1, requestKey: "worker-submit", kind: "code.review", input: {}, scope })).error).toBeDefined();

    const claimed = await worker.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } });
    expect(claimed.status).toBe("claimed");
    expect(claimed.lease.workId).toBe(job.workId);
    // The remote live worker is present on the owner through its relayed connection, not "disconnected".
    expect(cluster.node("review-a").host.work).toBeDefined();
    // A copied lease confers nothing on another caller, on either host.
    for (const thief of [manager, managerOnA]) {
      expect((await thief.request("x-ahp/work/complete", { version: 1, ...execution(claimed.lease), result: { stolen: true } })).error).toBeDefined();
    }
    expect((await worker.request("x-ahp/work/complete", { version: 1, ...execution(claimed.lease), leaseToken: "00000000-0000-4000-8000-000000000000", result: {} })).error).toBeDefined();
    expect(await worker.call("x-ahp/work/complete", { version: 1, ...execution(claimed.lease), result: { reviewed: true } })).toBeNull();
    const detail = await senior.call<{ work: { status: string; id: string } | null }>("x-ahp/work/get", { version: 1, workId: job.workId });
    expect(detail.work?.status).toBe("completed");
    // The submitter cannot read the owner's work detail through any ingress.
    expect((await manager.call<{ work: unknown }>("x-ahp/work/get", { version: 1, workId: job.workId })).work).toBeNull();
    // A settled attempt cannot settle again.
    expect((await worker.request("x-ahp/work/complete", { version: 1, ...execution(claimed.lease), result: { again: true } })).error).toBeDefined();
  });

  it("DH07-04 refuses a replaced registration's lease without changing owner-visible work", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const owner = await cluster.peer("review-b", "senior");
    await owner.call("createSession", { channel: alpha });
    const manager = await cluster.peer("review-a", "pm");
    const first = await cluster.peer("review-a", "junior", "worker-1");
    const registered = await first.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "registration-replaced", kind: "code.review", input: {},
      targetAgentId: registered.agentId, scope: [{ resource: { kind: "session", id: alpha }, include: true }] });
    await manager.call("x-ahp/work/submit", { version: 1, requestKey: "registration-current", kind: "code.review", input: {},
      targetAgentId: registered.agentId, scope: [{ resource: { kind: "session", id: alpha }, include: true }] });
    const lease = (await first.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } })).lease;
    await first.close();
    const second = await cluster.peer("review-b", "junior", "worker-2");
    const rebound = await second.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    expect(rebound.agentId).toBe(registered.agentId);
    const read = () => owner.call("x-ahp/work/get", { version: 1, workId: job.workId });
    const before = await read();
    for (const [method, extra] of [["x-ahp/work/renew", {}], ["x-ahp/work/complete", { result: { stolen: true } }]] as const) {
      const reply = await second.request(method, { version: 1, ...execution(lease), ...extra });
      expect(reply.error).toEqual({ code: method === "x-ahp/work/renew" ? -32600 : -32602, message: "Request rejected" });
      expect(await read()).toEqual(before);
    }
    const fresh = await second.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } });
    expect(fresh.status).toBe("claimed");
    expect(fresh.lease.workId).not.toBe(lease.workId);
  });

  it.each(["review-a", "review-b"])("DH07-04 refuses another registered agent's copied lease through %s", async (attackerHost) => {
    const cluster = await createCluster(["review-a", "review-b"], { secondAgent: true });
    const alpha = sessionUri("alpha");
    const owner = await cluster.peer("review-b", "senior");
    await owner.call("createSession", { channel: alpha });
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const registered = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "copied-lease", kind: "code.review", input: {},
      targetAgentId: registered.agentId, scope: [{ resource: { kind: "session", id: alpha }, include: true }] });
    const lease = (await worker.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } })).lease;
    const thief = await cluster.peer(attackerHost, "backup");
    const other = await thief.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: backupWorker.agentKey });
    expect(other.agentId).not.toBe(registered.agentId);
    const read = () => owner.call("x-ahp/work/get", { version: 1, workId: job.workId });
    const before = await read();
    for (const [method, extra, code] of [["x-ahp/work/renew", {}, -32600], ["x-ahp/work/complete", { result: { stolen: true } }, -32602]] as const) {
      const reply = await thief.request(method, { version: 1, ...execution(lease), ...extra });
      expect(reply.error).toEqual({ code, message: "Request rejected" });
      expect(await read()).toEqual(before);
    }
    const output = await thief.request("x-ahp/work/updateData", { version: 1, workId: job.workId, execution: execution(lease),
      expectedDataRevision: "1", data: { stolen: true } });
    expect(output.error).toEqual({ code: -32602, message: "Request rejected" });
    expect(await read()).toEqual(before);
    expect(await worker.call("x-ahp/work/complete", { version: 1, ...execution(lease), result: { reviewed: true } })).toBeNull();
  });

  it("DH07-04 keeps caller and executor distinct after ownership transfer", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("transfer-work");
    const owner = await cluster.peer("review-b", "senior");
    await owner.call("createSession", { channel: alpha });
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "transfer-work", kind: "code.review", input: {},
      targetAgentId: agentId, scope: [{ resource: { kind: "session", id: alpha }, include: true }] });
    const lease = (await worker.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } })).lease;
    await cluster.node("review-b").host.transferSession(alpha, "review-a");
    await eventually(() => cluster.node("review-a").host.sessions.getSessionSnapshot(alpha), "transferred session restored");
    const newOwner = cluster.node("review-a");
    const resource = newOwner.host.sessions.authorization?.getResource(alpha);
    if (!resource) throw new Error("Missing transferred session resource");
    const workPolicy = { id: "example.review-work", revision: 1 };
    newOwner.registry.installBinding({ id: "transfer-submitter-read", actor: actorFor("pm"), scope: resource, roles: ["work-read"],
      policies: [workPolicy], revision: 1, authority: { kind: "host-policy", policy: workPolicy } });
    const observer = await cluster.peer("review-a", "senior", "new-owner-observer");
    const read = () => observer.call("x-ahp/work/get", { version: 1, workId: job.workId });
    const before = await read();
    expect((await manager.request("x-ahp/work/complete", { version: 1, ...execution(lease), result: { stolen: true } })).error)
      .toEqual({ code: -32602, message: "Request rejected" });
    expect(await read()).toEqual(before);
    expect(await worker.call("x-ahp/work/complete", { version: 1, ...execution(lease), result: { reviewed: true } })).toBeNull();
    expect(await read()).toMatchObject({ work: { status: "completed", result: { reviewed: true } } });
    const callerResult = await manager.request("x-ahp/work/get", { version: 1, workId: job.workId });
    expect(callerResult.result).toMatchObject({ work: { status: "completed", result: { reviewed: true } } });
    expect(manager.frames.filter((frame) => frame.id === callerResult.id && frame.result !== undefined)).toHaveLength(1);
    expect((await worker.request("x-ahp/work/complete", { version: 1, ...execution(lease), result: { reviewed: true } })).error)
      .toEqual({ code: -32602, message: "Request rejected" });
    expect(await read()).toMatchObject({ work: { status: "completed", result: { reviewed: true } } });
  });

  it("H8-01 H8-03 fences an agent's earlier execution generation when it binds on another host", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const scope = [{ resource: { kind: "session", id: alpha }, include: true }];
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("createSession", { channel: alpha });
    const manager = await cluster.peer("review-a", "pm");
    const first = await cluster.peer("review-b", "junior", "worker-1");
    const registered = await first.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    for (const requestKey of ["one", "two"]) {
      await manager.call("x-ahp/work/submit", { version: 1, requestKey, kind: "code.review", input: {}, targetAgentId: registered.agentId, scope });
    }
    const lease = (await first.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } })).lease;
    // The same agent identity binds again, this time directly on the owning host.
    await first.close();
    const second = await cluster.peer("review-a", "junior", "worker-2");
    const rebound = await second.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    expect(rebound.agentId).toBe(registered.agentId);
    // The earlier generation's lease can no longer be settled, even with its exact token.
    expect((await second.request("x-ahp/work/complete", { version: 1, ...execution(lease), result: {} })).error).toBeDefined();
    const next = await second.call<Claimed>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: alpha } });
    expect(next.status).toBe("claimed");
    expect(next.lease.workId).not.toBe(lease.workId);
    expect(await second.call("x-ahp/work/complete", { version: 1, ...execution(next.lease), result: { done: true } })).toBeNull();
  });
});
