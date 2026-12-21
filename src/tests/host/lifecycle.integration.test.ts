import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import * as hostedWorkModule from "@host/helpers/work";
import * as routingModule from "@host/helpers/routing";
import { HOST_HEALTH_LIVE_PATH, HOST_HEALTH_READY_PATH, HOST_HEALTH_STARTUP_PATH, createAHPServer } from "@host";
import { createAHPServer as legacyCreateAHPServer } from "@websocket";
import { mockProvider } from "@sessions/mock";
import { createExamplePersistence } from "../../../examples/advanced/persistence";
import { createExampleMembership, createExampleNode, ExamplePeer, sessionUri, sharePersistence } from "../../../examples/host/support";
import { createCluster, eventually, onCleanup } from "./cluster";
import { createGates, instrumentStorage } from "./instrument";

const probe = async (port: number, path: string): Promise<{ status: number; body: unknown }> => {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`);
  return { status: response.status, body: await response.json().catch(() => undefined) };
};
const namespaceId = "ahp-namespace:review-app/production";

function replicas() {
  const membership = createExampleMembership(namespaceId, [{ hostId: "review-app", maxInstances: 2 }]);
  const { provider } = createExamplePersistence();
  const storage = provider.durability;
  if (!storage) throw new Error("fixture");
  const replica = (instanceId: string) => {
    const node = createExampleNode({ hostId: "review-app", mode: "replicated", namespaceId, membership, storage, persistence: sharePersistence(provider),
      instanceId, standbyRetryMs: 20 });
    onCleanup(() => node.stop());
    return node;
  };
  return { replica, membership, storage, provider };
}

describe("single and replicated host lifecycle", () => {
  it("DH06-02 refuses routing and leaves orphan ownership unchanged when drained during acquisition", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    const first = await cluster.start("review-a");
    const orphan = await cluster.start("review-c");
    const targetUri = sessionUri("draining-acquire-target");
    const orphanUri = sessionUri("draining-acquire-orphan");
    const writer = await cluster.peer("review-a", "senior");
    const orphanWriter = await cluster.peer("review-c", "senior");
    await writer.call("createSession", { channel: targetUri });
    await orphanWriter.call("createSession", { channel: orphanUri });
    await first.stop();
    await orphan.stop();
    const observerStorage = instrumentStorage(cluster.storage, createGates());
    const observer = await cluster.start("review-b", { storage: observerStorage.storage });
    await eventually(() => observer.host.status().ready, "observer ready");
    const caller = await cluster.peer("review-b", "senior");
    const coordination = observerStorage.control.lease?.coordination;
    if (!coordination) throw new Error("fixture");
    const before = await coordination.locate({ sessionUri: orphanUri });
    expect(before).toMatchObject({ hostId: "review-c" });
    const gates = createGates();
    const hold = gates.hold("acquire:after");
    const instrumented = instrumentStorage(cluster.storage, gates);
    const endpoint = cluster.endpoints.get("review-a");
    if (!endpoint) throw new Error("fixture");
    const node = createExampleNode({ hostId: "review-a", mode: "distributed", namespaceId: cluster.membership.policy.namespaceId,
      membership: cluster.membership, storage: instrumented.storage, persistence: sharePersistence(cluster.persistence), adoption: "automatic",
      routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint } });
    const phases: string[] = [];
    const sample = () => {
      const status = node.host.status();
      phases.push(status.phase);
      expect(status.ready).toBe(false);
    };
    const start = node.host.start().then(() => "started", () => "rejected");
    try {
      await hold.reached;
      const drain = node.host.drain();
      sample();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      sample();
      hold.release();
      for (let turn = 0; turn < 20; turn++) {
        await Promise.resolve();
        sample();
      }
      await drain;
      expect(await start).toBe("rejected");
      sample();
      expect(phases).not.toContain("recovering");
      expect(phases).not.toContain("active");
      expect(phases.at(-1)).toBe("stopped");
      expect((await caller.request("subscribe", { channel: targetUri })).error).toEqual({ code: -32603, message: "Routed request unavailable" });
      expect(await coordination.locate({ sessionUri: orphanUri })).toEqual(before);
      expect(instrumented.control.calls.get("adopt") ?? 0).toBe(0);
      expect(instrumented.control.releases).toBe(1);
    } finally {
      gates.releaseAll();
      await node.stop().catch(() => undefined);
    }
  });

  it("DH06-02 keeps draining when standby is reported during held acquisition", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("acquire:after");
    const instrumented = instrumentStorage(storage, gates);
    let standby: (() => void) | undefined;
    const wrapped = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const waiting = args[2]?.standby;
      if (waiting?.onStandby !== undefined) standby = () => {
        waiting.onStandby?.();
      };
      return instrumented.storage.acquire(...args);
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app", maxInstances: 2 }]);
    const node = createExampleNode({ hostId: "review-app", mode: "replicated", namespaceId, membership, storage: wrapped,
      persistence: sharePersistence(provider), instanceId: "drain-standby" });
    try {
      await node.host.start();
      await hold.reached;
      const drain = node.host.drain();
      standby?.();
      expect(standby).toBeDefined();
      expect(node.host.status()).toMatchObject({ phase: "draining", ready: false });
      hold.release();
      await drain;
      expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
      expect(instrumented.control.releases).toBe(1);
    } finally {
      gates.releaseAll();
      await node.stop().catch(() => undefined);
    }
  });

  it("DH06-02 preserves listener startup failure when lease cleanup fails", async () => {
    const occupied = createServer();
    await new Promise<void>((resolve) => {
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("fixture");
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const failing = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await storage.acquire(...args);
      return { ...lease, async release() {
        await lease.release();
        throw new Error("lease release failed");
      } };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: failing,
      persistence: sharePersistence(provider), instanceId: "start-error", publicPort: address.port });
    try {
      const failure = await node.host.start().then(() => undefined, (error: unknown) => error);
      expect(failure).toMatchObject({ code: "EADDRINUSE" });
      expect((failure as Error).cause).toBeInstanceOf(AggregateError);
      expect(((failure as Error).cause as Error).message).toBe("AHP host shutdown failed");
      await expect(node.host.stop()).rejects.toThrow("AHP host shutdown failed");
      expect(node.host.status().phase).toBe("stopped");
    } finally {
      await node.stop().catch(() => undefined);
      await new Promise<void>((resolve, reject) => {
        occupied.close((error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  });

  it("DH06-02 keeps draining while activation completes", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const recovery = gates.hold("work:recovery");
    const role = gates.hold("role:draining");
    const instrumented = instrumentStorage(storage, gates);
    const heldStorage = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await instrumented.storage.acquire(...args);
      const coordination = lease.coordination;
      if (!coordination) throw new Error("fixture");
      return { ...lease, coordination: { ...coordination, async setRole(value: Parameters<typeof coordination.setRole>[0]) {
        if (value === "draining") await gates.pass("role:draining");
        await coordination.setRole(value);
      } } };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: heldStorage,
      persistence: sharePersistence(provider), instanceId: "drain-activation" });
    try {
      const start = node.host.start();
      await recovery.reached;
      const drain = node.host.drain();
      await role.reached;
      expect(node.host.status().phase).toBe("draining");
      recovery.release();
      await start;
      expect(node.host.status()).toMatchObject({ phase: "draining", ready: false });
      role.release();
      await drain;
      expect(node.host.status().phase).toBe("stopped");
    } finally {
      gates.releaseAll();
      await node.stop().catch(() => undefined);
    }
  });

  it("DH06-04 reports a timed-out activation and releases its late lease", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("acquire:after");
    const instrumented = instrumentStorage(storage, gates);
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: instrumented.storage,
      persistence: sharePersistence(provider), instanceId: "activation-timeout" });
    const start = node.host.start().then(() => "started", () => "rejected");
    await hold.reached;
    const stop = node.host.stop().then(() => "clean", (error: unknown) => error);
    try {
      const result = await Promise.race([stop, new Promise<"still pending">((resolve) => {
        setTimeout(() => {
          resolve("still pending");
        }, 6_000);
      })]);
      expect(result).toBeInstanceOf(AggregateError);
      expect(String((result as AggregateError).errors)).toContain("activation");
      expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
    } finally {
      hold.release();
      await start;
      await node.stop().catch(() => undefined);
    }
    expect(instrumented.control.releases).toBe(1);
  }, 10_000);

  it("DH06-02 releases a lease acquired after shutdown begins", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("acquire:after");
    const instrumented = instrumentStorage(storage, gates);
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const intervals = vi.spyOn(globalThis, "setInterval");
    onCleanup(() => {
      timeouts.mockRestore();
      intervals.mockRestore();
      return Promise.resolve();
    });
    let releases = 0;
    const counted = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await instrumented.storage.acquire(...args);
      return { ...lease, async release() {
        releases += 1;
        await lease.release();
      } };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: counted,
      persistence: sharePersistence(provider), instanceId: "late-acquisition" });
    onCleanup(async () => {
      gates.releaseAll();
      await node.stop();
    });
    const start = node.host.start().then(() => "started", () => "rejected");
    await hold.reached;
    let stopped = false;
    const stop = node.host.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
    expect(stopped).toBe(false);
    hold.release();
    await stop;
    expect(await start).toBe("rejected");
    expect(releases).toBe(1);
    expect(instrumented.control.lease?.isOpen()).toBe(false);
    expect(instrumented.control.coordinationSubscriptions).toBe(0);
    expect(instrumented.control.workSubscriptions).toBe(0);
    expect(timeouts.mock.calls.filter(([callback]) => typeof callback === "function" && callback.name === "watchCredential")).toHaveLength(0);
    expect(intervals.mock.calls.filter(([callback]) => typeof callback === "function" && String(callback).includes("reconcile"))).toHaveLength(0);
    expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
    await expect(node.host.start()).rejects.toThrow("AHP host cannot be started after shutdown has begun.");
  });

  it("DH06-02 reports failure releasing a late-acquired lease", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("acquire:after");
    const instrumented = instrumentStorage(storage, gates);
    let releases = 0;
    const failing = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await instrumented.storage.acquire(...args);
      return { ...lease, async release() {
        releases += 1;
        await lease.release();
        throw new Error("late lease cleanup failed");
      } };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: failing,
      persistence: sharePersistence(provider), instanceId: "late-cleanup-failure" });
    onCleanup(async () => {
      gates.releaseAll();
      await node.stop();
    });
    const start = node.host.start().then(() => "started", () => "rejected");
    await hold.reached;
    const stop = node.host.stop();
    hold.release();
    await expect(stop).rejects.toThrow("AHP host shutdown failed");
    expect(await start).toBe("rejected");
    expect(releases).toBe(1);
    expect(instrumented.control.lease?.isOpen()).toBe(false);
    expect(instrumented.control.coordinationSubscriptions).toBe(0);
    expect(instrumented.control.workSubscriptions).toBe(0);
    expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
    await expect(node.host.start()).rejects.toThrow("AHP host cannot be started after shutdown has begun.");
  });

  it("DH06-02 reports a lease cleanup failure and remains stopped", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    let releases = 0;
    const failing = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await storage.acquire(...args);
      return { ...lease, async release() {
        releases += 1;
        await lease.release();
        throw new Error("lease cleanup failed");
      } };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: failing,
      persistence: sharePersistence(provider), instanceId: "failed-cleanup" });
    onCleanup(() => node.stop());
    await node.host.start();
    await expect(node.host.stop()).rejects.toThrow("AHP host shutdown failed");
    expect(releases).toBe(1);
    expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
    await expect(node.host.start()).rejects.toThrow("AHP host cannot be started after shutdown has begun.");
  });

  it("DH06-02 stops while hosted work is starting without retaining its subscription", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("work:recovery");
    const instrumented = instrumentStorage(storage, gates);
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: instrumented.storage,
      persistence: sharePersistence(provider), instanceId: "work-start-race" });
    onCleanup(async () => {
      gates.releaseAll();
      await node.stop();
    });
    const start = node.host.start().then(() => "started", () => "rejected");
    await hold.reached;
    expect(instrumented.control.workSubscriptions).toBe(1);
    const stop = node.host.stop();
    expect(instrumented.control.workUnsubscriptions).toBe(1);
    hold.release();
    await stop;
    expect(await start).toBe("rejected");
    expect(instrumented.control.workSubscriptions).toBe(1);
    expect(instrumented.control.workUnsubscriptions).toBe(1);
    expect(instrumented.control.coordinationSubscriptions).toBe(0);
    expect(node.host.status()).toMatchObject({ phase: "stopped", ready: false });
  });

  it("DH06-02 installs the authority timer after transient host unavailability", async () => {
    const original = hostedWorkModule.createHostedWork;
    const factory = vi.spyOn(hostedWorkModule, "createHostedWork").mockImplementation((options, ...args) => original({ ...options,
      agentWork: options.agentWork && { ...options.agentWork, hooks: { onLeaseAuthorityLost: () => ({ action: "requeue" }) } },
    }, ...args));
    const timers = vi.spyOn(globalThis, "setInterval");
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("work:recovery");
    const instrumented = instrumentStorage(storage, gates);
    let current = true;
    const transient = { async acquire(...args: Parameters<typeof storage.acquire>) {
      const lease = await instrumented.storage.acquire(...args);
      return { ...lease, isOpen: () => current && lease.isOpen() };
    } };
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: transient,
      persistence: sharePersistence(provider), instanceId: "transient-work-timer" });
    try {
      const start = node.host.start();
      await hold.reached;
      current = false;
      hold.release();
      await start;
      current = true;
      expect(timers.mock.calls.filter(([callback, delay]) => delay === 30_000 && typeof callback === "function"
        && callback.name.includes("authorityChanged"))).toHaveLength(1);
      expect(node.host.status().ready).toBe(true);
    } finally {
      current = true;
      gates.releaseAll();
      await node.stop().catch(() => undefined);
      timers.mockRestore();
      factory.mockRestore();
    }
  });

  it("DH06-02 does not install the work authority timer after close", async () => {
    const original = hostedWorkModule.createHostedWork;
    const factory = vi.spyOn(hostedWorkModule, "createHostedWork").mockImplementation((options, ...args) => original({ ...options,
      agentWork: options.agentWork && { ...options.agentWork, hooks: { onLeaseAuthorityLost: () => ({ action: "requeue" }) } },
    }, ...args));
    const timers = vi.spyOn(globalThis, "setInterval");
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const gates = createGates();
    const hold = gates.hold("work:recovery");
    const instrumented = instrumentStorage(storage, gates);
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app" }]);
    const node = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage: instrumented.storage,
      persistence: sharePersistence(provider), instanceId: "work-timer-race" });
    try {
      const start = node.host.start().then(() => "started", () => "rejected");
      await hold.reached;
      const stop = node.host.stop();
      hold.release();
      await stop;
      expect(await start).toBe("rejected");
      expect(timers.mock.calls.filter(([callback, delay]) => delay === 30_000 && typeof callback === "function"
        && callback.name.includes("authorityChanged"))).toHaveLength(0);
      expect(node.host.status().phase).toBe("stopped");
      const control = createExampleNode({ hostId: "review-app", mode: "partitioned", namespaceId, membership, storage,
        persistence: sharePersistence(provider), instanceId: "work-timer-control" });
      onCleanup(() => control.stop());
      await control.host.start();
      expect(timers.mock.calls.filter(([callback, delay]) => delay === 30_000 && typeof callback === "function"
        && callback.name.includes("authorityChanged"))).toHaveLength(1);
      await control.host.stop();
    } finally {
      gates.releaseAll();
      for (const [index, call] of timers.mock.calls.entries()) {
        if (call[1] === 30_000 && typeof call[0] === "function" && call[0].name.includes("authorityChanged")) {
          clearInterval(timers.mock.results[index]?.value as ReturnType<typeof setInterval> | undefined);
        }
      }
      timers.mockRestore();
      factory.mockRestore();
      await node.stop().catch(() => undefined);
    }
  });

  it("DH06-01 installs and releases active distributed resources once", async () => {
    const cluster = await createCluster(["review-a"], {}, false);
    const instrumented = instrumentStorage(cluster.storage, createGates());
    const endpoint = cluster.endpoints.get("review-a");
    if (!endpoint) throw new Error("fixture");
    let relayStarts = 0;
    let relayStops = 0;
    const original = routingModule.createRelayListener;
    const relay = vi.spyOn(routingModule, "createRelayListener").mockImplementation((options) => {
      const listener = original(options);
      return { ...listener, start() {
        relayStarts += 1;
        return listener.start();
      }, stop() {
        relayStops += 1;
        return listener.stop();
      } };
    });
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const intervals = vi.spyOn(globalThis, "setInterval");
    const clearTimeouts = vi.spyOn(globalThis, "clearTimeout");
    const clearIntervals = vi.spyOn(globalThis, "clearInterval");
    const node = createExampleNode({ hostId: "review-a", mode: "distributed", namespaceId: cluster.membership.policy.namespaceId,
      membership: cluster.membership, storage: instrumented.storage, persistence: sharePersistence(cluster.persistence),
      routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint } });
    try {
      const [first, second] = await Promise.all([node.host.start(), node.host.start()]);
      expect(second).toEqual(first);
      expect(node.host.status().phase).toBe("active");
      expect(await Promise.all([node.host.start(), node.host.start()])).toEqual([first, first]);
      const credential = timeouts.mock.calls.findIndex(([callback]) => typeof callback === "function" && callback.name === "watchCredential");
      const sweep = intervals.mock.calls.findIndex(([callback]) => typeof callback === "function" && String(callback).includes("reconcile"));
      expect(credential).toBeGreaterThanOrEqual(0);
      expect(sweep).toBeGreaterThanOrEqual(0);
      expect(timeouts.mock.calls.filter(([callback]) => typeof callback === "function" && callback.name === "watchCredential")).toHaveLength(1);
      expect(intervals.mock.calls.filter(([callback]) => typeof callback === "function" && String(callback).includes("reconcile"))).toHaveLength(1);
      expect(instrumented.control.acquisitions).toBe(1);
      expect(instrumented.control.coordinationSubscriptions).toBe(1);
      expect(instrumented.control.workSubscriptions).toBe(1);
      expect(relayStarts).toBe(1);
      await node.host.stop();
      await expect(node.host.start()).rejects.toThrow("AHP host cannot be started after shutdown has begun.");
      expect(instrumented.control.acquisitions).toBe(1);
      expect(instrumented.control.coordinationSubscriptions).toBe(1);
      expect(instrumented.control.workSubscriptions).toBe(1);
      expect(relayStarts).toBe(1);
      expect(timeouts.mock.calls.filter(([callback]) => typeof callback === "function" && callback.name === "watchCredential")).toHaveLength(1);
      expect(intervals.mock.calls.filter(([callback]) => typeof callback === "function" && String(callback).includes("reconcile"))).toHaveLength(1);
      expect(instrumented.control.releases).toBe(1);
      expect(instrumented.control.coordinationUnsubscriptions).toBe(1);
      expect(instrumented.control.workUnsubscriptions).toBe(1);
      expect(relayStops).toBe(1);
      expect(clearTimeouts.mock.calls.filter(([handle]) => handle === timeouts.mock.results[credential]?.value)).toHaveLength(1);
      expect(clearIntervals.mock.calls.filter(([handle]) => handle === intervals.mock.results[sweep]?.value)).toHaveLength(1);
    } finally {
      await node.stop().catch(() => undefined);
      relay.mockRestore();
      timeouts.mockRestore();
      intervals.mockRestore();
      clearTimeouts.mockRestore();
      clearIntervals.mockRestore();
    }
  });

  it("DH06-01 shares concurrent starts while a replica waits in standby", async () => {
    const { storage, provider, membership } = replicas();
    const first = createExampleNode({ hostId: "review-app", mode: "replicated", namespaceId, membership, storage,
      persistence: sharePersistence(provider), instanceId: "active", standbyRetryMs: 20 });
    const instrumented = instrumentStorage(storage, createGates());
    onCleanup(() => first.stop());
    await first.host.start();
    await eventually(() => first.host.status().ready, "active replica");
    const relay = vi.spyOn(routingModule, "createRelayListener");
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const intervals = vi.spyOn(globalThis, "setInterval");
    const clears = vi.spyOn(globalThis, "clearTimeout");
    onCleanup(() => {
      relay.mockRestore();
      timeouts.mockRestore();
      intervals.mockRestore();
      clears.mockRestore();
      return Promise.resolve();
    });
    const standby = createExampleNode({ hostId: "review-app", mode: "replicated", namespaceId, membership, storage: instrumented.storage,
      persistence: sharePersistence(provider), instanceId: "standby", standbyRetryMs: 20 });
    onCleanup(() => standby.stop());
    const [address, concurrent] = await Promise.all([standby.host.start(), standby.host.start()]);
    expect(concurrent).toEqual(address);
    await eventually(() => standby.host.status().phase === "standby", "standby replica");
    expect(await standby.host.start()).toEqual(address);
    expect(instrumented.control.coordinationSubscriptions).toBe(0);
    await first.host.stop();
    await eventually(() => standby.host.status().ready, "standby promotion");
    const promoted = await Promise.all([standby.host.start(), standby.host.start()]);
    expect(promoted).toEqual([address, address]);
    expect(await standby.host.start()).toEqual(address);
    expect(instrumented.control.coordinationSubscriptions).toBe(1);
    expect(instrumented.control.workSubscriptions).toBe(1);
    expect(instrumented.control.acquisitions).toBe(1);
    expect(relay).not.toHaveBeenCalled();
    expect(intervals.mock.calls.filter(([callback]) => typeof callback === "function" && String(callback).includes("reconcile"))).toHaveLength(0);
    const credentials = timeouts.mock.calls.flatMap(([callback], index) => typeof callback === "function" && callback.name === "watchCredential" ? [index] : []);
    expect(credentials).toHaveLength(1);
    await standby.host.stop();
    expect(instrumented.control.releases).toBe(1);
    expect(instrumented.control.coordinationUnsubscriptions).toBe(1);
    expect(instrumented.control.workUnsubscriptions).toBe(1);
    expect(clears.mock.calls.filter(([handle]) => handle === timeouts.mock.results[credentials[0] ?? -1]?.value)).toHaveLength(1);
    expect(standby.host.status().phase).toBe("stopped");
  });

  it("keeps a distributed host unready until its first membership read completes", async () => {
    const cluster = await createCluster(["review-a"], {}, false);
    const gates = createGates();
    const hold = gates.hold("members:before");
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const instrumented = instrumentStorage(cluster.storage, gates);
    const node = await cluster.start("review-a", { storage: instrumented.storage });
    const port = Number(new URL(cluster.url("review-a")).port);
    expect(node.host.status().ready).toBe(false);
    expect((await probe(port, HOST_HEALTH_READY_PATH)).status).toBe(503);
    await hold.reached;
    hold.release();
    await eventually(() => node.host.status().ready, "first membership read");
    expect((await probe(port, HOST_HEALTH_READY_PATH)).status).toBe(200);
  });
  it("retries a failed initial distributed membership read before becoming ready", async () => {
    const cluster = await createCluster(["review-a"], {}, false);
    const instrumented = instrumentStorage(cluster.storage, createGates());
    instrumented.control.outages.set("members", 1);
    const node = await cluster.start("review-a", { storage: instrumented.storage });
    expect(node.host.status().ready).toBe(false);
    await eventually(() => node.host.status().ready, "membership retry", 10_000);
    expect(instrumented.control.calls.get("members")).toBeGreaterThanOrEqual(2);
  });

  it("H0-01 H1-01 H3-01 keeps the default single host unchanged through old and new imports", async () => {
    expect(legacyCreateAHPServer).toBe(createAHPServer);
    const host = createAHPServer({ host: "127.0.0.1", port: 0, sessions: { providers: [mockProvider] } });
    onCleanup(() => host.stop());
    const address = await host.start();
    expect(host.status()).toMatchObject({ mode: "single", phase: "active", ready: true });
    expect(host.status().hostId).toBeUndefined();
    // Without a topology there are no probes, no membership and no routing: plain HTTP keeps its fixed reply.
    expect((await fetch(`http://127.0.0.1:${String(address.port)}${HOST_HEALTH_READY_PATH}`)).status).toBe(426);
    expect(host.routingStats()).toEqual({ connections: 0, links: 0, pending: 0, held: 0 });
    await expect(host.members()).rejects.toThrow();
    await expect(host.drain({ handOverDeadlineMs: 0 })).rejects.toThrow("Invalid hand-over deadline.");
    expect(host.status()).toMatchObject({ phase: "active", ready: true });
    await host.drain();
    await Promise.all([host.stop(), host.stop()]);
    expect(host.status().phase).toBe("stopped");
    await expect(host.start()).rejects.toThrow();
  });

  it("H1-01 H1-02 starts one named host with a derived namespace and no distributed dependency", async () => {
    const host = createAHPServer({ host: "127.0.0.1", port: 0, sessions: { providers: [mockProvider] }, topology: { hostId: "support-app" } });
    onCleanup(() => host.stop());
    const address = await host.start();
    expect(host.status()).toMatchObject({ mode: "single", phase: "active", ready: true, hostId: "support-app", namespaceId: "ahp-namespace:support-app/default" });
    expect((await probe(address.port, HOST_HEALTH_READY_PATH)).status).toBe(200);
    expect((await probe(address.port, HOST_HEALTH_LIVE_PATH)).body).toEqual({ status: "ok", phase: "active" });
  });

  it("H3-02 H3-03 H3-05 H3-06 H1-07 runs one active replica and one healthy standby, then takes over", async () => {
    const { replica } = replicas();
    const first = replica("pod-1");
    const second = replica("pod-2");
    const firstAddress = await first.host.start();
    await eventually(() => first.host.status().ready ? true : undefined, "first replica active");
    const alpha = sessionUri("alpha");
    const peer = await ExamplePeer.connect(`ws://127.0.0.1:${String(firstAddress.port)}/`, "senior");
    onCleanup(() => peer.close());
    await peer.initialize("writer");
    await peer.call("createSession", { channel: alpha });
    const identity = first.host.sessions.authorization?.getResource(alpha);

    // start() resolves for a standby: the listener is bound and observable before it owns anything.
    const secondAddress = await second.host.start();
    await eventually(() => second.host.status().phase === "standby" ? true : undefined, "standby");
    expect(second.host.status()).toMatchObject({ ready: false, hostId: "review-app", instanceId: "pod-2" });
    expect(first.host.status()).toMatchObject({ ready: true, hostId: "review-app", instanceId: "pod-1" });
    // A healthy standby is alive and started, and not ready. It is not a deadlock or a crash loop.
    expect((await probe(secondAddress.port, HOST_HEALTH_LIVE_PATH)).status).toBe(200);
    expect((await probe(secondAddress.port, HOST_HEALTH_STARTUP_PATH)).status).toBe(200);
    expect(await probe(secondAddress.port, HOST_HEALTH_READY_PATH)).toEqual({ status: 503, body: { status: "unavailable", phase: "standby" } });
    await expect(ExamplePeer.connect(`ws://127.0.0.1:${String(secondAddress.port)}/`, "senior")).rejects.toThrow(/503/);
    expect(second.host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    // A third instance exceeds the configured limit for this logical host.
    const third = replica("pod-3");
    await third.host.start().catch(() => undefined);
    await eventually(() => third.host.status().phase === "stopped" ? true : undefined, "third replica refused");
    // The same instance identity cannot join twice.
    const duplicate = replica("pod-2");
    await duplicate.host.start().catch(() => undefined);
    await eventually(() => duplicate.host.status().phase === "stopped" ? true : undefined, "duplicate instance refused");

    const firstEpoch = first.host.status().epoch;
    const firstGeneration = first.host.status().generation;
    await first.stop();
    // Readiness follows valid ownership and finished recovery, in that order.
    await eventually(() => second.host.status().ready ? true : undefined, "takeover");
    expect((await probe(secondAddress.port, HOST_HEALTH_READY_PATH)).status).toBe(200);
    expect(BigInt(second.host.status().epoch ?? "0")).toBe(BigInt(firstEpoch ?? "0") + 1n);
    expect(second.host.status().generation).not.toBe(firstGeneration);
    expect(second.host.sessions.authorization?.getResource(alpha)).toEqual(identity);
    const after = await ExamplePeer.connect(`ws://127.0.0.1:${String(secondAddress.port)}/`, "senior");
    onCleanup(() => after.close());
    await after.initialize("reader");
    const snapshot = await after.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: alpha });
    expect(snapshot.snapshot.state.lifecycle).toBe("ready");
    // Stop and drain are idempotent and bounded.
    await Promise.all([second.host.drain(), second.host.stop(), second.host.drain()]);
    expect(second.host.status().phase).toBe("stopped");
    expect((await fetch(`http://127.0.0.1:${String(secondAddress.port)}${HOST_HEALTH_LIVE_PATH}`).catch(() => undefined))).toBeUndefined();
  });

  it("H3-05 stops a standby that never became active without leaving ownership behind", async () => {
    const { replica } = replicas();
    const first = replica("pod-1");
    const second = replica("pod-2");
    await first.host.start();
    await second.host.start();
    await eventually(() => second.host.status().phase === "standby" ? true : undefined, "standby");
    await second.stop();
    expect(second.host.status().phase).toBe("stopped");
    expect((await first.host.members()).map((member) => member.instanceId)).toEqual(["pod-1"]);
    expect(first.host.status().ready).toBe(true);
  });

  it("H4-01 H4-04 H9-03 isolates two application namespaces that use identical identifiers", async () => {
    const review = sessionUri("review");
    const start = async (hostId: string, name: string) => {
      const id = `ahp-namespace:support/${name}`;
      const { provider } = createExamplePersistence();
      const storage = provider.durability;
      if (!storage) throw new Error("fixture");
      const node = createExampleNode({ hostId, mode: "partitioned", namespaceId: id, membership: createExampleMembership(id, [{ hostId }]), storage, persistence: provider });
      onCleanup(() => node.stop());
      const address = await node.host.start();
      const peer = await ExamplePeer.connect(`ws://127.0.0.1:${String(address.port)}/`, "senior");
      onCleanup(() => peer.close());
      await peer.initialize(`senior@${name}`);
      return { node, peer, storage, provider, id };
    };
    // One process serves both namespaces, each on its own endpoint with its own store and security composition.
    const production = await start("support-production", "production");
    const staging = await start("support-staging", "staging");
    await production.peer.call("createSession", { channel: review });
    await staging.peer.call("createSession", { channel: review });
    await production.peer.call("subscribe", { channel: review });
    production.peer.notify("dispatchAction", { channel: review, clientSeq: 1, action: { type: "session/titleChanged", title: "Production only" } });
    await production.peer.wait(() => production.peer.actions(review).find((envelope) => envelope.action.title === "Production only"), 5_000, "title");
    const a = production.node.host.sessions.authorization?.getResource(review);
    const b = staging.node.host.sessions.authorization?.getResource(review);
    expect(a?.id).toBe(b?.id);
    expect(a?.instanceId).not.toBe(b?.instanceId);
    expect(staging.node.host.sessions.getSessionSnapshot(review)?.state.title).not.toBe("Production only");
    expect(staging.peer.actions(review)).toHaveLength(0);
    expect(production.node.host.status().namespaceId).toBe("ahp-namespace:support/production");
    expect(staging.node.host.status().namespaceId).toBe("ahp-namespace:support/staging");

    // H4-02 H4-07: a store bound to one namespace refuses a host configured for another, whatever it calls itself.
    const intruder = createExampleNode({ hostId: "support-staging", mode: "partitioned", namespaceId: staging.id,
      membership: createExampleMembership(staging.id, [{ hostId: "support-staging" }]), storage: production.storage, persistence: sharePersistence(production.provider) });
    onCleanup(() => intruder.stop());
    await expect(intruder.host.start()).rejects.toThrow();
    expect(production.node.host.sessions.getSessionSnapshot(review)?.state.title).toBe("Production only");
  });

  it("H1-09 H8-05 accepts one trusted configuration per revision and fences members left on an older one", async () => {
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const hosts = [{ hostId: "review-a", endpoint: "ws://127.0.0.1:1/" }, { hostId: "review-b", endpoint: "ws://127.0.0.1:2/" }];
    const shared = "ahp-namespace:review/shared";
    const first = createExampleMembership(shared, hosts, 1);
    const node = (hostId: string, membership: ReturnType<typeof createExampleMembership>, port: number) => {
      const created = createExampleNode({ hostId, mode: "distributed", namespaceId: shared, membership, storage, persistence: sharePersistence(provider),
        routing: { host: "127.0.0.1", port: 0, endpoint: `ws://127.0.0.1:${String(port)}/` } });
      onCleanup(() => created.stop());
      return created;
    };
    const a = node("review-a", first, 1);
    await a.host.start();
    // Same revision, different content: a second root of trust is refused, whoever joins first.
    const conflicting = createExampleMembership(shared, hosts, 1);
    await expect(node("review-b", conflicting, 2).host.start()).rejects.toThrow();
    expect(a.host.status().ready).toBe(true);
    // A newer revision supersedes: the member still running the old configuration is fenced.
    const next = createExampleMembership(shared, hosts, 2);
    const b = node("review-b", next, 2);
    await b.host.start();
    expect(b.host.status().ready).toBe(true);
    await eventually(() => a.host.status().phase === "stopped" ? true : undefined, "stale member fenced", 10_000);
    // An older revision can never rejoin.
    await expect(node("review-a", first, 1).host.start()).rejects.toThrow();
    const rejoined = node("review-a", next, 1);
    await rejoined.host.start();
    expect((await b.host.members()).map((member) => member.hostId)).toEqual(["review-a", "review-b"]);
  });
});
