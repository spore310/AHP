import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws";
import { describe, expect, it, vi } from "vitest";
import { connectToolClient, type ToolClient } from "@tool/client";
import { channel, clientTool, demoProof, selector } from "../../../examples/advanced/host";
import { createCluster, eventually, onCleanup } from "./cluster";
import { createGates, gatedLinks } from "./instrument";

const providerEffect = vi.hoisted(() => ({ count: 0, callIds: [] as string[], release: undefined as Promise<void> | undefined }));
vi.mock("@application", async (importOriginal) => {
  const original = await importOriginal<typeof import("@application")>();
  return { ...original, createInMemoryEchoRegistration: () => {
    const registration = original.createInMemoryEchoRegistration();
    return { ...registration, action: { ...registration.action, create: () => {
      const action = registration.action.create();
      return { async execute(...args: Parameters<typeof action.execute>) {
        providerEffect.count += 1;
        providerEffect.callIds.push(args[1].callId);
        await providerEffect.release;
        return action.execute(...args);
      } };
    } } };
  } };
});

describe("tools across hosts", () => {
  it("T46 does not repeat a provider effect after a caller loses its result", async () => {
    providerEffect.count = 0;
    providerEffect.callIds = [];
    const finish = Promise.withResolvers<undefined>();
    providerEffect.release = finish.promise;
    const gates = createGates();
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const owner = await cluster.start("review-b");
    const endpoint = cluster.endpoints.get("review-a");
    if (!endpoint) throw new Error("Missing ingress endpoint");
    await cluster.start("review-a", { routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint, connect: gatedLinks(gates) } });
    onCleanup(() => {
      finish.resolve(undefined);
      providerEffect.release = undefined;
      gates.releaseAll();
      return Promise.resolve();
    });
    await owner.provision();
    const caller = await cluster.peer("review-a", "senior", "lost-result-caller");
    await caller.call("x-ahp/tools/capabilities", { version: 1 });
    await caller.call("subscribe", { channel });
    const receipt = await caller.call<{ status: string; callId: string }>("x-ahp/tools/dispatch", { version: 1, channel,
      contract: selector(owner.serverTool.definition), input: { text: "external-effect" } });
    expect(receipt.status).toBe("accepted");
    try {
      await eventually(() => providerEffect.count === 1 ? true : undefined, "provider effect committed");
      expect(providerEffect.callIds).toEqual([receipt.callId]);
      expect(owner.host.toolExecutionStats().active).toBe(1);
      finish.resolve(undefined);
      await eventually(() => owner.host.toolExecutionStats().active === 0 ? true : undefined, "provider execution settled");
      const hold = gates.hold("reply:x-ahp/tools/status");
      const pending = caller.request("x-ahp/tools/status", { version: 1, callId: receipt.callId });
      await hold.reached;
      await caller.close();
      hold.release();
      await pending;
      expect(caller.frames.filter((frame) => JSON.stringify(frame).includes("external-effect"))).toHaveLength(0);
      const replacement = await cluster.peer("review-a", "senior", "lost-result-reconnected");
      await replacement.call("x-ahp/tools/capabilities", { version: 1 });
      const status = await replacement.request("x-ahp/tools/status", { version: 1, callId: receipt.callId });
      expect(status.result).toEqual({ version: 1, status: "unavailable" });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(providerEffect.count).toBe(1);
      expect(providerEffect.callIds).toEqual([receipt.callId]);
      expect(owner.host.toolExecutionStats()).toMatchObject({ active: 0, draining: 0 });
      await expect(owner.host.stop()).resolves.toBeUndefined();
    } finally {
      finish.resolve(undefined);
      gates.releaseAll();
    }
  }, 15_000);
  it("DH07-05 retains remote execution accounting after the caller disconnects", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-b");
    await owner.provision();
    const connect = async (hostId: string, subject: string): Promise<ToolClient> => {
      const transport = await WebSocketTransport.connect(cluster.url(hostId), { protocols: `demo-${subject}` });
      const client = await connectToolClient({ transport, ownership: "owned" }, { clientId: `${subject}@${hostId}`, protocolVersions: ["1.0.0"] });
      onCleanup(() => client.shutdown());
      return client;
    };
    const executor = await connect("review-a", "junior");
    const caller = await connect("review-a", "senior");
    await executor.connection.protocol.subscribe(channel);
    owner.allowClientExecutor("junior", clientTool);
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<{ value: string }>();
    await executor.joinSession(channel, [{ definition: clientTool, execute: () => {
      started.resolve(undefined);
      return finish.promise;
    } }]);
    await caller.connection.protocol.subscribe(channel);
    const receipt = await caller.dispatchTool(channel, selector(clientTool), {});
    if (receipt.status !== "challenge-required") throw new Error("expected a challenge");
    const resumed = await caller.resumeTool(receipt.continuationId, demoProof);
    expect(resumed.status).toBe("accepted");
    try {
      await started.promise;
      expect(owner.host.toolExecutionStats().active).toBe(1);
      await caller.shutdown();
      await eventually(() => owner.host.toolExecutionStats().draining > 0 ? true : undefined, "remote execution draining", 1_000);
      expect(owner.host.toolExecutionStats()).toMatchObject({ active: 1, draining: 1 });
      const failure = await owner.host.stop().then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(String((failure as AggregateError).errors)).toContain("1 unresolved provider or remote tool execution(s).");
    } finally {
      finish.resolve({ value: "late result" });
    }
  }, 20_000);
  it("H8-06 H8-07 H6-11 runs a client-executed tool whose caller, executor and session owner are on different hosts", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"]);
    const owner = cluster.node("review-a");
    // The session, its policy and its tool assignments live on review-a only.
    await owner.provision();
    const connect = async (hostId: string, subject: string): Promise<ToolClient> => {
      const transport = await WebSocketTransport.connect(cluster.url(hostId), { protocols: `demo-${subject}` });
      const client = await connectToolClient({ transport, ownership: "owned" }, { clientId: `${subject}@${hostId}`, protocolVersions: ["1.0.0"] });
      onCleanup(() => client.shutdown());
      return client;
    };
    // The executor's only socket is on review-b and the caller's is on review-c.
    const executor = await connect("review-b", "junior");
    const caller = await connect("review-c", "senior");
    await executor.connection.protocol.subscribe(channel);
    // The owner authorizes the executor it authenticated on the relayed connection, by its own connection identity.
    owner.allowClientExecutor("junior", clientTool);
    let executions = 0;
    await executor.joinSession(channel, [{ definition: clientTool, execute: () => {
      executions += 1;
      return { value: "Inspected across hosts" };
    } }]);
    await caller.connection.protocol.subscribe(channel);

    const receipt = await caller.dispatchTool(channel, selector(clientTool), {});
    expect(receipt.status).toBe("challenge-required");
    if (receipt.status !== "challenge-required") throw new Error("expected a challenge");
    // Nothing ran before the challenge was resolved, and a wrong proof is refused by the owner.
    expect(executions).toBe(0);
    expect((await caller.resumeTool(receipt.continuationId, "wrong-proof")).status).not.toBe("accepted");
    expect(executions).toBe(0);
    const second = await caller.dispatchTool(channel, selector(clientTool), {});
    if (second.status !== "challenge-required") throw new Error("expected a challenge");
    expect((await caller.resumeTool(second.continuationId, demoProof)).status).toBe("accepted");
    const completed = await eventually(async () => {
      const status = await caller.statusTool(second.callId);
      return status.status === "completed" ? status : undefined;
    }, "tool completion");
    expect(completed.output).toEqual({ value: "Inspected across hosts" });
    expect(executions).toBe(1);
    // An observer on another host has no invoke assignment: the owner denies it and nothing runs.
    const observer = await connect("review-c", "observer");
    await observer.connection.protocol.subscribe(channel);
    expect((await observer.dispatchTool(channel, selector(clientTool), {})).status).toBe("denied");
    expect(executions).toBe(1);
    // The call was served by the owner alone; the other hosts only relayed frames.
    expect(owner.host.toolExecutionStats().active).toBe(0);
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(channel)).toBeUndefined();
    expect(cluster.node("review-c").host.sessions.getSessionSnapshot(channel)).toBeUndefined();
    // When the executor disconnects, its pending capacity on the owner is released.
    await executor.shutdown();
    await eventually(() => cluster.node("review-b").host.routingStats().connections === 0 ? true : undefined, "executor route released");
    const afterDisconnect = await caller.dispatchTool(channel, selector(clientTool), {});
    if (afterDisconnect.status === "challenge-required") {
      await caller.resumeTool(afterDisconnect.continuationId, demoProof);
      await eventually(async () => (await caller.statusTool(afterDisconnect.callId)).status !== "running" ? true : undefined, "call without an executor settles");
    }
    expect(executions).toBe(1);
  });
});
