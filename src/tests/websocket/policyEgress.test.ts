import { AhpClient, type AhpTransport } from "@microsoft/agent-host-protocol/client";
import { sessionReducer, rootReducer, type RootState, type RootAction, type SessionState, type SessionAction } from "@microsoft/agent-host-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { AHPServerHandle, WebSocketConnectionContext } from "@websocket";
import { createToolPolicyHost, connectPolicyTransport, toolPolicyChannel as channel } from "./toolPolicyFixture";
import { FrameLog, responseWithId } from "./helpers";
import { contract } from "../tool/execution/fixtures";
import { toAhpToolDefinition } from "@tool";
import { createOrderGate } from "@host";

// Observe the real supported binding; do not substitute the private kernel.
const contexts = vi.hoisted(() => new Map<string, WebSocketConnectionContext>());
vi.mock("@websocket/helpers/ahp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@websocket/helpers/ahp")>();
  return { ...actual, createAHPBinding: (...args: Parameters<typeof actual.createAHPBinding>) => {
    const binding = actual.createAHPBinding(...args);
    return { ...binding, onConnection: (context: WebSocketConnectionContext) => {
      contexts.set(context.connectionId, context);
      binding.onConnection(context);
    } };
  } };
});
const actionWithTitle = (title: string) => (frame: unknown): boolean => typeof frame === "object" && frame !== null
  && "method" in frame && frame.method === "action" && JSON.stringify(frame).includes(title);

const hosts: AHPServerHandle[] = [];
const sockets: WebSocket[] = [];
const clients: AhpClient[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});
const setup = async (options: Parameters<typeof createToolPolicyHost>[1] = {}) => {
  const f = await createToolPolicyHost([{ ...contract, description: "HIDDEN-SCHEMA-CANARY" }], { ...options, protectedViews: true,
    roles: options.roles ?? { reader: ["discover"], stranger: [] } });
  hosts.push(f.host);
  const address = await f.host.start();
  const url = "ws://127.0.0.1:" + String(address.port) + "/capacity";
  const raw = async (token: string) => {
    const socket = new WebSocket(url, "r5-" + token);
    sockets.push(socket);
    const frames = new FrameLog(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    let id = 0;
    const request = (method: string, params: unknown, timeoutMs?: number) => {
      const next = ++id;
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: next, method, params }));
      return frames.waitFor(responseWithId(next), timeoutMs);
    };
    const initialize = (uris: string[] = []) => request("initialize", { channel: "ahp-root://", clientId: token, protocolVersions: ["1.0.0"], initialSubscriptions: uris });
    return { socket, frames, request, initialize };
  };
  return { ...f, url, raw };
};

describe("P10 public host protected native egress", () => {
  it("clears the recipient's root cache on unsubscribe before resubscription", async () => {
    const route = vi.fn((resource: import("@authorization").ResourceRef) => ({ route: { origin: resource, targets: [resource] } }));
    const f = await setup({ route });
    const reader = await f.raw("reader");
    await reader.initialize([channel, "ahp-root://"]);
    route.mockClear();
    expect(await reader.request("subscribe", { channel: "ahp-root://" })).toMatchObject({ result: { snapshot: { state: { activeSessions: 1 } } } });
    expect(route).not.toHaveBeenCalled();
    reader.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "unsubscribe", params: { channel: "ahp-root://" } }));
    await reader.request("ping", { channel: "ahp-root://" });
    route.mockClear();
    expect(await reader.request("subscribe", { channel: "ahp-root://" })).toMatchObject({ result: { snapshot: { state: { activeSessions: 1 } } } });
    expect(route).toHaveBeenCalledTimes(1);
  });
  it("refreshes a root watcher at cached grant expiry and clears its timer on close", async () => {
    const now = Date.now();
    const route = vi.fn((resource: import("@authorization").ResourceRef) => ({ route: { origin: resource, targets: [resource] } }));
    const f = await setup({ route, registryNow: () => Date.now(), securityNow: () => now });
    const reader = await f.raw("reader");
    await reader.initialize();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    try {
      expect(await reader.request("subscribe", { channel: "ahp-root://" })).toMatchObject({ result: { snapshot: { state: { activeSessions: 1 } } } });
      route.mockClear();
      await vi.advanceTimersByTimeAsync(59_999);
      expect(route).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(route).toHaveBeenCalledTimes(1);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const expiryIndex = scheduled.mock.calls.findLastIndex((call) => call[1] === 60_000);
      expect(expiryIndex).toBeGreaterThanOrEqual(0);
      const expiryTimer = scheduled.mock.results[expiryIndex]?.value as ReturnType<typeof setTimeout> | undefined;
      expect(expiryTimer).toBeDefined();
      const record = [...f.contexts.values()].find((entry) => entry.context.actor.principal.subject === "reader");
      const context = record === undefined ? undefined : contexts.get(record.context.connectionId);
      if (context === undefined) throw new Error("Missing peer context");
      const serverClosed = new Promise<void>((resolve) => {
        context.onClose(resolve);
      });
      reader.socket.close();
      await serverClosed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(cleared).toHaveBeenCalledWith(expiryTimer);
    } finally {
      scheduled.mockRestore();
      cleared.mockRestore();
      vi.useRealTimers();
    }
  });
  it("reschedules an exhausted refresh race without closing or exposing a mixed catalogue", async () => {
    let change: (() => void) | undefined;
    const route = vi.fn((resource: import("@authorization").ResourceRef) => {
      change?.();
      return { route: { origin: resource, targets: [resource] } };
    });
    const f = await setup({ route });
    const reader = await f.raw("reader");
    await reader.initialize(["ahp-root://"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let races = 0;
      change = () => {
        races++;
        f.registry.installPolicyExtensionEvaluator({ id: `race-${String(races)}`, revision: 1 }, () => Promise.resolve("allow"));
      };
      route.mockClear();
      f.registry.invalidateExternal("start-race");
      f.registry.drainInvalidations();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(route).toHaveBeenCalledTimes(3);
      expect(reader.socket.readyState).toBe(WebSocket.OPEN);
      for (const delay of [10, 20, 40, 80, 160, 320, 640, 1000, 1000]) {
        const before = route.mock.calls.length;
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(route).toHaveBeenCalledTimes(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(route).toHaveBeenCalledTimes(before + 3);
      }
      change = undefined;
      await vi.advanceTimersByTimeAsync(1000);
      expect(route).toHaveBeenCalledTimes(31);
      expect(reader.socket.readyState).toBe(WebSocket.OPEN);
      const result = await reader.request("listSessions", { channel: "ahp-root://" });
      expect(result).toMatchObject({ result: { items: [{ resource: channel }] } });
      change = () => {
        races++;
        f.registry.installPolicyExtensionEvaluator({ id: `race-${String(races)}`, revision: 1 }, () => Promise.resolve("allow"));
      };
      f.registry.invalidateExternal("restart-race");
      f.registry.drainInvalidations();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const before = route.mock.calls.length;
      await vi.advanceTimersByTimeAsync(9);
      expect(route).toHaveBeenCalledTimes(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(route).toHaveBeenCalledTimes(before + 3);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps expiry and supersession retry timers independent", async () => {
    let churn = false;
    let races = 0;
    const route = (resource: import("@authorization").ResourceRef) => {
      if (churn) f.registry.installPolicyExtensionEvaluator({ id: `timer-race-${String(++races)}`, revision: 1 }, () => Promise.resolve("allow"));
      return { route: { origin: resource, targets: [resource] } };
    };
    const f = await setup({ route });
    const reader = await f.raw("reader");
    await reader.initialize();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scheduled = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    try {
      await reader.request("subscribe", { channel: "ahp-root://" });
      const expiryIndex = scheduled.mock.calls.findLastIndex((call) => typeof call[1] === "number" && call[1] > 50_000);
      const expiry = scheduled.mock.results[expiryIndex]?.value as ReturnType<typeof setTimeout> | undefined;
      expect(expiry).toBeDefined();
      cleared.mockClear();
      churn = true;
      f.registry.invalidateExternal("start-timer-race");
      f.registry.drainInvalidations();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(races).toBe(3);
      expect(cleared).not.toHaveBeenCalledWith(expiry);
      const retryIndex = scheduled.mock.calls.findLastIndex((call) => call[1] === 10);
      const retry = scheduled.mock.results[retryIndex]?.value as ReturnType<typeof setTimeout> | undefined;
      expect(retry).toBeDefined();
      churn = false;
      cleared.mockClear();
      await reader.request("subscribe", { channel: "ahp-root://" });
      expect(cleared).toHaveBeenCalledWith(expiry);
      expect(cleared).not.toHaveBeenCalledWith(retry);
    } finally {
      scheduled.mockRestore();
      cleared.mockRestore();
      vi.useRealTimers();
    }
  });
  it("closes a root watcher after access is lost during repeated supersession", async () => {
    let churn = false;
    let races = 0;
    const route = vi.fn((resource: import("@authorization").ResourceRef) => {
      if (churn) f.registry.installPolicyExtensionEvaluator({ id: `lost-race-${String(++races)}`, revision: 1 }, () => Promise.resolve("allow"));
      return { route: { origin: resource, targets: [resource] } };
    });
    const f = await setup({ route });
    const reader = await f.raw("reader");
    await reader.initialize(["ahp-root://"]);
    const scope = f.host.sessions.authorization?.getResource(channel);
    if (scope === undefined) throw new Error("Missing fixture resource");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      churn = true;
      f.registry.invalidateExternal("start-lost-race");
      f.registry.drainInvalidations();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(races).toBe(3);
      expect(f.registry.removeBinding({ bindingId: "fixture-grant-reader", scope, revision: 1 })).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(reader.socket.readyState).toBe(WebSocket.OPEN);
      churn = false;
      await vi.advanceTimersByTimeAsync(20);
      await new Promise<void>((resolve) => setImmediate(resolve));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(reader.socket.readyState).not.toBe(WebSocket.OPEN);
    } finally {
      vi.useRealTimers();
    }
  });
  it("DH06 bounds retained bytes across peers without disconnecting the other peer", async () => {
    const diagnostics = vi.fn();
    const f = await setup({ roles: { first: ["discover"], second: ["discover"] },
      hostOptions: { transportLimits: { maxRetainedBytes: 1_200_000 }, onDiagnostic: diagnostics } });
    const first = await f.raw("first");
    await first.initialize([channel]);
    const second = await f.raw("second");
    await second.initialize([channel]);
    const record = [...f.contexts.values()].find((entry) => entry.context.actor.principal.subject === "first");
    const context = record === undefined ? undefined : contexts.get(record.context.connectionId);
    if (context === undefined) throw new Error("Missing first peer");
    const original = context.send.bind(context);
    const pending = Promise.withResolvers<undefined>();
    const gate = createOrderGate({ timeoutMs: 10_000, onStalled: () => {
      context.close();
    } });
    context.onClose(() => {
      gate.close();
    });
    vi.spyOn(context, "send").mockImplementation((message, admission, settled) => {
      if (!("method" in message) || message.method !== "action") return original(message, admission, settled);
      gate.push("local", 1, () => original(message, admission), [pending.promise], settled);
      return true;
    });
    try {
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1,
        action: { type: "session/titleChanged", title: "capacity-" + "x".repeat(700_000) } });
      await vi.waitFor(() => {
        expect(second.socket.readyState).toBe(WebSocket.CLOSED);
      });
      expect(first.socket.readyState).toBe(WebSocket.OPEN);
      expect(f.host.status().retainedBytes).toBeGreaterThan(700_000);
      expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({ event: "capacityExceeded", kind: "host", limitBytes: 1_200_000, attemptedBytes: expect.any(Number) as number }));
      pending.resolve(undefined);
      await vi.waitFor(() => {
        expect(f.host.status().retainedBytes).toBe(0);
      });
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 2,
        action: { type: "session/titleChanged", title: "still-receiving" } });
      await first.frames.waitFor(actionWithTitle("still-receiving"));
      expect(first.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      gate.close();
      pending.resolve(undefined);
    }
  });
  it("DH06-05 bounds concurrent opens and retained output across callers", async () => {
    const diagnostics = vi.fn();
    const f = await setup({ roles: { reader: ["discover"] }, hostOptions: {
      transportLimits: { maxConnections: 2, maxPendingSetups: 2, maxRetainedBytes: 1_200_000 }, onDiagnostic: diagnostics,
    } });
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => f.raw("reader")));
    const readers = attempts.flatMap((attempt) => attempt.status === "fulfilled" ? [attempt.value] : []);
    expect(readers).toHaveLength(2);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(4);
    for (const attempt of attempts) if (attempt.status === "rejected") expect(attempt.reason).toMatchObject({ message: "Unexpected server response: 503" });
    expect(f.contexts.size).toBeLessThanOrEqual(2);
    await Promise.all(readers.map((reader) => reader.initialize([channel])));
    const pending = Promise.withResolvers<undefined>();
    const gates: ReturnType<typeof createOrderGate>[] = [];
    const byteSamples: number[] = [];
    const connectionSamples: number[] = [];
    const sample = () => {
      byteSamples.push(f.host.status().retainedBytes);
      connectionSamples.push(f.contexts.size);
    };
    for (const entry of f.contexts.values()) {
      const context = contexts.get(entry.context.connectionId);
      if (context === undefined) throw new Error("Missing actual transport context");
      const original = context.send.bind(context);
      const gate = createOrderGate({ timeoutMs: 10_000, onStalled: () => {
        context.close();
      } });
      gates.push(gate);
      context.onClose(() => {
        gate.close();
        sample();
      });
      vi.spyOn(context, "send").mockImplementation((message, admission, settled) => {
        sample();
        if (!("method" in message) || message.method !== "action") return original(message, admission, settled);
        gate.push("local", 1, () => original(message, admission), [pending.promise], settled);
        return true;
      });
    }
    try {
      await Promise.all([1, 2].map((clientSeq) => f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq,
        action: { type: "session/titleChanged", title: `burst-${String(clientSeq)}-` + "x".repeat(450_000) } })));
      await vi.waitFor(() => {
        expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({ event: "capacityExceeded", kind: "host", limitBytes: 1_200_000 }));
      });
      sample();
      expect(Math.max(...byteSamples)).toBeLessThanOrEqual(1_200_000);
      expect(Math.max(...connectionSamples)).toBeLessThanOrEqual(2);
      expect(Math.max(...byteSamples)).toBeGreaterThan(0);
      await vi.waitFor(() => {
        expect(readers.some((reader) => reader.socket.readyState !== WebSocket.OPEN)).toBe(true);
      });
      pending.resolve(undefined);
      for (const reader of readers) reader.socket.close();
      await vi.waitFor(() => {
        expect(f.host.status().retainedBytes).toBe(0);
        expect(f.contexts.size).toBe(0);
      });
    } finally {
      pending.resolve(undefined);
      for (const gate of gates) gate.close();
    }
  });
  it("F16 retains the peer byte charge while the order gate holds protected frames", async () => {
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", collect);
    try {
      const diagnostics = vi.fn();
      const f = await setup({ hostOptions: { onDiagnostic: diagnostics } });
      const reader = await f.raw("reader");
      await reader.initialize([channel]);
      const record = [...f.contexts.values()].find((entry) => entry.context.actor.principal.subject === "reader");
      const context = record === undefined ? undefined : contexts.get(record.context.connectionId);
      if (context === undefined) throw new Error("Missing actual transport context");
      const original = context.send.bind(context);
      const confirmation = Promise.withResolvers<undefined>();
      const gate = createOrderGate({ timeoutMs: 10_000, onStalled: () => {
        context.close();
      } });
      context.onClose(() => {
        gate.close();
      });
      let held = 0;
      vi.spyOn(context, "send").mockImplementation((message, admission, settled) => {
        if (!("method" in message) || message.method !== "action") return original(message, admission, settled);
        held++;
        gate.push("local", held, () => original(message, admission), [confirmation.promise], settled);
        return true;
      });
      try {
        for (let index = 1; index <= 3; index++) {
          await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: index,
            action: { type: "session/titleChanged", title: `F16-${String(index)}-` + "x".repeat(900_000) } });
          await new Promise<void>((resolve) => {
            setImmediate(resolve);
          });
        }
        await vi.waitFor(() => {
          expect(reader.socket.readyState).toBe(WebSocket.CLOSED);
        }, { timeout: 1000 });
        expect(held).toBeLessThan(3);
        expect(reader.frames.frames.some(actionWithTitle("F16-"))).toBe(false);
        expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({ event: "capacityExceeded", kind: "connection", limitBytes: 2 * 1024 * 1024, attemptedBytes: expect.any(Number) as number }));
        await vi.waitFor(() => {
          expect(f.host.status().retainedBytes).toBe(0);
        });
      } finally {
        gate.close();
        confirmation.resolve(undefined);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener("unhandledRejection", collect);
    }
  });
  it.each([129, 300])("DH04-09 keeps root subscribers connected for %i visible sessions", async (count) => {
    const phase = async <T>(label: string, operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out: ${label}`));
          }, 10000);
        })]);
      } catch (error) {
        throw new Error(`Phase failed: ${label}`, { cause: error });
      } finally {
        clearTimeout(timer);
      }
    };
    const f = await phase("setup", setup({ creatorView: true, roles: { creator: ["discover"], reader: ["discover"] }, registryCaps: { maxResources: 1024, maxBindings: 1024 } }));
    const creator = await phase("creator connect", f.raw("creator"));
    await phase("creator initialize", creator.initialize());
    for (let i = 0; i < count - 1; i++) {
      expect(await phase(`create ${String(i)}`, creator.request("createSession", { channel: `ahp-session:/bulk-${String(i).padStart(3, "0")}`, config: { "x-ahp-session-type": f.sessionHeader } }, 10000))).toMatchObject({ result: null });
    }
    for (let i = 0; i < count - 1; i++) {
      const scope = f.host.sessions.authorization?.getResource(`ahp-session:/bulk-${String(i).padStart(3, "0")}`);
      if (scope === undefined) throw new Error("Fixture session missing");
      f.registry.installBinding({ id: `reader-bulk-${String(i)}`, actor: { kind: "user", principal: { domainId: "local", subject: "reader" } }, scope,
        roles: ["discover"], policies: [f.policy], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
    }
    const reader = await phase("reader connect", f.raw("reader"));
    expect(await phase("reader initialize root", reader.request("initialize", { channel: "ahp-root://", clientId: "reader", protocolVersions: ["1.0.0"], initialSubscriptions: ["ahp-root://"] }, 10000))).toMatchObject({ result: { snapshots: [{ state: { activeSessions: count } }] } });
    const snapshot = await phase("creator subscribe root", creator.request("subscribe", { channel: "ahp-root://" }, 10000));
    expect(snapshot).toMatchObject({ result: { snapshot: { state: { activeSessions: count } } } });
    expect(creator.socket.readyState).toBe(WebSocket.OPEN);
    const added = "ahp-session:/later-visible";
    expect(await phase("create later visible", creator.request("createSession", { channel: added, config: { "x-ahp-session-type": f.sessionHeader } }, 10000))).toMatchObject({ result: null });
    await phase("creator added notification", creator.frames.waitFor((frame) => typeof frame === "object" && frame !== null && "method" in frame && frame.method === "root/sessionAdded" && JSON.stringify(frame).includes(added), 10000));
    await phase("dispatch summary", f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "Visible summary barrier" } }));
    const summary = (frame: unknown) => typeof frame === "object" && frame !== null && "method" in frame && frame.method === "root/sessionSummaryChanged" && JSON.stringify(frame).includes("Visible summary barrier");
    await phase("creator summary notification", creator.frames.waitFor(summary, 10000));
    await phase("reader summary notification", reader.frames.waitFor(summary, 10000));
    expect(JSON.stringify(reader.frames.frames)).not.toContain(added);
    expect(creator.socket.readyState).toBe(WebSocket.OPEN);
    expect(reader.socket.readyState).toBe(WebSocket.OPEN);
  }, 30000);
  it.each([129, 300])("DH04-01 lists %i real protected sessions exactly once", async (count) => {
    const f = await setup({ creatorView: true, roles: { creator: ["discover"] }, registryCaps: { maxResources: 1024, maxBindings: 1024 } });
    const creator = await f.raw("creator");
    await creator.initialize();
    for (let i = 0; i < count - 1; i++) {
      const result = await creator.request("createSession", { channel: `ahp-session:/bulk-${String(i).padStart(3, "0")}`, config: { "x-ahp-session-type": f.sessionHeader } }, 10000);
      expect(result).toMatchObject({ result: null });
    }
    const items: { resource: string; modifiedAt: string }[] = [];
    let cursor: string | undefined;
    do {
      const response = await creator.request("listSessions", { channel: "ahp-root://", limit: 50, ...(cursor === undefined ? {} : { cursor }) }, 10000);
      expect(response).toHaveProperty("result.items");
      const page = (response as { result: { items: { resource: string; modifiedAt: string }[]; nextCursor?: string } }).result;
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(items).toHaveLength(count);
    expect(new Set(items.map((item) => item.resource)).size).toBe(count);
    expect(items).toEqual([...items].sort((a, b) => a.modifiedAt === b.modifiedAt ? (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0) : (a.modifiedAt > b.modifiedAt ? -1 : 1)));
  }, 30000);
  it("DH04-04 exposes the fixed cursor reset error on the public transport", async () => {
    const f = await setup();
    const reader = await f.raw("reader");
    await reader.initialize();
    expect(await reader.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: "unknown" })).toMatchObject({ error: { code: -32602, message: "Cursor expired" } });
  });
  it("DH04-04 sanitizes arbitrary protected listing failures", async () => {
    let fail = false;
    const f = await setup({ route: (resource) => {
      if (fail) throw new Error("INTERNAL-CANARY");
      return { route: { origin: resource, targets: [resource] } };
    } });
    const reader = await f.raw("reader");
    await reader.initialize();
    fail = true;
    const response = await reader.request("listSessions", { channel: "ahp-root://" });
    expect(response).toMatchObject({ error: { code: -32600, message: "Protected view unavailable" } });
    expect(JSON.stringify(response)).not.toContain("INTERNAL-CANARY");
  });
  it("DH04-04 claims a cursor once for concurrent page requests", async () => {
    const f = await setup({ creatorView: true, roles: { creator: ["discover"] } });
    const creator = await f.raw("creator");
    await creator.initialize();
    await creator.request("createSession", { channel: "ahp-session:/second", config: { "x-ahp-session-type": f.sessionHeader } });
    const first = await creator.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { result: { nextCursor: string } };
    const params = { channel: "ahp-root://", limit: 1, cursor: first.result.nextCursor };
    const replies = await Promise.all([creator.request("listSessions", params), creator.request("listSessions", params)]);
    expect(replies.filter((reply) => typeof reply === "object" && reply !== null && "result" in reply)).toHaveLength(1);
    expect(replies.filter((reply) => typeof reply === "object" && reply !== null && "error" in reply)).toEqual([expect.objectContaining({ error: { code: -32602, message: "Cursor expired" } })]);
  });
  it("V04 a failed repeated snapshot closes the old view after suppressing an in-flight event", async () => {
    let armed = false;
    let calls = 0;
    const eventEntered = Promise.withResolvers<undefined>();
    const snapshotEntered = Promise.withResolvers<undefined>();
    const event = Promise.withResolvers<"allow">();
    const snapshot = Promise.withResolvers<"deny">();
    const f = await setup({ permission: () => {
      if (!armed) return Promise.resolve("allow");
      calls += 1;
      if (calls === 1) {
        eventEntered.resolve(undefined);
        return event.promise;
      }
      if (calls === 2) {
        snapshotEntered.resolve(undefined);
        return snapshot.promise;
      }
      return Promise.resolve("allow");
    } });
    const reader = await f.raw("reader");
    await reader.initialize([channel]);
    armed = true;
    await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "SUPPRESSED-EVENT-CANARY" } });
    await eventEntered.promise;
    const repeated = reader.request("subscribe", { channel }).catch(() => undefined);
    await snapshotEntered.promise;
    event.resolve("allow");
    // Released event work consists only of promise continuations. Drain that turn
    // before rejecting the separate snapshot; no wall-clock sleep selects the race.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(reader.frames.frames.some(actionWithTitle("SUPPRESSED-EVENT-CANARY"))).toBe(false);
    snapshot.resolve("deny");
    await repeated;
    await vi.waitFor(() => {
      expect(reader.socket.readyState).toBe(WebSocket.CLOSED);
    });
  });
  for (const budget of ["count", "bytes"] as const) {
    it("V04 bounded " + budget + " closes a stalled delivery queue without flushing protected payloads", async () => {
      let armed = false;
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<"allow">();
      const f = await setup({ permission: () => {
        if (armed) {
          entered.resolve(undefined);
          return release.promise;
        }
        return Promise.resolve("allow");
      } });
      const reader = await f.raw("reader");
      await reader.initialize([channel]);
      const closed = new Promise<void>((resolve) => reader.socket.once("close", () => {
        resolve();
      }));
      armed = true;
      const title = "QUEUE-SECRET-CANARY" + (budget === "bytes" ? "x".repeat(900000) : "");
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title } });
      await entered.promise;
      const count = budget === "bytes" ? 4 : 260;
      for (let index = 2; index <= count; index += 1) await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: index, action: { type: "session/titleChanged", title } });
      await closed;
      release.resolve("allow");
      expect(JSON.stringify(reader.frames.frames)).not.toContain("QUEUE-SECRET-CANARY");
    });
  }
  it("V03/V05 a real SDK root subscriber stays connected through an authorized canonical addition", async () => {
    const f = await setup({ creatorView: true, roles: { creator: ["discover"] } });
    const inner = await connectPolicyTransport(f.url, "creator");
    const wire: string[] = [];
    const transport: AhpTransport = { send: (message) => {
      inner.send(typeof message === "string" ? message : JSON.stringify(message));
    },
    close: () => inner.close(), recv: async () => {
      const frame = await inner.recv();
      if (frame?.kind === "text") wire.push(frame.text);
      return frame;
    } };
    const client = new AhpClient(transport);
    clients.push(client);
    client.connect();
    const initialized = await client.initialize({ clientId: "creator", protocolVersions: ["1.0.0"], initialSubscriptions: ["ahp-root://"] });
    const before = initialized.snapshots[0]?.state as RootState;
    expect(before).toEqual({ agents: [], activeSessions: 1 });
    const added = "ahp-session:/second-visible";
    await client.request("createSession", { channel: added, config: { "x-ahp-session-type": f.sessionHeader } });
    // The server sends this after canonical create/count publication. Its reply is
    // a causal ingress barrier; the repeated snapshot is the reducer comparison.
    await client.ping();
    const next = await client.subscribe("ahp-root://");
    const actions = wire.map((line) => JSON.parse(line) as { method?: string; params?: { channel?: string; action?: RootAction; summary?: { resource: string } } });
    expect(actions.some((frame) => frame.method === "root/sessionAdded" && frame.params?.summary?.resource === added)).toBe(true);
    const counts = actions.filter((frame) => frame.method === "action" && frame.params?.channel === "ahp-root://").map((frame) => frame.params?.action).filter((action): action is RootAction => action !== undefined);
    expect(counts.length).toBeGreaterThan(0);
    expect(counts.reduce((state, action) => rootReducer(state, action), before)).toEqual(next.result.snapshot?.state);
    expect(next.result.snapshot?.state).toEqual({ agents: [], activeSessions: 2 });
    expect(wire.join("")).not.toContain("HIDDEN-SCHEMA-CANARY");
    const renamed = f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "Reordered first session" } });
    f.registry.invalidateExternal("catalogue-order-check");
    f.registry.drainInvalidations();
    await renamed;
    await client.ping();
    expect((await client.subscribe("ahp-root://")).result.snapshot?.state).toEqual({ agents: [], activeSessions: 2 });
  });
  for (const outcome of ["allow", "deny"] as const) {
    it("V04 an abandoned invalidation refresh cannot revive or close an unsubscribed view: " + outcome, async () => {
      let armed = false;
      let blocked = false;
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<"allow" | "deny">();
      const f = await setup({ permission: () => {
        if (armed && !blocked) {
          blocked = true;
          entered.resolve(undefined);
          return release.promise;
        }
        return Promise.resolve("allow");
      } });
      const reader = await f.raw("reader");
      await reader.initialize([channel]);
      armed = true;
      f.registry.invalidateExternal("refresh-check");
      f.registry.drainInvalidations();
      await entered.promise;
      reader.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "unsubscribe", params: { channel } }));
      await reader.request("ping", { channel: "ahp-root://" });
      release.resolve(outcome);
      expect(await reader.request("subscribe", { channel })).toMatchObject({ result: { snapshot: { resource: channel } } });
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "REFRESH-DRAIN-BARRIER" } });
      await reader.frames.waitFor(actionWithTitle("REFRESH-DRAIN-BARRIER"));
      expect(reader.socket.readyState).toBe(WebSocket.OPEN);
    });
  }
  it("V03/V04 permission-only root membership gain closes the view without a fabricated native event", async () => {
    const f = await setup();
    const stranger = await f.raw("stranger");
    expect(await stranger.initialize(["ahp-root://"])).toMatchObject({ result: { snapshots: [{ state: { activeSessions: 0 } }] } });
    const scope = f.host.sessions.authorization?.getResource(channel);
    const actor = [...f.contexts.values()].find((record) => record.context.actor.principal.subject === "stranger")?.context.actor;
    if (scope === undefined || actor === undefined) throw new Error("Missing actual authority");
    const closed = new Promise<void>((resolve) => stranger.socket.once("close", () => {
      resolve();
    }));
    f.registry.installBinding({ id: "new-resource-read", actor, scope, roles: ["discover"], policies: [f.policy], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
    f.registry.drainInvalidations();
    await closed;
    expect(JSON.stringify(stranger.frames.frames)).not.toContain(channel);
  });
  it("V02/V06 canonical advertisements stay internal in snapshots and accepted action frames", async () => {
    const f = await setup();
    const reader = await f.raw("reader");
    await reader.initialize([channel]);
    const registration = f.registrations[0];
    if (registration === undefined) throw new Error("Missing registration");
    const activeClient = { clientId: "trusted-host-advertiser", tools: [toAhpToolDefinition(registration.definition)] };
    const envelope = await f.host.sessions.dispatchAction({ channel, clientId: activeClient.clientId, clientSeq: 1, action: { type: "session/activeClientSet", activeClient } });
    expect(envelope.rejectionReason).toBeUndefined();
    await reader.frames.waitFor((frame) => typeof frame === "object" && frame !== null && "method" in frame && frame.method === "action");
    expect(await reader.request("subscribe", { channel })).toMatchObject({ result: { snapshot: { state: { activeClients: [{ clientId: activeClient.clientId, tools: [] }] } } } });
    expect(JSON.stringify(reader.frames.frames)).not.toContain("HIDDEN-SCHEMA-CANARY");
    expect(JSON.stringify(f.host.sessions.getSessionSnapshot(channel)?.state.activeClients)).toContain("HIDDEN-SCHEMA-CANARY");
    reader.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "dispatchAction", params: { channel, clientSeq: 2,
      action: { type: "session/activeClientSet", activeClient: { clientId: "reader", tools: [{ name: "MALICIOUS-ECHO-CANARY" }] } } } }));
    await reader.request("ping", { channel: "ahp-root://" });
    expect(JSON.stringify(reader.frames.frames)).not.toContain("MALICIOUS-ECHO-CANARY");
    expect(f.host.sessions.getSessionSnapshot(channel)?.state.activeClients).toEqual([activeClient]);
  });
  for (const transition of ["unsubscribe", "resnapshot"] as const) {
    it("V04 an awaited event cannot cross " + transition + " ownership or regress the SDK view", async () => {
      let armed = false;
      let blocked = false;
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<"allow">();
      const f = await setup({ permission: () => {
        if (armed && !blocked) {
          blocked = true;
          entered.resolve(undefined);
          return release.promise;
        }
        return Promise.resolve("allow");
      } });
      const reader = await f.raw("reader");
      await reader.initialize([channel]);
      armed = true;
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "STALE-EVENT-CANARY" } });
      await entered.promise;
      if (transition === "unsubscribe") {
        reader.socket.send(JSON.stringify({ jsonrpc: "2.0", method: "unsubscribe", params: { channel } }));
        await reader.request("ping", { channel: "ahp-root://" });
      }
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 2, action: { type: "session/titleChanged", title: "new snapshot" } });
      const snapshot = await reader.request("subscribe", { channel });
      expect(snapshot).toMatchObject({ result: { snapshot: { state: { title: "new snapshot" } } } });
      release.resolve("allow");
      await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 3, action: { type: "session/titleChanged", title: "QUEUE-DRAIN-BARRIER" } });
      await reader.frames.waitFor(actionWithTitle("QUEUE-DRAIN-BARRIER"));
      expect(reader.frames.frames.some(actionWithTitle("STALE-EVENT-CANARY"))).toBe(false);
    });
  }
  for (const boundary of ["snapshot", "repeated snapshot", "action"] as const) {
    it("V04 final transport setup revocation prevents " + boundary + " disclosure", async () => {
      let inSend = false;
      let revoked = false;
      const f = await setup({ onSecurityCheck: () => {
        if (!inSend || revoked) return;
        revoked = true;
        const scope = f.host.sessions.authorization?.getResource(channel);
        if (scope !== undefined) f.registry.removeBinding({ bindingId: "fixture-grant-reader", scope, revision: 1 });
      } });
      const reader = await f.raw("reader");
      await reader.initialize(boundary === "snapshot" ? [] : [channel]);
      const record = [...f.contexts.values()].find((entry) => entry.context.actor.principal.subject === "reader");
      const context = record === undefined ? undefined : contexts.get(record.context.connectionId);
      if (context === undefined) throw new Error("Missing actual transport context");
      const original = context.send.bind(context);
      vi.spyOn(context, "send").mockImplementation((...args) => {
        const message = args[0];
        inSend = boundary !== "action" ? "result" in message && JSON.stringify(message.result).includes(channel) : "method" in message && message.method === "action";
        try {
          return original(...args);
        } finally {
          inSend = false;
        }
      });
      if (boundary !== "action") {
        expect(await reader.request("subscribe", { channel })).toMatchObject({ error: { message: "Protected reply unavailable" } });
        if (boundary === "repeated snapshot") await vi.waitFor(() => {
          expect(reader.socket.readyState).toBe(WebSocket.CLOSED);
        });
      } else {
        const closed = new Promise<void>((resolve) => reader.socket.once("close", () => {
          resolve();
        }));
        await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "FINAL-SEND-CANARY" } });
        await closed;
        expect(reader.frames.frames.some(actionWithTitle("FINAL-SEND-CANARY"))).toBe(false);
      }
      expect(revoked).toBe(true);
    });
  }
  it("V01 denied initial and mixed batches disclose nothing; a retry cannot retain denied subscriptions", async () => {
    const f = await setup();
    const stranger = await f.raw("stranger");
    expect(await stranger.request("initialize", { channel: "ahp-root://", clientId: "reader", protocolVersions: ["1.0.0"], initialSubscriptions: ["ahp-root://", channel] })).toMatchObject({ error: { message: "Protected view unavailable" } });
    expect(JSON.stringify(stranger.frames.frames)).not.toContain("HIDDEN-SCHEMA-CANARY");
    expect(await stranger.initialize(["ahp-root://"])).toMatchObject({ result: { snapshots: [{ state: { agents: [], activeSessions: 0 } }] } });
    expect(await stranger.request("subscribe", { channel })).toMatchObject({ error: { message: "Protected view unavailable" } });
    expect(await stranger.request("listSessions", { channel: "ahp-root://" })).toMatchObject({ result: { items: [] } });
    await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "HIDDEN-TITLE-CANARY" } });
    await stranger.request("ping", { channel: "ahp-root://" });
    expect(JSON.stringify(stranger.frames.frames)).not.toContain("HIDDEN-TITLE-CANARY");
  });

  it("V02/V03 allowed root and repeated snapshots omit raw schemas and provider catalogue", async () => {
    const f = await setup();
    const reader = await f.raw("reader");
    expect(await reader.initialize(["ahp-root://", channel])).toMatchObject({ result: { snapshots: [{ state: { agents: [], activeSessions: 1 } }, { state: { _meta: {}, activeClients: [] } }] } });
    expect(await reader.request("subscribe", { channel })).toMatchObject({ result: { snapshot: { resource: channel, state: { _meta: {} } } } });
    expect(await reader.request("listSessions", { channel: "ahp-root://" })).toMatchObject({ result: { items: [{ resource: channel, provider: "mock" }] } });
    expect(JSON.stringify(reader.frames.frames)).not.toContain("HIDDEN-SCHEMA-CANARY");
    expect(JSON.stringify(f.host.sessions.getSessionSnapshot(channel))).toContain("HIDDEN-SCHEMA-CANARY");
  });

  it("V05/V07 actual SDK transport and reducer observe permitted authored text with genuine sequence", async () => {
    const f = await setup();
    const inner = await connectPolicyTransport(f.url, "reader");
    const wire: string[] = [];
    const transport: AhpTransport = { send: (message) => {
      inner.send(typeof message === "string" ? message : JSON.stringify(message));
    }, close: () => inner.close(), recv: async () => {
      const frame = await inner.recv();
      if (frame?.kind === "text") wire.push(frame.text);
      return frame;
    } };
    const client = new AhpClient(transport);
    clients.push(client);
    client.connect();
    const initialized = await client.initialize({ clientId: "reader", protocolVersions: ["1.0.0"], initialSubscriptions: [channel] });
    const before = initialized.snapshots[0]?.state as SessionState;
    const events = client.events();
    const delivered = events.next();
    const envelope = await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "Authored HIDDEN-SCHEMA-CANARY" } });
    const received = await delivered;
    expect(received.done).toBe(false);
    const raw = wire.map((line) => JSON.parse(line) as { method?: string; params?: { action: SessionAction; serverSeq: number } }).find((message) => message.method === "action");
    expect(raw?.params?.serverSeq).toBe(envelope.serverSeq);
    const after = await client.subscribe(channel);
    expect(sessionReducer(before, raw?.params?.action as SessionAction)).toEqual(after.result.snapshot?.state);
    expect(JSON.stringify(wire)).toContain("Authored HIDDEN-SCHEMA-CANARY");
  });

  it("V04 revocation while an initial permission awaits drops snapshots and all buffered content", async () => {
    const gate = Promise.withResolvers<"allow">();
    let waiting = false;
    const entered = Promise.withResolvers<undefined>();
    const f = await setup({ permission: () => {
      if (waiting) {
        entered.resolve(undefined);
        return gate.promise;
      }
      return Promise.resolve("allow");
    } });
    const reader = await f.raw("reader");
    waiting = true;
    const response = reader.initialize([channel]);
    await entered.promise;
    await f.host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: "session/titleChanged", title: "BUFFERED-SECRET-CANARY" } });
    expect(f.host.status().retainedBytes).toBeGreaterThan(0);
    const scope = f.host.sessions.authorization?.getResource(channel);
    if (scope === undefined) throw new Error("Missing resource");
    expect(f.registry.removeBinding({ bindingId: "fixture-grant-reader", scope, revision: 1 })).toBe(true);
    gate.resolve("allow");
    expect(await response).toMatchObject({ error: { message: "Protected view unavailable" } });
    expect(f.host.status().retainedBytes).toBe(0);
    expect(JSON.stringify(reader.frames.frames)).not.toContain("BUFFERED-SECRET-CANARY");
    expect(JSON.stringify(reader.frames.frames)).not.toContain("HIDDEN-SCHEMA-CANARY");
  });
});
