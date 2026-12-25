import { createHash } from "node:crypto";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import type { JsonRpcHandler, WebSocketConnectionContext } from "@websocket/types";
import { bindDigest, createHostAdmission, generateHostCredential } from "@host";
import { parseUnknownJson } from "@jsonrpc";
import { createExampleNode, sessionUri } from "../../../examples/host/support";
import { reviewWorkerKey } from "../../../examples/advanced/host";
import { createCluster, eventually, onCleanup, type Cluster } from "./cluster";
import { createGates } from "./instrument";

const captured = vi.hoisted(() => ({ context: undefined as WebSocketConnectionContext | undefined, failUnsubscribe: false, refuseRelaySetup: false }));
vi.mock("@websocket/helpers/server", async (importOriginal) => {
  const original = await importOriginal<typeof import("@websocket/helpers/server")>();
  return { ...original, createWebSocketServer: (options: Parameters<typeof original.createWebSocketServer>[0]) => {
    const setup = options.connectionSetup;
    return original.createWebSocketServer({
      ...options, ...(setup === undefined
        ? {}
        : { connectionSetup: { ...setup, prepare(input) {
            if (captured.refuseRelaySetup && input.handshake.headers["x-ahp-host-proof"] !== undefined) return Promise.resolve(undefined);
            return setup.prepare(input);
          } } }), onConnection(context) {
        captured.context = context;
        options.onConnection?.(context);
      },
    });
  } };
});
vi.mock("@websocket/helpers/ahp", async (importOriginal) => {
  const original = await importOriginal<typeof import("@websocket/helpers/ahp")>();
  return { ...original, createAHPBinding: (...args: Parameters<typeof original.createAHPBinding>) => {
    const binding = original.createAHPBinding(...args);
    const unsubscribe = binding.handlers.unsubscribe;
    if (unsubscribe === undefined) throw new Error("missing unsubscribe handler");
    const scripted: JsonRpcHandler = (params, context, invocation) => {
      if (captured.failUnsubscribe) throw new Error("scripted unsubscribe failure");
      return unsubscribe(params, context, invocation);
    };
    return { ...binding, handlers: { ...binding.handlers, unsubscribe: scripted } };
  } };
});

const PROOF = "x-ahp-host-proof";
const FORWARDED = "x-ahp-host-forwarded";
const forwardedFor = (subject: string, extra: Record<string, unknown> = {}): string =>
  Buffer.from(JSON.stringify({ v: 1, hop: 1, headers: { "sec-websocket-protocol": `demo-${subject}` }, ...extra })).toString("base64url");

/** Dials the internal endpoint directly, as a hostile or stale member would. */
function dial(endpoint: string, headers: Record<string, string>): Promise<{ accepted: boolean; code?: number; socket?: WebSocket }> {
  return new Promise((resolve) => {
    const socket = new WebSocket(endpoint, { headers });
    onCleanup(() => {
      socket.terminate();
      return Promise.resolve();
    });
    let settled = false;
    const finish = (result: { accepted: boolean; code?: number; socket?: WebSocket }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    socket.on("error", () => {
      finish({ accepted: false });
    });
    socket.on("unexpected-response", (_request, response) => {
      finish({ accepted: false, code: response.statusCode ?? 0 });
    });
    socket.on("close", (code) => {
      finish({ accepted: false, code });
    });
    socket.on("open", () => {
      // An accepted relay answers initialize. A refused one is closed by the server instead.
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { channel: "ahp-root://", clientId: "probe", protocolVersions: ["1.0.0"] } }));
    });
    socket.on("message", () => {
      finish({ accepted: true, socket });
    });
  });
}
const frameToText = (data: WebSocket.RawData): string => {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
};
const rpc = (socket: WebSocket, id: number, method: string, params: unknown): Promise<{ result?: unknown; error?: { code: number; message: string } }> => new Promise((resolve) => {
  const listen = (data: WebSocket.RawData): void => {
    const frame = parseUnknownJson(frameToText(data)) as { id?: number; result?: unknown; error?: { code: number; message: string } };
    if (frame.id !== id) return;
    socket.off("message", listen);
    resolve(frame);
  };
  socket.on("message", listen);
  socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
});

function memberB(cluster: Cluster) {
  const credential = cluster.membership.credentials.get("review-b");
  if (!credential) throw new Error("fixture");
  const admission = createHostAdmission({ hostId: "review-b", policy: cluster.membership.policy, credential });
  const status = cluster.node("review-b").host.status();
  const sign = (forwarded: string, overrides: Partial<{ audience: string; generation: string; instanceId: string }> = {}): string => admission.sign({
    instanceId: overrides.instanceId ?? status.instanceId ?? "", generation: overrides.generation ?? status.generation ?? "",
    audience: overrides.audience ?? "review-a", purpose: "relay", bind: bindDigest(forwarded) });
  return { admission, sign, credential };
}

describe("internal host endpoint", () => {
  it("DH07-04 refuses work frames from a host proof without an application caller", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const channel = sessionUri("host-proof-work");
    const owner = await cluster.peer("review-a", "senior");
    await owner.call("createSession", { channel });
    const manager = await cluster.peer("review-a", "pm");
    const worker = await cluster.peer("review-a", "junior");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const scope = [{ resource: { kind: "session", id: channel }, include: true }];
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "host-proof", kind: "code.review", input: {}, targetAgentId: agentId, scope });
    const { lease } = await worker.call<{ lease: { workId: string; attempt: number; leaseToken: string } }>("x-ahp/work/claim", { version: 1, session: { kind: "session", id: channel } });
    const read = () => owner.call("x-ahp/work/list", { version: 1, session: { kind: "session", id: channel } });
    const before = await read();
    const forwarded = forwardedFor("senior");
    const socket = new WebSocket(cluster.endpoints.get("review-a") ?? "", { headers: { [PROOF]: memberB(cluster).sign(forwarded) } });
    onCleanup(() => {
      socket.terminate();
      return Promise.resolve();
    });
    const frames: string[] = [];
    socket.on("message", (data) => {
      frames.push(frameToText(data));
    });
    const closed = new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", resolve);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "x-ahp/work/submit", params: { version: 1, requestKey: "forged", kind: "code.review", input: {}, targetAgentId: agentId, scope } }));
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "x-ahp/work/complete", params: { version: 1, ...lease, result: { stolen: true } } }));
    expect(await closed).toBe(1008);
    expect(frames).toEqual([]);
    expect(await read()).toEqual(before);
    expect((await owner.call<{ work: { status: string } }>("x-ahp/work/get", { version: 1, workId: job.workId })).work.status).toBe("leased");
  });

  it("DH03-09 refuses a proof for another purpose before accepting a relay", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const forwarded = forwardedFor("senior");
    const { admission } = memberB(cluster);
    const { instanceId, generation } = cluster.node("review-b").host.status();
    const proof = admission.sign({ instanceId: instanceId ?? "", generation: generation ?? "", audience: "review-a", purpose: "probe", bind: bindDigest(forwarded) });
    captured.context = undefined;
    expect((await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: proof, [FORWARDED]: forwarded })).accepted).toBe(false);
    expect(captured.context).toBeUndefined();
  });
  it("DH03-09 does not forward a relayed request to a second owner", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"]);
    const owner = await cluster.peer("review-c", "senior");
    const channel = sessionUri("no-second-hop");
    await owner.call("createSession", { channel });
    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket) throw new Error("Expected relay connection");
    expect((await rpc(socket, 2, "subscribe", { channel })).error).toBeDefined();
    expect(cluster.node("review-a").host.routingStats().links).toBe(0);
  });
  it("DH03-09 refuses oversized forwarded headers and relay frames", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const endpoint = cluster.endpoints.get("review-a") ?? "";
    const oversized = "a".repeat(8_193);
    captured.context = undefined;
    expect((await dial(endpoint, { [PROOF]: memberB(cluster).sign(oversized), [FORWARDED]: oversized })).accepted).toBe(false);
    expect(captured.context).toBeUndefined();
    const forwarded = forwardedFor("senior");
    const socket = (await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket) throw new Error("Expected relay connection");
    const closed = new Promise<number>((resolve) => socket.once("close", resolve));
    socket.send("a".repeat(1_048_577));
    expect(await closed).toBe(1009);
  });
  it("reports route unavailable when the owner refuses relayed caller setup", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = await cluster.peer("review-a", "senior");
    const ingress = await cluster.peer("review-b", "senior");
    const channel = sessionUri("refused-relay-setup");
    await owner.call("createSession", { channel });
    captured.refuseRelaySetup = true;
    try {
      const reply = await ingress.request("subscribe", { channel });
      expect(reply.error).toEqual({ code: -32603, message: "Routed request unavailable" });
    } finally {
      captured.refuseRelaySetup = false;
    }
  });
  it("acknowledges owner unsubscribe only after the public handler succeeds", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = await cluster.peer("review-a", "senior");
    const alpha = sessionUri("unsubscribe-relay");
    await owner.call("createSession", { channel: alpha });
    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket) throw new Error("Expected relay connection");
    const rows: string[] = [];
    socket.on("message", (data) => {
      rows.push(frameToText(data));
    });
    expect((await rpc(socket, 2, "subscribe", { channel: "ahp-root://" })).error).toBeUndefined();
    const malformed = [
      { version: 2, channel: "ahp-root://" }, { version: 1, channel: "ahp-root://", extra: true },
      { version: 1, channel: 1 }, { version: 1, channel: "a".repeat(2049) }, { version: 1, channel: "" },
    ];
    for (const [index, params] of malformed.entries()) {
      expect((await rpc(socket, 10 + index, "x-ahp-host/unsubscribe", params)).error).toBeDefined();
      const title = `still subscribed ${String(index)}`;
      owner.notify("dispatchAction", { channel: alpha, clientSeq: index + 1, action: { type: "session/titleChanged", title } });
      await eventually(() => rows.some((row) => row.includes(title)) ? true : undefined, `root row after malformed unsubscribe ${String(index)}`);
    }
    captured.failUnsubscribe = true;
    try {
      expect((await rpc(socket, 3, "x-ahp-host/unsubscribe", { version: 1, channel: "ahp-root://" })).error).toBeDefined();
      expect((await rpc(socket, 4, "x-ahp-host/sync", { version: 1 })).result).toEqual({ version: 1 });
    } finally {
      captured.failUnsubscribe = false;
    }
    owner.notify("dispatchAction", { channel: alpha, clientSeq: 6, action: { type: "session/titleChanged", title: "handler failure retained subscription" } });
    await eventually(() => rows.some((row) => row.includes("handler failure retained subscription")) ? true : undefined, "root row after failed cleanup");
    expect((await rpc(socket, 5, "x-ahp-host/unsubscribe", { version: 1, channel: "ahp-root://" })).result).toEqual({ version: 1 });
    expect((await rpc(socket, 6, "x-ahp-host/unsubscribe", { version: 1, channel: "ahp-root://" })).result).toEqual({ version: 1 });
    owner.notify("dispatchAction", { channel: alpha, clientSeq: 7, action: { type: "session/titleChanged", title: "after cleanup" } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(rows.some((row) => row.includes("after cleanup"))).toBe(false);
  });
  it.each(["admit", "expire", "close"] as const)("settles a relayed guarded notification once on %s", async (terminal) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const endpoint = cluster.endpoints.get("review-a") ?? "";
    await cluster.start("review-a", { routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint, orderTimeoutMs: 100 } });
    await cluster.start("review-b");
    const forwarded = forwardedFor("senior");
    const socket = (await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket || !captured.context) throw new Error("Expected relay connection");
    const outcomes: string[] = [];
    const channel = sessionUri("pending-test");
    expect(captured.context.send({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq: 42 } }, () => true, (outcome) => outcomes.push(outcome))).toBe(true);
    expect(outcomes).toEqual([]);
    const admit = () => rpc(socket, 2, "x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: 42 });
    if (terminal === "admit") {
      expect((await admit()).result).toEqual({ version: 1, admitted: true });
      expect((await admit()).result).toEqual({ version: 1, admitted: false });
      expect(outcomes).toEqual(["delivered"]);
    } else if (terminal === "expire") {
      await eventually(() => outcomes.length === 1 ? true : undefined, "delivery expires");
      expect((await admit()).result).toEqual({ version: 1, admitted: false });
      expect(outcomes).toEqual(["refused"]);
    } else {
      socket.close();
      await eventually(() => outcomes.length === 1 ? true : undefined, "delivery discarded");
      expect(outcomes).toEqual(["discarded"]);
    }
  });

  it("DH03-09 rejects private methods publicly and malformed relay requests without consuming delivery", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const client = await cluster.peer("review-a", "senior");
    const channel = sessionUri("private-boundary");
    const methods = [
      ["x-ahp-host/sync", { version: 1 }],
      ["x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: 42 }],
      ["x-ahp-host/unsubscribe", { version: 1, channel }],
      ["x-ahp-host/agents/attach", { version: 1, agentKey: "agent", executionEpoch: "1" }],
    ] as const;
    for (const [method, params] of methods) expect((await client.request(method, params)).error).toBeDefined();
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(channel)).toBeUndefined();

    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket || !captured.context) throw new Error("Expected relay connection");
    const outcomes: string[] = [];
    expect(captured.context.send({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq: 42 } }, () => true, (outcome) => outcomes.push(outcome))).toBe(true);
    const malformed = [
      ["x-ahp-host/sync", { version: 2 }], ["x-ahp-host/sync", { version: 1, extra: true }], ["x-ahp-host/sync", { version: "1" }],
      ["x-ahp-host/unsubscribe", { version: 2, channel }], ["x-ahp-host/unsubscribe", { version: 1, channel, extra: true }],
      ["x-ahp-host/unsubscribe", { version: 1, channel: 1 }], ["x-ahp-host/unsubscribe", { version: 1, channel: "a".repeat(2049) }],
      ["x-ahp-host/delivery/admit", { version: 2, method: "action", scope: channel, serverSeq: 42 }],
      ["x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: 42, extra: true }],
      ["x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: "42" }],
      ["x-ahp-host/delivery/admit", { version: 1, method: "action", scope: "a".repeat(2049), serverSeq: 42 }],
      ["x-ahp-host/delivery/admit", { version: 1, method: "action", digest: "a".repeat(42) }],
      ["x-ahp-host/agents/attach", { version: 2, agentKey: "agent", executionEpoch: "1" }],
      ["x-ahp-host/agents/attach", { version: 1, agentKey: "agent", executionEpoch: "1", extra: true }],
      ["x-ahp-host/agents/attach", { version: 1, agentKey: 1, executionEpoch: "1" }],
    ] as const;
    let id = 10;
    for (const [method, params] of malformed) {
      expect((await rpc(socket, id++, method, params)).error).toBeDefined();
      expect(outcomes).toEqual([]);
    }
    expect((await rpc(socket, id, "x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: 42 })).result)
      .toEqual({ version: 1, admitted: true });
    expect(outcomes).toEqual(["delivered"]);
  });

  it("bounds pending deliveries and replaces a repeated identity", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    const context = captured.context;
    if (!socket || !context) throw new Error("Expected relay connection");
    const channel = sessionUri("bounded");
    const outcomes = new Map<number, string[]>();
    const send = (serverSeq: number): boolean => context.send({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq } }, () => true, (outcome) => {
      outcomes.set(serverSeq, [...(outcomes.get(serverSeq) ?? []), outcome]);
    });
    const admit = async (serverSeq: number): Promise<unknown> =>
      (await rpc(socket, serverSeq + 10, "x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq })).result;
    for (let serverSeq = 1; serverSeq <= 1_025; serverSeq += 1) expect(send(serverSeq)).toBe(true);
    // The oldest entry made room for the newest one and was settled once.
    expect(outcomes.get(1)).toEqual(["refused"]);
    expect(await admit(1)).toEqual({ version: 1, admitted: false });
    expect(await admit(1_025)).toEqual({ version: 1, admitted: true });
    expect(outcomes.get(1_025)).toEqual(["delivered"]);
    expect(send(2_000)).toBe(true);
    expect(send(2_000)).toBe(true);
    expect(outcomes.get(2_000)).toEqual(["refused"]);
    expect(await admit(2_000)).toEqual({ version: 1, admitted: true });
    expect(outcomes.get(2_000)).toEqual(["refused", "delivered"]);
  });

  it("keeps pending deliveries per relayed connection", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const endpoint = cluster.endpoints.get("review-a") ?? "";
    const forwarded = forwardedFor("senior");
    const first = (await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    const firstContext = captured.context;
    const second = (await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!first || !second || !firstContext || captured.context === firstContext) throw new Error("Expected two relay connections");
    const channel = sessionUri("isolated");
    expect(firstContext.send({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq: 7 } }, () => true)).toBe(true);
    const params = { version: 1, method: "action", scope: channel, serverSeq: 7 };
    expect((await rpc(second, 2, "x-ahp-host/delivery/admit", params)).result).toEqual({ version: 1, admitted: false });
    expect((await rpc(first, 2, "x-ahp-host/delivery/admit", params)).result).toEqual({ version: 1, admitted: true });
  });

  it("keeps identical root rows side by side and names no other unsequenced notification", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    const context = captured.context;
    if (!socket || !context) throw new Error("Expected relay connection");
    const params = { channel: "ahp-root://", session: sessionUri("row"), changes: { title: "Same" } };
    const digest = createHash("sha256").update(JSON.stringify(params)).digest("base64url");
    let current = true;
    const row = (): boolean => context.send({ jsonrpc: "2.0", method: "root/sessionSummaryChanged", params }, () => current);
    const admit = async (id: number): Promise<unknown> =>
      (await rpc(socket, id, "x-ahp-host/delivery/admit", { version: 1, method: "root/sessionSummaryChanged", digest })).result;
    expect(row()).toBe(true);
    expect(row()).toBe(true);
    expect(await admit(2)).toEqual({ version: 1, admitted: true });
    expect(await admit(3)).toEqual({ version: 1, admitted: true });
    expect(await admit(4)).toEqual({ version: 1, admitted: false });
    // The guard is rerun when the owner is asked, not when the row was sent.
    expect(row()).toBe(true);
    current = false;
    expect(await admit(5)).toEqual({ version: 1, admitted: false });
    // A reset is a control signal: it is settled by the send and leaves nothing to ask about.
    const outcomes: string[] = [];
    expect(context.send({ jsonrpc: "2.0", method: "x-ahp/work/reset", params: { version: 1, subscriptionId: "s" } }, () => true, (outcome) => outcomes.push(outcome))).toBe(true);
    expect(outcomes).toEqual(["delivered"]);
    expect((await rpc(socket, 6, "x-ahp-host/delivery/admit", { version: 1, method: "x-ahp/work/reset", scope: "s", serverSeq: 0 })).result).toEqual({ version: 1, admitted: false });
  });

  it("retains unguarded sequenced notifications for admission", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const forwarded = forwardedFor("senior");
    const socket = (await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded })).socket;
    if (!socket || !captured.context) throw new Error("Expected relay connection");
    const channel = sessionUri("unguarded");
    expect(captured.context.send({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq: 43 } })).toBe(true);
    expect((await rpc(socket, 2, "x-ahp-host/delivery/admit", { version: 1, method: "action", scope: channel, serverSeq: 43 })).result)
      .toEqual({ version: 1, admitted: true });
  });

  it("disposes a prepared caller once when its sending member leaves during setup", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const setup = gates.hold("caller setup");
    let releases = 0;
    await cluster.start("review-a", { initialAuthority: { async prepare({ signal }) {
      await gates.pass("caller setup");
      return { signal, scopes: [], validUntil: Date.now() + 60_000, isCurrent: () => true, release() {
        releases += 1;
      } };
    } } });
    const sender = await cluster.start("review-b");
    const forwarded = forwardedFor("senior");
    const socket = new WebSocket(cluster.endpoints.get("review-a") ?? "", { headers: {
      [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded,
    } });
    const closed = new Promise<number>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("close", resolve);
    });
    onCleanup(() => {
      setup.release();
      socket.terminate();
      return Promise.resolve();
    });
    await setup.reached;
    await sender.stop();
    setup.release();
    // No application frames were sent. The owner rejects the pending setup itself.
    expect(await closed).toBe(1008);
    expect(releases).toBe(1);
  });

  it("checks the current member when preparing a relay and when serving an ordinary request", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const checks: string[] = [];
    await cluster.start("review-a", { storage: { async acquire(...args) {
      const lease = await cluster.storage.acquire(...args);
      const coordination = lease.coordination;
      if (!coordination) throw new Error("Expected namespace coordination");
      return { ...lease, coordination: { ...coordination, isCurrentMember(...member) {
        checks.push(member.join("/"));
        return coordination.isCurrentMember(...member);
      } } };
    } } });
    const sender = await cluster.start("review-b");
    const { instanceId, generation } = sender.host.status();
    const member = ["review-b", instanceId, generation].join("/");
    const forwarded = forwardedFor("senior");
    const outcome = await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded });
    const socket = outcome.socket;
    if (!socket) throw new Error("Expected an admitted relay");
    // Both setup boundaries and initialize consult the store.
    expect(checks.filter((key) => key === member).length).toBeGreaterThanOrEqual(3);
    checks.length = 0;
    expect((await rpc(socket, 2, "listSessions", { channel: "ahp-root://" })).result).toMatchObject({ items: [] });
    expect(checks.filter((key) => key === member).length).toBeGreaterThanOrEqual(2);
    checks.length = 0;
    expect((await rpc(socket, 3, "x-ahp-host/sync", { version: 1 })).result).toEqual({ version: 1 });
    expect(checks.filter((key) => key === member).length).toBeGreaterThanOrEqual(2);
  });

  it("rejects mutation through a retained relay after sender replacement and accepts a current sender", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const endpoint = cluster.endpoints.get("review-a") ?? "";
    const forwarded = forwardedFor("senior");
    const previous = cluster.node("review-b");
    const oldGeneration = previous.host.status().generation;
    const admitted = await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded });
    const oldSocket = admitted.socket;
    expect(oldSocket).toBeDefined();
    if (!oldSocket) throw new Error("Expected an admitted relay");

    await previous.stop();
    const successor = await cluster.start("review-b");
    expect(successor.host.status().generation).not.toBe(oldGeneration);
    expect(oldSocket.readyState).toBe(WebSocket.OPEN);
    const channel = sessionUri("retained-generation");
    const rejected = new Promise<boolean>((resolve) => {
      oldSocket.once("close", () => {
        resolve(true);
      });
      oldSocket.once("message", (data) => {
        const frame = parseUnknownJson(frameToText(data)) as { id?: number; error?: unknown };
        if (frame.id === 2) resolve(frame.error !== undefined);
      });
    });
    oldSocket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "createSession", params: { channel } }));
    expect(await rejected).toBe(true);
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(channel)).toBeUndefined();

    const current = await dial(endpoint, { [PROOF]: memberB(cluster).sign(forwarded), [FORWARDED]: forwarded });
    expect(current.socket).toBeDefined();
    if (!current.socket) throw new Error("Expected a current relay");
    expect((await rpc(current.socket, 2, "createSession", { channel })).error).toBeUndefined();
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(channel)).toBeDefined();
  });

  it("H5-02 H5-03 H1-05 H1-07 admits only a current member relaying a caller the owner authenticates itself", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const endpoint = cluster.endpoints.get("review-a") ?? "";
    const { sign } = memberB(cluster);
    const senior = forwardedFor("senior");
    const refused = async (headers: Record<string, string>): Promise<void> => {
      const outcome = await dial(endpoint, headers);
      expect(outcome.accepted).toBe(false);
    };
    // No host proof, and a proof with no forwarded caller.
    await refused({});
    await refused({ [PROOF]: sign(senior) });
    await refused({ [FORWARDED]: senior });
    // Addressed to a different member, or naming another namespace member as the sender.
    await refused({ [PROOF]: sign(senior, { audience: "review-b" }), [FORWARDED]: senior });
    const [payload = "", signature = ""] = sign(senior).split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as object, hostId: "review-a" })).toString("base64url");
    await refused({ [PROOF]: `${forged}.${signature}`, [FORWARDED]: senior });
    // A self-issued key that trusted policy does not list.
    const outsider = generateHostCredential("review-b-key-1");
    const selfIssued = createHostAdmission({ hostId: "review-b", credential: outsider.credential,
      policy: { ...cluster.membership.policy, members: cluster.membership.policy.members.map((member) => member.hostId === "review-b" ? { ...member, credentials: [outsider.verifier] } : member) } });
    const status = cluster.node("review-b").host.status();
    await refused({ [FORWARDED]: senior, [PROOF]: selfIssued.sign({ instanceId: status.instanceId ?? "", generation: status.generation ?? "", audience: "review-a", purpose: "relay", bind: bindDigest(senior) }) });
    // A valid signature from an instance generation that is not the current member.
    await refused({ [PROOF]: sign(senior, { generation: "999999" }), [FORWARDED]: senior });
    await refused({ [PROOF]: sign(senior, { instanceId: "replaced-pod" }), [FORWARDED]: senior });
    // The proof binds the forwarded content: swapping the caller invalidates it.
    await refused({ [PROOF]: sign(forwardedFor("observer")), [FORWARDED]: senior });
    // A valid host cannot mint a caller: the owner's own authenticator rejects the forwarded credential.
    const nobody = forwardedFor("nobody");
    await refused({ [PROOF]: sign(nobody), [FORWARDED]: nobody });
    // A relayed connection cannot be relayed again.
    const twoHops = forwardedFor("senior", { hop: 2 });
    await refused({ [PROOF]: sign(twoHops), [FORWARDED]: twoHops });
    expect(cluster.node("review-a").host.sessions.listSessionSnapshots()).toHaveLength(0);

    // The legitimate relay is admitted, exactly once per proof.
    const observer = forwardedFor("observer");
    const proof = sign(observer);
    const admitted = await dial(endpoint, { [PROOF]: proof, [FORWARDED]: observer });
    expect(admitted.accepted).toBe(true);
    await refused({ [PROOF]: proof, [FORWARDED]: observer });
    // Authority is the forwarded caller's own, never the relaying host's: an observer cannot create a session.
    const socket = admitted.socket;
    if (!socket) throw new Error("no socket");
    const created = await rpc(socket, 2, "createSession", { channel: sessionUri("forged") });
    expect(created.error).toBeDefined();
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(sessionUri("forged"))).toBeUndefined();
    expect((await rpc(socket, 3, "x-ahp-host/sync", { version: 1 })).result).toEqual({ version: 1 });
    // No agent presence can be attached for a caller the owner did not authenticate as that agent.
    expect((await rpc(socket, 4, "x-ahp-host/agents/attach", { version: 1, agentKey: "review-worker-v1", executionEpoch: "1" })).error).toBeDefined();
  });

  it("H1-06 H5-09 refuses a revoked or unlisted member and never dials an untrusted endpoint", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    // An endpoint that trusted policy does not list for this host is rejected before any traffic.
    expect(() => createExampleNode({ hostId: "review-b", mode: "distributed", namespaceId: cluster.membership.policy.namespaceId, membership: cluster.membership,
      storage: cluster.storage, persistence: cluster.persistence, routing: { host: "127.0.0.1", port: 0, endpoint: "ws://attacker.invalid:9/" } })).toThrow(/not listed/);
    // review-b restarts with a credential that policy no longer accepts: it cannot even start.
    await cluster.node("review-b").stop();
    const revoked = { ...cluster.membership, policy: { ...cluster.membership.policy, revokedCredentialIds: ["review-b-key-1"] } };
    expect(() => createExampleNode({ hostId: "review-b", mode: "distributed", namespaceId: revoked.policy.namespaceId, membership: revoked,
      storage: cluster.storage, persistence: cluster.persistence, routing: { host: "127.0.0.1", port: 0, endpoint: cluster.endpoints.get("review-b") ?? "" } })).toThrow();
    // The old instance's still-valid signature is refused once its membership is gone.
    const { sign } = memberB(cluster);
    const senior = forwardedFor("senior");
    await eventually(async () => (await cluster.node("review-a").host.members()).length === 1 ? true : undefined, "membership released");
    expect((await dial(cluster.endpoints.get("review-a") ?? "", { [PROOF]: sign(senior), [FORWARDED]: senior })).accepted).toBe(false);
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(alpha)?.state.lifecycle).toBe("ready");
  });

  it("H5-05 H5-07 reports an unknown outcome and releases every routing resource when an owner disappears", async () => {
    const cluster = await createCluster(["review-a", "review-b"], { routing: undefined }, false);
    const [a, b] = ["review-a", "review-b"];
    for (const hostId of [a, b]) {
      await cluster.start(hostId, { routing: { host: "127.0.0.1", port: Number(new URL(cluster.endpoints.get(hostId) ?? "").port), endpoint: cluster.endpoints.get(hostId) ?? "",
        requestTimeoutMs: 400, orderTimeoutMs: 300 } });
    }
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const onB = await cluster.peer("review-b", "senior");
    await onB.call("subscribe", { channel: alpha });
    expect(cluster.node("review-b").host.routingStats()).toMatchObject({ connections: 1, links: 1 });
    // The owner stops while this caller holds a routed subscription.
    await cluster.node("review-a").stop();
    // The ingress ends the affected public connection: the caller reconnects and reconciles from snapshots.
    await eventually(() => onB.closed ? true : undefined, "routed connection closed");
    await eventually(() => {
      const stats = cluster.node("review-b").host.routingStats();
      return stats.connections === 0 && stats.links === 0 && stats.pending === 0 && stats.held === 0 ? true : undefined;
    }, "routing resources released");
    // With no live owner the request fails closed. It is not answered from another host's stale view.
    const retry = await cluster.peer("review-b", "senior", "retry");
    const reply = await retry.request("subscribe", { channel: alpha });
    expect(reply.error).toBeDefined();
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    await cluster.node("review-b").stop();
    expect(cluster.node("review-b").host.routingStats()).toEqual({ connections: 0, links: 0, pending: 0, held: 0 });
  });
});
