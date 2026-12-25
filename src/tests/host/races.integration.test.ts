import { describe, expect, it, vi } from "vitest";
import type { HostRoutingOptions } from "@host";
import type { InitialAuthoritySource } from "@websocket/helpers/security";
import { channel, clientTool, demoProof, reviewWorkerKey, selector } from "../../../examples/advanced/host";
import { createExamplePersistence } from "../../../examples/advanced/persistence";
import { createExampleMembership, createExampleNode, ExamplePeer, sessionUri, sharePersistence } from "../../../examples/host/support";
import { createCluster, eventually, onCleanup, type Cluster } from "./cluster";
import { createGates, gatedLinks, instrumentStorage } from "./instrument";

// Keep the real view service and pause only the observer's refresh snapshot when a test arms it.
const refreshBarrier = vi.hoisted(() => ({ wait: undefined as (() => Promise<void>) | undefined, after: undefined as (() => Promise<void>) | undefined, listAfter: undefined as (() => Promise<void>) | undefined, subject: "observer" }));
const workReceipts = vi.hoisted(() => ({ target: "", releases: 0 }));
const toolStatusBarrier = vi.hoisted(() => ({ wait: undefined as (() => Promise<void>) | undefined }));
vi.mock("@websocket/helpers/ahp/helpers/toolProtocol", async (importOriginal) => {
  const original = await importOriginal<typeof import("@websocket/helpers/ahp/helpers/toolProtocol")>();
  return { ...original, createPrivateToolProtocol: (...args: Parameters<typeof original.createPrivateToolProtocol>) => {
    const protocol = original.createPrivateToolProtocol(...args);
    const status = protocol.handlers["x-ahp/tools/status"];
    if (!status) throw new Error("Missing tool status handler");
    return { ...protocol, handlers: { ...protocol.handlers, "x-ahp/tools/status": async (...input: Parameters<typeof status>) => {
      const result = await status(...input);
      if (typeof result === "object" && result !== null && "status" in result && result.status === "completed") await toolStatusBarrier.wait?.();
      return result;
    } } };
  } };
});
const staleCatalogue = vi.hoisted(() => ({ enabled: false, attempts: 0, recovered: 0, view: undefined as object | undefined }));
vi.mock("@work/helpers/views", async (importOriginal) => {
  const original = await importOriginal<typeof import("@work/helpers/views")>();
  return { ...original, createWorkViews: (...args: Parameters<typeof original.createWorkViews>) => {
    const views = original.createWorkViews(...args);
    return { ...views, async hint(...input: Parameters<typeof views.hint>) {
      const proof = await views.hint(...input);
      if (!proof || input[2].workId !== workReceipts.target) return proof;
      return { ...proof, release() {
        workReceipts.releases++;
        proof.release();
      } };
    } };
  } };
});
vi.mock("@sessions/views", async (importOriginal) => {
  const original = await importOriginal<typeof import("@sessions/views")>();
  return { ...original, createResourceViews: (...args: Parameters<typeof original.createResourceViews>) => {
    const source = args[1];
    const views = original.createResourceViews(args[0], { ...source, catalogue: () => {
      const basis = source.catalogue();
      if (!staleCatalogue.enabled) return basis;
      staleCatalogue.attempts++;
      if (staleCatalogue.attempts > 3) {
        staleCatalogue.recovered++;
        return basis;
      }
      return { ...basis, current: () => false };
    } });
    return { ...views, list: async (...input: Parameters<typeof views.list>) => {
      const proof = await views.list(...input);
      if (input[0].actor.actor.principal.subject === refreshBarrier.subject) await refreshBarrier.listAfter?.();
      return proof;
    }, snapshot: (...input: Parameters<typeof views.snapshot>) => {
      const wait = input[0].actor.actor.principal.subject === refreshBarrier.subject ? refreshBarrier.wait : undefined;
      const pending = wait === undefined ? views.snapshot(...input) : wait().then(() => views.snapshot(...input));
      const result = pending.then((proof) => {
        if (staleCatalogue.enabled && staleCatalogue.recovered > 0 && input[0].actor.actor.principal.subject === "observer" && input[1] === "ahp-root://") staleCatalogue.view = proof.value.state;
        return proof;
      });
      const after = input[0].actor.actor.principal.subject === refreshBarrier.subject ? refreshBarrier.after : undefined;
      if (after === undefined) return result;
      return result.then(async (proof) => {
        await after();
        return proof;
      });
    } };
  } };
});

const title = (uri: string, value: string, clientSeq = 1) => ({ channel: uri, clientSeq, action: { type: "session/titleChanged", title: value } });
const routingFor = (cluster: Cluster, hostId: string, extra: Partial<HostRoutingOptions> = {}): HostRoutingOptions => {
  const endpoint = cluster.endpoints.get(hostId) ?? "";
  return { host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint, ...extra };
};
const titled = (peer: ExamplePeer, uri: string, value: string) => peer.actions(uri).find((envelope) => envelope.action.title === value);
const sawTitle = (peer: ExamplePeer, uri: string, value: string): Promise<{ serverSeq: number }> => peer.wait(() => titled(peer, uri, value), 5_000, `title ${value}`);
interface Snapshot { snapshot: { fromSeq: number; state: { title?: string; lifecycle: string } } }
/** Gates are released before the hosts stop, so a held operation can never block a shutdown. */
const gatesFor = () => {
  const gates = createGates();
  return { gates, armed: () => {
    onCleanup(() => {
      gates.releaseAll();
      return Promise.resolve();
    });
  } };
};

describe("ownership loss", () => {
  it.each(["before", "after"] as const)("H3-04 fences new work and a write held %s its commit when ownership is lost", async (point) => {
    const namespaceId = "ahp-namespace:review-app/production";
    const membership = createExampleMembership(namespaceId, [{ hostId: "review-app", maxInstances: 2 }]);
    const { provider } = createExamplePersistence();
    const storage = provider.durability;
    if (!storage) throw new Error("fixture");
    const { gates, armed } = gatesFor();
    const instrumented = instrumentStorage(storage, gates);
    const replica = (instanceId: string, store = storage) => {
      const node = createExampleNode({ hostId: "review-app", mode: "replicated", namespaceId, membership, storage: store, persistence: sharePersistence(provider), instanceId, standbyRetryMs: 20 });
      onCleanup(() => node.stop());
      return node;
    };
    const active = replica("pod-1", instrumented.storage);
    const standby = replica("pod-2");
    const address = await active.host.start();
    await eventually(() => active.host.status().ready ? true : undefined, "first replica active");
    await standby.host.start();
    await eventually(() => standby.host.status().phase === "standby" ? true : undefined, "standby");
    armed();
    const url = `ws://127.0.0.1:${String(address.port)}/`;
    const alpha = sessionUri("alpha");
    const writer = await ExamplePeer.connect(url, "senior");
    onCleanup(() => writer.close());
    await writer.initialize("writer");
    await writer.call("createSession", { channel: alpha });
    await writer.call("subscribe", { channel: alpha });
    const subscriber = await ExamplePeer.connect(url, "observer");
    onCleanup(() => subscriber.close());
    await subscriber.initialize("subscriber", [alpha]);
    writer.notify("dispatchAction", title(alpha, "Before loss"));
    await sawTitle(subscriber, alpha, "Before loss");

    // One admitted write is in flight, held at its durable commit, with a live subscriber waiting for it.
    const hold = gates.hold(`commitState:${point}`);
    writer.notify("dispatchAction", title(alpha, "Delayed", 2));
    await hold.reached;
    // The store stops naming this instance as the holder, then the adapter reports the loss.
    await instrumented.control.lease?.release();
    instrumented.control.lost?.();
    // Synchronously: unready, stopped, and closed to new work. No await separates the loss from these checks.
    expect(active.host.status()).toMatchObject({ phase: "stopped", ready: false });
    const lateWork = active.host.sessions.dispatchAction({ ...title(alpha, "New work", 3), clientId: "late" });
    const lateSession = active.host.sessions.createSession({ channel: sessionUri("late") });
    await expect(lateWork).rejects.toThrow();
    await expect(lateSession).rejects.toThrow();
    await expect(ExamplePeer.connect(url, "senior")).rejects.toThrow();

    // The standby becomes the only owner while the old instance still has its write in hand.
    await eventually(() => standby.host.status().ready ? true : undefined, "takeover");
    hold.release();
    await eventually(() => subscriber.closed && writer.closed ? true : undefined, "connections of the fenced instance closed");
    // The delayed send never reaches a subscriber of the fenced instance, whether or not the store had committed it.
    expect(titled(subscriber, alpha, "Delayed")).toBeUndefined();
    expect(titled(writer, alpha, "Delayed")).toBeUndefined();
    expect(titled(subscriber, alpha, "New work")).toBeUndefined();
    expect(active.host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    // The fenced instance has finished everything it had in hand, including the released write.
    await active.stop();
    // The store holds exactly what was committed before the loss: a write refused by the fence is absent,
    // a write committed before the loss is present. A third instance reads it from the store, not from memory.
    const expected = point === "before" ? "Before loss" : "Delayed";
    expect(standby.host.sessions.getSessionSnapshot(alpha)?.state.title).toBe(expected);
    await standby.stop();
    const witness = replica("pod-3");
    await witness.host.start();
    await eventually(() => witness.host.status().ready ? true : undefined, "witness active");
    expect(witness.host.sessions.getSessionSnapshot(alpha)?.state.title).toBe(expected);
    expect(witness.host.sessions.getSessionSnapshot(sessionUri("late"))).toBeUndefined();
  });
});

describe("routing races", () => {
  it("H5-04 follows a location that went stale during the lookup exactly once and applies one write on the new owner", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    const { gates, armed } = gatesFor();
    const instrumented = instrumentStorage(cluster.storage, gates);
    await cluster.start("review-a");
    await cluster.start("review-b", { storage: instrumented.storage });
    await cluster.start("review-c");
    armed();
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const onB = await cluster.peer("review-b", "senior");
    // The ingress has read "review-a owns it" from the store and is paused before using that answer.
    const hold = gates.hold("locate:after");
    const before = instrumented.control.calls.get("locate") ?? 0;
    const pending = onB.request("subscribe", { channel: alpha });
    await hold.reached;
    await cluster.node("review-a").host.transferSession(alpha, "review-c");
    await eventually(() => cluster.node("review-c").host.sessions.getSessionSnapshot(alpha), "session restored on its new owner");
    hold.release();
    const reply = await pending;
    expect(reply.error).toBeUndefined();
    expect((reply.result as Snapshot).snapshot.state.lifecycle).toBe("ready");
    // One stale answer, one fresh answer. The request was forwarded to at most two owners and never looped.
    expect((instrumented.control.calls.get("locate") ?? 0) - before).toBe(2);
    onB.notify("dispatchAction", title(alpha, "After the move"));
    await sawTitle(onB, alpha, "After the move");
    expect(cluster.node("review-c").host.sessions.getSessionSnapshot(alpha)?.state.title).toBe("After the move");
    // The former owner applied nothing and serves nothing.
    expect(cluster.node("review-a").host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    expect(cluster.node("review-b").host.sessions.getSessionSnapshot(alpha)).toBeUndefined();
    expect(onB.actions(alpha).filter((envelope) => envelope.action.title === "After the move")).toHaveLength(1);
    // A second caller that hits the same stale cache entry is also served by the current owner.
    const again = await cluster.peer("review-b", "observer", "second");
    const second = await again.call<Snapshot>("subscribe", { channel: alpha });
    expect(second.snapshot.state.title).toBe("After the move");
  });

  it("H5-05 reports an unknown outcome when the owner's reply is lost after its commit, and an idempotent retry does not repeat it", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const lose = new Set<string>();
    await cluster.start("review-a");
    await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates, lose) }) });
    armed();
    const alpha = sessionUri("alpha");
    const scope = [{ resource: { kind: "session", id: alpha }, include: true }];
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("createSession", { channel: alpha });
    const worker = await cluster.peer("review-a", "junior", "worker");
    const registered = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const submit = { version: 1, requestKey: "lost-reply", kind: "code.review", input: { topic: "release" }, targetAgentId: registered.agentId, scope };
    const manager = await cluster.peer("review-b", "pm", "manager");
    lose.add("x-ahp/work/submit");
    const lost = await manager.request("x-ahp/work/submit", submit);
    // The caller is told the truth: the request left, and its outcome is not known. No success is invented.
    expect(lost.error?.message).toBe("Routed request outcome unknown");
    expect(lost.result).toBeUndefined();
    // The ingress did not send it a second time on its own.
    const listed = async (): Promise<{ id: string }[]> => (await senior.call<{ items: { id: string }[] }>("x-ahp/work/list", { version: 1, session: { kind: "session", id: alpha } })).items;
    expect(await listed()).toHaveLength(1);
    // The caller reconciles with the same immutable intent, through either ingress, and gets the one work item.
    const retried = await manager.call<{ workId: string }>("x-ahp/work/submit", submit);
    const direct = await (await cluster.peer("review-a", "pm", "manager-a")).call<{ workId: string }>("x-ahp/work/submit", submit);
    expect(retried.workId).toBe(direct.workId);
    expect((await listed()).map((item) => item.id)).toEqual([retried.workId]);
    await eventually(() => cluster.node("review-b").host.routingStats().pending === 0 ? true : undefined, "no pending routed request");
  });

  it.each(["forward", "reply"] as const)("H5-06 a namespace revocation while a routed request waits at its %s is never answered from earlier authority", async (point) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    await cluster.start("review-a");
    await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    const onB = await cluster.peer("review-b", "observer");
    // "forward": the ingress admitted the request and has not sent it. "reply": the owner admitted and answered it.
    const hold = gates.hold(`${point}:subscribe`);
    const pending = onB.request("subscribe", { channel: alpha });
    await hold.reached;
    const revision = await cluster.node("review-a").host.revokeNamespaceAuthority();
    await eventually(() => onB.closed && onA.closed ? true : undefined, "connections under the earlier authority closed");
    await eventually(() => cluster.node("review-b").host.status().authorityRevision === revision ? true : undefined, "ingress observed the revocation");
    hold.release();
    const reply = await pending;
    // Nothing prepared under the revoked authority is delivered: no snapshot, no sequence, no action.
    expect(reply.result).toBeUndefined();
    expect(onB.actions()).toHaveLength(0);
    expect(JSON.stringify(onB.frames)).not.toContain("fromSeq");
    await eventually(() => {
      const stats = cluster.node("review-b").host.routingStats();
      return stats.connections === 0 && stats.links === 0 && stats.pending === 0 && stats.held === 0 ? true : undefined;
    }, "routing resources released");
    // A freshly authenticated caller proceeds against intact state.
    const fresh = await cluster.peer("review-b", "observer", "after-revocation");
    expect((await fresh.call<Snapshot>("subscribe", { channel: alpha })).snapshot.state.lifecycle).toBe("ready");
  });

  it.each(["forward", "reply"] as const)("H5-06 with the revocation hint dropped at the ingress, a request held at its %s is still not answered from earlier authority", async (point) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const instrumented = instrumentStorage(cluster.storage, gates);
    instrumented.control.dropAuthorityHints = true;
    await cluster.start("review-a");
    await cluster.start("review-b", { storage: instrumented.storage, routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    const alpha = sessionUri("alpha");
    const onA = await cluster.peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    await onA.call("subscribe", { channel: alpha });
    onA.notify("dispatchAction", title(alpha, "Before revocation"));
    await sawTitle(onA, alpha, "Before revocation");
    const onB = await cluster.peer("review-b", "observer");
    const hold = gates.hold(`${point}:subscribe`);
    const pending = onB.request("subscribe", { channel: alpha });
    await hold.reached;
    await cluster.node("review-a").host.revokeNamespaceAuthority();
    // The owner dropped every connection it had, including the relayed one. The ingress was told nothing.
    await eventually(() => onA.closed && cluster.node("review-b").host.routingStats().links === 0 ? true : undefined, "owner side of the link closed");
    expect(onB.closed).toBe(false);
    hold.release();
    const reply = await pending;
    // Whether the owner had not seen the request or had already answered it, nothing reaches the caller.
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeDefined();
    expect(onB.actions()).toHaveLength(0);
    expect(JSON.stringify(onB.frames)).not.toContain("fromSeq");
    expect(JSON.stringify(onB.frames)).not.toContain("Before revocation");
    // The ingress also checks its installed namespace revision before releasing either outcome.
    await eventually(() => onB.closed ? true : undefined, "caller with the old namespace basis disconnected");
    await eventually(() => {
      const stats = cluster.node("review-b").host.routingStats();
      return stats.links === 0 && stats.pending === 0 && stats.held === 0 ? true : undefined;
    }, "routing resources released");
    // A new request is authenticated by the owner under its current authority.
    await eventually(() => cluster.node("review-b").host.status().ready, "ingress installed the new namespace basis");
    const fresh = await cluster.peer("review-b", "observer", "after-revocation");
    expect((await fresh.call<Snapshot>("subscribe", { channel: alpha })).snapshot.state.title).toBe("Before revocation");
  });

  it("H5-06 the owner denies a routed claim whose grant it revoked after the ingress admitted the request, with no hint to the ingress", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a");
    await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    await owner.provision();
    const scope = [{ resource: { kind: "session", id: channel }, include: true }];
    const worker = await cluster.peer("review-b", "junior", "worker");
    const registered = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const claim = { version: 1, session: { kind: "session", id: channel } };
    // The control: what this worker is told when there is simply nothing for it to claim.
    const nothing = await worker.request("x-ahp/work/claim", claim);
    expect(nothing.result).toEqual({ version: 1, status: "empty" });
    const manager = await cluster.peer("review-a", "pm", "manager");
    const job = await manager.call<{ workId: string }>("x-ahp/work/submit", { version: 1, requestKey: "revoked-claim", kind: "code.review", input: {}, targetAgentId: registered.agentId, scope });

    const hold = gates.hold("forward:x-ahp/work/claim");
    const pending = worker.request("x-ahp/work/claim", claim);
    await hold.reached;
    // Revoked on the owner only. The ingress receives no invalidation and holds nothing it could consult.
    expect(owner.revokeJuniorWork()).toBe(true);
    hold.release();
    const reply = await pending;
    // No lease is issued, and the answer is indistinguishable from "nothing to claim": it does not
    // say that work exists, that a grant existed, or that one was withdrawn.
    expect(reply.error).toBeUndefined();
    expect(reply.result).toEqual(nothing.result);
    const senior = await cluster.peer("review-a", "senior");
    const detail = await senior.call<{ work: { status: string; attempt?: number } | null }>("x-ahp/work/get", { version: 1, workId: job.workId });
    expect(detail.work?.status).toBe("queued");
    expect(cluster.node("review-b").host.routingStats().pending).toBe(0);
  });
});

describe("delivery races", () => {
  const phase = async <T>(label: string, operation: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out: ${label}`));
        }, 3_000);
      })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  it.each(["control", "withdrawn"] as const)("DH02-08 held client invocation: %s", async (scenario) => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) }));
    await phase("start remote", cluster.start("review-b"));
    armed();
    await phase("provision owner", owner.provision());
    const beta = sessionUri("held-tool-remote");
    const remote = await phase("connect remote", cluster.peer("review-b", "senior"));
    await phase("create remote", remote.call("createSession", { channel: beta }));
    const caller = await phase("connect caller", cluster.peer("review-a", "senior"));
    const executor = await phase("connect executor", cluster.peer("review-a", "junior"));
    owner.allowClientExecutor("junior", clientTool);
    for (const peer of [caller, executor]) {
      await phase("negotiate", peer.call("x-ahp/tools/capabilities", { version: 1 }));
      await phase("subscribe", peer.call("subscribe", { channel }));
    }
    await phase("subscribe remote", executor.call("subscribe", { channel: beta }));
    const assigned = await phase("assigned", executor.call<{ viewRevision: string }>("x-ahp/tools/assigned", { version: 1, channel }));
    await phase("advertise", executor.call("x-ahp/tools/advertise", { version: 1, channel, viewRevision: assigned.viewRevision, contracts: [selector(clientTool)] }));
    const hold = gates.hold("reply:x-ahp-host/sync");
    caller.notify("dispatchAction", title(channel, "Hold invocation"));
    await phase("sync held", hold.reached);
    await phase("action held", eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "tool action held"));
    const receipt = await phase("dispatch", caller.call<{ status: string; callId: string; continuationId: string }>("x-ahp/tools/dispatch", { version: 1, channel, contract: selector(clientTool), input: {} }));
    expect(receipt.status).toBe("challenge-required");
    const resumed = caller.request("x-ahp/tools/resume", { version: 1, continuationId: receipt.continuationId, proofRef: demoProof });
    await phase("invocation held", eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "invocation held"));
    const invocations = () => executor.frames.filter((frame) => frame.method === "x-ahp/tools/invoke");
    expect(invocations()).toHaveLength(0);
    if (scenario === "withdrawn") {
      executor.notify("unsubscribe", { channel });
      await phase("unsubscribe processed", executor.call("ping", { channel: "ahp-root://" }));
    }
    hold.release();
    await phase("gate settled", eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "invocation gate settled"));
    if (scenario === "control") {
      const reply = await phase("resume accepted", resumed);
      expect(reply.result).toMatchObject({ status: "accepted" });
      await phase("invocation delivered", eventually(() => invocations().length === 1 ? true : undefined, "invocation delivered"));
      const params = invocations()[0]?.params;
      if (!params) throw new Error("Missing invocation parameters");
      const { input: _input, ...correlation } = params;
      expect(_input).toEqual({});
      executor.notify("x-ahp/tools/complete", { ...correlation, output: { value: "done" } });
      const completed = await phase("completed", eventually(async () => {
        const status = await caller.call<{ status: string; output?: unknown }>("x-ahp/tools/status", { version: 1, callId: receipt.callId });
        return status.status === "completed" ? status : undefined;
      }, "tool completed"));
      expect(completed.output).toEqual({ value: "done" });
      expect(invocations()).toHaveLength(1);
    } else {
      const reply = await phase("resume denied", resumed);
      expect(reply.result).toMatchObject({ status: "denied" });
      expect(await phase("status after refusal", caller.call("x-ahp/tools/status", { version: 1, callId: receipt.callId }))).toEqual({ version: 1, status: "unavailable" });
      expect(invocations()).toHaveLength(0);
    }
    await phase("capacity released", eventually(() => owner.host.toolExecutionStats().active === 0 ? true : undefined, "tool capacity released"));
    expect(owner.host.toolExecutionStats()).toEqual({ active: 0, draining: 0, retainedOutputBytes: 0 });
  }, 15_000);

  it("DH04-06 refuses a held page and expires its issued cursor after withdrawal", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    armed();
    await phase("provision first", owner.provision());
    const second = sessionUri("paging-second");
    await phase("provision second", owner.provision(undefined, second));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    const first = await phase("first page", watcher.call<{ items: unknown[]; nextCursor: string }>("listSessions", { channel: "ahp-root://", limit: 1 }));
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    const hold = gates.hold("page-reply");
    refreshBarrier.listAfter = () => gates.pass("page-reply");
    onCleanup(() => {
      refreshBarrier.listAfter = undefined;
      return Promise.resolve();
    });
    const pending = watcher.request("listSessions", { channel: "ahp-root://", limit: 1 });
    await phase("page held", hold.reached);
    expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
    refreshBarrier.listAfter = undefined;
    hold.release();
    const reply = await phase("page refused", pending);
    expect(reply.error).toBeDefined();
    expect(reply.result).toBeUndefined();
    expect(watcher.closed).toBe(false);
    const stale = await phase("cursor reset", watcher.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor }));
    expect(stale.error).toEqual({ code: -32602, message: "Cursor expired" });
    expect(stale.result).toBeUndefined();
    const fresh = await phase("fresh page", watcher.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://", limit: 1 }));
    expect(fresh.items.map((item) => item.resource)).toEqual([second]);
  }, 15_000);

  it.each(["control", "withdrawn"] as const)("DH02-07 held root row: %s", async (scenario) => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const initial = authority();
    const owner = await phase("start owner", cluster.start("review-a", { initialAuthority: initial.source, routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) }));
    await phase("start remote", cluster.start("review-b"));
    armed();
    await phase("provision owner", owner.provision());
    const alpha = channel;
    const beta = sessionUri("root-gate-remote");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const remote = await phase("connect remote", cluster.peer("review-b", "senior"));
    await phase("create remote", remote.call("createSession", { channel: beta }));
    await phase("subscribe writer", writer.call("subscribe", { channel: alpha }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    const control = await phase("connect control", cluster.peer("review-a", "pm"));
    await phase("subscribe root", watcher.call("subscribe", { channel: "ahp-root://" }));
    await phase("subscribe local", watcher.call("subscribe", { channel: alpha }));
    await phase("subscribe remote", watcher.call("subscribe", { channel: beta }));
    await phase("subscribe control", control.call("subscribe", { channel: alpha }));
    const rows = () => watcher.frames.filter((frame) => (frame.method === "root/sessionAdded" || frame.method === "root/sessionSummaryChanged") && JSON.stringify(frame.params).includes(alpha));
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Revoked while held"));
    await phase("sync held", hold.reached);
    await phase("action held", eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "local action held"));
    await phase("control action", sawTitle(control, alpha, "Revoked while held"));
    // Only the watcher has a remote link; this title change queues its action and root summary behind the sync.
    await phase("action and summary held", eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "action and summary held"));
    expect(titled(watcher, alpha, "Revoked while held")).toBeUndefined();
    expect(rows()).toHaveLength(0);
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "withdrawn") {
      refresh = gates.hold("observer-refresh");
      refreshBarrier.wait = () => gates.pass("observer-refresh");
      onCleanup(() => {
        refreshBarrier.wait = undefined;
        return Promise.resolve();
      });
      expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
      await phase("observer refresh", refresh.reached);
      expect(initial.revoked.has("observer")).toBe(false);
      expect(watcher.closed).toBe(false);
    }
    hold.release();
    await phase("gate settled", eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "gate settled"));
    if (scenario === "control") {
      await phase("summary delivered", eventually(() => rows().length > 0 ? true : undefined, "summary delivered"));
      await phase("action delivered", sawTitle(watcher, alpha, "Revoked while held"));
      expect(rows()).toHaveLength(1);
      expect(rows()[0]).toMatchObject({ method: "root/sessionSummaryChanged", params: { session: alpha, changes: { title: "Revoked while held" } } });
      expect(watcher.actions(alpha).filter((action) => action.action.title === "Revoked while held")).toHaveLength(1);
    } else {
      writer.notify("dispatchAction", title(alpha, "Control after refusal", 2));
      await phase("control after refusal", sawTitle(control, alpha, "Control after refusal"));
      await phase("delivery observation", new Promise((resolve) => setTimeout(resolve, 200)));
      expect({ actions: watcher.actions(alpha).filter((action) => action.action.title === "Revoked while held"), rows: rows() }).toEqual({ actions: [], rows: [] });
    }
    expect(watcher.closed).toBe(false);
    refreshBarrier.wait = undefined;
    refresh?.release();
  }, 15_000);

  it.each(["control", "withdrawn"] as const)("DH02-07 held root count: %s", async (scenario) => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) }));
    await phase("start remote", cluster.start("review-b"));
    armed();
    await phase("provision owner", owner.provision());
    const beta = sessionUri("count-remote");
    const added = sessionUri("count-added");
    const writer = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel });
    const watcher = await cluster.peer("review-a", "observer");
    await watcher.call("subscribe", { channel: "ahp-root://" });
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    const start = watcher.frames.length;
    const counts = () => watcher.frames.slice(start).filter((frame) => frame.method === "action" && frame.params?.channel === "ahp-root://" && (frame.params.action as { type?: string } | undefined)?.type === "root/activeSessionsChanged");
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(channel, "Hold count"));
    await phase("sync held", hold.reached);
    await phase("action held", eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "action held"));
    await phase("create added", writer.call("createSession", { channel: added }));
    await phase("count held", eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "count held"));
    expect(counts()).toHaveLength(0);
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "withdrawn") {
      refresh = gates.hold("observer-count-refresh");
      refreshBarrier.wait = () => gates.pass("observer-count-refresh");
      onCleanup(() => {
        refreshBarrier.wait = undefined;
        return Promise.resolve();
      });
      expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
      await phase("refresh held", refresh.reached);
    }
    hold.release();
    await phase("gate settled", eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "count gate settled"));
    if (scenario === "control") {
      await phase("count delivered", eventually(() => counts().length ? true : undefined, "count delivered"));
      expect(counts()).toHaveLength(1);
      expect(counts()[0]?.params?.action).toEqual({ type: "root/activeSessionsChanged", activeSessions: 3 });
    } else {
      await phase("delivery observation", new Promise((resolve) => setTimeout(resolve, 200)));
      expect(counts()).toHaveLength(0);
    }
    expect(watcher.closed).toBe(false);
    refreshBarrier.wait = undefined;
    refresh?.release();
  }, 15_000);

  // Tracked as finding F15 in the hardening plan ledger.
  it("F15 keeps a root watcher connected when another caller creates a session", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    await phase("start owner", cluster.start("review-a"));
    await phase("start remote", cluster.start("review-b"));
    const alpha = sessionUri("f15-local");
    const beta = sessionUri("f15-remote");
    const added = sessionUri("f15-added");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const remote = await phase("connect remote", cluster.peer("review-b", "senior"));
    await phase("create local", writer.call("createSession", { channel: alpha }));
    await phase("create remote", remote.call("createSession", { channel: beta }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    await phase("subscribe root", watcher.call("subscribe", { channel: "ahp-root://" }));
    await phase("subscribe local", watcher.call("subscribe", { channel: alpha }));
    await phase("subscribe remote", watcher.call("subscribe", { channel: beta }));
    await phase("create added", writer.call("createSession", { channel: added }));
    await phase("row delivered", eventually(() => watcher.frames.some((frame) => frame.method === "root/sessionAdded" && JSON.stringify(frame.params).includes(added)) ? true : undefined, "row delivered"));
    await phase("refresh settles", new Promise((resolve) => setTimeout(resolve, 200)));
    expect(watcher.closed).toBe(false);
    await writer.call("subscribe", { channel: alpha });
    writer.notify("dispatchAction", title(alpha, "After creation"));
    await phase("later action delivered", sawTitle(watcher, alpha, "After creation"));
    expect(watcher.closed).toBe(false);
  }, 15_000);

  it("F15 reschedules an unstable root refresh and preserves the correct view", async () => {
    const cluster = await createCluster(["review-a"], {}, false);
    const owner = await cluster.start("review-a");
    await owner.provision();
    const watcher = await cluster.peer("review-a", "observer");
    await watcher.call("subscribe", { channel: "ahp-root://" });
    onCleanup(() => {
      staleCatalogue.enabled = false;
      return Promise.resolve();
    });
    staleCatalogue.attempts = 0;
    staleCatalogue.recovered = 0;
    staleCatalogue.view = undefined;
    staleCatalogue.enabled = true;
    expect(owner.registry.removeBinding({ bindingId: "demo-pm", scope: owner.origin(), revision: 1 })).toBe(true);
    await eventually(() => staleCatalogue.view !== undefined ? true : undefined, "rescheduled stable catalogue");
    expect(staleCatalogue.attempts).toBeGreaterThanOrEqual(4);
    expect(staleCatalogue.view).toEqual({ agents: [], activeSessions: 1 });
    expect(watcher.closed).toBe(false);
    staleCatalogue.enabled = false;
    const view = await watcher.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
    expect(view.items.map((item) => item.resource)).toEqual([channel]);
    expect(watcher.closed).toBe(false);
  }, 15_000);

  it("DH06-08 holds later sessions behind an earlier remote action on one connection", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const ingress = await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    const alpha = sessionUri("ordering-owner-a");
    const beta = sessionUri("ordering-owner-b");
    const writerA = await cluster.peer("review-a", "senior", "writer-a");
    const writerB = await cluster.peer("review-b", "senior", "writer-b");
    await writerA.call("createSession", { channel: alpha });
    await writerB.call("createSession", { channel: beta });
    await writerA.call("subscribe", { channel: alpha });
    await writerB.call("subscribe", { channel: beta });
    const watcher = await cluster.peer("review-a", "observer", "ordering-watcher");
    await watcher.call("subscribe", { channel: alpha });
    await watcher.call("subscribe", { channel: beta });
    const hold = gates.hold("reply:x-ahp-host/delivery/admit");
    for (let i = 1; i <= 3; i++) {
      writerB.notify("dispatchAction", title(beta, `B${String(i)}`, i));
      await sawTitle(writerB, beta, `B${String(i)}`);
      if (i === 1) await hold.reached;
      writerA.notify("dispatchAction", title(alpha, `A${String(i)}`, i));
      await sawTitle(writerA, alpha, `A${String(i)}`);
    }
    // The ingress has accepted all six actions into its gate while B1's admission reply is held.
    await eventually(() => ingress.host.routingStats().held >= 6 ? true : undefined, "both sessions retained in the gate");
    expect(watcher.actions()).toEqual([]);
    hold.release();
    await sawTitle(watcher, alpha, "A3");
    await sawTitle(watcher, beta, "B3");
    const all = watcher.actions().map((action) => action.serverSeq);
    expect(all).toHaveLength(6);
    expect(all.every((seq, index) => index === 0 || seq > (all[index - 1] ?? 0))).toBe(true);
    expect(watcher.actions().slice(0, 2).map((action) => action.channel)).toEqual([beta, alpha]);
    for (const [uri, writer] of [[alpha, writerA], [beta, writerB]] as const) {
      const received = watcher.actions(uri).map((action) => action.serverSeq);
      expect(received).toEqual(writer.actions(uri).map((action) => action.serverSeq));
      expect(received).toHaveLength(3);
      expect(received.every((seq, index) => index === 0 || seq > (received[index - 1] ?? 0))).toBe(true);
    }
  }, 15_000);

  it("DH02-09 advances after refusing an old subscription generation", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) }));
    await phase("start remote", cluster.start("review-b"));
    armed();
    const alpha = sessionUri("refused-generation");
    const beta = sessionUri("authorized-same-owner");
    const remoteUri = sessionUri("refusal-sync");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const remote = await phase("connect remote", cluster.peer("review-b", "senior"));
    await phase("create alpha", writer.call("createSession", { channel: alpha }));
    await phase("create beta", writer.call("createSession", { channel: beta }));
    await phase("create remote", remote.call("createSession", { channel: remoteUri }));
    await phase("subscribe writer alpha", writer.call("subscribe", { channel: alpha }));
    await phase("subscribe writer beta", writer.call("subscribe", { channel: beta }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    await phase("subscribe watcher alpha", watcher.call("subscribe", { channel: alpha }));
    await phase("subscribe watcher beta", watcher.call("subscribe", { channel: beta }));
    await phase("subscribe watcher remote", watcher.call("subscribe", { channel: remoteUri }));
    await eventually(() => owner.host.status().retainedBytes === 0 ? true : undefined, "retained bytes baseline");
    const baseline = owner.host.status().retainedBytes;
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Old generation"));
    await phase("sync held", hold.reached);
    await phase("old action held", eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "old action held"));
    watcher.notify("unsubscribe", { channel: alpha });
    await phase("resubscribe alpha", watcher.call("subscribe", { channel: alpha }));
    writer.notify("dispatchAction", title(beta, "Authorized queued", 2));
    const queued = await phase("queued action committed", sawTitle(writer, beta, "Authorized queued"));
    await phase("both actions held", eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "both actions held"));
    expect(owner.host.status().retainedBytes).toBeGreaterThan(baseline);
    hold.release();
    const delivered = await phase("queued action delivered", sawTitle(watcher, beta, "Authorized queued"));
    expect(titled(watcher, alpha, "Old generation")).toBeUndefined();
    expect(delivered.serverSeq).toBe(queued.serverSeq);
    writer.notify("dispatchAction", title(beta, "Authorized later", 3));
    const committed = await phase("later action committed", sawTitle(writer, beta, "Authorized later"));
    const later = await phase("later action delivered", sawTitle(watcher, beta, "Authorized later"));
    expect(later.serverSeq).toBe(committed.serverSeq);
    expect(later.serverSeq).toBeGreaterThan(delivered.serverSeq);
    expect(watcher.closed).toBe(false);
    expect(owner.host.routingStats().held).toBe(0);
    await eventually(() => owner.host.status().retainedBytes === baseline ? true : undefined, "retained bytes released");
  }, 15_000);
  /** Lets a test withdraw one subject's connection authority on one host, or withhold its sequence consent. */
  const authority = (settings: { readonly withoutSequence?: ReadonlySet<string> } = {}) => {
    const revoked = new Set<string>();
    const source: InitialAuthoritySource = { prepare: (input) => {
      const subject = input.context.actor.principal.subject;
      return Promise.resolve({ scopes: [], allowGlobalSequence: settings.withoutSequence?.has(subject) !== true, validUntil: Date.now() + 60_000, signal: input.signal,
        isCurrent: () => !revoked.has(subject), release: () => undefined });
    } };
    return { revoked, source };
  };

  it("DH02-06 delivers a valid work hint held behind local ordering exactly once", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    await owner.provision();
    const beta = sessionUri("work-hint-ordering");
    const writer = await cluster.peer("review-a", "senior", "work-writer");
    const remote = await cluster.peer("review-b", "senior");
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel });
    const watcher = await cluster.peer("review-a", "senior", "work-watcher");
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    const resource = { kind: "session", id: channel };
    await watcher.call("x-ahp/work/subscribe", { version: 1, resource });
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(channel, "Hold work hint"));
    await hold.reached;
    await eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "work hint ordering barrier");
    const work = owner.host.work;
    if (!work) throw new Error("Work service unavailable");
    const caller = { context: owner.connection("senior").context, signal: new AbortController().signal, isCurrent: () => true };
    const job = await work.submit(caller, { kind: "code.review", requestKey: "held-valid-hint", input: {},
      scope: [{ resource, include: true }], announce: [{ resource, include: true }] });
    await eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "work hint held behind action");
    hold.release();
    await eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "work hint ordering released");
    await watcher.call("x-ahp/work/list", { version: 1, session: resource });
    expect(watcher.frames.filter((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id)).toHaveLength(1);
  });

  it("DH02-06 withholds a held work hint after withdrawal without freeing execution capacity", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const initial = authority();
    const owner = await cluster.start("review-a", { initialAuthority: initial.source, routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    onCleanup(() => {
      workReceipts.target = "";
      return Promise.resolve();
    });
    await owner.provision();
    const beta = sessionUri("withdraw-work-hint");
    const writer = await cluster.peer("review-a", "senior", "withdraw-writer");
    const worker = await cluster.peer("review-a", "junior", "withdraw-worker");
    const remote = await cluster.peer("review-b", "senior");
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel });
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const resource = { kind: "session", id: channel };
    const work = owner.host.work;
    if (!work) throw new Error("Work service unavailable");
    const caller = { context: owner.connection("senior").context, signal: new AbortController().signal, isCurrent: () => true };
    const jobs = [];
    for (let i = 0; i < 4; i++) jobs.push(await work.submit(caller, { kind: "code.review", requestKey: `capacity-${String(i)}`, input: {},
      targetAgentId: agentId, scope: [{ resource, include: true }], announce: [{ resource, include: true }] }));
    const claim = { version: 1, session: resource };
    const claimed: string[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await worker.call<{ status: string; lease: { workId: string } }>("x-ahp/work/claim", claim);
      expect(result.status).toBe("claimed");
      claimed.push(result.lease.workId);
    }
    expect(await worker.call("x-ahp/work/claim", claim)).toEqual({ version: 1, status: "capacity" });
    const watcher = await cluster.peer("review-a", "senior", "withdraw-watcher");
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    await watcher.call("x-ahp/work/subscribe", { version: 1, resource });
    const job = jobs.find((item) => item.id === claimed[0]);
    if (!job) throw new Error("Missing claimed work item");
    workReceipts.target = job.id;
    workReceipts.releases = 0;
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(channel, "Hold withdrawn work hint"));
    await hold.reached;
    await work.updateData(caller, job.id, { expectedDataRevision: "1", data: { changed: true } });
    await eventually(() => owner.host.routingStats().held > 1 ? true : undefined, "withdrawn work hint held");
    expect(workReceipts.releases).toBe(0);
    expect(owner.registry.removeBinding({ bindingId: "demo-senior", scope: owner.origin(), revision: 1 })).toBe(true);
    expect(initial.revoked.has("senior")).toBe(false);
    hold.release();
    await eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "withdrawn work hint settled");
    await watcher.request("x-ahp/work/list", { version: 1, session: resource });
    expect(workReceipts.releases).toBe(1);
    expect(await worker.call("x-ahp/work/claim", claim)).toEqual({ version: 1, status: "capacity" });
    expect(watcher.frames.filter((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id)).toHaveLength(0);
  });

  it.each(["control", "withdrawn"] as const)("DH02-06 remote held work hint: %s", async (scenario) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a");
    const ingress = await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    onCleanup(() => {
      workReceipts.target = "";
      refreshBarrier.wait = undefined;
      refreshBarrier.subject = "observer";
      return Promise.resolve();
    });
    await owner.provision();
    const beta = sessionUri("remote-work-gate");
    const writer = await cluster.peer("review-a", "senior", "work-writer");
    await writer.call("subscribe", { channel });
    const local = await cluster.peer("review-b", "senior", "work-local");
    await local.call("createSession", { channel: beta });
    await local.call("subscribe", { channel: beta });
    const watcher = await cluster.peer("review-b", "senior", "work-watcher");
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    const resource = { kind: "session", id: channel };
    await watcher.call("x-ahp/work/subscribe", { version: 1, resource });
    const work = owner.host.work;
    if (!work) throw new Error("Work service unavailable");
    const caller = { context: owner.connection("senior").context, signal: new AbortController().signal, isCurrent: () => true };
    const job = await work.submit(caller, { kind: "code.review", requestKey: "remote-held-hint", input: {},
      scope: [{ resource, include: true }], announce: [{ resource, include: true }] });
    await eventually(() => watcher.frames.some((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id) ? true : undefined, "initial work hint");
    workReceipts.target = job.id;
    workReceipts.releases = 0;
    const hold = gates.hold("reply:x-ahp-host/sync");
    local.notify("dispatchAction", title(beta, "Hold work ingress"));
    await hold.reached;
    writer.notify("dispatchAction", title(channel, "Hold remote work stream"));
    await sawTitle(writer, channel, "Hold remote work stream");
    await eventually(() => ingress.host.routingStats().held > 1 ? true : undefined, "remote stream held");
    await work.updateData(caller, job.id, { expectedDataRevision: "1", data: { changed: true } });
    await eventually(() => ingress.host.routingStats().held > 2 ? true : undefined, "remote work hint held");
    expect(workReceipts.releases).toBe(0);
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "withdrawn") {
      refresh = gates.hold("senior-refresh");
      refreshBarrier.subject = "senior";
      refreshBarrier.wait = () => gates.pass("senior-refresh");
      expect(owner.registry.removeBinding({ bindingId: "demo-senior", scope: owner.origin(), revision: 1 })).toBe(true);
      await refresh.reached;
    }
    hold.release();
    await eventually(() => ingress.host.routingStats().held === 0 ? true : undefined, "remote work settled");
    await eventually(() => workReceipts.releases === 1 ? true : undefined, "work proof released once");
    if (scenario === "control") await eventually(() => watcher.frames.filter((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id).length === 2 ? true : undefined, "valid work hint delivered");
    expect(watcher.frames.filter((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id)).toHaveLength(scenario === "control" ? 2 : 1);
    expect(workReceipts.releases).toBe(1);
    refreshBarrier.wait = undefined;
    refresh?.release();
  }, 15_000);

  it.each(["control", "withdrawn"] as const)("DH07-05 remote held executor completion hint: %s", async (scenario) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-b");
    const ingress = await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    armed();
    onCleanup(() => {
      refreshBarrier.wait = undefined;
      refreshBarrier.subject = "observer";
      return Promise.resolve();
    });
    await owner.provision();
    const beta = sessionUri("completion-gate");
    const local = await cluster.peer("review-a", "senior", "completion-local");
    await local.call("createSession", { channel: beta });
    await local.call("subscribe", { channel: beta });
    const writer = await cluster.peer("review-b", "senior", "completion-writer");
    await writer.call("subscribe", { channel });
    const worker = await cluster.peer("review-b", "junior", "completion-worker");
    const { agentId } = await worker.call<{ agentId: string }>("x-ahp/agents/register", { version: 1, agentKey: reviewWorkerKey });
    const watcher = await cluster.peer("review-a", "senior", "completion-watcher");
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    const resource = { kind: "session", id: channel };
    await watcher.call("x-ahp/work/subscribe", { version: 1, resource });
    const work = owner.host.work;
    if (!work) throw new Error("Work service unavailable");
    const caller = { context: owner.connection("senior").context, signal: new AbortController().signal, isCurrent: () => true };
    const job = await work.submit(caller, { kind: "code.review", requestKey: "held-executor-completion", input: {}, targetAgentId: agentId,
      scope: [{ resource, include: true }], announce: [{ resource, include: true }] });
    const claimed = await worker.call<{ status: string; lease: { workId: string; attempt: number; leaseToken: string } }>("x-ahp/work/claim", { version: 1, session: resource });
    expect(claimed.status).toBe("claimed");
    expect(claimed.lease.workId).toBe(job.id);
    const hints = () => watcher.frames.filter((frame) => frame.method === "x-ahp/work/changed" && frame.params?.workId === job.id);
    await eventually(() => hints().length >= 2 ? true : undefined, "initial work hints");
    const initialHints = hints().length;
    const hold = gates.hold("reply:x-ahp-host/sync");
    local.notify("dispatchAction", title(beta, "Hold completion ingress"));
    await hold.reached;
    writer.notify("dispatchAction", title(channel, "Hold completion stream"));
    await sawTitle(writer, channel, "Hold completion stream");
    await eventually(() => ingress.host.routingStats().held > 1 ? true : undefined, "remote stream held");
    const { workId, attempt, leaseToken } = claimed.lease;
    expect(await worker.call("x-ahp/work/complete", { version: 1, workId, attempt, leaseToken, result: { value: "completion-output-canary" } })).toBeNull();
    await eventually(() => ingress.host.routingStats().held > 2 ? true : undefined, "completion hint held");
    expect(hints()).toHaveLength(initialHints);
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "withdrawn") {
      refresh = gates.hold("completion-refresh");
      refreshBarrier.subject = "senior";
      refreshBarrier.wait = () => gates.pass("completion-refresh");
      expect(owner.registry.removeBinding({ bindingId: "demo-senior", scope: owner.origin(), revision: 1 })).toBe(true);
      await refresh.reached;
    }
    hold.release();
    await eventually(() => ingress.host.routingStats().held === 0 ? true : undefined, "completion gate settled");
    if (scenario === "control") await eventually(() => hints().length === initialHints + 1 ? true : undefined, "completion hint delivered");
    expect(hints()).toHaveLength(initialHints + (scenario === "control" ? 1 : 0));
    refreshBarrier.wait = undefined;
    refresh?.release();
    const detail = await watcher.request("x-ahp/work/get", { version: 1, workId: job.id });
    if (scenario === "control") expect(detail.result).toMatchObject({ work: { status: "completed", result: { value: "completion-output-canary" } } });
    else if (detail.result === undefined) expect(detail.error).toBeDefined();
    else expect(detail.result).toMatchObject({ work: null });
  }, 15_000);

  it.each(["before-admission", "after-admission"] as const)("DH07-05 tool result withdrawal %s", async (ordering) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-b");
    await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    armed();
    onCleanup(() => {
      refreshBarrier.wait = undefined;
      refreshBarrier.subject = "observer";
      toolStatusBarrier.wait = undefined;
      return Promise.resolve();
    });
    await owner.provision();
    const caller = await cluster.peer("review-a", "senior", "status-caller");
    const executor = await cluster.peer("review-b", "junior", "status-executor");
    owner.allowClientExecutor("junior", clientTool);
    for (const peer of [caller, executor]) {
      await peer.call("x-ahp/tools/capabilities", { version: 1 });
      await peer.call("subscribe", { channel });
    }
    const assigned = await executor.call<{ viewRevision: string }>("x-ahp/tools/assigned", { version: 1, channel });
    await executor.call("x-ahp/tools/advertise", { version: 1, channel, viewRevision: assigned.viewRevision, contracts: [selector(clientTool)] });
    const receipt = await caller.call<{ status: string; callId: string; continuationId: string }>("x-ahp/tools/dispatch", { version: 1, channel, contract: selector(clientTool), input: {} });
    expect(receipt.status).toBe("challenge-required");
    expect(await caller.call("x-ahp/tools/resume", { version: 1, continuationId: receipt.continuationId, proofRef: demoProof })).toMatchObject({ status: "accepted" });
    await eventually(() => executor.frames.some((frame) => frame.method === "x-ahp/tools/invoke") ? true : undefined, "tool invocation");
    const params = executor.frames.find((frame) => frame.method === "x-ahp/tools/invoke")?.params;
    if (!params) throw new Error("Missing invocation");
    const { input, ...correlation } = params;
    expect(input).toEqual({});
    executor.notify("x-ahp/tools/complete", { ...correlation, output: { value: "admitted-result-canary" } });
    await eventually(async () => {
      const reply = await caller.call<{ status: string }>("x-ahp/tools/status", { version: 1, callId: receipt.callId });
      return reply.status === "completed" ? true : undefined;
    }, "tool completed");
    const hold = gates.hold(ordering === "before-admission" ? "status-before-admission" : "reply:x-ahp/tools/status");
    if (ordering === "before-admission") toolStatusBarrier.wait = () => gates.pass("status-before-admission");
    const pending = caller.request("x-ahp/tools/status", { version: 1, callId: receipt.callId });
    await hold.reached;
    const refresh = gates.hold("status-refresh");
    refreshBarrier.subject = "senior";
    refreshBarrier.wait = () => gates.pass("status-refresh");
    expect(owner.registry.removeBinding({ bindingId: "demo-senior", scope: owner.origin(), revision: 1 })).toBe(true);
    await refresh.reached;
    hold.release();
    const reply = await pending;
    if (ordering === "after-admission") {
      expect(reply.result).toMatchObject({ status: "completed", output: { value: "admitted-result-canary" } });
      expect(caller.frames.filter((frame) => frame.id === reply.id && JSON.stringify(frame).includes("admitted-result-canary"))).toHaveLength(1);
    } else {
      expect(reply.result).toBeUndefined();
      expect(reply.error).toBeDefined();
      expect(caller.frames.filter((frame) => frame.id === reply.id && JSON.stringify(frame).includes("admitted-result-canary"))).toHaveLength(0);
    }
    toolStatusBarrier.wait = undefined;
    refreshBarrier.wait = undefined;
    refresh.release();
    const next = await caller.request("x-ahp/tools/status", { version: 1, callId: receipt.callId });
    if (next.result === undefined) expect(next.error).toBeDefined();
    else expect(next.result).toEqual({ version: 1, status: "unavailable" });
  }, 15_000);

  it("DH02-05 sends a local subscribe reply before an action committed while its snapshot is held", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    armed();
    await phase("provision owner", owner.provision());
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    await phase("subscribe writer", writer.call("subscribe", { channel }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    const hold = gates.hold("snapshot-reply");
    refreshBarrier.after = () => gates.pass("snapshot-reply");
    onCleanup(() => {
      refreshBarrier.after = undefined;
      return Promise.resolve();
    });
    const pending = watcher.request("subscribe", { channel });
    await phase("snapshot constructed", hold.reached);
    writer.notify("dispatchAction", title(channel, "During local subscribe"));
    const committed = await phase("action committed", sawTitle(writer, channel, "During local subscribe"));
    expect(titled(watcher, channel, "During local subscribe")).toBeUndefined();
    refreshBarrier.after = undefined;
    hold.release();
    const reply = await phase("subscribe reply", pending);
    expect(reply.error).toBeUndefined();
    const delivered = await phase("action delivered", sawTitle(watcher, channel, "During local subscribe"));
    expect(delivered.serverSeq).toBe(committed.serverSeq);
    expect(delivered.serverSeq).toBeGreaterThan((reply.result as Snapshot).snapshot.fromSeq);
    const replyAt = watcher.frames.findIndex((frame) => frame.id === reply.id && frame.method === undefined);
    const actionAt = watcher.frames.findIndex((frame) => frame.method === "action" && frame.params?.serverSeq === delivered.serverSeq);
    expect(replyAt).toBeGreaterThanOrEqual(0);
    expect(actionAt).toBeGreaterThan(replyAt);
    expect(watcher.closed).toBe(false);
  }, 15_000);

  it("DH02-05 refuses a snapshot constructed for an earlier session incarnation", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    armed();
    await phase("provision owner", owner.provision());
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    await phase("subscribe writer", writer.call("subscribe", { channel }));
    writer.notify("dispatchAction", title(channel, "Old incarnation"));
    await phase("old title committed", sawTitle(writer, channel, "Old incarnation"));
    writer.notify("unsubscribe", { channel });
    await phase("writer unsubscribed", writer.call("ping", { channel: "ahp-root://" }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    const hold = gates.hold("incarnation-snapshot");
    refreshBarrier.after = () => gates.pass("incarnation-snapshot");
    onCleanup(() => {
      refreshBarrier.after = undefined;
      return Promise.resolve();
    });
    const pending = watcher.request("subscribe", { channel });
    await phase("snapshot constructed", hold.reached);
    await phase("dispose old session", writer.call("disposeSession", { channel }));
    await phase("create new session", writer.call("createSession", { channel }));
    refreshBarrier.after = undefined;
    hold.release();
    const reply = await phase("held reply", pending);
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeDefined();
    expect(JSON.stringify(reply)).not.toContain("Old incarnation");
    expect(JSON.stringify(reply)).not.toContain("fromSeq");
    const freshWatcher = await phase("connect fresh watcher", cluster.peer("review-a", "observer", "fresh-incarnation"));
    const fresh = await phase("fresh subscribe", freshWatcher.call<Snapshot>("subscribe", { channel }));
    expect(fresh.snapshot.state.title).not.toBe("Old incarnation");
    expect(fresh.snapshot.state.lifecycle).toBe("ready");
  }, 15_000);

  it("DH02-05 refuses a local snapshot reply when its resource binding is revoked after construction", async () => {
    const cluster = await createCluster(["review-a"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a");
    armed();
    await owner.provision();
    const writer = await cluster.peer("review-a", "senior");
    await writer.call("subscribe", { channel });
    writer.notify("dispatchAction", title(channel, "Protected snapshot"));
    await sawTitle(writer, channel, "Protected snapshot");
    const observer = await cluster.peer("review-a", "observer");
    const hold = gates.hold("snapshot-reply");
    refreshBarrier.after = () => gates.pass("snapshot-reply");
    onCleanup(() => {
      refreshBarrier.after = undefined;
      return Promise.resolve();
    });
    const pending = observer.request("subscribe", { channel });
    await hold.reached;
    expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
    expect(observer.closed).toBe(false);
    refreshBarrier.after = undefined;
    hold.release();
    const reply = await pending;
    expect(reply.result).toBeUndefined();
    expect(JSON.stringify(observer.frames)).not.toContain("Protected snapshot");
    expect(JSON.stringify(observer.frames)).not.toContain("fromSeq");
  });

  it("DH06-04 reports an unresolved remote delivery settlement on stop", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a");
    const ingress = await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    await owner.provision();
    const beta = sessionUri("shutdown-remote-settlement");
    const writer = await cluster.peer("review-a", "senior");
    const local = await cluster.peer("review-b", "senior");
    await local.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel });
    await local.call("subscribe", { channel: beta });
    const watcher = await cluster.peer("review-b", "observer");
    await watcher.call("subscribe", { channel });
    await watcher.call("subscribe", { channel: beta });
    const sync = gates.hold("reply:x-ahp-host/sync");
    const settlement = gates.hold("reply:x-ahp-host/delivery/admit");
    try {
      local.notify("dispatchAction", title(beta, "Hold ordering"));
      await sync.reached;
      writer.notify("dispatchAction", title(channel, "Held remote settlement"));
      await sawTitle(writer, channel, "Held remote settlement");
      await eventually(() => ingress.host.routingStats().held > 1 ? true : undefined, "remote action queued");
      sync.release();
      await settlement.reached;
      const failure = await ingress.host.stop().then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(AggregateError);
      expect(String((failure as AggregateError).errors)).toContain("1 unresolved remote delivery");
      expect(ingress.host.status()).toMatchObject({ phase: "stopped", ready: false });
      expect(titled(watcher, channel, "Held remote settlement")).toBeUndefined();
    } finally {
      gates.releaseAll();
    }
  }, 15_000);

  const remoteHeldSummary = async (scenario: "control" | "withdrawn") => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    const ingress = await phase("start ingress", cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) }));
    armed();
    await phase("provision owner", owner.provision());
    const beta = sessionUri("remote-summary-gate");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const local = await phase("connect local", cluster.peer("review-b", "senior"));
    await phase("create local", local.call("createSession", { channel: beta }));
    await phase("subscribe writer", writer.call("subscribe", { channel }));
    await phase("subscribe local", local.call("subscribe", { channel: beta }));
    const watcher = await phase("connect watcher", cluster.peer("review-b", "observer"));
    await phase("subscribe root", watcher.call("subscribe", { channel: "ahp-root://" }));
    await phase("subscribe remote", watcher.call("subscribe", { channel }));
    await phase("subscribe local watcher", watcher.call("subscribe", { channel: beta }));
    const start = watcher.frames.length;
    const rows = () => watcher.frames.slice(start).filter((frame) => frame.method === "root/sessionSummaryChanged" && frame.params?.session === channel && JSON.stringify(frame.params).includes("Held remote summary"));
    const hold = gates.hold("reply:x-ahp-host/sync");
    local.notify("dispatchAction", title(beta, "Hold ingress summary"));
    await phase("sync held", hold.reached);
    writer.notify("dispatchAction", title(channel, "Held remote summary"));
    await phase("owner committed", sawTitle(writer, channel, "Held remote summary"));
    await phase("summary held", eventually(() => ingress.host.routingStats().held > 2 ? true : undefined, "summary held"));
    expect(rows()).toHaveLength(0);
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "withdrawn") {
      refresh = gates.hold("summary-observer-refresh");
      refreshBarrier.wait = () => gates.pass("summary-observer-refresh");
      onCleanup(() => {
        refreshBarrier.wait = undefined;
        return Promise.resolve();
      });
      expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
      await phase("owner refresh held", refresh.reached);
    }
    hold.release();
    await phase("gate settled", eventually(() => ingress.host.routingStats().held === 0 ? true : undefined, "summary gate settled"));
    if (scenario === "control") await phase("summary delivered", eventually(() => rows().length === 1 ? true : undefined, "summary delivered"));
    else await phase("delivery observation", new Promise((resolve) => setTimeout(resolve, 200)));
    if (scenario === "control") expect(rows()).toHaveLength(1);
    else expect(rows()).toEqual([]);
    expect(watcher.closed).toBe(false);
    refreshBarrier.wait = undefined;
    refresh?.release();
  };
  it("DH02-04 remote held root summary: control", () => remoteHeldSummary("control"), 15_000);
  it("DH02-04 remote held root summary: withdrawn", () => remoteHeldSummary("withdrawn"), 15_000);

  it.each(["control", "refresh-complete", "refresh-held", "reply-held"] as const)("DH02-04 remote held action: %s", async (scenario) => {
    const phase = async <T>(label: string, operation: Promise<T>): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([operation, new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Timed out: ${label}`));
          }, 3_000);
        })]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    const ingress = await phase("start ingress", cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) }));
    armed();
    await phase("provision owner", owner.provision());
    const beta = sessionUri("remote-owner-gate");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const local = await phase("connect local", cluster.peer("review-b", "senior"));
    await phase("create local session", local.call("createSession", { channel: beta }));
    await phase("subscribe writer", writer.call("subscribe", { channel }));
    await phase("subscribe local", local.call("subscribe", { channel: beta }));
    const watcher = await phase("connect watcher", cluster.peer("review-b", "observer"));
    const snapshot = await phase("subscribe remote", watcher.call<Snapshot>("subscribe", { channel }));
    await phase("subscribe local watcher", watcher.call("subscribe", { channel: beta }));
    let invalidations = 0;
    const unsubscribe = ingress.registry.onInvalidate(() => {
      invalidations++;
    });
    onCleanup(() => {
      unsubscribe();
      return Promise.resolve();
    });
    const hold = gates.hold(`${scenario === "reply-held" ? "reply" : "forward"}:x-ahp-host/sync`);
    local.notify("dispatchAction", title(beta, "Hold ingress gate"));
    await phase("sync barrier reached", hold.reached);
    writer.notify("dispatchAction", title(channel, "Remote held"));
    const committed = await phase("owner committed remote action", sawTitle(writer, channel, "Remote held"));
    await phase("remote action held", eventually(() => ingress.host.routingStats().held > 1 ? true : undefined, "remote action held at ingress"));
    expect(titled(watcher, channel, "Remote held")).toBeUndefined();
    let refresh: ReturnType<typeof gates.hold> | undefined;
    if (scenario === "refresh-held" || scenario === "reply-held") {
      refresh = gates.hold("observer-refresh");
      refreshBarrier.wait = () => gates.pass("observer-refresh");
      onCleanup(() => {
        refreshBarrier.wait = undefined;
        return Promise.resolve();
      });
    }
    if (scenario !== "control") {
      expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
      if (refresh) await phase("owner observer refresh reached", refresh.reached);
      else await phase("owner teardown reached ingress", eventually(() => watcher.closed ? true : undefined, "owner teardown reached ingress"));
    }
    if (scenario === "refresh-complete") {
      expect(watcher.closed).toBe(true);
      expect(ingress.host.routingStats().links).toBe(0);
    } else expect(watcher.closed).toBe(false);
    hold.release();
    if (scenario === "refresh-held") {
      const blocked = await phase("observe pending sync", Promise.race([
        eventually(() => ingress.host.routingStats().held === 0 ? "settled" : undefined, "held sync", 1_000),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("still held");
          }, 200);
        }),
      ]));
      expect(blocked).toBe("still held");
      refreshBarrier.wait = undefined;
      refresh?.release();
    }
    await phase("ingress gate settled", eventually(() => ingress.host.routingStats().held === 0 ? true : undefined, "ingress gate settled", 2_000));
    expect(invalidations).toBe(0);
    if (scenario === "refresh-complete" || scenario === "refresh-held") {
      await phase("watcher closed after refresh", eventually(() => watcher.closed ? true : undefined, "watcher closed after refresh"));
      expect(ingress.host.routingStats().links).toBe(0);
    }
    // The observer barrier also blocks the watcher's own calls, so give an already-enqueued frame time to arrive instead.
    if (scenario === "reply-held") await new Promise((resolve) => setTimeout(resolve, 300));
    if (scenario === "control") {
      const delivered = await phase("control delivered", sawTitle(watcher, channel, "Remote held"));
      expect(delivered.serverSeq).toBe(committed.serverSeq);
      expect(delivered.serverSeq).toBeGreaterThan(snapshot.snapshot.fromSeq);
      expect(watcher.actions(channel).filter((action) => action.action.title === "Remote held")).toHaveLength(1);
    } else expect(titled(watcher, channel, "Remote held")).toBeUndefined();
  }, 15_000);

  it("DH02-01 refuses a locally held action after only its resource binding is revoked", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const initial = authority();
    const owner = await cluster.start("review-a", { initialAuthority: initial.source, routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    await owner.provision();
    const alpha = channel;
    const beta = sessionUri("remote-guard");
    const writer = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel: alpha });
    const watcher = await cluster.peer("review-a", "observer");
    const control = await cluster.peer("review-a", "pm");
    await watcher.call("subscribe", { channel: alpha });
    await watcher.call("subscribe", { channel: beta });
    await control.call("subscribe", { channel: alpha });
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Revoked while held"));
    await hold.reached;
    await eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "local action held in order gate");
    await sawTitle(control, alpha, "Revoked while held");
    const refresh = gates.hold("observer-refresh");
    refreshBarrier.wait = () => gates.pass("observer-refresh");
    onCleanup(() => {
      refreshBarrier.wait = undefined;
      return Promise.resolve();
    });
    expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
    await refresh.reached;
    expect(initial.revoked.has("observer")).toBe(false);
    expect(watcher.closed).toBe(false);
    hold.release();
    await eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "revoked action settled");
    expect(watcher.closed).toBe(false);
    writer.notify("dispatchAction", title(alpha, "Control after refusal", 2));
    await sawTitle(control, alpha, "Control after refusal");
    expect(titled(watcher, alpha, "Revoked while held")).toBeUndefined();
    refreshBarrier.wait = undefined;
    refresh.release();
  });

  it("DH02-03 delivers an authorized local action once after ordering clears", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    const alpha = sessionUri("local-valid");
    const beta = sessionUri("remote-valid");
    const writer = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    await writer.call("createSession", { channel: alpha });
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel: alpha });
    const watcher = await cluster.peer("review-a", "observer");
    const snapshot = await watcher.call<Snapshot>("subscribe", { channel: alpha });
    await watcher.call("subscribe", { channel: beta });
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Valid while held"));
    await hold.reached;
    await eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "valid action held in order gate");
    const committed = await sawTitle(writer, alpha, "Valid while held");
    expect(titled(watcher, alpha, "Valid while held")).toBeUndefined();
    hold.release();
    const delivered = await sawTitle(watcher, alpha, "Valid while held");
    expect(delivered.serverSeq).toBe(committed.serverSeq);
    expect(delivered.serverSeq).toBeGreaterThan(snapshot.snapshot.fromSeq);
    expect(watcher.actions(alpha).filter((action) => action.action.title === "Valid while held")).toHaveLength(1);
  });

  it.each(["delivered", "refused"] as const)("DH02-03 reconciles replay after a held action is %s", async (scenario) => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) }));
    await phase("start remote", cluster.start("review-b"));
    armed();
    const alpha = sessionUri(`replay-${scenario}`);
    const beta = sessionUri(`replay-remote-${scenario}`);
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    const remote = await phase("connect remote", cluster.peer("review-b", "senior"));
    await phase("create session", writer.call("createSession", { channel: alpha }));
    await phase("create remote session", remote.call("createSession", { channel: beta }));
    await phase("subscribe writer", writer.call("subscribe", { channel: alpha }));
    const watcher = await phase("connect watcher", cluster.peer("review-a", "observer"));
    await phase("subscribe watcher", watcher.call("subscribe", { channel: alpha }));
    await phase("subscribe remote", watcher.call("subscribe", { channel: beta }));
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Held replay title"));
    await phase("sync held", hold.reached);
    await phase("action held", eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "action held"));
    const committed = await phase("writer observed held action", sawTitle(writer, alpha, "Held replay title"));
    expect(titled(watcher, alpha, "Held replay title")).toBeUndefined();
    if (scenario === "refused") {
      watcher.notify("unsubscribe", { channel: alpha });
      await phase("resubscribe watcher", watcher.call("subscribe", { channel: alpha }));
    }
    hold.release();
    await phase("gate settled", eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "gate settled"));
    if (scenario === "delivered") {
      const delivered = await phase("held action delivered", sawTitle(watcher, alpha, "Held replay title"));
      expect(delivered.serverSeq).toBe(committed.serverSeq);
    }
    await phase("first watcher observation", new Promise((resolve) => setTimeout(resolve, 100)));
    expect(watcher.actions(alpha).filter((action) => action.action.title === "Held replay title")).toHaveLength(scenario === "delivered" ? 1 : 0);
    await phase("close watcher", watcher.close());
    const fresh = await phase("connect fresh watcher", cluster.peer("review-a", "observer", `fresh-${scenario}`));
    const snapshot = await phase("subscribe fresh watcher", fresh.call<Snapshot>("subscribe", { channel: alpha }));
    expect(snapshot.snapshot.state.title).toBe("Held replay title");
    expect(snapshot.snapshot.fromSeq).toBeGreaterThanOrEqual(committed.serverSeq);
    await phase("replay observation", new Promise((resolve) => setTimeout(resolve, 100)));
    expect(fresh.actions(alpha).filter((action) => action.action.title === "Held replay title")).toHaveLength(0);
    writer.notify("dispatchAction", title(alpha, "After replay", 2));
    const laterCommitted = await phase("writer observed later action", sawTitle(writer, alpha, "After replay"));
    const later = await phase("later action delivered", sawTitle(fresh, alpha, "After replay"));
    expect(later.serverSeq).toBe(laterCommitted.serverSeq);
    expect(later.serverSeq).toBeGreaterThan(committed.serverSeq);
    await phase("later observation", new Promise((resolve) => setTimeout(resolve, 100)));
    expect(fresh.actions(alpha).filter((action) => action.action.title === "After replay")).toHaveLength(1);
  }, 15_000);

  it("DH02-02 refuses an old held action after resubscribing to the same URI", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const owner = await cluster.start("review-a", { routing: routingFor(cluster, "review-a", { connect: gatedLinks(gates) }) });
    await cluster.start("review-b");
    armed();
    const alpha = sessionUri("local-generation");
    const beta = sessionUri("remote-generation");
    const writer = await cluster.peer("review-a", "senior");
    const remote = await cluster.peer("review-b", "senior");
    await writer.call("createSession", { channel: alpha });
    await remote.call("createSession", { channel: beta });
    await writer.call("subscribe", { channel: alpha });
    const watcher = await cluster.peer("review-a", "observer");
    await watcher.call("subscribe", { channel: alpha });
    await watcher.call("subscribe", { channel: beta });
    const hold = gates.hold("forward:x-ahp-host/sync");
    writer.notify("dispatchAction", title(alpha, "Old generation"));
    await hold.reached;
    await eventually(() => owner.host.routingStats().held > 0 ? true : undefined, "old action held in order gate");
    watcher.notify("unsubscribe", { channel: alpha });
    await watcher.call("subscribe", { channel: alpha });
    hold.release();
    await eventually(() => owner.host.routingStats().held === 0 ? true : undefined, "old action settled");
    writer.notify("dispatchAction", title(alpha, "New generation", 2));
    await sawTitle(watcher, alpha, "New generation");
    expect(titled(watcher, alpha, "Old generation")).toBeUndefined();
    expect(watcher.actions(alpha).filter((action) => action.action.title === "New generation")).toHaveLength(1);
  });

  it("H5-06 H6-09 an action held before the final send is not delivered to a recipient revoked in the meantime", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    const ingress = authority();
    const owner = await cluster.start("review-a");
    await cluster.start("review-b", { initialAuthority: ingress.source, routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    await owner.provision();
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("subscribe", { channel });
    const observer = await cluster.peer("review-b", "observer");
    const control = await cluster.peer("review-b", "pm");
    await observer.call("subscribe", { channel });
    await control.call("subscribe", { channel });
    senior.notify("dispatchAction", title(channel, "Before"));
    await sawTitle(observer, channel, "Before");
    await sawTitle(control, channel, "Before");

    // The owner admitted both recipients and sent the action. It waits just before the ingress hands it over.
    const hold = gates.hold("notify:review-a");
    senior.notify("dispatchAction", title(channel, "Held", 2));
    await sawTitle(senior, channel, "Held");
    await hold.reached;
    ingress.revoked.add("observer");
    hold.release();
    // The still-authorized recipient gets it. The revoked one gets nothing further, then or later.
    await sawTitle(control, channel, "Held");
    senior.notify("dispatchAction", title(channel, "Later", 3));
    await sawTitle(control, channel, "Later");
    expect(titled(observer, channel, "Held")).toBeUndefined();
    expect(titled(observer, channel, "Later")).toBeUndefined();
    expect(observer.actions(channel).map((envelope) => envelope.action.title)).toEqual(["Before"]);
  });

  it("H6-09 a recipient the owner revoked between two actions receives no further payload through another host", async () => {
    const cluster = await createCluster(["review-a", "review-b"]);
    const owner = cluster.node("review-a");
    await owner.provision();
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("subscribe", { channel });
    const observer = await cluster.peer("review-b", "observer");
    const control = await cluster.peer("review-b", "pm");
    await observer.call("subscribe", { channel });
    await control.call("subscribe", { channel });
    senior.notify("dispatchAction", title(channel, "Before"));
    await sawTitle(observer, channel, "Before");
    // Only the owner knows. The ingress is told nothing and keeps forwarding whatever the owner sends.
    expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
    for (const [index, value] of ["One", "Two", "Three"].entries()) senior.notify("dispatchAction", title(channel, value, index + 2));
    await sawTitle(control, channel, "Three");
    expect(observer.actions(channel).map((envelope) => envelope.action.title)).toEqual(["Before"]);
    // No later request by the revoked recipient discloses state either.
    const again = await observer.request("subscribe", { channel });
    expect(again.result === undefined || observer.closed).toBe(true);
    const fresh = await cluster.peer("review-b", "observer", "revoked-again");
    expect((await fresh.request("subscribe", { channel })).result).toBeUndefined();
    expect(fresh.actions()).toHaveLength(0);
  });

  it.each([["every host", ["review-a", "review-b"]], ["the owner only", ["review-a"]]] as const)("H6-09 a subject without sequence consent on %s receives no sequence, snapshot or cursor through an ingress", async (_label, restricted) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const withoutSequence = new Set(["observer"]);
    for (const hostId of ["review-a", "review-b"]) {
      await cluster.start(hostId, (restricted as readonly string[]).includes(hostId) ? { initialAuthority: authority({ withoutSequence }).source } : {});
    }
    const alpha = sessionUri("alpha");
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("createSession", { channel: alpha });
    await senior.call("subscribe", { channel: alpha });
    senior.notify("dispatchAction", title(alpha, "Sequenced"));
    await sawTitle(senior, alpha, "Sequenced");

    const peer = await ExamplePeer.connect(cluster.url("review-b"), "observer");
    onCleanup(() => peer.close());
    const initialized = await peer.request("initialize", { channel: "ahp-root://", clientId: "no-consent", protocolVersions: ["1.0.0"], initialSubscriptions: [alpha] });
    const subscribed = await peer.request("subscribe", { channel: alpha });
    const listed = await peer.request("listSessions", { channel: "ahp-root://", limit: 1 });
    // Where the ingress itself withholds consent nothing native is answered at all. Where only the
    // owner withholds it, the ingress answers for itself and the owner discloses nothing of the session.
    if ((restricted as readonly string[]).includes("review-b")) expect(initialized.result).toBeUndefined();
    expect(subscribed.result).toBeUndefined();
    const disclosed = JSON.stringify(peer.frames);
    expect(disclosed).not.toContain("Sequenced");
    expect(disclosed).not.toContain("fromSeq");
    expect(disclosed).not.toContain("nextCursor");
    expect(peer.actions()).toHaveLength(0);
    if (listed.result !== undefined) expect((listed.result as { items: unknown[] }).items).toEqual([]);
    senior.notify("dispatchAction", title(alpha, "Still private", 2));
    await sawTitle(senior, alpha, "Still private");
    expect(JSON.stringify(peer.frames)).not.toContain("Still private");
    // A consenting subject on the same ingress is unaffected.
    const consenting = await cluster.peer("review-b", "pm", "consenting");
    expect((await consenting.call<Snapshot>("subscribe", { channel: alpha })).snapshot.state.title).toBe("Still private");
  });

  it("DH03-10 refuses a held subscribe reply after the owner link is lost", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    const ingress = await phase("start ingress", cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) }));
    armed();
    const alpha = sessionUri("subscribe-owner-loss");
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    await phase("create session", writer.call("createSession", { channel: alpha }));
    const watcher = await phase("connect watcher", cluster.peer("review-b", "observer"));
    const hold = gates.hold("reply:subscribe");
    const pending = watcher.request("subscribe", { channel: alpha });
    await phase("owner reply held", hold.reached);
    await phase("stop owner", owner.stop());
    await phase("link closed", eventually(() => ingress.host.routingStats().links === 0 ? true : undefined, "owner link closed"));
    hold.release();
    const reply = await phase("subscribe settled", pending);
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeDefined();
    expect(JSON.stringify(watcher.frames)).not.toContain("fromSeq");
  });

  // With owner cleanup artificially paused, the already-sent snapshot is delivered; this is the accepted bound.
  it("DH03-10 bounds a routed subscribe reply sent before owner access removal", async () => {
    const cluster = await phase("create cluster", createCluster(["review-a", "review-b"], {}, false));
    const { gates, armed } = gatesFor();
    const owner = await phase("start owner", cluster.start("review-a"));
    const ingress = await phase("start ingress", cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) }));
    armed();
    await phase("provision owner", owner.provision());
    const writer = await phase("connect writer", cluster.peer("review-a", "senior"));
    await phase("subscribe writer", writer.call("subscribe", { channel }));
    const control = await phase("connect control", cluster.peer("review-b", "senior", "control"));
    await phase("subscribe control", control.call("subscribe", { channel }));
    const watcher = await phase("connect watcher", cluster.peer("review-b", "observer"));
    const hold = gates.hold("reply:subscribe");
    const pending = watcher.request("subscribe", { channel });
    await phase("owner reply held", hold.reached);
    expect(owner.registry.removeBinding({ bindingId: "demo-observer", scope: owner.origin(), revision: 1 })).toBe(true);
    await phase("owner closes relay", eventually(() => ingress.host.routingStats().links === 1 ? true : undefined, "owner closed watcher relay", 2_000));
    hold.release();
    const reply = await phase("subscribe settled", pending);
    await phase("watcher reset", eventually(() => watcher.closed ? true : undefined, "watcher reset after relay closes", 2_000));
    writer.notify("dispatchAction", title(channel, "After removal"));
    await phase("control receives action", sawTitle(control, channel, "After removal"));
    await phase("observe no later output", new Promise<void>((resolve) => setTimeout(resolve, 200)));
    expect(watcher.frames.filter((frame) => frame.id === reply.id && frame.result !== undefined).length).toBeLessThanOrEqual(1);
    expect(titled(watcher, channel, "After removal")).toBeUndefined();
    expect(titled(control, channel, "After removal")).toBeDefined();
  });

  it.each(["reply", "forward"] as const)("H6-07 a commit that races a routed snapshot held at its %s is never missed", async (point) => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    const { gates, armed } = gatesFor();
    await cluster.start("review-a");
    await cluster.start("review-b", { routing: routingFor(cluster, "review-b", { connect: gatedLinks(gates) }) });
    armed();
    const alpha = sessionUri("alpha");
    const senior = await cluster.peer("review-a", "senior");
    await senior.call("createSession", { channel: alpha });
    await senior.call("subscribe", { channel: alpha });
    senior.notify("dispatchAction", title(alpha, "Before"));
    await sawTitle(senior, alpha, "Before");
    const watcher = await cluster.peer("review-b", "observer");
    // "reply": the owner took the snapshot and subscribed the caller; the answer is paused on its way back.
    // "forward": the request is paused before the owner has seen it.
    const hold = gates.hold(`${point}:subscribe`);
    const pending = watcher.request("subscribe", { channel: alpha });
    await hold.reached;
    senior.notify("dispatchAction", title(alpha, "During", 2));
    const committed = await phase("first during commit", sawTitle(senior, alpha, "During"));
    senior.notify("dispatchAction", title(alpha, "During 2", 3));
    const second = await phase("second during commit", sawTitle(senior, alpha, "During 2"));
    hold.release();
    const reply = await phase("subscribe reply", pending);
    const snapshot = (reply.result as Snapshot).snapshot;
    if (point === "reply") {
      // The snapshot predates the commit, so the commit must follow it as an action above the watermark.
      expect(snapshot.state.title).toBe("Before");
      const action = await sawTitle(watcher, alpha, "During");
      expect(action.serverSeq).toBe(committed.serverSeq);
      expect(action.serverSeq).toBeGreaterThan(snapshot.fromSeq);
      // The caller saw its snapshot first: the action was held until the reply had been enqueued.
      const replyAt = watcher.frames.findIndex((frame) => frame.id === reply.id && frame.method === undefined);
      const actionAt = watcher.frames.findIndex((frame) => frame.method === "action" && frame.params?.serverSeq === action.serverSeq);
      expect(replyAt).toBeGreaterThanOrEqual(0);
      expect(actionAt).toBeGreaterThan(replyAt);
    } else {
      // The snapshot already contains the commit, at or above its sequence. It is not delivered a second time.
      expect(snapshot.state.title).toBe("During 2");
      expect(snapshot.fromSeq).toBeGreaterThanOrEqual(second.serverSeq);
    }
    senior.notify("dispatchAction", title(alpha, "After", 4));
    const after = await phase("last title delivered", sawTitle(watcher, alpha, "After"));
    expect(after.serverSeq).toBeGreaterThan(snapshot.fromSeq);
    const actions = watcher.actions(alpha);
    const replyAt = watcher.frames.findIndex((frame) => frame.id === reply.id && frame.method === undefined);
    expect(replyAt).toBeGreaterThanOrEqual(0);
    for (const [index, envelope] of actions.entries()) {
      expect(envelope.serverSeq).toBeGreaterThan(index === 0 ? snapshot.fromSeq : actions[index - 1]?.serverSeq ?? snapshot.fromSeq);
      expect(watcher.frames.findIndex((frame) => frame.method === "action" && frame.params?.serverSeq === envelope.serverSeq)).toBeGreaterThan(replyAt);
    }
    const expected = senior.actions(alpha).filter((envelope) => envelope.serverSeq > snapshot.fromSeq).map((envelope) => envelope.serverSeq);
    expect(actions.map((envelope) => envelope.serverSeq)).toEqual(expected);
    expect(actions.at(-1)?.action.title ?? snapshot.state.title).toBe("After");
    expect(actions.filter((envelope) => envelope.action.title === "During")).toHaveLength(point === "reply" ? 1 : 0);
    expect(cluster.node("review-b").host.routingStats().held).toBe(0);
  });
});
