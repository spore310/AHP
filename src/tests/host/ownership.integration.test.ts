import { describe, expect, it, vi } from "vitest";
import { createHostAdmission } from "@host";
import * as routingModule from "@host/helpers/routing";
import { sessionUri } from "../../../examples/host/support";
import { createCluster, eventually, onCleanup, sharedNamespace } from "./cluster";
import { createGates, gatedLinks, instrumentStorage } from "./instrument";

const title = (uri: string, value: string, clientSeq = 1) => ({ channel: uri, clientSeq, action: { type: "session/titleChanged", title: value } });

describe("session ownership in a shared namespace", () => {
  it.each(["away", "arrives"] as const)("returns a complete list or an error when ownership %s during listing", async (direction) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const original = routingModule.createHostRouter;
    const spy = vi.spyOn(routingModule, "createHostRouter").mockImplementation((options) => {
      const router = original(options);
      return { ...router, wrapHandlers: (handlers) => router.wrapHandlers({ ...handlers, listSessions: async (params, context, invocation) => {
        await gates.pass("local-list");
        return handlers.listSessions?.(params, context, invocation);
      } }) };
    });
    try {
      const endpoint = cluster.endpoints.get("review-a");
      if (!endpoint) throw new Error("Missing endpoint");
      await cluster.start("review-a", { routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint, connect: gatedLinks(gates) } });
    } finally {
      spy.mockRestore();
    }
    await cluster.start("review-b");
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = cluster.node("review-a");
    const b = cluster.node("review-b");
    const peerA = await cluster.peer("review-a", "senior");
    const peerB = await cluster.peer("review-b", "senior");
    const channel = sessionUri(`list-move-${direction}`);
    await (direction === "away" ? peerA : peerB).call("createSession", { channel });
    const local = gates.hold("local-list");
    const remote = gates.hold("reply:listSessions");
    const reply = peerA.request("listSessions", { channel: "ahp-root://" });
    try {
      await local.reached;
      await remote.reached;
      remote.release();
      await (direction === "away" ? a : b).host.transferSession(channel, direction === "away" ? "review-b" : "review-a");
      await eventually(() => (direction === "away" ? b : a).host.sessions.getSessionSnapshot(channel), "transferred session restored");
    } finally {
      remote.release();
      local.release();
    }
    const result = await reply;
    if (result.error === undefined) {
      const listed = result.result as { items: { resource: string }[] };
      expect(listed.items.map((item) => item.resource)).toEqual([channel]);
    } else {
      expect(result.error.code).toEqual(expect.any(Number));
      expect(result.error.message).toEqual(expect.any(String));
    }
  }, 15_000);
  it("closes idle public and internal connections when the serving credential expires", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const startTime = Date.now();
    let clock = startTime;
    const expiry = startTime + 60_000;
    const membership = { ...cluster.membership, policy: { ...cluster.membership.policy,
      members: cluster.membership.policy.members.map((member) => member.hostId === "review-a"
        ? { ...member, credentials: member.credentials.map((verifier) => ({ ...verifier, expiresAt: new Date(expiry).toISOString() })) }
        : member) } };
    const events: string[] = [];
    const a = await cluster.start("review-a", { membership, credentialClock: () => clock, onDiagnostic: (event) => {
      events.push(event);
    } });
    const b = await cluster.start("review-b", { membership });
    const publicA = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    const channel = sessionUri("idle-credential");
    await publicA.call("createSession", { channel });
    await remote.call("subscribe", { channel });
    expect(b.host.routingStats().links).toBeGreaterThan(0);
    clock = expiry;
    await eventually(() => publicA.closed && remote.closed, "idle clients disconnected");
    expect(events).toContain("hostCredentialExpired");
    expect(a.host.status().ready).toBe(false);
    await expect(a.host.sessions.createSession({ channel: sessionUri("late-credential") })).rejects.toThrow();
    await a.stop();
    const replacement = await cluster.start("review-a", { membership });
    expect(replacement.host.sessions.getSessionSnapshot(channel)).toBeDefined();
    expect(replacement.host.sessions.getSessionSnapshot(sessionUri("late-credential"))).toBeUndefined();
  });
  it("keeps admission closed when an older refresh returns during a newer refresh", async () => {
    const held = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const oldReturned = Promise.withResolvers<undefined>();
    const newerStarted = Promise.withResolvers<undefined>();
    const allowNewer = Promise.withResolvers<undefined>();
    const installs: number[] = [];
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const a = await cluster.start("review-a", { initialAuthority: {
      prepare: ({ signal }) => Promise.resolve({ signal, scopes: [], allowGlobalSequence: true, validUntil: Date.now() + 30_000, isCurrent: () => true, release() {} }),
      async prepareNamespace(activation) {
        if (activation.namespaceRevision === 1) {
          started.resolve(undefined);
          await held.promise;
          oldReturned.resolve(undefined);
        } else if (activation.namespaceRevision === 2) {
          newerStarted.resolve(undefined);
          await allowNewer.promise;
        }
        return { activation, sourceRevision: String(activation.namespaceRevision), immutableSource: true, install: () => {
          installs.push(activation.namespaceRevision);
          return true;
        }, confirm: () => Promise.resolve(true) };
      },
    } });
    const b = await cluster.start("review-b");
    try {
      expect(await b.host.revokeNamespaceAuthority()).toBe(1);
      await started.promise;
      expect(a.host.status().ready).toBe(false);
      await eventually(() => b.host.status().ready, "revising host ready");
      expect(await b.host.revokeNamespaceAuthority()).toBe(2);
      await newerStarted.promise;
      held.resolve(undefined);
      await oldReturned.promise;
      expect(installs).toEqual([0]);
      expect(a.host.status().ready).toBe(false);
    } finally {
      held.resolve(undefined);
      allowNewer.resolve(undefined);
    }
    await eventually(() => a.host.status().ready, "newer revision installed");
    const control = await cluster.peer("review-a", "senior");
    await control.call("createSession", { channel: sessionUri("newer-refresh") });
    expect(a.host.sessions.getSessionSnapshot(sessionUri("newer-refresh"))).toBeDefined();
    expect(installs).toEqual([0, 2]);
  });
  it("H7-04 H7-07 H5-04 transfers one session without changing its identity and fences the old owner", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const a = cluster.node("review-a");
    const b = cluster.node("review-b");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    await onA.call("subscribe", { channel: alpha });
    onA.notify("dispatchAction", title(alpha, "Before transfer"));
    await onA.wait(() => onA.actions(alpha).find((envelope) => envelope.action.title === "Before transfer"), 5_000, "title");
    const identity = a.host.sessions.authorization?.getResource(alpha);
    expect(identity).toBeDefined();
    const lastSeq = Math.max(...onA.actions(alpha).map((envelope) => envelope.serverSeq));

    await a.host.transferSession(alpha, "review-b");
    // The old owner withdrew local authority before the durable change and cannot serve it again.
    expect(a.host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    await expect(a.host.sessions.dispatchAction({ ...title(alpha, "stale"), clientId: "old-owner" })).rejects.toThrow();
    // The new owner restores it from durable facts under the same exact resource identity.
    await eventually(() => b.host.sessions.getSessionSnapshot(alpha), "restored session");
    expect(b.host.sessions.authorization?.getResource(alpha)).toEqual(identity);
    expect(b.host.sessions.getSessionSnapshot(alpha)?.state.title).toBe("Before transfer");

    // A request through the previous owner's ingress now follows the session to its new owner.
    const again = await cluster.peer("review-a", "senior", "after-transfer");
    const snapshot = await again.call<{ snapshot: { fromSeq: number; state: { title: string } } }>("subscribe", { channel: alpha });
    expect(snapshot.snapshot.state.title).toBe("Before transfer");
    again.notify("dispatchAction", title(alpha, "After transfer"));
    const moved = await again.wait(() => again.actions(alpha).find((envelope) => envelope.action.title === "After transfer"), 5_000, "routed title");
    // The channel's sequence keeps ascending across the change of owner.
    expect(moved.serverSeq).toBeGreaterThan(lastSeq);
    expect(b.host.sessions.getSessionSnapshot(alpha)?.state.title).toBe("After transfer");
    expect(a.host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    // Placement is authoritative: an unknown or self target is refused and nothing moves.
    await expect(b.host.transferSession(alpha, "review-missing")).rejects.toThrow();
    await eventually(() => b.host.sessions.getSessionSnapshot(alpha) ?? undefined, "session restored after a refused transfer");
  });

  it("H7-01 H7-03 H7-08 adopts a stopped member's sessions exactly once and never from a live member", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"]);
    const names = ["alpha", "gamma", "delta"].map(sessionUri);
    const onA = await cluster.peer("review-a", "senior");
    for (const uri of names) await onA.call("createSession", { channel: uri });
    const onB = await cluster.peer("review-b", "senior");
    await onB.call("createSession", { channel: sessionUri("beta") });
    const b = cluster.node("review-b");
    const c = cluster.node("review-c");
    // While its owner is live a session cannot be taken.
    await expect(b.host.adoptSessions("review-a")).rejects.toThrow();
    expect(cluster.node("review-a").host.sessions.listSessionSnapshots()).toHaveLength(3);

    await cluster.node("review-a").stop();
    const [first, second] = await Promise.allSettled([b.host.adoptSessions("review-a"), c.host.adoptSessions("review-a")]);
    const adopted = [first, second].flatMap((result) => result.status === "fulfilled" ? [...result.value] : []);
    // Every session has exactly one new owner.
    expect(adopted.sort()).toEqual([...names].sort());
    const live = [...b.host.sessions.listSessionSnapshots(), ...c.host.sessions.listSessionSnapshots()].map((snapshot) => snapshot.resource);
    expect(live.sort()).toEqual([...names, sessionUri("beta")].sort());

    // The restarted member restores only what it still owns: nothing.
    const restarted = await cluster.start("review-a");
    expect(restarted.host.sessions.listSessionSnapshots()).toHaveLength(0);
    const viaA = await cluster.peer("review-a", "senior", "after-adoption");
    const snapshot = await viaA.call<{ snapshot: { resource: string; state: { lifecycle: string } } }>("subscribe", { channel: names[0] ?? "" });
    expect(snapshot.snapshot.state.lifecycle).toBe("ready");
    // Retirement stays an explicit, authoritative act of the current owner.
    const ownerOfAlpha = b.host.sessions.getSessionSnapshot(names[0] ?? "") ? b : c;
    const resource = ownerOfAlpha.host.sessions.authorization?.getResource(names[0] ?? "");
    expect(resource).toBeDefined();
    if (resource) expect(await ownerOfAlpha.host.sessions.authorization?.disposeSession(resource)).toBe(true);
    await expect(restarted.host.adoptSessions("review-b")).rejects.toThrow();
  });

  it("H7-06 H3-08 H4-06 never places a session on a member that cannot restore its provider", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    await cluster.start("review-a");
    await cluster.start("review-b");
    // review-c is a current, active member whose process declares a different provider.
    const credential = cluster.membership.credentials.get("review-c");
    if (!credential) throw new Error("fixture");
    const admission = createHostAdmission({ hostId: "review-c", policy: cluster.membership.policy, credential });
    const incapable = await cluster.storage.acquire("review-c", () => undefined, { namespaceId: sharedNamespace, instanceId: "c-1", shared: true, policy: admission.policy,
      capabilities: { providers: ["other-provider"] } });
    onCleanup(() => incapable.release());
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const a = cluster.node("review-a");
    expect((await a.host.members()).map((member) => [member.hostId, member.role])).toEqual([["review-a", "active"], ["review-b", "active"], ["review-c", "active"]]);
    await expect(a.host.transferSession(alpha, "review-c")).rejects.toThrow();
    // The refused move left the session live and ready on its owner, with its ownership epoch unchanged.
    await eventually(() => a.host.sessions.getSessionSnapshot(alpha), "session still served by its owner");
    expect(await incapable.coordination?.locate({ sessionUri: alpha })).toMatchObject({ hostId: "review-a", ownershipEpoch: "1" });
    await a.stop();
    // Adoption by the incapable member takes nothing. A capable member restores the session.
    expect(await incapable.coordination?.adopt("review-a")).toEqual([]);
    expect(await cluster.node("review-b").host.adoptSessions("review-a")).toEqual([alpha]);
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(alpha)?.state.lifecycle).toBe("ready");
  });

  it("H3-07 drains a host by handing its sessions to another member without retiring them", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const identity = cluster.node("review-a").host.sessions.authorization?.getResource(alpha);
    await cluster.node("review-a").host.drain({ transferTo: "review-b" });
    expect(cluster.node("review-a").host.status().phase).toBe("stopped");
    const b = cluster.node("review-b");
    await eventually(() => b.host.sessions.getSessionSnapshot(alpha), "handed-over session");
    expect(b.host.sessions.authorization?.getResource(alpha)).toEqual(identity);
    expect(b.host.sessions.getSessionSnapshot(alpha)?.state.lifecycle).toBe("ready");
    expect((await b.host.members()).map((member) => member.hostId)).toEqual(["review-b"]);
  });

  it("DH06-03 finishes an admitted durable write before hand-over", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const bStorage = instrumentStorage(cluster.storage, createGates());
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    const b = await cluster.start("review-b", { storage: bStorage.storage });
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("drain-admitted-write");
    await peer.call("createSession", { channel });
    await peer.call("subscribe", { channel });
    const ref = a.host.sessions.authorization?.getResource(channel);
    if (!ref) throw new Error("Missing session");
    expect(await bStorage.control.lease?.coordination?.locate({ sessionUri: channel })).toMatchObject({ hostId: "review-a" });
    const hold = gates.hold("commitState:before");
    const transfer = gates.hold("transfer:before");
    peer.notify("dispatchAction", title(channel, "admitted"));
    await hold.reached;
    const draining = a.host.drain({ transferTo: "review-b" });
    try {
      expect(a.host.status().phase).toBe("draining");
      expect(instrumented.control.calls.get("transfer") ?? 0).toBe(0);
      hold.release();
      await transfer.reached;
      expect(await bStorage.control.lease?.sessions.get(ref)).toMatchObject({ state: { title: "admitted" } });
      expect(await bStorage.control.lease?.coordination?.locate({ sessionUri: channel })).toMatchObject({ hostId: "review-a" });
      transfer.release();
      await draining;
      await eventually(() => peer.closed, "client connection closed after hand-over");
      await eventually(() => b.host.sessions.getSessionSnapshot(channel), "handed-over session");
      expect(b.host.sessions.getSessionSnapshot(channel)?.state.title).toBe("admitted");
      expect(await bStorage.control.lease?.coordination?.locate({ sessionUri: channel })).toMatchObject({ hostId: "review-b" });
    } finally {
      hold.release();
      transfer.release();
      await draining.catch(() => undefined);
    }
  }, 15_000);

  it("DH06-03 refuses a new connection while a hand-over is in progress", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("drain-connection");
    await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const draining = a.host.drain({ transferTo: "review-b" });
    try {
      await hold.reached;
      expect(a.host.status().phase).toBe("draining");
      await expect(cluster.peer("review-a", "senior", "late")).rejects.toThrow("Upgrade refused with status 503");
    } finally {
      hold.release();
      await draining;
    }
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(channel)).toBeDefined();
  });

  it("DH06-03 refuses new work on an established connection while draining", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("drain-existing");
    const rejected = sessionUri("drain-new-work");
    await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const draining = a.host.drain({ transferTo: "review-b" });
    try {
      await hold.reached;
      expect(a.host.status().phase).toBe("draining");
      const reply = await peer.request("createSession", { channel: rejected });
      expect(reply.error).toEqual({ code: -32603, message: "Routed request unavailable" });
      expect(a.host.sessions.getSessionSnapshot(rejected)).toBeUndefined();
      expect(await instrumented.control.lease?.coordination?.locate({ sessionUri: rejected })).toBeUndefined();
    } finally {
      hold.release();
      await draining;
    }
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(rejected)).toBeUndefined();
  });

  it("DH06-03 refuses new relayed work on an established peer link while draining", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const received: string[] = [];
    const original = routingModule.createRelayListener;
    const listener = vi.spyOn(routingModule, "createRelayListener").mockImplementation((options) => original({ ...options, beforeDispatch: (dispatch) => {
      received.push(dispatch.method);
      return options.beforeDispatch?.(dispatch);
    } }));
    let a: Awaited<ReturnType<typeof cluster.start>>;
    try {
      a = await cluster.start("review-a", { storage: instrumented.storage });
    } finally {
      listener.mockRestore();
    }
    const endpoint = cluster.endpoints.get("review-b");
    if (!endpoint) throw new Error("Missing endpoint");
    await cluster.start("review-b", { routing: { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint, connect: gatedLinks(gates) } });
    const owner = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    const channel = sessionUri("drain-relay");
    await owner.call("createSession", { channel });
    await remote.call("subscribe", { channel });
    const ref = a.host.sessions.authorization?.getResource(channel);
    if (!ref) throw new Error("Missing session");
    const stored = await instrumented.control.lease?.sessions.get(ref);
    const forward = gates.hold("forward:disposeSession");
    const request = remote.request("disposeSession", { channel });
    await forward.reached;
    const hold = gates.hold("listOwned:before");
    const draining = a.host.drain();
    try {
      await hold.reached;
      forward.release();
      const reply = await request;
      expect(received).toContain("disposeSession");
      expect(reply.error).toEqual({ code: -32603, message: "Routed request unavailable" });
      expect(await instrumented.control.lease?.sessions.get(ref)).toEqual(stored);
    } finally {
      forward.release();
      hold.release();
      await draining;
    }
  });

  it("spreads default drain across active members that serve the sessions", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"]);
    const channels = ["spread-1", "spread-2", "spread-3", "spread-4"].map(sessionUri);
    const a = await cluster.peer("review-a", "senior");
    for (const channel of channels) await a.call("createSession", { channel });
    await cluster.node("review-a").host.drain();
    const b = cluster.node("review-b").host;
    const c = cluster.node("review-c").host;
    await eventually(() => b.sessions.listSessionSnapshots().length === 2 && c.sessions.listSessionSnapshots().length === 2, "spread recovery");
    for (const id of ["review-b", "review-c"]) {
      const peer = await cluster.peer(id, "senior", `drain-${id}`);
      const listed = await peer.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
      expect(listed.items.map((item) => item.resource).sort()).toEqual([...channels].sort());
      for (const snapshot of cluster.node(id).host.sessions.listSessionSnapshots()) {
        const result = await peer.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: snapshot.resource });
        expect(result.snapshot.state.lifecycle).toBe("ready");
      }
    }
  });

  it("skips active peers that cannot restore the session provider", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    await cluster.start("review-a");
    await cluster.start("review-c");
    const credential = cluster.membership.credentials.get("review-b");
    if (!credential) throw new Error("fixture");
    const admission = createHostAdmission({ hostId: "review-b", policy: cluster.membership.policy, credential });
    const incapable = await cluster.storage.acquire("review-b", () => undefined, { namespaceId: sharedNamespace, instanceId: "incapable", shared: true,
      policy: admission.policy, capabilities: { providers: ["other-provider"] } });
    onCleanup(() => incapable.release());
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("capable-target");
    await peer.call("createSession", { channel });
    await cluster.node("review-a").host.drain();
    await eventually(() => cluster.node("review-c").host.sessions.getSessionSnapshot(channel), "capable target recovery");
    expect(await incapable.coordination?.locate({ sessionUri: channel })).toMatchObject({ hostId: "review-c" });
  });

  it("leaves sessions owned when hand-over is disabled or no target exists", async () => {
    for (const disabled of [true, false]) {
      const cluster = await createCluster(disabled ? ["review-a", "review-b"] : ["review-a"]);
      const channel = sessionUri(disabled ? "opt-out" : "no-target");
      const peer = await cluster.peer("review-a", "senior");
      await peer.call("createSession", { channel });
      await cluster.node("review-a").host.drain(disabled ? { handOver: false } : undefined);
      const restarted = await cluster.start("review-a");
      expect(restarted.host.sessions.getSessionSnapshot(channel)).toBeDefined();
    }
  });

  it("uses an explicit target even when automatic hand-over is disabled", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"]);
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["explicit-1", "explicit-2"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    await cluster.node("review-a").host.drain({ handOver: false, transferTo: "review-c" });
    await eventually(() => cluster.node("review-c").host.sessions.listSessionSnapshots().length === 2, "explicit recovery");
    expect(cluster.node("review-b").host.sessions.listSessionSnapshots()).toHaveLength(0);
  });

  it("continues after a refused transfer without retiring the failed session", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const instrumented = instrumentStorage(cluster.storage, createGates());
    const events: string[] = [];
    await cluster.start("review-a", { storage: instrumented.storage, onDiagnostic: (event) => {
      events.push(event);
    } });
    await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["failed-1", "failed-2"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    instrumented.control.outages.set("transfer", 1);
    await cluster.node("review-a").host.drain();
    await eventually(() => cluster.node("review-b").host.sessions.listSessionSnapshots().length === 1, "successful transfer");
    const restarted = await cluster.start("review-a");
    expect(restarted.host.sessions.listSessionSnapshots()).toHaveLength(1);
    expect(events).toContain("hostRecoveryFailed");
    expect([...restarted.host.sessions.listSessionSnapshots(), ...cluster.node("review-b").host.sessions.listSessionSnapshots()].map((s) => s.resource).sort()).toEqual(channels.sort());
  });

  it.each([false, true])("does not start another transfer after credential expiry (explicit: %s)", async (explicit) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    let clock = Date.now();
    const expiry = clock + 60_000;
    const membership = { ...cluster.membership, policy: { ...cluster.membership.policy,
      members: cluster.membership.policy.members.map((member) => member.hostId === "review-a"
        ? { ...member, credentials: member.credentials.map((verifier) => ({ ...verifier, expiresAt: new Date(expiry).toISOString() })) }
        : member) } };
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { membership, credentialClock: () => clock, storage: instrumented.storage });
    await cluster.start("review-b", { membership });
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["fenced-first", "fenced-later"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const draining = a.host.drain(explicit ? { transferTo: "review-b" } : undefined);
    try {
      await hold.reached;
      clock = expiry;
    } finally {
      hold.release();
    }
    await draining;
    expect(instrumented.control.calls.get("transfer")).toBe(1);
    const restarted = await cluster.start("review-a", { membership });
    expect(restarted.host.sessions.listSessionSnapshots().length).toBeGreaterThanOrEqual(1);
    await eventually(() => restarted.host.sessions.listSessionSnapshots().length + cluster.node("review-b").host.sessions.listSessionSnapshots().length === 2, "fenced sessions recovered");
    expect([...restarted.host.sessions.listSessionSnapshots(), ...cluster.node("review-b").host.sessions.listSessionSnapshots()].map((s) => s.resource).sort()).toEqual(channels.sort());
  });

  it.each([false, true])("does not transfer when credentials expired before drain (explicit: %s)", async (explicit) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    let clock = Date.now();
    const expiry = clock + 60_000;
    const membership = { ...cluster.membership, policy: { ...cluster.membership.policy,
      members: cluster.membership.policy.members.map((member) => member.hostId === "review-a"
        ? { ...member, credentials: member.credentials.map((verifier) => ({ ...verifier, expiresAt: new Date(expiry).toISOString() })) }
        : member) } };
    const instrumented = instrumentStorage(cluster.storage, createGates());
    const a = await cluster.start("review-a", { membership, credentialClock: () => clock, storage: instrumented.storage });
    await cluster.start("review-b", { membership });
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("expired-at-drain");
    await peer.call("createSession", { channel });
    clock = expiry;
    await a.host.drain(explicit ? { transferTo: "review-b" } : undefined);
    expect(instrumented.control.calls.get("transfer") ?? 0).toBe(0);
    const restarted = await cluster.start("review-a", { membership });
    expect(restarted.host.sessions.getSessionSnapshot(channel)?.state.lifecycle).toBe("ready");
  });

  it("keeps a session when its selected peer leaves during hand-over", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    const b = await cluster.start("review-b");
    const c = await cluster.start("review-c");
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["leaving-1", "leaving-2"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const draining = a.host.drain();
    try {
      await hold.reached;
      await b.stop();
    } finally {
      hold.release();
    }
    await draining;
    await eventually(() => c.host.sessions.listSessionSnapshots().length === 1, "remaining peer recovery");
    const restarted = await cluster.start("review-a");
    expect(restarted.host.sessions.listSessionSnapshots()).toHaveLength(1);
    expect(restarted.host.sessions.listSessionSnapshots()[0]?.state.lifecycle).toBe("ready");
    expect([...restarted.host.sessions.listSessionSnapshots(), ...c.host.sessions.listSessionSnapshots()].map((s) => s.resource).sort()).toEqual(channels.sort());
  });

  it("does not impose the automatic start deadline on an explicit target", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    const b = await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["explicit-deadline-1", "explicit-deadline-2"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    // Explicit hand-over uses local snapshots, not the coordination catalogue.
    instrumented.control.outages.set("listOwned", 1);
    const hold = gates.hold("transfer:before");
    const draining = a.host.drain({ transferTo: "review-b", handOverDeadlineMs: 50 });
    try {
      await hold.reached;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      hold.release();
    }
    await draining;
    expect(instrumented.control.calls.get("transfer")).toBe(2);
    expect(instrumented.control.outages.get("listOwned")).toBe(1);
    await eventually(() => b.host.sessions.listSessionSnapshots().length === 2, "explicit deadline recovery");
  });

  it("joins concurrent drains without starting a second transfer", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    const a = await cluster.start("review-a", { storage: instrumented.storage });
    await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channel = sessionUri("concurrent-drain");
    await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const first = a.host.drain();
    try {
      await hold.reached;
      const second = a.host.drain();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(a.host.status().phase).toBe("draining");
      expect(instrumented.control.calls.get("transfer")).toBe(1);
      hold.release();
      await Promise.all([first, second]);
    } finally {
      hold.release();
    }
    await eventually(() => cluster.node("review-b").host.sessions.getSessionSnapshot(channel), "concurrent drain recovery");
  });

  it("awaits an in-flight transfer and starts no more after the deadline", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const gates = createGates();
    const instrumented = instrumentStorage(cluster.storage, gates);
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
    await cluster.start("review-a", { storage: instrumented.storage });
    await cluster.start("review-b");
    const peer = await cluster.peer("review-a", "senior");
    const channels = ["deadline-1", "deadline-2"].map(sessionUri);
    for (const channel of channels) await peer.call("createSession", { channel });
    const hold = gates.hold("transfer:before");
    const draining = cluster.node("review-a").host.drain({ handOverDeadlineMs: 50 });
    try {
      await hold.reached;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(cluster.node("review-a").host.status().phase).toBe("draining");
    } finally {
      hold.release();
    }
    await draining;
    expect(instrumented.control.calls.get("transfer")).toBe(1);
    await eventually(() => cluster.node("review-b").host.sessions.listSessionSnapshots().length === 1, "deadline transfer");
    const restarted = await cluster.start("review-a");
    expect(restarted.host.sessions.listSessionSnapshots()).toHaveLength(1);
    expect([...restarted.host.sessions.listSessionSnapshots(), ...cluster.node("review-b").host.sessions.listSessionSnapshots()].map((s) => s.resource).sort()).toEqual(channels.sort());
  });

  it("H2-04 H2-05 revokes cached authority on every member of the namespace", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const onB = await cluster.peer("review-b", "senior");
    await onB.call("subscribe", { channel: alpha });
    const events: string[] = [];
    cluster.node("review-b").host.onHostEvent((delivery) => {
      if (delivery.type === "event") events.push(`${delivery.event.topic}:${delivery.event.kind}`);
    });
    const revision = await cluster.node("review-a").host.revokeNamespaceAuthority();
    expect(revision).toBe(1);
    // Every connection established under the earlier authority ends, on the revoking host and elsewhere.
    await eventually(() => onA.closed && onB.closed ? true : undefined, "connections closed");
    expect(events).toContain("authority:revoked");
    // The committed session is intact and freshly authenticated callers proceed.
    const fresh = await cluster.peer("review-b", "senior", "after-revocation");
    const snapshot = await fresh.call<{ snapshot: { state: { lifecycle: string } } }>("subscribe", { channel: alpha });
    expect(snapshot.snapshot.state.lifecycle).toBe("ready");
    fresh.notify("dispatchAction", title(alpha, "After revocation"));
    await fresh.wait(() => fresh.actions(alpha).find((envelope) => envelope.action.title === "After revocation"), 5_000, "write after revocation");
  });
});
