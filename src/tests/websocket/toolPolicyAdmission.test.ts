import { afterEach, describe, expect, it, vi } from "vitest";
import type { AhpTransport } from "@microsoft/agent-host-protocol/client";
import { connectToolClient, type ToolClient } from "@tool/client";
import type { AHPServerHandle, WebSocketConnectionContext } from "@websocket";
import { createToolPolicyHost, connectPolicyTransport, toolPolicyChannel as channel } from "./toolPolicyFixture";
import { contract } from "../tool/execution/fixtures";
import { createSessionsFactory } from "@sessions";
import type { SessionsFactory } from "@sessions";
import { createMockProvider } from "@sessions/mock";
import { createActionSequence } from "@sessions/helpers/sequence";
import { createWebSocketServer } from "@websocket";
import WebSocket from "ws";
import { FrameLog, responseWithId } from "./helpers";

const capturedContexts = vi.hoisted(() => new Map<string, WebSocketConnectionContext>());
vi.mock("@websocket/helpers/ahp", async (load) => {
  const actual = await load<typeof import("@websocket/helpers/ahp")>();
  return { ...actual, createAHPBinding: (...args: Parameters<typeof actual.createAHPBinding>) => {
    const binding = actual.createAHPBinding(...args);
    return { ...binding, onConnection: (context: WebSocketConnectionContext) => {
      capturedContexts.set(context.connectionId, context);
      binding.onConnection(context);
    } };
  } };
});
const hosts: AHPServerHandle[] = [];
const clients: ToolClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});
const gate = <T>() => {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};
const setup = async (options: Parameters<typeof createToolPolicyHost>[1] = {}) => {
  const roles = Object.fromEntries(Object.entries(options.roles ?? { fixture: ["invoke", "advertise", "execute"] }).map(([subject, operations]) => [subject, ["discover", ...operations]]));
  const f = await createToolPolicyHost([contract], { ...options, roles, protectedViews: true, toolDiscovery: Object.keys(roles) });
  hosts.push(f.host);
  const address = await f.host.start();
  const url = "ws://127.0.0.1:" + String(address.port) + "/capacity";
  const connect = async (token = "fixture", clientId = token) => {
    const inner = await connectPolicyTransport(url, token);
    const frames: string[] = [];
    const transport: AhpTransport = { send: (message) => {
      inner.send(typeof message === "string" ? message : JSON.stringify(message));
    }, close: () => inner.close(), recv: async () => {
      const frame = await inner.recv();
      if (frame?.kind === "text") frames.push(frame.text);
      return frame;
    } };
    const client = await connectToolClient({ transport, ownership: "owned" }, { clientId, protocolVersions: ["1.0.0"] });
    clients.push(client);
    await client.connection.protocol.subscribe(channel);
    return { client, frames, transport };
  };
  return { ...f, connect, url };
};

describe("P09 guarded client wire admission", () => {
  it("T03 a final proof clock cannot close the advertiser and still commit its advertisement", async () => {
    let inVeto = false;
    let closed = false;
    const f = await setup({ registryNow: () => {
      if (inVeto && !closed) {
        closed = true;
        context?.close();
      }
      return Date.now();
    } });
    const advertiser = await f.connect();
    const record = [...f.contexts.values()][0];
    const context = record === undefined ? undefined : capturedContexts.get(record.context.connectionId);
    if (!context) throw new Error("Missing advertiser transport");
    const before = f.host.sessions.getSessionSnapshot(channel);
    const send = context.send.bind(context);
    vi.spyOn(context, "send").mockImplementation((message, guard) => {
      inVeto = "result" in message && !!message.result && typeof message.result === "object" && "advertisementId" in message.result;
      try {
        return send(message, guard);
      } finally {
        inVeto = false;
      }
    });
    await expect(advertiser.client.joinSession(channel, [{ definition: contract, execute: () => ({ value: "forbidden" }) }])).rejects.toThrow();
    expect(closed).toBe(true);
    expect(f.host.sessions.getSessionSnapshot(channel)).toEqual(before);
  });
  for (const boundary of ["invoke", "result"] as const) {
    it("T05 revocation inside the final setup send check prevents " + boundary + " disclosure", async () => {
      let inSend = false;
      let revoked = false;
      const f = await setup({ roles: { caller: ["invoke"], executor: ["advertise", "execute"] }, onSecurityCheck: () => {
        if (!inSend || revoked) return;
        revoked = true;
        const scope = f.host.sessions.authorization?.getResource(channel);
        if (scope === undefined) throw new Error("Missing scope");
        f.registry.removeBinding({ bindingId: "fixture-grant-caller", scope, revision: 1 });
      } });
      const caller = await f.connect("caller");
      const executor = await f.connect("executor");
      const execute = vi.fn(() => ({ value: "final-result-canary" }));
      await executor.client.joinSession(channel, [{ definition: contract, execute }]);
      const subject = boundary === "invoke" ? "executor" : "caller";
      const record = [...f.contexts.values()].find((entry) => entry.context.actor.principal.subject === subject);
      const context = record === undefined ? undefined : capturedContexts.get(record.context.connectionId);
      if (context === undefined) throw new Error("Missing actual transport context");
      const original = context.send.bind(context);
      vi.spyOn(context, "send").mockImplementation((...args) => {
        const message = args[0];
        inSend = boundary === "invoke"
          ? "method" in message && message.method === "x-ahp/tools/invoke"
          : "result" in message && JSON.stringify(message.result).includes("final-result-canary");
        try {
          return original(...args);
        } finally {
          inSend = false;
        }
      });
      await expect(caller.client.callTool(channel, contract, { path: "final-input-canary" })).rejects.toThrow();
      expect(revoked).toBe(true);
      expect(execute).toHaveBeenCalledTimes(boundary === "invoke" ? 0 : 1);
      expect((boundary === "invoke" ? executor.frames : caller.frames).join("")).not.toContain(boundary === "invoke" ? "final-input-canary" : "final-result-canary");
    });
  }
  it("T01 subscribed caller without invoke is denied before executor send", async () => {
    const f = await setup({ roles: { caller: [], executor: ["advertise", "execute"] } });
    const caller = await f.connect("caller", "claimed-admin");
    const executor = await f.connect("executor");
    const execute = vi.fn(() => ({ value: "forbidden" }));
    await executor.client.joinSession(channel, [{ definition: contract, execute }]);
    const offset = executor.frames.length;
    await expect(caller.client.callTool(channel, contract, { path: "secret-input-canary" })).rejects.toThrow();
    await executor.client.connection.protocol.ping();
    expect(execute).not.toHaveBeenCalled();
    expect(executor.frames.slice(offset).join("")).not.toContain("secret-input-canary");
  });

  it("T02 invoke-only and advertise-only clients cannot activate an executor", async () => {
    const f = await setup({ roles: { invoker: ["invoke"], advertiser: ["advertise"], receiver: ["execute"] } });
    for (const actor of ["invoker", "advertiser", "receiver"]) {
      const { client } = await f.connect(actor);
      await expect(client.joinSession(channel, [{ definition: contract, execute: () => ({ value: "forbidden" }) }])).rejects.toThrow();
    }
    expect(f.host.sessions.getSessionSnapshot(channel)?.state.activeClients).toEqual([]);
  });

  for (const invalidation of ["revoke", "disconnect", "rebind"] as const) {
    it("T03 " + invalidation + " during policy evaluation prevents advertisement reduction", async () => {
      const entered = gate<undefined>();
      const release = gate<"allow">();
      let armed = false;
      const f = await setup({ permission: () => {
        if (!armed) return Promise.resolve("allow");
        entered.resolve(undefined);
        return release.promise;
      } });
      const advertiser = await f.connect();
      const observer = await f.connect("fixture", "observer");
      const before = f.host.sessions.getSessionSnapshot(channel);
      armed = true;
      const joining = expect(advertiser.client.joinSession(channel, [{ definition: contract, execute: () => ({ value: "forbidden" }) }])).rejects.toThrow();
      await entered.promise;
      const record = [...f.contexts.values()][0];
      if (record === undefined) throw new Error("Missing actual security context");
      if (invalidation === "revoke") {
        const scope = f.host.sessions.authorization?.getResource(channel);
        if (scope === undefined) throw new Error("Missing resource");
        f.registry.removeBinding({ bindingId: "fixture-grant-fixture", scope, revision: 1 });
      } else if (invalidation === "disconnect") {
        await advertiser.client.shutdown();
        await record.released;
      } else {
        const tuple = record.tuples[0];
        if (tuple?.executor === undefined) throw new Error("Missing exact executor");
        f.registry.removeExecutorAssignment(tuple);
        f.registry.installExecutorAssignment({ ...tuple, executor: { ...tuple.executor, generation: tuple.executor.generation + 1 } });
      }
      armed = false;
      release.resolve("allow");
      await joining;
      if (invalidation !== "revoke") await observer.client.connection.protocol.ping();
      expect(f.host.sessions.getSessionSnapshot(channel)).toEqual(before);
    });
  }

  it("T04 two independently admitted executors deny without selecting either", async () => {
    const f = await setup();
    const caller = await f.connect("fixture", "caller");
    const a = await f.connect("fixture", "a");
    const b = await f.connect("fixture", "b");
    const executeA = vi.fn(() => ({ value: "a" }));
    const executeB = vi.fn(() => ({ value: "b" }));
    await a.client.joinSession(channel, [{ definition: contract, execute: executeA }]);
    await b.client.joinSession(channel, [{ definition: contract, execute: executeB }]);
    await expect(caller.client.callTool(channel, contract, { path: "ambiguous" })).rejects.toThrow();
    expect(executeA).not.toHaveBeenCalled();
    expect(executeB).not.toHaveBeenCalled();
  });

  it("T04 changing native active metadata preserves the independent private advertisement", async () => {
    const f = await setup();
    const caller = await f.connect("fixture", "caller");
    const executor = await f.connect("fixture", "executor");
    const execute = vi.fn(() => ({ value: "private" }));
    await executor.client.joinSession(channel, [{ definition: contract, execute }]);
    await f.host.sessions.dispatchAction({ channel, clientId: "executor", clientSeq: 99,
      action: { type: "session/activeClientSet", activeClient: { clientId: "executor", tools: [] } } });
    await expect(caller.client.callTool(channel, contract, { path: "private" })).resolves.toEqual({ value: "private" });
    expect(execute).toHaveBeenCalledOnce();
  });
  it("T02 a same-ID invoke-only connection cannot clear another executor's canonical row", async () => {
    const f = await setup({ roles: { caller: ["invoke"], executor: ["advertise", "execute"] } });
    const executor = await f.connect("executor", "shared-id");
    await executor.client.joinSession(channel, [{ definition: contract, execute: () => ({ value: "ok" }) }]);
    const caller = await f.connect("caller", "shared-id");
    const before = f.host.sessions.getSessionSnapshot(channel);
    await expect(caller.client.joinSession(channel, [])).rejects.toThrow();
    expect(f.host.sessions.getSessionSnapshot(channel)).toEqual(before);
  });

  it("T05 distinct authenticated caller/executor receive only their private payloads", async () => {
    const f = await setup({ roles: { caller: ["invoke"], executor: ["advertise", "execute"], observer: [] } });
    const caller = await f.connect("caller");
    const executor = await f.connect("executor");
    const observer = await f.connect("observer");
    const execute = vi.fn(() => ({ value: "private-result-canary" }));
    await executor.client.joinSession(channel, [{ definition: contract, execute }]);
    const offset = observer.frames.length;
    await expect(caller.client.callTool(channel, contract, { path: "private-argument-canary" })).resolves.toEqual({ value: "private-result-canary" });
    await observer.client.connection.protocol.ping();
    expect(execute).toHaveBeenCalledOnce();
    expect(observer.frames.slice(offset).join("")).not.toContain("private-argument-canary");
    expect(observer.frames.slice(offset).join("")).not.toContain("private-result-canary");
    const facts = [...f.contexts.values()];
    expect(facts.map((entry) => entry.context.actor.principal.subject)).toEqual(["caller", "executor", "observer"]);
    expect(new Set(facts.map((entry) => entry.fence.connectionGeneration)).size).toBe(3);
  });

  it("T05 revoked caller cannot receive a completed remote result", async () => {
    const f = await setup({ roles: { caller: ["invoke"], executor: ["advertise", "execute"] } });
    const caller = await f.connect("caller");
    const executor = await f.connect("executor");
    const entered = gate<undefined>();
    const finish = gate<{ value: string }>();
    await executor.client.joinSession(channel, [{ definition: contract, execute: () => {
      entered.resolve(undefined);
      return finish.promise;
    } }]);
    const result = expect(caller.client.callTool(channel, contract, { path: "allowed-before-revoke" })).rejects.toThrow();
    await entered.promise;
    const scope = f.host.sessions.authorization?.getResource(channel);
    if (scope === undefined) throw new Error("Missing scope");
    f.registry.removeBinding({ bindingId: "fixture-grant-caller", scope, revision: 1 });
    finish.resolve({ value: "revoked-result-canary" });
    await result;
    expect(caller.frames.join("")).not.toContain("revoked-result-canary");
  });

  it("T06 shutdown reports unresolved remote draining without pretending termination", async () => {
    const f = await setup();
    const { client } = await f.connect();
    const entered = gate<undefined>();
    const never = gate<{ value: string }>();
    await client.joinSession(channel, [{ definition: contract, execute: () => {
      entered.resolve(undefined);
      return never.promise;
    } }]);
    const result = expect(client.callTool(channel, contract, { path: "parked" })).rejects.toThrow();
    await entered.promise;
    const failure = await f.host.stop().then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(String((failure as AggregateError).errors)).toContain("1 unresolved provider or remote tool");
    hosts.splice(hosts.indexOf(f.host), 1);
    await result;
    expect(f.host.toolExecutionStats()).toMatchObject({ active: 1, draining: 1 });
    never.resolve({ value: "settled-only-on-disconnected-client" });
    expect(f.host.toolExecutionStats().draining).toBe(1);
  });
});

describe("P09 canonical reducer veto", () => {
  it("consumes a rejecting malformed async veto without reducing state", async () => {
    const factory = createSessionsFactory({ providers: [createMockProvider()] });
    await factory.createSession({ channel });
    const before = factory.getSessionSnapshot(channel);
    const result = await factory.dispatchAction({ channel, clientId: "owner", clientSeq: 1,
      action: { type: "session/activeClientSet", activeClient: { clientId: "owner", tools: [] } },
      admission: () => Promise.reject(new Error("private-veto-error")) as unknown as boolean });
    expect(result.rejectionReason).toBeDefined();
    expect(factory.getSessionSnapshot(channel)).toEqual(before);
    await factory.dispose();
  });
  it("rejects an outer action after cross-session reentrant publication", async () => {
    const factory = createSessionsFactory({ providers: [createMockProvider()] });
    const other = "ahp-session:/other";
    await factory.createSession({ channel });
    await factory.createSession({ channel: other });
    const before = factory.getSessionSnapshot(channel);
    const sequences: number[] = [];
    factory.onSessionEnvelope((envelope) => {
      sequences.push(envelope.serverSeq);
    });
    const action = { type: "session/activeClientSet", activeClient: { clientId: "owner", tools: [] } };
    let nestedCommit: ReturnType<SessionsFactory["dispatchAction"]> | undefined;
    const result = await factory.dispatchAction({ channel, clientId: "owner", clientSeq: 1, action,
      admission: () => {
        nestedCommit = factory.dispatchAction({ channel: other, clientId: "owner", clientSeq: 1, action });
        return true;
      } });
    await nestedCommit;
    expect(result.rejectionReason).toBeDefined();
    expect(sequences).toHaveLength(1);
    expect(factory.getSessionSnapshot(channel)).toEqual(before);
    expect(result.serverSeq).toBeGreaterThan(sequences[0] ?? 0);
    await factory.dispose();
  });
  it("rejects an outer action after same-record reentrant reduction without sequence regression", async () => {
    const factory = createSessionsFactory({ providers: [createMockProvider()] });
    await factory.createSession({ channel });
    const sequences: number[] = [];
    factory.onSessionEnvelope((envelope) => {
      sequences.push(envelope.serverSeq);
    });
    let nestedCommit: ReturnType<SessionsFactory["dispatchAction"]> | undefined;
    const nested = { channel, clientId: "owner", clientSeq: 2,
      action: { type: "session/activeClientSet", activeClient: { clientId: "nested", tools: [] } } };
    const result = await factory.dispatchAction({ channel, clientId: "owner", clientSeq: 1,
      action: { type: "session/activeClientSet", activeClient: { clientId: "outer", tools: [] } },
      admission: () => {
        nestedCommit = factory.dispatchAction(nested);
        return true;
      } });
    await nestedCommit;
    expect(result.rejectionReason).toBeDefined();
    expect(sequences).toHaveLength(1);
    expect(result.serverSeq).toBeGreaterThan(sequences[0] ?? 0);
    expect(factory.getSessionSnapshot(channel)?.state.activeClients.map((client) => client.clientId)).toEqual(["nested"]);
    await factory.dispose();
  });
  for (const value of [false, "truthy", Promise.resolve(true)] as const) {
    it("requires exact synchronous true for " + (typeof value === "object" ? "Promise" : String(value)), async () => {
      const factory = createSessionsFactory({ providers: [createMockProvider()] });
      await factory.createSession({ channel });
      const before = factory.getSessionSnapshot(channel);
      const result = await factory.dispatchAction({ channel, clientId: "owner", clientSeq: 1,
        action: { type: "session/activeClientSet", activeClient: { clientId: "owner", tools: [] } }, admission: () => value as boolean });
      expect(result.rejectionReason).toBeDefined();
      expect(factory.getSessionSnapshot(channel)).toEqual(before);
      await factory.dispose();
    });
  }
  for (const hook of ["clock", "sequence", "veto"] as const) {
    it("rechecks record ownership after reentrant " + hook, async () => {
      let armed = false;
      let disposal: Promise<void> | undefined;
      const sequence = createActionSequence();
      const remove = () => {
        if (armed) {
          armed = false;
          disposal = factory.disposeSession({ channel });
        }
      };
      const factory = createSessionsFactory({ providers: [createMockProvider()],
        now: () => {
          if (hook === "clock") remove();
          return new Date();
        },
        sequence: { current: sequence.current.bind(sequence), next: () => {
          if (hook === "sequence") remove();
          return sequence.next();
        } } });
      await factory.createSession({ channel });
      armed = true;
      const result = await factory.dispatchAction({ channel, clientId: "owner", clientSeq: 1,
        action: { type: "session/activeClientSet", activeClient: { clientId: "owner", tools: [] } }, admission: () => {
          if (hook === "veto") remove();
          return true;
        } });
      expect(result.rejectionReason).toBeDefined();
      expect(factory.getSessionSnapshot(channel)).toBeUndefined();
      await disposal;
      await factory.dispose();
    });
  }
});

describe("P09 actual transport malformed admission", () => {
  for (const boundary of ["message", "reply"] as const) {
    it("consumes a rejecting async " + boundary + " veto without disclosure", async () => {
      const server = createWebSocketServer({ host: "127.0.0.1", port: 0, handlers: {
        protected: (_params, context, invocation) => {
          const guard = () => Promise.reject(new Error("private-guard-error")) as unknown as boolean;
          if (boundary === "message") {
            expect(context.send({ jsonrpc: "2.0", method: "private-canary", params: {} }, guard)).toBe(false);
            return null;
          }
          invocation.guardReply?.(guard);
          return { value: "private-canary" };
        }, ping: () => null,
      } });
      const address = await server.start();
      const socket = new WebSocket("ws://127.0.0.1:" + String(address.port) + "/");
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        });
        const frames = new FrameLog(socket);
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "protected", params: {} }));
        const response = await frames.waitFor(responseWithId(1));
        expect(response).toMatchObject(boundary === "reply" ? { error: { code: -32602 } } : { result: null });
        socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }));
        await frames.waitFor(responseWithId(2));
        expect(JSON.stringify(frames.frames)).not.toContain("private-canary");
        expect(JSON.stringify(frames.frames)).not.toContain("private-guard-error");
      } finally {
        socket.terminate();
        await server.stop();
      }
    });
  }
});
