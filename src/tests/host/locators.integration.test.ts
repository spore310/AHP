import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { describe, expect, it } from "vitest";
import { connectToolClient } from "@tool/client";
import { channel, clientTool, demoProof, reviewWorkerKey, selector } from "../../../examples/advanced/host";
import { createCluster, eventually, onCleanup } from "./cluster";

/*
 * Router-recognized fields without an independently usable public locator:
 * | Field | Why |
 * | route.origin | The tool invoke shape is host-to-executor (src/tool/helpers/protocol/types.ts:66); public dispatch requires channel. |
 * | work.workId | Public tool dispatch requires channel (src/tool/helpers/protocol/types.ts:50), which router.ts:158 checks first. |
 * Mixed-owner submission and owner-side unchanged lists: work.integration.test.ts, first test.
 */

describe("public work locators through a non-owner", () => {
  it.each(["session", "resource", "scope", "workId"] as const)("routes %s to the owner", async (shape) => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const senior = await cluster.peer("review-b", "senior");
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const resource = { kind: "session", id: channel };
    const scope = [{ resource, include: true }];
    const submitted = await manager.call<{ workId: string }>("x-ahp/work/submit", {
      version: 1, requestKey: `locator-${shape}`, kind: "code.review", input: {}, targetAgentId: agentId, scope,
    });
    const list = () => senior.call<{ items: { id: string }[] }>("x-ahp/work/list", { version: 1, session: resource });
    expect((await list()).items.map((item) => item.id)).toContain(submitted.workId);
    const caller = await cluster.peer("review-a", "senior");
    if (shape === "session") {
      const page = await caller.call<{ items: { id: string }[] }>("x-ahp/work/list", { version: 1, session: resource });
      expect(page.items.map((item) => item.id)).toContain(submitted.workId);
    } else if (shape === "resource") {
      const page = await caller.call<{ items: { id: string }[] }>("x-ahp/work/subscribe", { version: 1, resource });
      expect(page.items).toEqual([]);
    } else if (shape === "scope") {
      const next = await manager.call<{ workId: string }>("x-ahp/work/submit", {
        version: 1, requestKey: "locator-scope-second", kind: "code.review", input: {}, targetAgentId: agentId, scope,
      });
      expect((await list()).items.map((item) => item.id)).toContain(next.workId);
    } else {
      const detail = await caller.call<{ work: { id: string } }>("x-ahp/work/get", { version: 1, workId: submitted.workId });
      expect(detail.work.id).toBe(submitted.workId);
    }
    expect((await list()).items.map((item) => item.id)).toContain(submitted.workId);
  });

  it.each([
    ["session", "x-ahp/work/list", { session: { kind: "session", id: "ahp-session:/forged" } }],
    ["resource", "x-ahp/work/subscribe", { resource: { kind: "session", id: "ahp-session:/forged" } }],
    ["announceTo", "x-ahp/work/list", { announceTo: { kind: "session", id: "ahp-session:/forged" } }],
  ])("rejects forged %s without changing owner state", async (_shape, method, params) => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const caller = await cluster.peer("review-a", "senior");
    const before = owner.host.sessions.getSessionSnapshot(channel);
    const reply = await caller.request(method, { version: 1, ...params });
    expect(reply.error).toEqual({ code: -32602, message: "Request rejected" });
    expect(owner.host.sessions.getSessionSnapshot(channel)).toEqual(before);
  });

  it.each(["session", "scope", "workId"] as const)("refuses the retired %s locator without affecting live work", async (shape) => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const senior = await cluster.peer("review-b", "senior");
    const retired = "ahp-session:/retired-locator";
    await senior.call("createSession", { channel: retired });
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const resource = { kind: "session", id: retired };
    const scope = [{ resource, include: true }];
    const { workId } = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "retire", input: {}, targetAgentId: agentId, scope });
    const reference = owner.host.sessions.authorization?.getResource(retired);
    if (reference === undefined) throw new Error("retired fixture resource missing");
    expect(await owner.host.sessions.authorization?.disposeSession(reference)).toBe(true);
    const reader = await cluster.peer("review-b", "senior", "owner-after-retirement");
    const caller = await cluster.peer("review-a", shape === "scope" ? "pm" : "senior", "caller-after-retirement");
    const list = () => reader.call("x-ahp/work/list", { version: 1, session: { kind: "session", id: channel } });
    const before = await list();
    const reply = shape === "session"
      ? await caller.request("x-ahp/work/list", { version: 1, session: resource })
      : shape === "scope"
        ? await caller.request("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "retired", input: {}, scope })
        : await caller.request("x-ahp/work/get", { version: 1, workId });
    if (shape === "workId") expect(reply.result).toEqual({ version: 1, work: null });
    else expect(reply.error).toEqual({ code: -32602, message: "Request rejected" });
    expect(await list()).toEqual(before);
    expect(owner.host.sessions.getSessionSnapshot(retired)).toBeUndefined();
  });

  it("routes a session channel subscription and delivers its owner's title update once", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const subscriber = await cluster.peer("review-a", "senior");
    const writer = await cluster.peer("review-b", "senior");
    await subscriber.call("subscribe", { channel });
    await writer.call("subscribe", { channel });
    writer.notify("dispatchAction", { channel, clientSeq: 1, action: { type: "session/titleChanged", title: "owner update" } });
    await subscriber.wait(() => subscriber.actions(channel).find((entry) => entry.action.title === "owner update"), 5_000, "owner title update");
    expect(owner.host.sessions.getSessionSnapshot(channel)?.state.title).toBe("owner update");
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(subscriber.actions(channel).filter((entry) => entry.action.title === "owner update")).toHaveLength(1);
  });

  it.each(["session list", "work read"] as const)("denies %s to a caller without permission", async (shape) => {
    const cluster = await createCluster(["review-a", "review-b"]);
    await cluster.node("review-b").provision();
    const senior = await cluster.peer("review-b", "senior");
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const resource = { kind: "session", id: channel };
    const { workId } = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "permission", input: {},
      targetAgentId: agentId, scope: [{ resource, include: true }] });
    const list = () => senior.call<{ items: { id: string }[] }>("x-ahp/work/list", { version: 1, session: resource });
    const before = await list();
    expect(before.items.map((item) => item.id)).toContain(workId);
    const owner = cluster.node("review-b");
    const reference = owner.host.sessions.authorization?.getResource(channel);
    if (reference === undefined) throw new Error("permission fixture resource missing");
    expect(owner.removeReviewBinding(reference, "observer")).toBe(true);
    const denied = await cluster.peer("review-a", "observer");
    const reply = shape === "session list"
      ? await denied.request("x-ahp/work/list", { version: 1, session: resource })
      : await denied.request("x-ahp/work/get", { version: 1, workId });
    expect(reply.error).toBeUndefined();
    if (shape === "session list") expect(reply.result).toEqual({ version: 1, items: [] });
    else expect(reply.result).toEqual({ version: 1, work: null });
    expect(await list()).toEqual(before);
  });

  it("denies work submission to a caller without permission", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    await cluster.node("review-b").provision();
    const senior = await cluster.peer("review-b", "senior");
    const worker = await cluster.peer("review-a", "junior");
    const resource = { kind: "session", id: channel };
    const list = () => senior.call<{ items: unknown[] }>("x-ahp/work/list", { version: 1, session: resource });
    const before = await list();
    const reply = await worker.request("x-ahp/work/submit", { version: 1, kind: "code.review", requestKey: "denied", input: {},
      scope: [{ resource, include: true }] });
    expect(reply.error).toEqual({ code: -32602, message: "Request rejected" });
    expect(await list()).toEqual(before);
  });

  it("delivers one completed tool status through the non-owner and settles on both hosts", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const transport = await WebSocketTransport.connect(cluster.url("review-b"), { protocols: "demo-junior" });
    const executor = await connectToolClient({ transport, ownership: "owned" }, { clientId: "executor", protocolVersions: ["1.0.0"] });
    onCleanup(() => executor.shutdown());
    await executor.connection.protocol.subscribe(channel);
    owner.allowClientExecutor("junior", clientTool);
    let executions = 0;
    await executor.joinSession(channel, [{ definition: clientTool, execute: () => {
      executions++;
      return { value: "one result" };
    } }]);
    const caller = await cluster.peer("review-a", "senior");
    await caller.call("x-ahp/tools/capabilities", { version: 1 });
    await caller.call("subscribe", { channel });
    const receipt = await caller.call<{ status: string; callId: string; continuationId: string }>("x-ahp/tools/dispatch", {
      version: 1, channel, contract: selector(clientTool), input: {},
    });
    expect(receipt.status).toBe("challenge-required");
    expect(await caller.call("x-ahp/tools/resume", { version: 1, continuationId: receipt.continuationId, proofRef: demoProof }))
      .toEqual({ version: 1, status: "accepted", callId: receipt.callId });
    await eventually(() => executions === 1 && owner.host.toolExecutionStats().active === 0 ? true : undefined, "tool settlement");
    const status = await caller.request("x-ahp/tools/status", { version: 1, callId: receipt.callId });
    expect(status.result).toEqual({ version: 1, status: "completed", callId: receipt.callId, output: { value: "one result" } });
    await caller.call("x-ahp/tools/capabilities", { version: 1 });
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    expect(caller.frames.filter((frame) => frame.id === status.id)).toHaveLength(1);
    expect(executions).toBe(1);
    for (const hostId of ["review-a", "review-b"]) expect(cluster.node(hostId).host.toolExecutionStats()).toMatchObject({ active: 0, draining: 0 });
  });

  it("does not treat an unrecognized destination field as authority on the ingress", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const ingress = cluster.node("review-a");
    const caller = await cluster.peer("review-a", "senior");
    const ownerReader = await cluster.peer("review-b", "senior");
    const local = "ahp-session:/local-unrouted";
    await caller.call("createSession", { channel: local });
    const list = (peer: typeof caller, id: string) => peer.call("x-ahp/work/list", { version: 1, session: { kind: "session", id } });
    const ownerWork = await list(ownerReader, channel);
    const ingressWork = await list(caller, local);
    const ownerBefore = owner.host.sessions.getSessionSnapshot(channel);
    const ingressBefore = ingress.host.sessions.getSessionSnapshot(local);
    const reply = await caller.request("x-ahp/work/list", { version: 1, destination: { kind: "session", id: channel } });
    expect(reply.error).toEqual({ code: -32602, message: "Invalid params" });
    expect(ingress.host.sessions.getSessionSnapshot(local)).toEqual(ingressBefore);
    expect(owner.host.sessions.getSessionSnapshot(channel)).toEqual(ownerBefore);
    expect(await list(caller, local)).toEqual(ingressWork);
    expect(await list(ownerReader, channel)).toEqual(ownerWork);
  });
});
