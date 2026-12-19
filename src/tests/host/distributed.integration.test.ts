import { describe, expect, it } from "vitest";
import { openHostLink, type HostLink } from "@host";
import { routeUnavailable } from "@host/helpers/routing/link";
import { ExamplePeer, sessionUri } from "../../../examples/host/support";
import { createCluster, onCleanup } from "./cluster";

const cluster = async (hostIds: readonly string[]) => {
  const created = await createCluster(hostIds);
  return { peer: created.peer.bind(created), node: created.node.bind(created) };
};

describe("distributed namespace routing", () => {
  it("DH03-03 resets an existing root when a third owner joins and rebuilds its count", async () => {
    const cluster = await createCluster(["review-a", "review-b", "review-c"], {}, false);
    await cluster.start("review-a");
    await cluster.start("review-b");
    const watcher = await cluster.peer("review-a", "observer", "watcher", ["ahp-root://"]);
    expect(watcher.initialized.snapshots.find((snapshot) => snapshot.resource === "ahp-root://")?.state.activeSessions).toBe(0);
    await cluster.start("review-c");
    const owner = await cluster.peer("review-c", "senior");
    const uri = sessionUri("joined-owner");
    await owner.call("createSession", { channel: uri });
    await watcher.wait(() => watcher.closed ? true : undefined, 5_000, "membership reconciliation reset");
    const fresh = await cluster.peer("review-a", "observer", "watcher-reconnected", ["ahp-root://"]);
    expect(fresh.initialized.snapshots.find((snapshot) => snapshot.resource === "ahp-root://")?.state.activeSessions).toBe(1);
    const listed = await fresh.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
    expect(listed.items.map((item) => item.resource)).toContain(uri);
  }, 15_000);
  it("DH03-04 sends the initialize error before closing the failed batch", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    await cluster.start("review-a");
    const endpoint = cluster.endpoints.get("review-b");
    if (endpoint === undefined) throw new Error("missing endpoint");
    await cluster.start("review-b", { routing: {
      host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint,
      connect: async (options) => {
        const link = await openHostLink(options);
        return { ...link, request: (method, params, after, ordered, timeoutMs) => {
          if (method === "subscribe" && JSON.stringify(params).includes("ahp-root://")) return Promise.reject(routeUnavailable());
          return link.request(method, params, after, ordered, timeoutMs);
        } };
      },
    } });
    const alpha = sessionUri("initialize-batch");
    const owner = await cluster.peer("review-a", "senior");
    await owner.call("createSession", { channel: alpha });
    const watcher = await ExamplePeer.connect(cluster.url("review-b"), "senior");
    onCleanup(() => watcher.close());
    const reply = await watcher.request("initialize", { channel: "ahp-root://", clientId: "batch", protocolVersions: ["1.0.0"], initialSubscriptions: [alpha, "ahp-root://"] });
    expect(reply.error).toEqual({ code: -32603, message: "Routed request unavailable" });
    await watcher.wait(() => watcher.closed ? true : undefined, 2_000, "failed initialize connection close");
    expect(watcher.frames).toContainEqual(expect.objectContaining({ id: reply.id, error: reply.error }));
  });
  it("DH03-04 refuses incomplete views when a live member is disconnected", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    await cluster.start("review-a");
    const endpoint = cluster.endpoints.get("review-b");
    if (endpoint === undefined) throw new Error("missing endpoint");
    const links: HostLink[] = [];
    let disconnected = false;
    await cluster.start("review-b", { routing: {
      host: "127.0.0.1", port: Number(new URL(endpoint).port), endpoint,
      connect: async (options) => {
        if (disconnected) throw routeUnavailable();
        const link = await openHostLink(options);
        links.push(link);
        return link;
      },
    } });
    const alpha = sessionUri("alpha");
    const beta = sessionUri("beta");
    const owner = await cluster.peer("review-a", "senior");
    const ingress = await cluster.peer("review-b", "senior");
    await owner.call("createSession", { channel: alpha });
    await ingress.call("createSession", { channel: beta });
    const healthy = await ingress.call<{ items: { resource: string }[] }>("listSessions", { channel: "ahp-root://" });
    expect(healthy.items.map((item) => item.resource).sort()).toEqual([alpha, beta]);
    const root = await ingress.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
    expect(root.snapshot.state.activeSessions).toBe(2);
    ingress.notify("unsubscribe", { channel: "ahp-root://" });
    await ingress.call("ping", { channel: "ahp-root://" });
    disconnected = true;
    for (const link of links) link.close();
    expect(cluster.node("review-a").host.status().phase).toBe("active");
    const list = await ingress.request("listSessions", { channel: "ahp-root://" });
    expect(list.error).toEqual({ code: -32603, message: "Routed request unavailable" });
    const subscribed = await ingress.request("subscribe", { channel: "ahp-root://" });
    expect(subscribed.error).toEqual({ code: -32603, message: "Routed request unavailable" });
  });
  it("DH03-01/02 stops remote root output and resubscribes without duplicates", async () => {
    const { peer } = await cluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const owner = await peer("review-a", "senior");
    await owner.call("createSession", { channel: alpha });
    const watcher = await peer("review-b", "observer", "watcher", ["ahp-root://"]);
    const rows = (title: string) => watcher.frames.filter((frame) => frame.method === "root/sessionSummaryChanged" && JSON.stringify(frame.params).includes(title));
    const change = (seq: number, title: string): void => {
      owner.notify("dispatchAction", { channel: alpha, clientSeq: seq, action: { type: "session/titleChanged", title } });
    };
    change(1, "before unsubscribe");
    await watcher.wait(() => rows("before unsubscribe").length === 1 ? true : undefined, 5_000, "initial root row");
    watcher.notify("unsubscribe", { channel: "ahp-root://" });
    await watcher.call("ping", { channel: "ahp-root://" });
    change(2, "while unsubscribed");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(rows("while unsubscribed")).toHaveLength(0);
    const again = await watcher.call<{ snapshot: { state: { activeSessions: number } } }>("subscribe", { channel: "ahp-root://" });
    expect(again.snapshot.state.activeSessions).toBe(1);
    change(3, "after resubscribe");
    await watcher.wait(() => rows("after resubscribe").length > 0 ? true : undefined, 5_000, "resubscribed root row");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(rows("after resubscribe")).toHaveLength(1);
  });
  it("H5-01 reaches the owning host through a non-owner ingress and returns through the original connection", async () => {
    const { peer, node } = await cluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const onA = await peer("review-a", "senior");
    await onA.call("createSession", { channel: alpha });
    expect(node("review-a").host.sessions.getSessionSnapshot(alpha)).toBeDefined();
    expect(node("review-b").host.sessions.getSessionSnapshot(alpha)).toBeUndefined();

    const onB = await peer("review-b", "senior");
    const subscribed = await onB.call<{ snapshot: { resource: string; fromSeq: number; state: { lifecycle: string } } }>("subscribe", { channel: alpha });
    expect(subscribed.snapshot.resource).toBe(alpha);
    onB.notify("dispatchAction", { channel: alpha, clientSeq: 1, action: { type: "session/titleChanged", title: "Routed title" } });
    const action = await onB.wait(() => onB.actions(alpha).find((envelope) => envelope.action.type === "session/titleChanged"), 5_000, "routed action");
    expect(action.action.title).toBe("Routed title");
    expect(action.serverSeq).toBeGreaterThan(subscribed.snapshot.fromSeq);
    // The owner executed it: only its canonical state changed.
    expect(node("review-a").host.sessions.getSessionSnapshot(alpha)?.state.title).toBe("Routed title");
    expect(node("review-b").host.routingStats().links).toBe(1);
  });

  it("H6-05 H7-02 delivers actions from two owners on one connection in ascending namespace order", async () => {
    const { peer, node } = await cluster(["review-a", "review-b"]);
    const alpha = sessionUri("alpha");
    const beta = sessionUri("beta");
    const onA = await peer("review-a", "senior");
    const onB = await peer("review-b", "senior");
    await onA.call("createSession", { channel: alpha });
    await onB.call("createSession", { channel: beta });
    expect(node("review-a").host.sessions.getSessionSnapshot(beta)).toBeUndefined();
    expect(node("review-b").host.sessions.getSessionSnapshot(beta)).toBeDefined();
    const watcher = await peer("review-b", "observer", "watcher", ["ahp-root://", alpha, beta]);
    expect(watcher.initialized.snapshots.map((snapshot) => snapshot.resource).sort()).toEqual(["ahp-root://", alpha, beta].sort());
    const root = watcher.initialized.snapshots.find((snapshot) => snapshot.resource === "ahp-root://");
    // H6-08: the count covers authorized sessions on every owner, not only the ingress.
    expect(root?.state.activeSessions).toBe(2);
    const rounds = 12;
    for (let round = 1; round <= rounds; round += 1) {
      onA.notify("dispatchAction", { channel: alpha, clientSeq: round, action: { type: "session/titleChanged", title: `alpha ${String(round)}` } });
      onB.notify("dispatchAction", { channel: beta, clientSeq: round, action: { type: "session/titleChanged", title: `beta ${String(round)}` } });
    }
    const titles = (channel: string) => watcher.actions(channel).filter((envelope) => envelope.action.type === "session/titleChanged");
    await watcher.wait(() => titles(alpha).length === rounds && titles(beta).length === rounds ? true : undefined, 10_000, "all routed actions");
    const sequence = watcher.actions().map((envelope) => envelope.serverSeq);
    expect(sequence.length).toBeGreaterThanOrEqual(2 * rounds);
    // Never descending and never repeated, across both owners, without renumbering.
    for (let index = 1; index < sequence.length; index += 1) expect(sequence[index]).toBeGreaterThan(sequence[index - 1] ?? 0);
    for (const snapshot of watcher.initialized.snapshots) {
      for (const envelope of watcher.actions(snapshot.resource)) expect(envelope.serverSeq).toBeGreaterThan(snapshot.fromSeq);
    }
    expect(titles(alpha).map((envelope) => envelope.action.title)).toEqual(Array.from({ length: rounds }, (_, index) => `alpha ${String(index + 1)}`));
    // The last root row from the other owner is sent once that owner has answered for it: well inside the
    // five seconds after which an unanswered request would give up, and the row itself must arrive.
    await watcher.wait(() => node("review-b").host.routingStats().held === 0 ? true : undefined, 2_000, "gate drained");
    await watcher.wait(() => watcher.frames.some((frame) => frame.method === "root/sessionSummaryChanged" && JSON.stringify(frame.params).includes(`alpha ${String(rounds)}`)) ? true : undefined, 2_000, "last root row");

    // H6-08: one merged, authorization-filtered catalogue through either ingress, with stable pagination.
    const listed = await onA.call<{ items: { resource: string }[]; nextCursor?: string }>("listSessions", { channel: "ahp-root://" });
    expect(listed.items.map((item) => item.resource).sort()).toEqual([alpha, beta]);
    const first = await onB.call<{ items: { resource: string }[]; nextCursor?: string }>("listSessions", { channel: "ahp-root://", limit: 1 });
    expect(first.items).toHaveLength(1);
    const second = await onB.call<{ items: { resource: string }[]; nextCursor?: string }>("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor });
    expect([...first.items, ...second.items].map((item) => item.resource).sort()).toEqual([alpha, beta]);
    expect(second.nextCursor).toBeUndefined();
    // A cursor is bound to the connection it was issued to.
    expect((await onA.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })).error).toBeDefined();
  });

  it("DH04 resets a routed page when an owner catalogue changes", async () => {
    const { peer } = await cluster(["review-a", "review-b"]);
    const owner = await peer("review-a", "senior");
    const ingress = await peer("review-b", "senior");
    await owner.call("createSession", { channel: sessionUri("page-owner") });
    await ingress.call("createSession", { channel: sessionUri("page-ingress") });
    const first = await ingress.call<{ items: unknown[]; nextCursor: string }>("listSessions", { channel: "ahp-root://", limit: 1 });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const other = await peer("review-b", "senior");
    const foreign = await other.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor });
    expect(foreign.error).toEqual({ code: -32602, message: "Cursor expired" });
    expect(foreign.result).toBeUndefined();
    await owner.call("createSession", { channel: sessionUri("page-new") });
    const reply = await ingress.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor });
    expect(reply.error).toEqual({ code: -32602, message: "Cursor expired" });
    expect(reply.result).toBeUndefined();
  });

  it("H5-08 keeps host-internal methods off the public endpoint", async () => {
    const { peer } = await cluster(["review-a", "review-b"]);
    const onA = await peer("review-a", "senior");
    for (const [method, params] of [["x-ahp-host/sync", { version: 1 }], ["x-ahp-host/agents/attach", { version: 1, agentKey: "review-worker-v1", executionEpoch: "1" }]] as const) {
      const reply = await onA.request(method, params);
      expect(reply.error?.code).toBe(-32601);
    }
  });
});
