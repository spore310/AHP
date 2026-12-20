import assert from "node:assert/strict";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bindDigest, createHostAdmission, createHostRouter, generateHostCredential,
  type HostAdmission, type HostLink, type HostLinkFactory, type HostLinkOptions, type NamespacePolicy,
} from "@host";
import { routeOutcomeUnknown, routeUnavailable } from "@host/helpers/routing/link";
import type { HostRouter } from "@host/helpers/routing/types";
import { RpcError, parseUnknownJson, type JsonRpcMessage } from "@jsonrpc";
import type { HostCoordination, HostMember, SessionLocation } from "@persistence/helpers/durability/types";
import type { PreparedConnectionSetup } from "@websocket/helpers/security/types";
import type { JsonRpcHandlers, JsonRpcInvocation, ReplySettlement, WebSocketConnectionContext } from "@websocket/types";
import { createRetainedCapacity } from "@websocket/helpers/capacity";

const NAMESPACE = "ahp-namespace:support-app/shared";
const POLICY_REVISION = 4;
const CONNECTION = "connection-1";
const PROOF = "x-ahp-host-proof";
const FORWARDED = "x-ahp-host-forwarded";
const SYNC = "x-ahp-host/sync";
const ENDPOINTS: Readonly<Record<string, string>> = { "host-b": "ws://b.test/", "host-c": "ws://c.test/", "host-d": "ws://d.test/", "host-e": "ws://e.test/" };
const INITIALIZE = { channel: "ahp-root://", clientId: "c", protocolVersions: ["1.0.0"] };
const REFUSAL_CODE = -32600;
const REFUSAL_MESSAGE = "Protected view unavailable";

type Locator = Parameters<HostCoordination["locate"]>[0];
type LinkScript = (params: unknown) => Promise<unknown>;
type Outcome = { readonly status: "resolved"; readonly value: unknown } | { readonly status: "rejected"; readonly error: unknown };
interface LinkRequest { readonly method: string; readonly params: unknown; readonly after: Promise<void> | undefined; readonly ordered: boolean }
interface FakeLink extends HostLink {
  readonly requests: LinkRequest[];
  readonly notifies: { readonly method: string; readonly params: unknown }[];
  /** How many times the router closed this link. */
  closes(): number;
}
interface FixtureOptions {
  readonly members?: (rows: readonly HostMember[]) => readonly HostMember[];
  readonly maxLinksPerConnection?: number;
  readonly handshakeHeaders?: Readonly<Record<string, string>>;
  readonly local?: readonly string[];
  readonly orderTimeoutMs?: number;
  readonly noCoordination?: boolean;
  readonly extraOwners?: boolean;
  readonly retainedCapacity?: ReturnType<typeof createRetainedCapacity>;
  readonly reportCapacity?: NonNullable<import("@host/helpers/routing/types").HostRouterOptions["reportCapacity"]>;
  readonly checkLocalCatalogue?: () => Promise<void>;
  readonly catalogueVersion?: () => Promise<bigint | string>;
}

const routers: HostRouter[] = [];
afterEach(() => {
  for (const router of routers.splice(0)) router.close();
  vi.restoreAllMocks();
});

const sessionUri = (name: string): string => `ahp-session:/${name}`;
const deferred = (): { readonly promise: Promise<void>; readonly resolve: () => void } => {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  return { promise, resolve: () => {
    resolve(undefined);
  } };
};
/** Observes a promise at once, so a later rejection always has a handler. */
const settled = (promise: Promise<unknown>): Promise<Outcome> =>
  promise.then((value): Outcome => ({ status: "resolved", value }), (error: unknown): Outcome => ({ status: "rejected", error }));
const rejection = (outcome: Outcome): RpcError => {
  assert.ok(outcome.status === "rejected", "expected a rejection");
  assert.ok(outcome.error instanceof RpcError, "expected an RpcError");
  return outcome.error;
};
/** Runs every queued microtask and callback. Nothing here waits on a clock. */
const turn = async (rounds = 3): Promise<void> => {
  for (let round = 0; round < rounds; round += 1) await new Promise((resolve) => setImmediate(resolve));
};
const member = (hostId: string, extra: Partial<HostMember> = {}): HostMember => {
  const endpoint = ENDPOINTS[hostId];
  return { hostId, instanceId: `${hostId}-instance`, generation: "1", role: "active", capabilities: {}, policyRevision: POLICY_REVISION,
    ...(endpoint === undefined ? {} : { endpoint }), ...extra };
};
const location = (uri: string, hostId: string): SessionLocation =>
  ({ session: { domainId: "support", kind: "session", id: uri, instanceId: "1" }, hostId, ownershipEpoch: "1", lifecycle: "active" });
const action = (serverSeq: number, channel: string): JsonRpcMessage =>
  ({ jsonrpc: "2.0", method: "action", params: { channel, serverSeq, action: { type: "x" } } });
const refusal = (from: string): RpcError => new RpcError(REFUSAL_CODE, REFUSAL_MESSAGE, { from });
const decodeForwarded = (value: string | undefined): unknown => {
  assert.ok(value !== undefined, "no forwarded handshake");
  return parseUnknownJson(Buffer.from(value, "base64url").toString("utf8"));
};

/**
 * Host A's router over fakes: a real admission policy for three hosts, a scripted
 * ownership store, scripted links instead of sockets, and one attached public connection.
 */
const createFixture = async (options: FixtureOptions = {}) => {
  const credentials = { a: generateHostCredential("host-a-key"), b: generateHostCredential("host-b-key"), c: generateHostCredential("host-c-key"), d: generateHostCredential("host-d-key"), e: generateHostCredential("host-e-key") };
  const policy: NamespacePolicy = { namespaceId: NAMESPACE, revision: POLICY_REVISION, members: [
    { hostId: "host-a", credentials: [credentials.a.verifier] },
    { hostId: "host-b", credentials: [credentials.b.verifier], endpoints: ["ws://b.test/"] },
    { hostId: "host-c", credentials: [credentials.c.verifier], endpoints: ["ws://c.test/"] },
    ...(options.extraOwners
      ? [
          { hostId: "host-d", credentials: [credentials.d.verifier], endpoints: ["ws://d.test/"] },
          { hostId: "host-e", credentials: [credentials.e.verifier], endpoints: ["ws://e.test/"] },
        ]
      : []),
  ] };
  const admit = (hostId: string, key: keyof typeof credentials): HostAdmission => createHostAdmission({ hostId, policy, credential: credentials[key].credential });
  const admissions = { a: admit("host-a", "a"), b: admit("host-b", "b"), c: admit("host-c", "c") };

  // The ownership store. A paused lookup is answered by the test instead of by the store.
  const store = new Map<string, string>();
  const lookups: Locator[] = [];
  const resourceLookups: string[] = [];
  const pausedLookups: Promise<SessionLocation | undefined>[] = [];
  const rows = [...(options.members ?? ((defaults) => defaults))([member("host-a"), member("host-b"), member("host-c"), ...(options.extraOwners ? [member("host-d"), member("host-e")] : [])])];
  let memberReads = 0;
  let version = 0n;
  let failMembers = false;
  let heldMembers: Promise<void> | undefined;
  const coordination: Pick<HostCoordination, "hostId" | "instanceId" | "generation" | "members" | "locate" | "locateResource" | "sessionOwnerHosts" | "catalogueVersion"> = {
    hostId: "host-a", instanceId: "host-a-instance", generation: "7",
    members: () => {
      memberReads++;
      if (failMembers) return Promise.reject(new Error("membership unavailable"));
      return heldMembers === undefined ? Promise.resolve([...rows]) : heldMembers.then(() => [...rows]);
    },
    catalogueVersion: () => options.catalogueVersion?.() ?? Promise.resolve(version),
    sessionOwnerHosts: () => Promise.resolve([...new Set(store.values())]),
    locateResource: (domainId, resource) => {
      resourceLookups.push(resource.id);
      const hostId = domainId === "support" ? store.get(resource.id) : undefined;
      return Promise.resolve(hostId === undefined ? undefined : location(sessionUri(resource.id), hostId));
    },
    locate: (target) => {
      lookups.push(target);
      const paused = pausedLookups.shift();
      if (paused !== undefined) return paused;
      const id = "sessionUri" in target ? target.sessionUri : target.workId;
      const hostId = store.get(id) ?? (id.startsWith("ahp-session:/") ? store.get(id.slice("ahp-session:/".length)) : undefined);
      return Promise.resolve(hostId === undefined ? undefined : location(id, hostId));
    },
  };

  // Links. Every request is recorded, then answered by the script for its method.
  const connects: HostLinkOptions[] = [];
  const links = new Map<string, FakeLink>();
  const scripts = new Map<string, LinkScript>();
  const connectFailures = new Map<string, Error>();
  const connect: HostLinkFactory = (linkOptions) => {
    connects.push(linkOptions);
    const failure = connectFailures.get(linkOptions.hostId);
    if (failure !== undefined) return Promise.reject(failure);
    const closeHandlers: (() => void)[] = [];
    let closes = 0;
    let pending = 0;
    const link: FakeLink = {
      hostId: linkOptions.hostId, requests: [], notifies: [],
      isOpen: () => closes === 0,
      pending: () => pending,
      closes: () => closes,
      request(method, params, after, ordered = false) {
        link.requests.push({ method, params, after, ordered });
        const script = scripts.get(`${linkOptions.hostId} ${method}`);
        let fallback: unknown = { from: linkOptions.hostId, method };
        if (method === "initialize") fallback = {};
        if (method === "x-ahp-host/unsubscribe") fallback = { version: 1 };
        if (method === "subscribe") fallback = { snapshot: { resource: "ahp-root://", state: { activeSessions: 0 } } };
        if (method === "listSessions") fallback = { items: [] };
        const reply = script === undefined
          ? Promise.resolve(method === "x-ahp-host/delivery/admit" ? { version: 1, admitted: true } : fallback)
          : script(params);
        pending += 1;
        return reply.finally(() => {
          pending -= 1;
        });
      },
      notify(method, params) {
        link.notifies.push({ method, params });
        return true;
      },
      onClose(handler) {
        closeHandlers.push(handler);
      },
      close() {
        closes += 1;
        for (const handler of closeHandlers.splice(0)) handler();
      },
    };
    links.set(linkOptions.hostId, link);
    return Promise.resolve(link);
  };

  // What this host committed for the connection. A paused confirmation is resolved by the test.
  const settles: string[] = [];
  const discarded: string[] = [];
  const pausedSettles: Promise<void>[] = [];
  const local = new Set(options.local ?? []);
  const router = createHostRouter({
    admission: admissions.a, retainedCapacity: options.retainedCapacity, reportCapacity: options.reportCapacity,
    coordination: () => options.noCoordination ? undefined : coordination as HostCoordination,
    checkLocalCatalogue: options.checkLocalCatalogue ?? (() => Promise.resolve(undefined)),
    discardLocalCursor: (_connectionId: string, cursor: string) => { discarded.push(cursor); },
    isLocal: (uri) => local.has(uri),
    settleLocal: (connectionId) => {
      settles.push(connectionId);
      return pausedSettles.shift() ?? Promise.resolve();
    },
    connect, requestTimeoutMs: 5_000, maxPending: 16, maxLinksPerConnection: options.maxLinksPerConnection ?? 8, orderTimeoutMs: options.orderTimeoutMs ?? 5_000,
  });
  routers.push(router);

  // The public connection.
  const frames: JsonRpcMessage[] = [];
  const closeHandlers: (() => void)[] = [];
  let contextCloses = 0;
  const context: WebSocketConnectionContext = {
    connectionId: CONNECTION,
    principal: { domainId: "support", subject: "test" },
    send: (message) => {
      frames.push(message);
      return true;
    },
    onClose: (handler) => {
      closeHandlers.push(handler);
    },
    close: () => {
      contextCloses += 1;
    },
    isOpen: () => true,
    isSecurityCurrent: () => true,
  };
  const preparedStub = { isCurrent: () => true, release: () => undefined } as PreparedConnectionSetup;
  const prepared = await router.wrapSetup({ prepare: () => Promise.resolve(preparedStub) }).prepare({
    handshake: { headers: options.handshakeHeaders ?? { authorization: "Bearer user-token" } },
    fence: { connectionId: CONNECTION, connectionGeneration: 1 }, authRevision: "r", signal: new AbortController().signal,
  });
  assert.equal(prepared, preparedStub);
  router.attach(context);

  // The local method table. Each handler records that this host served the request itself.
  const localCalls: { readonly method: string; readonly params: unknown }[] = [];
  const localScripts = new Map<string, (params: unknown) => unknown>();
  const serveLocally = (method: string) => (params: unknown): unknown => {
    localCalls.push({ method, params });
    const script = localScripts.get(method);
    return script === undefined ? { local: method } : script(params);
  };
  const handlers: JsonRpcHandlers = {
    initialize: (params) => localScripts.has("initialize") ? localScripts.get("initialize")?.(params) : ({ protocolVersion: "1.0.0", serverSeq: 0, snapshots: params !== undefined && "initialSubscriptions" in params && Array.isArray(params.initialSubscriptions) && params.initialSubscriptions.includes("ahp-root://") ? [{ resource: "ahp-root://", state: { activeSessions: 0 } }] : [] }),
    listSessions: (params) => localScripts.has("listSessions") ? localScripts.get("listSessions")?.(params) : ({ items: [] }),
    fetchTurns: serveLocally("fetchTurns"),
    ["x-ahp/work/subscribe"]: serveLocally("x-ahp/work/subscribe"),
    ["x-ahp/work/list"]: serveLocally("x-ahp/work/list"),
    ["x-ahp/work/submit"]: serveLocally("x-ahp/work/submit"),
    ["x-ahp/work/get"]: serveLocally("x-ahp/work/get"),
    subscribe: (params) => {
      localCalls.push({ method: "subscribe", params });
      if (localScripts.has("subscribe")) return localScripts.get("subscribe")?.(params);
      return params !== undefined && "channel" in params && params.channel === "ahp-root://"
        ? { snapshot: { resource: "ahp-root://", state: { activeSessions: 0 } } }
        : { local: "subscribe" };
    },
    unsubscribe: serveLocally("unsubscribe"),
  };
  const wrapped = router.wrapHandlers(handlers);
  /** One public request. `settle` simulates the transport enqueueing its reply. */
  const invoke = (method: string, params: Record<string, unknown>, kind: "request" | "notification" = "request", currentContext = context): { readonly reply: Promise<unknown>; readonly settle: () => void } => {
    const listeners: ((settlement: ReplySettlement) => void)[] = [];
    const invocation: JsonRpcInvocation = {
      kind,
      onReplySettled(listener) {
        listeners.push(listener);
      },
      guardReply() { /* No final veto in this fixture. */ },
    };
    const handler = wrapped[method];
    assert.ok(handler !== undefined, `no handler for ${method}`);
    // A handler may answer synchronously, with a promise, or by throwing.
    const reply = new Promise<unknown>((resolve) => {
      resolve(handler(params, currentContext, invocation));
    });
    return { reply, settle: () => {
      for (const listener of listeners.splice(0)) listener({ outcome: "success", responseSent: true });
    } };
  };
  /** One public request whose reply is enqueued as soon as it is produced. */
  const request = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const { reply, settle } = invoke(method, params);
    return reply.finally(settle);
  };
  await expect(request("initialize", INITIALIZE)).resolves.toEqual({ protocolVersion: "1.0.0", serverSeq: 0, snapshots: [] });

  return {
    admissions, router, context, store, lookups, resourceLookups, connects, frames, settles, discarded, localCalls, invoke, request, rows,
    connection: async (connectionId: string) => {
      const callbacks: (() => void)[] = [];
      const nextContext: WebSocketConnectionContext = { ...context, connectionId, send: () => true, onClose: (handler) => {
        callbacks.push(handler);
      } };
      await router.wrapSetup({ prepare: () => Promise.resolve(preparedStub) }).prepare({
        handshake: { headers: options.handshakeHeaders ?? { authorization: "Bearer user-token" } },
        fence: { connectionId, connectionGeneration: 1 }, authRevision: "r", signal: new AbortController().signal,
      });
      router.attach(nextContext);
      const initialization = invoke("initialize", INITIALIZE, "request", nextContext);
      await initialization.reply.finally(initialization.settle);
      return {
        request: (method: string, params: Record<string, unknown>) => {
          const call = invoke(method, params, "request", nextContext);
          return call.reply.finally(call.settle);
        },
        close: () => { for (const callback of callbacks.splice(0)) callback(); },
      };
    },
    bumpCatalogue: () => { version++; },
    memberReads: () => memberReads,
    failMembers: (fail: boolean) => { failMembers = fail; },
    holdMembers: (hold: Promise<void>) => { heldMembers = hold; },
    link: (hostId: string): FakeLink => {
      const link = links.get(hostId);
      assert.ok(link !== undefined, `no link to ${hostId}`);
      return link;
    },
    /** How many times that method was sent to that host, over every link. */
    sends: (hostId: string, method: string): number => links.get(hostId)?.requests.filter((entry) => entry.method === method).length ?? 0,
    script: (hostId: string, method: string, reply: LinkScript): void => {
      scripts.set(`${hostId} ${method}`, reply);
    },
    scriptLocal: (method: string, reply: (params: unknown) => unknown): void => {
      localScripts.set(method, reply);
    },
    failConnect: (hostId: string, error: Error): void => {
      connectFailures.set(hostId, error);
    },
    pauseNextLookup: (answer: Promise<SessionLocation | undefined>): void => {
      pausedLookups.push(answer);
    },
    pauseNextSettle: (confirmation: Promise<void>): void => {
      pausedSettles.push(confirmation);
    },
    /** Delivers a notification as if that owner had sent it on its link. */
    notifyFrom: (hostId: string, message: JsonRpcMessage): void => {
      const linkOptions = connects.findLast((entry) => entry.hostId === hostId);
      assert.ok(linkOptions !== undefined, `no link to ${hostId}`);
      linkOptions.onNotification(message);
    },
    contextCloses: (): number => contextCloses,
  };
};

describe("host router", () => {
  it("DH06 refuses a routed frame that exceeds the shared host byte budget", async () => {
    const capacity = createRetainedCapacity(32);
    const reportCapacity = vi.fn();
    const fixture = await createFixture({ retainedCapacity: capacity, reportCapacity });
    const uri = sessionUri("capacity");
    fixture.store.set(uri, "host-b");
    await fixture.request("fetchTurns", { channel: uri });
    const message = action(1, uri);
    fixture.notifyFrom("host-b", message);
    expect(reportCapacity).toHaveBeenCalledExactlyOnceWith({ event: "capacityExceeded", kind: "host", limitBytes: 32,
      attemptedBytes: Buffer.byteLength(JSON.stringify(message)) });
    expect(fixture.contextCloses()).toBe(1);
    expect(capacity.bytes()).toBe(0);
    expect(fixture.frames).toEqual([]);
  });
  it("DH06 charges held routed frames and releases them on close", async () => {
    const capacity = createRetainedCapacity(10_000);
    const fixture = await createFixture({ retainedCapacity: capacity });
    const uri = sessionUri("capacity");
    fixture.store.set(uri, "host-b");
    await fixture.request("fetchTurns", { channel: uri });
    const confirmation = deferred();
    fixture.pauseNextSettle(confirmation.promise);
    const message = action(1, uri);
    fixture.notifyFrom("host-b", message);
    expect(capacity.bytes()).toBe(Buffer.byteLength(JSON.stringify(message)));
    fixture.router.close();
    expect(capacity.bytes()).toBe(0);
    confirmation.resolve();
    await turn();
    expect(capacity.bytes()).toBe(0);
  });
  it.each([
    { label: "read", method: "fetchTurns", move: false },
    { label: "mutation", method: "x-ahp/work/submit", move: false },
    { label: "mutation during ownership move", method: "x-ahp/work/submit", move: true },
  ])("does not resend a $label after an unknown outcome", async ({ method, move }) => {
    const fixture = await createFixture();
    const uri = sessionUri("unknown-outcome");
    fixture.store.set(uri, "host-b");
    fixture.script("host-b", method, () => {
      if (move) fixture.store.set(uri, "host-c");
      fixture.link("host-b").close();
      return Promise.reject(routeOutcomeUnknown());
    });
    const params = method === "fetchTurns" ? { channel: uri } : { session: { kind: "session", id: uri } };
    const error = rejection(await settled(fixture.request(method, params)));
    expect([error.code, error.message]).toEqual([routeOutcomeUnknown().code, routeOutcomeUnknown().message]);
    expect(fixture.sends("host-b", method)).toBe(1);
    expect(fixture.sends("host-c", method)).toBe(0);
    expect(fixture.localCalls.filter((call) => call.method === method)).toHaveLength(0);
  });
  it("follows one ownership move after a definite refusal", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("definite-move");
    fixture.store.set(uri, "host-b");
    fixture.script("host-b", "fetchTurns", () => {
      fixture.store.set(uri, "host-c");
      return Promise.reject(new RpcError(-32600, "Not the owner"));
    });
    await expect(fixture.request("fetchTurns", { channel: uri })).resolves.toEqual({ from: "host-c", method: "fetchTurns" });
    expect(fixture.sends("host-b", "fetchTurns")).toBe(1);
    expect(fixture.sends("host-c", "fetchTurns")).toBe(1);
    expect(fixture.localCalls.filter((call) => call.method === "fetchTurns")).toHaveLength(0);
  });
  it("forgets sticky ids from a closed link without forgetting another owner's ids", async () => {
    const fixture = await createFixture();
    const b = sessionUri("sticky-b");
    const c = sessionUri("sticky-c");
    fixture.store.set(b, "host-b");
    fixture.store.set(c, "host-c");
    fixture.script("host-b", "x-ahp/work/get", () => Promise.resolve({ callId: "old-b" }));
    fixture.script("host-c", "x-ahp/work/get", () => Promise.resolve({ callId: "live-c" }));
    await fixture.request("x-ahp/work/get", { session: { kind: "session", id: b } });
    await fixture.request("x-ahp/work/get", { session: { kind: "session", id: c } });
    const old = fixture.link("host-b");
    old.close();
    fixture.script("host-b", "x-ahp/work/get", () => Promise.resolve({ callId: "new-b" }));
    await fixture.request("x-ahp/work/get", { session: { kind: "session", id: b } });
    const replacement = fixture.link("host-b");
    expect(replacement).not.toBe(old);
    expect(fixture.contextCloses()).toBe(0);
    await expect(fixture.request("x-ahp/work/get", { callId: "old-b" })).resolves.toEqual({ local: "x-ahp/work/get" });
    expect(replacement.requests.filter((entry) => entry.method === "x-ahp/work/get")).toHaveLength(1);
    await fixture.request("x-ahp/work/get", { callId: "new-b" });
    await fixture.request("x-ahp/work/get", { callId: "live-c" });
    expect(replacement.requests.filter((entry) => entry.method === "x-ahp/work/get")).toHaveLength(2);
    expect(fixture.sends("host-c", "x-ahp/work/get")).toBe(2);
  });
  it("reports an unknown link initialization outcome as unavailable before the caller request", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("setup-failure");
    fixture.store.set(uri, "host-b");
    fixture.script("host-b", "initialize", () => Promise.reject(routeOutcomeUnknown()));
    const error = rejection(await settled(fixture.request("fetchTurns", { channel: uri })));
    expect([error.code, error.message]).toEqual([routeUnavailable().code, routeUnavailable().message]);
    expect(fixture.sends("host-b", "initialize")).toBe(1);
    expect(fixture.sends("host-b", "fetchTurns")).toBe(0);
  });
  it("preserves an unknown outcome after the caller request is sent", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("request-failure");
    fixture.store.set(uri, "host-b");
    fixture.script("host-b", "fetchTurns", () => Promise.reject(routeOutcomeUnknown()));
    const error = rejection(await settled(fixture.request("fetchTurns", { channel: uri })));
    expect([error.code, error.message]).toEqual([routeOutcomeUnknown().code, routeOutcomeUnknown().message]);
    expect(fixture.sends("host-b", "initialize")).toBe(1);
    expect(fixture.sends("host-b", "fetchTurns")).toBe(1);
  });
  it("routes a child-only work subscription to its owner", async () => {
    const fixture = await createFixture();
    fixture.store.set("child-1", "host-b");
    const params = { version: 1, resource: { kind: "chat", id: "child-1" } };
    await expect(fixture.request("x-ahp/work/subscribe", params)).resolves.toEqual({ from: "host-b", method: "x-ahp/work/subscribe" });
    expect(fixture.sends("host-b", "x-ahp/work/subscribe")).toBe(1);
    expect(fixture.localCalls.filter((call) => call.method === "x-ahp/work/subscribe")).toHaveLength(0);
  });
  it("routes announceTo work reads to the child owner", async () => {
    const fixture = await createFixture();
    fixture.store.set("child-1", "host-b");
    await expect(fixture.request("x-ahp/work/list", { version: 1, announceTo: { kind: "chat", id: "child-1" } }))
      .resolves.toEqual({ from: "host-b", method: "x-ahp/work/list" });
    expect(fixture.sends("host-b", "x-ahp/work/list")).toBe(1);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("leaves unresolved child reads to the same local unknown handler", async () => {
    const fixture = await createFixture();
    fixture.store.set("foreign:foreign-domain", "host-b");
    fixture.scriptLocal("x-ahp/work/subscribe", () => {
      throw new RpcError(-32602, "Request rejected");
    });
    for (const id of ["unknown", "retired", "foreign-domain"]) {
      const error = rejection(await settled(fixture.request("x-ahp/work/subscribe", { version: 1, resource: { kind: "chat", id } })));
      expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    }
    expect(fixture.connects).toHaveLength(0);
    expect(fixture.localCalls).toHaveLength(3);
  });
  it("rejects mixed-owner submission scopes without contacting an owner", async () => {
    const fixture = await createFixture();
    fixture.store.set("first", "host-b");
    for (const owner of ["host-c", "host-a"]) {
      fixture.store.set("second", owner);
      const scope = ["first", "second"].map((id) => ({ resource: { kind: "chat", id }, include: true }));
      const error = rejection(await settled(fixture.request("x-ahp/work/submit", { version: 1, scope })));
      expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    }
    expect(fixture.connects).toHaveLength(0);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("routes same-owner and resolved-plus-unresolved submission scopes once", async () => {
    const fixture = await createFixture();
    fixture.store.set("first", "host-b");
    fixture.store.set("second", "host-b");
    for (const ids of [["first", "second"], ["first"]]) {
      const scope = ids.map((id) => ({ resource: { kind: "chat", id }, include: true }));
      await expect(fixture.request("x-ahp/work/submit", { version: 1, scope }))
        .resolves.toEqual({ from: "host-b", method: "x-ahp/work/submit" });
    }
    fixture.script("host-b", "x-ahp/work/submit", () => Promise.reject(new RpcError(-32602, "Request rejected")));
    const scope = ["first", "unknown"].map((id) => ({ resource: { kind: "chat", id }, include: true }));
    const error = rejection(await settled(fixture.request("x-ahp/work/submit", { version: 1, scope })));
    expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    expect(fixture.sends("host-b", "x-ahp/work/submit")).toBe(3);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("preserves work-id and session locator routing", async () => {
    const fixture = await createFixture();
    fixture.store.set("work-1", "host-b");
    fixture.store.set(sessionUri("one"), "host-b");
    await expect(fixture.request("x-ahp/work/get", { version: 1, workId: "work-1" })).resolves.toEqual({ from: "host-b", method: "x-ahp/work/get" });
    await expect(fixture.request("x-ahp/work/list", { version: 1, session: { kind: "session", id: sessionUri("one") } })).resolves.toEqual({ from: "host-b", method: "x-ahp/work/list" });
  });
  it("keeps a remote session locator when announceTo is unresolved", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("precedence");
    fixture.store.set(uri, "host-b");
    await expect(fixture.request("x-ahp/work/list", { version: 1, session: { kind: "session", id: uri }, announceTo: { kind: "chat", id: "unknown" } }))
      .resolves.toEqual({ from: "host-b", method: "x-ahp/work/list" });
    expect(fixture.sends("host-b", "x-ahp/work/list")).toBe(1);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it.each(["route.origin", "workId"])("preserves submission %s routing", async (field) => {
    const fixture = await createFixture();
    const uri = sessionUri("precedence");
    fixture.store.set(field === "workId" ? "work-1" : uri, "host-b");
    const reference = field === "workId" ? { workId: "work-1" } : { route: { origin: { kind: "session", id: uri } } };
    await expect(fixture.request("x-ahp/work/submit", { version: 1, ...reference, scope: [{ resource: { kind: "chat", id: "unknown" }, include: true }] }))
      .resolves.toEqual({ from: "host-b", method: "x-ahp/work/submit" });
    expect(fixture.sends("host-b", "x-ahp/work/submit")).toBe(1);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("follows a child session transfer after a definite refusal", async () => {
    const fixture = await createFixture();
    fixture.store.set("moving-child", "host-b");
    fixture.script("host-b", "x-ahp/work/subscribe", () => {
      fixture.store.set("moving-child", "host-c");
      return Promise.reject(refusal("host-b"));
    });
    await expect(fixture.request("x-ahp/work/subscribe", { version: 1, resource: { kind: "chat", id: "moving-child" } }))
      .resolves.toEqual({ from: "host-c", method: "x-ahp/work/subscribe" });
    expect(fixture.sends("host-b", "x-ahp/work/subscribe")).toBe(1);
    expect(fixture.sends("host-c", "x-ahp/work/subscribe")).toBe(1);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("rejects a remote scope when the explicit session is local", async () => {
    const uri = sessionUri("local-explicit");
    const fixture = await createFixture({ local: [uri] });
    fixture.store.set("remote-child", "host-b");
    const params = { version: 1, session: { kind: "session", id: uri }, scope: [{ resource: { kind: "chat", id: "remote-child" }, include: true }] };
    const error = rejection(await settled(fixture.request("x-ahp/work/submit", params)));
    expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    expect(fixture.connects).toHaveLength(0);
    expect(fixture.localCalls).toHaveLength(0);
  });
  it("rejects a scope when an unserved local session and remote child have different owners", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("owned-local");
    fixture.store.set(uri, "host-a");
    fixture.store.set("remote-child", "host-b");
    const scope = [{ resource: { kind: "session", id: uri }, include: true }, { resource: { kind: "chat", id: "remote-child" }, include: true }];
    const error = rejection(await settled(fixture.request("x-ahp/work/submit", { version: 1, scope })));
    expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    expect(fixture.connects).toHaveLength(0);
  });
  it("checks a local work-id owner against a remote submission scope", async () => {
    const fixture = await createFixture();
    fixture.store.set("work-local", "host-a");
    fixture.store.set("remote-child", "host-b");
    const scope = [{ resource: { kind: "chat", id: "remote-child" }, include: true }];
    const error = rejection(await settled(fixture.request("x-ahp/work/submit", { version: 1, workId: "work-local", scope })));
    expect([error.code, error.message]).toEqual([-32602, "Request rejected"]);
    expect(fixture.connects).toHaveLength(0);
  });
  it("returns the same error for mixed-owner and unknown submission selections", async () => {
    const fixture = await createFixture();
    fixture.store.set("first", "host-b");
    fixture.store.set("second", "host-c");
    fixture.script("host-b", "x-ahp/work/submit", () => Promise.reject(new RpcError(-32602, "Request rejected")));
    const params = (id: string) => ({ version: 1, scope: ["first", id].map((value) => ({ resource: { kind: "chat", id: value }, include: true })) });
    const mixed = rejection(await settled(fixture.request("x-ahp/work/submit", params("second"))));
    expect(fixture.connects).toHaveLength(0);
    const unknown = rejection(await settled(fixture.request("x-ahp/work/submit", params("unknown"))));
    expect([mixed.code, mixed.message]).toEqual([unknown.code, unknown.message]);
  });
  it("does not look up child resources for local session scopes or without coordination", async () => {
    const uri = sessionUri("local");
    for (const options of [{ local: [uri] }, { local: [uri], noCoordination: true }]) {
      const fixture = await createFixture(options);
      const scope = [{ resource: { kind: "session", id: uri }, include: true }];
      await expect(fixture.request("x-ahp/work/submit", { version: 1, scope })).resolves.toEqual({ local: "x-ahp/work/submit" });
      expect(fixture.resourceLookups).toHaveLength(0);
      expect(fixture.lookups).toHaveLength(0);
    }
  });
  it("preserves existing first-session routing for an oversized scope", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("oversized");
    fixture.store.set(uri, "host-b");
    const scope = Array.from({ length: 129 }, () => ({ resource: { kind: "session", id: uri }, include: true }));
    await expect(fixture.request("x-ahp/work/submit", { version: 1, scope })).resolves.toEqual({ from: "host-b", method: "x-ahp/work/submit" });
    expect(fixture.resourceLookups).toHaveLength(0);
  });
  it("DH03-03 resets a root on a newly eligible owner, but not an unchanged set", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId !== "host-c") });
    await fixture.request("subscribe", { channel: "ahp-root://" });
    await fixture.router.reconcile();
    expect(fixture.contextCloses()).toBe(0);
    fixture.rows.push(member("host-c"));
    await fixture.router.reconcile();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.link("host-b").closes()).toBe(1);
  });

  it("DH03-03 resets when a subscribed owner becomes ineligible while its link stays open", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId !== "host-c") });
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.rows.splice(1, 1, member("host-b", { role: "draining" }));
    expect(fixture.link("host-b").isOpen()).toBe(true);
    await fixture.router.reconcile();
    expect(fixture.contextCloses()).toBe(1);
  });

  it.each([member("host-c", { endpoint: undefined }), member("host-c", { role: "draining" }), member("host-c", { policyRevision: POLICY_REVISION + 1 })])(
    "DH03-03 ignores an ineligible member %#", async (row) => {
      const fixture = await createFixture({ members: (rows) => rows.filter((entry) => entry.hostId !== "host-c") });
      await fixture.request("subscribe", { channel: "ahp-root://" });
      fixture.rows.push(row);
      await fixture.router.reconcile();
      expect(fixture.contextCloses()).toBe(0);
    },
  );

  it("DH03-03 skips membership reads without a root and retries read failures", async () => {
    const fixture = await createFixture();
    const before = fixture.memberReads();
    await fixture.router.reconcile();
    expect(fixture.memberReads()).toBe(before);
    expect(fixture.contextCloses()).toBe(0);
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.rows.splice(2, 1);
    fixture.failMembers(true);
    await expect(fixture.router.reconcile()).resolves.toBeUndefined();
    expect(fixture.contextCloses()).toBe(0);
    fixture.failMembers(false);
    await fixture.router.reconcile();
    expect(fixture.contextCloses()).toBe(1);
  });

  it.each(["subscribe", "initialize"] as const)("DH03-03 does not reset while root %s is in flight", async (method) => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId !== "host-c") });
    const pending = Promise.withResolvers<unknown>();
    fixture.script("host-b", "subscribe", () => pending.promise);
    const subscription = fixture.invoke(method, method === "subscribe" ? { channel: "ahp-root://" } : { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] });
    await turn();
    const reconciliation = fixture.router.reconcile();
    await turn();
    expect(fixture.contextCloses()).toBe(0);
    pending.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 1 } } });
    await subscription.reply;
    subscription.settle();
    await reconciliation;
    expect(fixture.contextCloses()).toBe(0);
  });

  it.each(["throw", "reject"] as const)("resets or cleans up root owners when local unsubscribe %ss", async (failure) => {
    const fixture = await createFixture();
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.scriptLocal("unsubscribe", () => {
      if (failure === "throw") throw refusal("local");
      return Promise.reject(refusal("local"));
    });
    await settled(fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification").reply);
    expect(fixture.contextCloses() > 0 || ["host-b", "host-c"].every((host) => fixture.sends(host, "x-ahp-host/unsubscribe") === 1)).toBe(true);
  });

  it("serializes root subscribe and unsubscribe without leaving a late owner subscribed", async () => {
    const fixture = await createFixture();
    const pending = Promise.withResolvers<unknown>();
    fixture.script("host-b", "subscribe", () => pending.promise);
    const subscription = fixture.invoke("subscribe", { channel: "ahp-root://" });
    await turn();
    const unsubscribe = fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification");
    await turn();
    expect(fixture.localCalls.some((entry) => entry.method === "unsubscribe")).toBe(false);
    pending.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 1 } } });
    await subscription.reply;
    subscription.settle();
    await unsubscribe.reply;
    unsubscribe.settle();
    expect(fixture.sends("host-b", "x-ahp-host/unsubscribe")).toBe(1);
    expect(fixture.sends("host-c", "x-ahp-host/unsubscribe")).toBe(1);
    expect(fixture.contextCloses()).toBe(0);
  });

  it("serializes root initialization against a later unsubscribe", async () => {
    const fixture = await createFixture();
    const pending = Promise.withResolvers<unknown>();
    fixture.script("host-b", "subscribe", () => pending.promise);
    const initialization = fixture.invoke("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] });
    await turn();
    const unsubscribe = fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification");
    await turn();
    expect(fixture.localCalls.some((entry) => entry.method === "unsubscribe")).toBe(false);
    pending.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 1 } } });
    await initialization.reply;
    initialization.settle();
    await unsubscribe.reply;
    unsubscribe.settle();
    expect(fixture.sends("host-b", "x-ahp-host/unsubscribe")).toBe(1);
    expect(fixture.sends("host-c", "x-ahp-host/unsubscribe")).toBe(1);
  });

  it("allows local-only initialization failure to be retried on the same connection", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    let calls = 0;
    fixture.scriptLocal("initialize", () => {
      calls++;
      if (calls === 1) throw refusal("local");
      return { protocolVersion: "1.0.0", serverSeq: 0, snapshots: [] };
    });
    const params = { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] };
    const error = rejection(await settled(fixture.request("initialize", params)));
    expect(error.message).toBe(REFUSAL_MESSAGE);
    expect(fixture.contextCloses()).toBe(0);
    await expect(fixture.request("initialize", params)).resolves.toMatchObject({ snapshots: [] });
    expect(fixture.contextCloses()).toBe(0);
  });

  it("resets a failed local initialization when a route link already exists", async () => {
    const fixture = await createFixture();
    const remote = sessionUri("existing-link");
    fixture.store.set(remote, "host-b");
    await fixture.request("fetchTurns", { channel: remote });
    fixture.scriptLocal("initialize", () => {
      throw refusal("local");
    });
    const error = rejection(await settled(fixture.request("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] })));
    expect(error.message).toBe(REFUSAL_MESSAGE);
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.link("host-b").closes()).toBe(1);
  });

  it("deduplicates concurrent initial membership reads", async () => {
    const fixture = await createFixture();
    const hold = deferred();
    fixture.holdMembers(hold.promise);
    const before = fixture.memberReads();
    const first = fixture.router.prime();
    const second = fixture.router.prime();
    expect(fixture.memberReads() - before).toBe(1);
    hold.resolve();
    await Promise.all([first, second]);
    expect(fixture.router.ready()).toBe(true);
  });

  it.each(["listSessions", "subscribe", "initialize"])("refuses %s instead of serving locally without a route", async (method) => {
    const fixture = await createFixture();
    const params = method === "initialize" ? { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] } : { channel: "ahp-root://" };
    const unattached = { ...fixture.context, connectionId: "unattached" };
    const absent = rejection(await settled(fixture.invoke(method, params, "request", unattached).reply));
    expect([absent.code, absent.message]).toEqual([-32603, "Routed request unavailable"]);
    fixture.router.close();
    const closed = rejection(await settled(fixture.request(method, params)));
    expect([closed.code, closed.message]).toEqual([-32603, "Routed request unavailable"]);
  });

  it("does not return a local page when its route closes while the handler is pending", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    const pending = Promise.withResolvers<unknown>();
    fixture.scriptLocal("listSessions", () => pending.promise);
    const reply = settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }));
    await turn();
    fixture.router.close();
    pending.resolve({ items: [], nextCursor: "closed-cursor" });
    const error = rejection(await reply);
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(fixture.discarded).toEqual(["closed-cursor"]);
  });

  it("refuses a catalogue with a durable owner absent from active membership, then succeeds after transfer", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    const uri = sessionUri("departed");
    fixture.store.set(uri, "host-b");
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    fixture.store.set(uri, "host-a");
    fixture.scriptLocal("listSessions", () => ({ items: [{ resource: uri, modifiedAt: "1" }] }));
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: [{ resource: uri, modifiedAt: "1" }] });
  });

  it("bounds list retries when local ownership changes on every attempt", async () => {
    let checks = 0;
    const fixture = await createFixture({ catalogueVersion: () => Promise.resolve(String(checks++)) });
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(checks).toBe(6);
    expect(fixture.sends("host-b", "listSessions")).toBe(3);
    expect(fixture.sends("host-c", "listSessions")).toBe(3);
  });

  it.each(["other-host transfer", "ABA transfer", "creation", "retirement"])("retries a list across %s", async (change) => {
    const fixture = await createFixture();
    const uri = sessionUri("catalogue-race");
    const row = { resource: uri, modifiedAt: "1" };
    let owner = change === "creation" ? "none" : "host-b";
    if (owner !== "none") fixture.store.set(uri, owner);
    let changed = false;
    fixture.script("host-b", "listSessions", () => {
      const items = owner === "host-b" ? [row] : [];
      if (!changed) {
        changed = true;
        if (change === "other-host transfer") owner = "host-c";
        if (change === "creation") owner = "host-c";
        if (change === "retirement") owner = "none";
        if (change === "ABA transfer") {
          fixture.store.set(uri, "host-c");
          fixture.bumpCatalogue();
        }
        if (owner === "none") fixture.store.delete(uri);
        else fixture.store.set(uri, owner);
        fixture.bumpCatalogue();
      }
      return Promise.resolve({ items });
    });
    fixture.script("host-c", "listSessions", () => Promise.resolve({ items: owner === "host-c" ? [row] : [] }));
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: owner === "none" ? [] : [row] });
    expect(fixture.sends("host-b", "listSessions")).toBe(2);
  });

  it("checks ingress catalogue completeness inside a list attempt", async () => {
    const fixture = await createFixture({ checkLocalCatalogue: () => Promise.reject(new Error("missing owned session")) });
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
  });

  it("retries a continuation when the version moves during its owner pages", async () => {
    const fixture = await createFixture();
    const a = { resource: sessionUri("continuation-a"), modifiedAt: "2" };
    const b = { resource: sessionUri("continuation-b"), modifiedAt: "1" };
    let calls = 0;
    fixture.script("host-b", "listSessions", () => {
      calls++;
      if (calls === 2) {
        fixture.bumpCatalogue();
        return Promise.resolve({ items: [] });
      }
      return Promise.resolve({ items: [a, b] });
    });
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    expect(await fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })).toEqual({ items: [b] });
    expect(calls).toBe(3);
  });

  it("never returns an unstable root snapshot during a transfer", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("snapshot-transfer");
    fixture.store.set(uri, "host-b");
    fixture.script("host-b", "subscribe", () => {
      fixture.store.set(uri, fixture.store.get(uri) === "host-b" ? "host-c" : "host-b");
      fixture.bumpCatalogue();
      return Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 1 } } });
    });
    const result = await settled(fixture.request("subscribe", { channel: "ahp-root://" }));
    const error = rejection(result);
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(fixture.sends("host-b", "subscribe")).toBe(3);
  });

  it("validates initialization before reading the catalogue", async () => {
    let reads = 0;
    const fixture = await createFixture({ catalogueVersion: () => {
      reads++;
      return Promise.reject(new Error("unavailable"));
    } });
    fixture.scriptLocal("initialize", () => {
      throw new RpcError(-32602, "invalid parameters");
    });
    const result = await settled(fixture.request("initialize", { ...INITIALIZE, channel: "invalid", initialSubscriptions: ["ahp-root://"] }));
    expect(rejection(result).message).toBe("invalid parameters");
    expect(reads).toBe(0);
  });

  it("rolls back a fresh local root subscription that throws during initialization retry", async () => {
    const fixture = await createFixture();
    let unsubscribes = 0;
    fixture.scriptLocal("unsubscribe", () => {
      unsubscribes++;
    });
    fixture.scriptLocal("subscribe", () => {
      throw new Error("subscribe failed");
    });
    fixture.script("host-b", "subscribe", () => {
      fixture.bumpCatalogue();
      return Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 0 } } });
    });
    await settled(fixture.request("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] }));
    expect(unsubscribes).toBe(2);
  });

  it("retries the root snapshot of initialization without repeating initialization", async () => {
    const fixture = await createFixture();
    let calls = 0;
    fixture.scriptLocal("initialize", () => {
      calls++;
      return { protocolVersion: "1.0.0", serverSeq: 0, snapshots: [{ resource: "ahp-root://", state: { activeSessions: 0 } }] };
    });
    fixture.script("host-b", "subscribe", () => {
      fixture.bumpCatalogue();
      return Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 1 } } });
    });
    const error = rejection(await settled(fixture.request("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(calls).toBe(1);
    expect(fixture.sends("host-b", "subscribe")).toBe(3);
  });

  it("resets a count when its subscription snapshot predates a catalogue change", async () => {
    const fixture = await createFixture();
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.bumpCatalogue();
    fixture.context.send({ jsonrpc: "2.0", method: "action", params: { channel: "ahp-root://", serverSeq: 1,
      action: { type: "root/activeSessionsChanged", activeSessions: 0 } } });
    await turn();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.frames).toEqual([]);
  });

  it("resets instead of releasing a stale count during a transfer", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("count-transfer");
    fixture.store.set(uri, "host-b");
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.script("host-b", "listSessions", () => {
      fixture.store.set(uri, fixture.store.get(uri) === "host-b" ? "host-c" : "host-b");
      fixture.bumpCatalogue();
      return Promise.resolve({ items: [] });
    });
    fixture.context.send({ jsonrpc: "2.0", method: "action", params: { channel: "ahp-root://", serverSeq: 1,
      action: { type: "root/activeSessionsChanged", activeSessions: 0 } } });
    await turn();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.frames).toEqual([]);
    expect(fixture.sends("host-b", "listSessions")).toBe(1);
  });

  it("resets a held remote count if the catalogue moves during delivery admission", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("admission-transfer");
    fixture.store.set(uri, "host-b");
    await fixture.request("subscribe", { channel: "ahp-root://" });
    const hold = deferred();
    fixture.pauseNextSettle(hold.promise);
    fixture.script("host-b", "x-ahp-host/delivery/admit", () => {
      fixture.store.set(uri, "host-c");
      fixture.bumpCatalogue();
      return Promise.resolve({ version: 1, admitted: true });
    });
    fixture.notifyFrom("host-b", { jsonrpc: "2.0", method: "action", params: { channel: "ahp-root://", serverSeq: 1,
      action: { type: "root/activeSessionsChanged", activeSessions: 0 } } });
    hold.resolve();
    await turn();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.frames).toEqual([]);
  });

  it("discards a locally issued cursor if the owner completeness check fails", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    fixture.store.set(sessionUri("departed"), "host-b");
    fixture.scriptLocal("listSessions", () => ({ items: [], nextCursor: "local-cursor" }));
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1 })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(fixture.discarded).toEqual(["local-cursor"]);
  });

  it("rejects a root snapshot when a durable owner is absent", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    fixture.store.set(sessionUri("departed-root"), "host-b");
    const error = rejection(await settled(fixture.request("subscribe", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
  });

  it("resets a failed initial root snapshot when a durable owner is absent", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    fixture.store.set(sessionUri("departed-root"), "host-b");
    const error = rejection(await settled(fixture.request("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
    expect(fixture.contextCloses()).toBe(1);
  });

  it("lists each remote once for one root count refresh with three owners and three sessions", async () => {
    const fixture = await createFixture();
    const channels = ["a", "b", "c"].map(sessionUri);
    fixture.store.set(channels[0] ?? "", "host-a");
    fixture.store.set(channels[1] ?? "", "host-b");
    fixture.store.set(channels[2] ?? "", "host-c");
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: channels[1] }] }));
    fixture.script("host-c", "listSessions", () => Promise.resolve({ items: [{ resource: channels[2] }] }));
    await fixture.request("subscribe", { channel: "ahp-root://" });
    const before = [fixture.sends("host-b", "listSessions"), fixture.sends("host-c", "listSessions")];
    fixture.context.send({ jsonrpc: "2.0", method: "action", params: { channel: "ahp-root://", serverSeq: 1,
      action: { type: "root/activeSessionsChanged", activeSessions: 1 } } });
    await turn();
    expect([fixture.sends("host-b", "listSessions") - (before[0] ?? 0), fixture.sends("host-c", "listSessions") - (before[1] ?? 0)]).toEqual([1, 1]);
    expect(fixture.frames).toHaveLength(1);
  });

  it("resets an existing root instead of sending a count after an owner disappears", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.store.set(sessionUri("departed-root"), "host-b");
    fixture.context.send({ jsonrpc: "2.0", method: "action", params: { channel: "ahp-root://", serverSeq: 1,
      action: { type: "root/activeSessionsChanged", activeSessions: 0 } } });
    await turn();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.frames).toEqual([]);
  });

  it("uses active owner pages as authoritative even when ownership records exist", async () => {
    const fixture = await createFixture();
    fixture.store.set(sessionUri("hidden"), "host-b");
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: [] });
  });

  it("refuses the owner-set overflow rather than accepting an incomplete owner set", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    for (let index = 0; index < 1_025; index++) fixture.store.set(sessionUri(String(index)), `owner-${String(index)}`);
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32603, "Routed request unavailable"]);
  });

  it("keeps standalone listing local even if an owner is recorded", async () => {
    const fixture = await createFixture({ noCoordination: true });
    fixture.store.set(sessionUri("local"), "host-b");
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: [] });
  });

  it("DH04 walks a large snapshot in order even when one owner sorts entirely first", async () => {
    const fixture = await createFixture();
    const rows = (prefix: string, date: string) => Array.from({ length: 600 }, (_, i) => ({ resource: sessionUri(`${prefix}-${String(i).padStart(4, "0")}`), modifiedAt: date }));
    const a = rows("a", "2026-02-01");
    const b = rows("b", "2026-01-01");
    fixture.scriptLocal("listSessions", (params) => {
      expect(params).toEqual({ channel: "ahp-root://" });
      return { items: a };
    });
    fixture.script("host-b", "listSessions", (params) => {
      expect(params).toEqual({ channel: "ahp-root://" });
      return Promise.resolve({ items: b });
    });
    const seen: unknown[] = [];
    let cursor: string | undefined;
    do {
      const page = await fixture.request("listSessions", { channel: "ahp-root://", limit: 100, ...(cursor === undefined ? {} : { cursor }) }) as { items: unknown[]; nextCursor?: string };
      seen.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(seen).toEqual([...a, ...b]);
  });

  it("DH04 selects the current owner when owners list the same session", async () => {
    const fixture = await createFixture();
    const uri = sessionUri("transfer");
    fixture.store.set(uri, "host-b");
    fixture.scriptLocal("listSessions", () => ({ items: [{ resource: uri, modifiedAt: "1", title: "old" }] }));
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: uri, modifiedAt: "2", title: "current" }] }));
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: [{ resource: uri, modifiedAt: "2", title: "current" }] });
    expect(fixture.lookups).toContainEqual({ sessionUri: uri });
  });

  it.each(["missing", "other", "failure"] as const)("DH04 refuses duplicate owners when location is %s", async (mode) => {
    const fixture = await createFixture();
    const uri = sessionUri("transfer");
    fixture.scriptLocal("listSessions", () => ({ items: [{ resource: uri, modifiedAt: "2" }, { resource: sessionUri("other"), modifiedAt: "1" }] }));
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: uri, modifiedAt: "2" }] }));
    fixture.store.set(uri, "host-b");
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    if (mode === "missing") fixture.store.delete(uri);
    if (mode === "other") fixture.store.set(uri, "host-c");
    if (mode === "failure") fixture.pauseNextLookup(Promise.reject(new Error("unavailable")));
    const later = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([later.code, later.message]).toEqual([-32602, "Cursor expired"]);
    if (mode === "failure") fixture.pauseNextLookup(Promise.reject(new Error("unavailable")));
    const initial = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1 })));
    expect([initial.code, initial.message]).toEqual([routeUnavailable().code, routeUnavailable().message]);
  });

  it("DH04 forwards a remote owner budget error", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.reject(new RpcError(-32602, "List budget exceeded; use an explicit limit")));
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32602, "List budget exceeded; use an explicit limit"]);
  });

  it.each(["join", "leave"] as const)("DH04 resets when an owner %ss mid-walk", async (change) => {
    const fixture = await createFixture(change === "join" ? { members: (rows) => rows.filter((row) => row.hostId !== "host-c") } : {});
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "1" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    if (change === "join") fixture.rows.push(member("host-c"));
    else fixture.rows.splice(fixture.rows.findIndex((row) => row.hostId === "host-c"), 1);
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 orders equal timestamps by URI across pages", async () => {
    const fixture = await createFixture();
    fixture.scriptLocal("listSessions", () => ({ items: [{ resource: sessionUri("z"), modifiedAt: "1" }] }));
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "1" }, { resource: sessionUri("m"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 2 }) as { items: { resource: string }[]; nextCursor: string };
    const second = await fixture.request("listSessions", { channel: "ahp-root://", limit: 2, cursor: first.nextCursor }) as { items: { resource: string }[] };
    expect([...first.items, ...second.items].map((item) => item.resource)).toEqual([sessionUri("a"), sessionUri("m"), sessionUri("z")]);
  });

  it("DH04 rejects a cursor with a different limit", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 2, cursor: first.nextCursor })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 rejects a merged catalogue over 4096 rows from bounded owners", async () => {
    const fixture = await createFixture({ extraOwners: true });
    const rows = (prefix: string) => Array.from({ length: 820 }, (_, i) => ({ resource: sessionUri(`${prefix}-${String(i)}`), modifiedAt: "1" }));
    fixture.scriptLocal("listSessions", () => ({ items: rows("a") }));
    for (const host of ["host-b", "host-c", "host-d", "host-e"]) fixture.script(host, "listSessions", () => Promise.resolve({ items: rows(host) }));
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1 })));
    expect([error.code, error.message]).toEqual([-32602, "List budget exceeded; use an explicit limit"]);
  });

  it("DH04 clears continuations when a connection closes", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const old = await fixture.connection("reused");
    const first = await old.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    old.close();
    const replacement = await fixture.connection("reused");
    const error = rejection(await settled(replacement.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 resets a changed visible owner and accepts an unchanged visible contribution", async () => {
    const fixture = await createFixture();
    let visible = [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }, { resource: sessionUri("c"), modifiedAt: "0" }];
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: visible }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    const second = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor }) as { nextCursor: string };
    visible = [...visible, { resource: sessionUri("new"), modifiedAt: "3" }];
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: second.nextCursor })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 rejects forged and replayed aggregate cursors", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    await fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor });
    for (const cursor of [first.nextCursor, Buffer.from(JSON.stringify({ v: 1, o: 1, c: CONNECTION })).toString("base64url"), "unknown"]) {
      const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor })));
      expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
    }
  });

  it("DH04 ignores a hidden owner change that does not alter its visible list", async () => {
    const fixture = await createFixture();
    let hidden = "before";
    const rows = [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }];
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: hidden === "before" ? rows : [...rows] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { items: unknown[]; nextCursor: string };
    hidden = "after";
    const second = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor }) as { items: unknown[]; nextCursor?: string };
    expect([...first.items, ...second.items]).toEqual(rows);
    expect(second.nextCursor).toBeUndefined();
  });

  it("DH04 expires cursors and rejects cursors from another connection", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    const other = await createFixture();
    const foreign = rejection(await settled(other.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([foreign.code, foreign.message]).toEqual([-32602, "Cursor expired"]);
    now += 30_000;
    const expired = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([expired.code, expired.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 caches membership for single-host listing", async () => {
    const fixture = await createFixture({ members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    await fixture.request("listSessions", { channel: "ahp-root://" });
    await fixture.request("listSessions", { channel: "ahp-root://" });
    expect(fixture.memberReads()).toBe(1);
  });

  it("DH04 bounds host-wide cursors without evicting another connection", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const connections = await Promise.all(Array.from({ length: 129 }, (_, i) => fixture.connection(`cap-${String(i)}`)));
    let first = "";
    for (const [index, connection] of connections.entries()) {
      if (index === 128) break;
      for (let i = 0; i < 8; i++) {
        const page = await connection.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
        if (index === 0 && i === 0) first = page.nextCursor;
      }
    }
    const firstConnection = connections[0];
    const extraConnection = connections[128];
    assert.ok(firstConnection !== undefined && extraConnection !== undefined);
    const error = rejection(await settled(extraConnection.request("listSessions", { channel: "ahp-root://", limit: 1 })));
    expect([error.code, error.message]).toEqual([-32602, "List budget exceeded; use an explicit limit"]);
    expect(await firstConnection.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first })).toEqual({ items: [{ resource: sessionUri("b"), modifiedAt: "1" }] });
  });

  it("DH04 purges expired cursors during reconcile", async () => {
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    now += 30_000;
    await fixture.router.reconcile();
    now -= 30_000;
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
  });

  it("DH04 evicts the oldest cursor at the per-connection cap", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const cursors: string[] = [];
    for (let i = 0; i < 9; i++) {
      const page = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
      cursors.push(page.nextCursor);
    }
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: cursors[0] })));
    expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
    expect(await fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: cursors[8] })).toEqual({ items: [{ resource: sessionUri("b"), modifiedAt: "1" }] });
  });

  it.each(["generation", "membership", "owner failure", "malformed"] as const)("DH04 resets and consumes the cursor after %s changes", async (change) => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: sessionUri("a"), modifiedAt: "2" }, { resource: sessionUri("b"), modifiedAt: "1" }] }));
    const first = await fixture.request("listSessions", { channel: "ahp-root://", limit: 1 }) as { nextCursor: string };
    if (change === "generation") fixture.rows[1] = member("host-b", { generation: "2" });
    if (change === "membership") fixture.rows.splice(2, 1);
    if (change === "owner failure") fixture.script("host-b", "listSessions", () => Promise.reject(routeUnavailable()));
    if (change === "malformed") fixture.script("host-b", "listSessions", () => Promise.resolve({ items: "bad" }));
    for (let attempt = 0; attempt < 2; attempt++) {
      const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://", limit: 1, cursor: first.nextCursor })));
      expect([error.code, error.message]).toEqual([-32602, "Cursor expired"]);
    }
  });

  it("DH04 returns complete omitted-limit results or an explicit merge budget error", async () => {
    const fixture = await createFixture();
    let count = 2;
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: Array.from({ length: count }, (_, i) => ({ resource: sessionUri(String(i)), modifiedAt: "1" })) }));
    expect((await fixture.request("listSessions", { channel: "ahp-root://" }) as { items: unknown[] }).items).toHaveLength(2);
    count = 4_097;
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect([error.code, error.message]).toEqual([-32602, "List budget exceeded; use an explicit limit"]);
  });

  it.each(["one owner", "single host"] as const)("DH04 passes %s pagination unchanged", async (mode) => {
    const fixture = await createFixture(mode === "single host" ? { noCoordination: true } : { members: (rows) => rows.filter((row) => row.hostId === "host-a") });
    fixture.scriptLocal("listSessions", (params) => ({ items: [], nextCursor: "owner", params }));
    expect(await fixture.request("listSessions", { channel: "ahp-root://", limit: 3, cursor: "owner" })).toEqual({ items: [], nextCursor: "owner", params: { channel: "ahp-root://", limit: 3, cursor: "owner" } });
    expect(fixture.connects).toEqual([]);
  });

  it("preserves a local list error while sanitizing a remote list error", async () => {
    const local = await createFixture();
    local.scriptLocal("listSessions", () => Promise.reject(refusal("local")));
    const localError = rejection(await settled(local.request("listSessions", { channel: "ahp-root://" })));
    expect(localError).toEqual(refusal("local"));
    const remote = await createFixture();
    remote.script("host-b", "listSessions", () => Promise.reject(refusal("host-b")));
    const remoteError = rejection(await settled(remote.request("listSessions", { channel: "ahp-root://" })));
    expect(remoteError.code).toBe(routeUnavailable().code);
    expect(remoteError.message).toBe(routeUnavailable().message);
  });

  it.each([{ items: [null] }, { items: [], nextCursor: 7 }])("rejects malformed remote list page %#", async (page) => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve(page));
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
  });

  it.each([{ resource: "wrong", state: { activeSessions: 1 } }, { resource: "ahp-root://", state: { activeSessions: "1" } }])("rejects malformed root snapshot %#", async (snapshot) => {
    const fixture = await createFixture();
    fixture.script("host-b", "subscribe", () => Promise.resolve({ snapshot }));
    const error = rejection(await settled(fixture.request("subscribe", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
  });

  it("rejects list aggregation when the connection link cap is exhausted", async () => {
    const fixture = await createFixture({ maxLinksPerConnection: 1 });
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
  });
  it.each(["error reply", "unavailable link", "link cap", "malformed reply"] as const)("DH03-04 does not return a partial root count on %s", async (failure) => {
    const fixture = await createFixture(failure === "link cap" ? { maxLinksPerConnection: 1 } : {});
    fixture.script("host-b", "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 2 } } }));
    if (failure === "error reply") fixture.script("host-c", "subscribe", () => Promise.reject(routeUnavailable()));
    if (failure === "unavailable link") fixture.failConnect("host-c", routeUnavailable());
    if (failure === "malformed reply") fixture.script("host-c", "subscribe", () => Promise.resolve({}));
    const error = rejection(await settled(fixture.request("subscribe", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
    expect(fixture.sends("host-b", "x-ahp-host/unsubscribe")).toBe(1);
    expect(fixture.link("host-b").requests.find((entry) => entry.method === "x-ahp-host/unsubscribe")?.ordered).toBe(false);
    expect(fixture.localCalls).toContainEqual({ method: "unsubscribe", params: { channel: "ahp-root://" } });
    expect(fixture.contextCloses()).toBe(0);
  });

  it("DH03-04 reports a link initialization failure without resetting after cleanup", async () => {
    const fixture = await createFixture();
    fixture.script("host-c", "initialize", () => Promise.reject(routeUnavailable()));
    const error = rejection(await settled(fixture.request("subscribe", { channel: "ahp-root://" })));
    expect(error.message).toBe(routeUnavailable().message);
    expect(fixture.contextCloses()).toBe(0);
    expect(fixture.sends("host-b", "x-ahp-host/unsubscribe")).toBe(1);
  });

  it("DH03-04 resets when failed root subscription cleanup is refused", async () => {
    const fixture = await createFixture();
    fixture.script("host-c", "subscribe", () => Promise.reject(refusal("host-c")));
    fixture.script("host-b", "x-ahp-host/unsubscribe", () => Promise.reject(refusal("host-b")));
    const error = rejection(await settled(fixture.request("subscribe", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.router.stats().connections).toBe(0);
  });

  it("DH03-04 clears counts after failure and can subscribe completely again", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 2 } } }));
    fixture.script("host-c", "subscribe", () => Promise.reject(refusal("host-c")));
    await settled(fixture.request("subscribe", { channel: "ahp-root://" }));
    fixture.script("host-c", "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 0 } } }));
    expect(await fixture.request("subscribe", { channel: "ahp-root://" })).toMatchObject({ snapshot: { state: { activeSessions: 2 } } });
    expect(fixture.sends("host-b", "subscribe")).toBe(2);
  });

  it.each(["failure", "timeout", "malformed"] as const)("DH03-04 refuses a %s owner list page", async (failure) => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: "ahp-session:/b", modifiedAt: 1 }] }));
    fixture.script("host-c", "listSessions", () => failure === "malformed" ? Promise.resolve({ items: "bad" }) : Promise.reject(failure === "timeout" ? routeOutcomeUnknown() : refusal("host-c")));
    const error = rejection(await settled(fixture.request("listSessions", { channel: "ahp-root://" })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
  });

  it("DH03-04 merges healthy and empty owner lists", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "listSessions", () => Promise.resolve({ items: [{ resource: "ahp-session:/b", modifiedAt: 1 }] }));
    expect(await fixture.request("listSessions", { channel: "ahp-root://" })).toEqual({ items: [{ resource: "ahp-session:/b", modifiedAt: 1 }] });
  });

  it.each(["root owner fails", "second session is refused"] as const)("DH03-04 resets failed initialize after its error reply when %s", async (failure) => {
    const fixture = await createFixture();
    const first = sessionUri("first");
    const second = sessionUri("second");
    fixture.store.set(first, "host-b");
    fixture.store.set(second, "host-c");
    fixture.script("host-b", "subscribe", (params) => Promise.resolve({ snapshot: {
      resource: (params as { channel: string }).channel, state: { activeSessions: 1 },
    } }));
    fixture.script("host-c", "subscribe", () => Promise.reject(refusal("host-c")));
    const initialSubscriptions = failure === "root owner fails" ? [first, "ahp-root://"] : [first, second];
    const attempt = fixture.invoke("initialize", { ...INITIALIZE, initialSubscriptions });
    const error = rejection(await settled(attempt.reply));
    const expected = failure === "root owner fails" ? routeUnavailable() : refusal("host-c");
    expect(error.code).toBe(expected.code);
    expect(error.message).toBe(expected.message);
    const link = fixture.link("host-b");
    expect(link.requests).toContainEqual(expect.objectContaining({ method: "subscribe", params: { channel: first } }));
    expect(link.requests.some((request) => request.method === "x-ahp-host/unsubscribe" && JSON.stringify(request.params).includes(first))).toBe(false);
    expect(link.closes()).toBe(0);
    expect(fixture.contextCloses()).toBe(0);
    attempt.settle();
    expect(link.closes()).toBe(1);
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.router.stats().connections).toBe(0);
  });

  it("DH03-04 settles the initialize error before closing when a subscribed link is lost", async () => {
    const fixture = await createFixture();
    const first = sessionUri("first-lost");
    const second = sessionUri("second-lost");
    fixture.store.set(first, "host-b");
    fixture.store.set(second, "host-c");
    fixture.script("host-b", "subscribe", () => Promise.resolve({ snapshot: { resource: first } }));
    fixture.script("host-c", "subscribe", () => {
      fixture.link("host-b").close();
      return Promise.reject(routeUnavailable());
    });
    const attempt = fixture.invoke("initialize", { ...INITIALIZE, initialSubscriptions: [first, second] });
    const error = rejection(await settled(attempt.reply));
    expect(error.message).toBe(routeUnavailable().message);
    expect(fixture.contextCloses()).toBe(0);
    attempt.settle();
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.router.stats().connections).toBe(0);
  });

  it("DH03-04 closes root links on initialize failure", async () => {
    const fixture = await createFixture();
    fixture.script("host-b", "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 2 } } }));
    fixture.script("host-c", "subscribe", () => Promise.reject(refusal("host-c")));
    const error = rejection(await settled(fixture.request("initialize", { ...INITIALIZE, initialSubscriptions: ["ahp-root://"] })));
    expect(error.code).toBe(routeUnavailable().code);
    expect(error.message).toBe(routeUnavailable().message);
    expect(fixture.sends("host-b", "x-ahp-host/unsubscribe")).toBe(0);
    expect(fixture.link("host-b").closes()).toBe(1);
    expect(fixture.contextCloses()).toBe(1);
  });

  it("fans root unsubscribe to every subscribed owner and subscribes afresh", async () => {
    const fixture = await createFixture();
    for (const host of ["host-b", "host-c"]) fixture.script(host, "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 2 } } }));
    await fixture.request("subscribe", { channel: "ahp-root://" });
    await fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification").reply;
    for (const host of ["host-b", "host-c"]) {
      expect(fixture.link(host).requests.filter((entry) => entry.method === "x-ahp-host/unsubscribe").map((entry) => entry.params)).toEqual([{ version: 1, channel: "ahp-root://" }]);
      fixture.script(host, "subscribe", () => Promise.resolve({ snapshot: { resource: "ahp-root://", state: { activeSessions: 0 } } }));
    }
    expect(await fixture.request("subscribe", { channel: "ahp-root://" })).toMatchObject({ snapshot: { state: { activeSessions: 0 } } });
    for (const host of ["host-b", "host-c"]) expect(fixture.sends(host, "subscribe")).toBe(2);
  });

  it("discards a held root action even after resubscription", async () => {
    const fixture = await createFixture();
    await fixture.request("subscribe", { channel: "ahp-root://" });
    const confirmation = deferred();
    fixture.pauseNextSettle(confirmation.promise);
    fixture.notifyFrom("host-b", action(1, "ahp-root://"));
    expect(fixture.router.stats().held).toBe(1);
    await fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification").reply;
    await fixture.request("subscribe", { channel: "ahp-root://" });
    confirmation.resolve();
    await turn();
    expect(fixture.frames).toEqual([]);
  });

  it.each([
    ["owner error", () => Promise.reject(refusal("host-b"))],
    ["transport failure or timeout", () => Promise.reject(routeUnavailable())],
    ["older peer", () => Promise.reject(new RpcError(-32601, "Method not found"))],
    ["malformed reply", () => Promise.resolve({ version: 1, extra: true })],
  ])("resets when root cleanup returns %s", async (_label, answer) => {
    const fixture = await createFixture();
    await fixture.request("subscribe", { channel: "ahp-root://" });
    fixture.script("host-b", "x-ahp-host/unsubscribe", answer);
    await settled(fixture.invoke("unsubscribe", { channel: "ahp-root://" }, "notification").reply);
    expect(fixture.router.stats().connections).toBe(0);
    expect(fixture.contextCloses()).toBe(1);
  });
  it("H5-01 routes by owner and returns the owner's reply; local sessions never leave the host", async () => {
    const here = sessionUri("here");
    const mine = sessionUri("mine");
    const there = sessionUri("there");
    const fixture = await createFixture({ local: [here] });

    // A session this process serves is answered here without asking anyone.
    await expect(fixture.request("fetchTurns", { channel: here })).resolves.toEqual({ local: "fetchTurns" });
    expect(fixture.lookups).toEqual([]);
    // So is one the store assigns to this logical host.
    fixture.store.set(mine, "host-a");
    await expect(fixture.request("fetchTurns", { channel: mine })).resolves.toEqual({ local: "fetchTurns" });
    expect(fixture.localCalls).toEqual([{ method: "fetchTurns", params: { channel: here } }, { method: "fetchTurns", params: { channel: mine } }]);
    expect(fixture.connects).toEqual([]);

    // A session owned by host B is answered by host B.
    fixture.store.set(there, "host-b");
    fixture.script("host-b", "fetchTurns", () => Promise.resolve({ turns: ["from-b"] }));
    const routed = fixture.invoke("fetchTurns", { channel: there, limit: 5 });
    await expect(routed.reply).resolves.toEqual({ turns: ["from-b"] });
    expect(fixture.localCalls).toHaveLength(2);
    expect(fixture.lookups).toEqual([{ sessionUri: mine }, { sessionUri: there }]);
    const link = fixture.link("host-b");
    expect(link.requests.map((entry) => entry.method)).toEqual(["initialize", "fetchTurns"]);
    expect(link.requests[0]?.params).toEqual(INITIALIZE);
    expect(link.requests[1]?.params).toEqual({ channel: there, limit: 5 });
    expect(link.requests[1]?.ordered).toBe(false);

    // The link was dialled at the policy's endpoint with the caller's own handshake and a proof for host B alone.
    expect(fixture.connects).toHaveLength(1);
    const dialled = fixture.connects[0];
    assert.ok(dialled !== undefined);
    expect(dialled.hostId).toBe("host-b");
    expect(dialled.endpoint).toBe("ws://b.test/");
    expect(Object.keys(dialled.headers).sort()).toEqual([FORWARDED, PROOF]);
    const forwarded = dialled.headers[FORWARDED];
    const proof = dialled.headers[PROOF];
    assert.ok(forwarded !== undefined && proof !== undefined);
    expect(decodeForwarded(forwarded)).toEqual({ v: 1, hop: 1, headers: { authorization: "Bearer user-token" } });
    const expected = { purpose: "relay", bind: bindDigest(forwarded), operation: "route" } as const;
    // Another member, or other forwarded content, does not accept this proof.
    expect(fixture.admissions.c.verify(proof, expected)).toBeUndefined();
    expect(fixture.admissions.b.verify(proof, { ...expected, bind: bindDigest(`${forwarded}x`) })).toBeUndefined();
    expect(fixture.admissions.b.verify(proof, expected)).toEqual({ hostId: "host-a", instanceId: "host-a-instance", generation: "7", credentialId: "host-a-key" });

    // What host B sends after its reply is held until this caller's reply has been enqueued.
    const after = link.requests[1]?.after;
    assert.ok(after !== undefined);
    let released = false;
    void after.then(() => {
      released = true;
    });
    await turn();
    expect(released).toBe(false);
    routed.settle();
    await turn();
    expect(released).toBe(true);

    // The next request for that owner reuses the link: no second dial and no second initialize.
    await expect(fixture.request("fetchTurns", { channel: there })).resolves.toEqual({ turns: ["from-b"] });
    expect(fixture.connects).toHaveLength(1);
    expect(fixture.sends("host-b", "initialize")).toBe(1);
    expect(fixture.sends("host-b", "fetchTurns")).toBe(2);
    expect(fixture.localCalls).toHaveLength(2);
  });

  it("H5-04 a stale location is followed at most once", async () => {
    const moved = sessionUri("moved");
    /** A lookup that was paused returns host B after the session has moved, and host B refuses. */
    const routeWithStaleLookup = async (current: string, prepare: (fixture: Awaited<ReturnType<typeof createFixture>>) => void) => {
      const fixture = await createFixture();
      fixture.store.set(moved, "host-b");
      fixture.script("host-b", "fetchTurns", () => Promise.reject(refusal("host-b")));
      prepare(fixture);
      const paused = Promise.withResolvers<SessionLocation | undefined>();
      fixture.pauseNextLookup(paused.promise);
      const reply = settled(fixture.request("fetchTurns", { channel: moved }));
      // The lookup is in flight. Ownership changes underneath it.
      expect(fixture.lookups).toEqual([{ sessionUri: moved }]);
      expect(fixture.connects).toEqual([]);
      fixture.store.set(moved, current);
      paused.resolve(location(moved, "host-b"));
      return { fixture, outcome: await reply };
    };

    // The session moved to host C: one fresh lookup, one more send, C's reply.
    const followed = await routeWithStaleLookup("host-c", (fixture) => {
      fixture.script("host-c", "fetchTurns", () => Promise.resolve({ turns: ["from-c"] }));
    });
    expect(followed.outcome).toEqual({ status: "resolved", value: { turns: ["from-c"] } });
    expect(followed.fixture.lookups).toEqual([{ sessionUri: moved }, { sessionUri: moved }]);
    expect(followed.fixture.connects.map((entry) => entry.hostId)).toEqual(["host-b", "host-c"]);
    expect(followed.fixture.sends("host-b", "fetchTurns")).toBe(1);
    expect(followed.fixture.sends("host-c", "fetchTurns")).toBe(1);
    expect(followed.fixture.localCalls).toEqual([]);

    // Host C refuses as well: the caller gets that refusal and there is no third attempt.
    const refusedTwice = await routeWithStaleLookup("host-c", (fixture) => {
      fixture.script("host-c", "fetchTurns", () => Promise.reject(refusal("host-c")));
    });
    const second = rejection(refusedTwice.outcome);
    expect(second.code).toBe(REFUSAL_CODE);
    expect(second.message).toBe(REFUSAL_MESSAGE);
    expect(second.data).toEqual({ from: "host-c" });
    expect(refusedTwice.fixture.lookups).toHaveLength(2);
    expect(refusedTwice.fixture.connects.map((entry) => entry.hostId)).toEqual(["host-b", "host-c"]);
    expect(refusedTwice.fixture.sends("host-b", "fetchTurns")).toBe(1);
    expect(refusedTwice.fixture.sends("host-c", "fetchTurns")).toBe(1);
    expect(refusedTwice.fixture.localCalls).toEqual([]);

    // The fresh lookup still names host B: its refusal is the answer and nothing is sent again.
    const unchanged = await routeWithStaleLookup("host-b", () => undefined);
    const first = rejection(unchanged.outcome);
    expect(first.code).toBe(REFUSAL_CODE);
    expect(first.message).toBe(REFUSAL_MESSAGE);
    expect(first.data).toEqual({ from: "host-b" });
    expect(unchanged.fixture.lookups).toHaveLength(2);
    expect(unchanged.fixture.connects.map((entry) => entry.hostId)).toEqual(["host-b"]);
    expect(unchanged.fixture.sends("host-b", "fetchTurns")).toBe(1);
    expect(unchanged.fixture.localCalls).toEqual([]);
  });

  it("H5-05 a transport failure or unknown outcome is never retried", async () => {
    const target = sessionUri("uncertain");
    const failures: Record<string, { readonly error: RpcError; readonly arrange: (fixture: Awaited<ReturnType<typeof createFixture>>, error: RpcError) => void; readonly sent: number }> = {
      "the reply was lost after the request left": { error: routeOutcomeUnknown(), sent: 1, arrange: (fixture, error) => {
        fixture.script("host-b", "fetchTurns", () => Promise.reject(error));
      } },
      "the link closed before the request left": { error: routeUnavailable(), sent: 1, arrange: (fixture, error) => {
        fixture.script("host-b", "fetchTurns", () => Promise.reject(error));
      } },
      "the owner could not be reached": { error: routeUnavailable(), sent: 0, arrange: (fixture, error) => {
        fixture.failConnect("host-b", error);
      } },
    };
    for (const [label, failure] of Object.entries(failures)) {
      const fixture = await createFixture();
      fixture.store.set(target, "host-b");
      failure.arrange(fixture, failure.error);
      const reply = settled(fixture.request("fetchTurns", { channel: target }));
      // A fresh lookup would now name another owner. It must not be asked.
      fixture.store.set(target, "host-c");
      const error = rejection(await reply);
      expect(error.message, label).toBe(failure.error.message);
      expect(error.code, label).toBe(failure.error.code);
      expect(fixture.lookups, label).toEqual([{ sessionUri: target }]);
      expect(fixture.connects.map((entry) => entry.hostId), label).toEqual(["host-b"]);
      expect(fixture.sends("host-b", "fetchTurns"), label).toBe(failure.sent);
      expect(fixture.sends("host-c", "fetchTurns"), label).toBe(0);
      expect(fixture.localCalls, label).toEqual([]);
    }
    expect(routeOutcomeUnknown().message).toBe("Routed request outcome unknown");
  });

  it("H5-09 only listed, live, same-revision members are dialled", async () => {
    const target = sessionUri("elsewhere");
    const replaceB = (extra: Partial<HostMember>) => (rows: readonly HostMember[]): readonly HostMember[] =>
      rows.map((row) => row.hostId === "host-b" ? { ...row, ...extra } : row);
    const scenarios: Record<string, { readonly owner: string; readonly members: NonNullable<FixtureOptions["members"]> }> = {
      "a live host that trusted policy does not list": { owner: "host-x", members: (rows) => [...rows, member("host-x", { endpoint: "ws://x.test/" })] },
      "an endpoint that differs from the policy's": { owner: "host-b", members: replaceB({ endpoint: "ws://attacker.test/" }) },
      "another member's listed endpoint": { owner: "host-b", members: replaceB({ endpoint: "ws://c.test/" }) },
      "a member on another policy revision": { owner: "host-b", members: replaceB({ policyRevision: POLICY_REVISION + 1 }) },
      "a draining member": { owner: "host-b", members: replaceB({ role: "draining" }) },
      "a standby member": { owner: "host-b", members: replaceB({ role: "standby" }) },
      "a listed member with no live instance": { owner: "host-b", members: (rows) => rows.filter((row) => row.hostId !== "host-b") },
    };
    for (const [label, scenario] of Object.entries(scenarios)) {
      const fixture = await createFixture({ members: scenario.members });
      fixture.store.set(target, scenario.owner);
      const error = rejection(await settled(fixture.request("fetchTurns", { channel: target })));
      expect(error.message, label).toBe(routeUnavailable().message);
      expect(error.code, label).toBe(routeUnavailable().code);
      expect(fixture.connects, label).toEqual([]);
      // The request is not served from this host's own view either.
      expect(fixture.localCalls, label).toEqual([]);
      expect(fixture.router.stats(), label).toEqual({ connections: 1, links: 0, pending: 0, held: 0 });
    }
    // The same request reaches a member that satisfies every condition.
    const fixture = await createFixture();
    fixture.store.set(target, "host-b");
    await expect(fixture.request("fetchTurns", { channel: target })).resolves.toEqual({ from: "host-b", method: "fetchTurns" });
    expect(fixture.connects.map((entry) => entry.endpoint)).toEqual(["ws://b.test/"]);
  });

  it("H5-07 bounds links per connection", async () => {
    const onB = sessionUri("on-b");
    const onC = sessionUri("on-c");
    const bounded = await createFixture({ maxLinksPerConnection: 1 });
    bounded.store.set(onB, "host-b");
    bounded.store.set(onC, "host-c");
    await expect(bounded.request("fetchTurns", { channel: onB })).resolves.toEqual({ from: "host-b", method: "fetchTurns" });
    expect(bounded.router.stats()).toEqual({ connections: 1, links: 1, pending: 0, held: 0 });

    const refused = rejection(await settled(bounded.request("fetchTurns", { channel: onC })));
    expect(refused.message).toBe(routeUnavailable().message);
    expect(bounded.connects.map((entry) => entry.hostId)).toEqual(["host-b"]);
    expect(bounded.localCalls).toEqual([]);
    // The link that exists is unaffected.
    await expect(bounded.request("fetchTurns", { channel: onB })).resolves.toEqual({ from: "host-b", method: "fetchTurns" });
    expect(bounded.router.stats()).toEqual({ connections: 1, links: 1, pending: 0, held: 0 });

    // Closing the router closes every link of every connection and leaves nothing counted.
    const fixture = await createFixture();
    fixture.store.set(onB, "host-b");
    fixture.store.set(onC, "host-c");
    await fixture.request("fetchTurns", { channel: onB });
    const slow = Promise.withResolvers<unknown>();
    fixture.script("host-c", "fetchTurns", () => slow.promise);
    const inFlight = settled(fixture.request("fetchTurns", { channel: onC }));
    await turn();
    expect(fixture.router.stats()).toEqual({ connections: 1, links: 2, pending: 1, held: 0 });
    fixture.router.close();
    expect(fixture.link("host-b").closes()).toBe(1);
    expect(fixture.link("host-c").closes()).toBe(1);
    expect(fixture.contextCloses()).toBe(1);
    expect(fixture.router.stats()).toEqual({ connections: 0, links: 0, pending: 0, held: 0 });
    fixture.router.close();
    expect(fixture.link("host-b").closes()).toBe(1);
    expect(fixture.contextCloses()).toBe(1);
    slow.resolve("late");
    await inFlight;
    expect(fixture.router.stats()).toEqual({ connections: 0, links: 0, pending: 0, held: 0 });
  });

  it("H5-08 H5-03 forwarded headers never include hop-by-hop, framing or client-supplied internal headers", async () => {
    const target = sessionUri("elsewhere");
    const fixture = await createFixture({ handshakeHeaders: {
      "host": "public.example", "connection": "Upgrade", "upgrade": "websocket", "Transfer-Encoding": "chunked",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13",
      "x-ahp-host-proof": "forged", "x-ahp-host-forwarded": "forged", "X-AHP-Host-Role": "forged",
      "sec-websocket-protocol": "demo-x", "cookie": "a=b", "authorization": "Bearer user-token",
    } });
    fixture.store.set(target, "host-b");
    await fixture.request("fetchTurns", { channel: target });
    const dialled = fixture.connects[0];
    assert.ok(dialled !== undefined);
    const forwarded = dialled.headers[FORWARDED];
    const proof = dialled.headers[PROOF];
    assert.ok(forwarded !== undefined && proof !== undefined);
    expect(decodeForwarded(forwarded)).toEqual({ v: 1, hop: 1, headers: {
      "sec-websocket-protocol": "demo-x", "cookie": "a=b", "authorization": "Bearer user-token",
    } });
    // The internal headers on the link are this host's own, never the caller's.
    expect(Object.keys(dialled.headers).sort()).toEqual([FORWARDED, PROOF]);
    expect(forwarded).not.toBe("forged");
    expect(proof).not.toBe("forged");
    expect(fixture.admissions.b.verify(proof, { purpose: "relay", bind: bindDigest(forwarded), operation: "route" })?.hostId).toBe("host-a");
  });

  it.each(["refused", "unsupported", "malformed", "timeout"] as const)("refuses a held remote action on %s admission and continues in order", async (outcome) => {
    const remote = sessionUri("admission");
    const fixture = await createFixture({ orderTimeoutMs: 400 });
    fixture.store.set(remote, "host-b");
    await fixture.request("fetchTurns", { channel: remote });
    const confirmation = deferred();
    fixture.pauseNextSettle(confirmation.promise);
    fixture.script("host-b", "x-ahp-host/delivery/admit", () => {
      if (outcome === "timeout") return new Promise(() => undefined);
      if (outcome === "unsupported") return Promise.reject(new RpcError(-32601, "Method not found"));
      return Promise.resolve(outcome === "refused" ? { version: 1, admitted: false } : { version: 2, admitted: true });
    });
    fixture.notifyFrom("host-b", action(11, remote));
    confirmation.resolve();
    // The request gives up at half the order timeout (200 ms), well before the gate would stall (400 ms).
    if (outcome === "timeout") await new Promise((resolve) => setTimeout(resolve, 300));
    await turn();
    expect(fixture.frames).toEqual([]);
    expect(fixture.link("host-b").requests).toContainEqual(expect.objectContaining({ method: "x-ahp-host/delivery/admit", params: { version: 1, method: "action", scope: remote, serverSeq: 11 } }));
    fixture.script("host-b", "x-ahp-host/delivery/admit", () => Promise.resolve({ version: 1, admitted: true }));
    fixture.notifyFrom("host-b", action(12, remote));
    await turn();
    expect(fixture.frames).toEqual([action(12, remote)]);
    expect(fixture.router.stats().held).toBe(0);
  });

  it("H6-05 actions from the local host and a remote owner are released in ascending order", async () => {
    const remote = sessionUri("r");
    const local = sessionUri("l");
    /** One public connection that already has a link to host B and has sent 11 then 12. */
    const afterOrderedRelease = async () => {
      const fixture = await createFixture({ local: [local] });
      fixture.store.set(remote, "host-b");
      await fixture.request("fetchTurns", { channel: remote });
      const link = fixture.link("host-b");
      const remoteConfirms = deferred();
      const localConfirms = deferred();
      fixture.script("host-b", SYNC, () => remoteConfirms.promise.then(() => ({ version: 1 })));
      fixture.pauseNextSettle(localConfirms.promise);

      // This host produced 12. Host B produced 11, and it arrives second.
      expect(fixture.context.send(action(12, local))).toBe(true);
      fixture.notifyFrom("host-b", action(11, remote));
      await turn();
      // Each waits for the other source to confirm it holds nothing older.
      expect(fixture.frames).toEqual([]);
      expect(link.requests.at(-1)).toMatchObject({ method: SYNC, params: { version: 1 }, ordered: true });
      expect(fixture.sends("host-b", SYNC)).toBe(1);
      expect(fixture.settles).toEqual([CONNECTION]);
      expect(fixture.router.stats()).toEqual({ connections: 1, links: 1, pending: 1, held: 2 });

      // 12 is confirmed, but the lower 11 is not: nothing may pass it.
      remoteConfirms.resolve();
      await turn();
      expect(fixture.frames).toEqual([]);
      localConfirms.resolve();
      await turn();
      // Ascending, and exactly as produced: no value is renumbered.
      expect(fixture.frames).toEqual([action(11, remote), action(12, local)]);
      expect(fixture.router.stats()).toEqual({ connections: 1, links: 1, pending: 0, held: 0 });
      expect(fixture.contextCloses()).toBe(0);
      return { fixture, link };
    };

    // A later remote action above the last one sent is delivered.
    const ascending = await afterOrderedRelease();
    ascending.fixture.notifyFrom("host-b", action(13, remote));
    await turn();
    expect(ascending.fixture.frames).toEqual([action(11, remote), action(12, local), action(13, remote)]);
    expect(ascending.fixture.contextCloses()).toBe(0);

    // One that is not above it ends the connection instead of being delivered.
    for (const stale of [12, 5]) {
      const { fixture, link } = await afterOrderedRelease();
      fixture.notifyFrom("host-b", action(stale, remote));
      await turn();
      expect(fixture.frames, String(stale)).toEqual([action(11, remote), action(12, local)]);
      expect(fixture.contextCloses(), String(stale)).toBe(1);
      expect(link.closes(), String(stale)).toBe(1);
      expect(fixture.router.stats(), String(stale)).toEqual({ connections: 0, links: 0, pending: 0, held: 0 });
    }
  });
});
