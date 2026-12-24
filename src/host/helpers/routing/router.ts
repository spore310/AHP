import { randomUUID } from "node:crypto";
import { JsonRpcErrorCodes } from "@microsoft/agent-host-protocol";
import { ResourceViewListError } from "@sessions/views";
import type { TrustedHandshakeContext } from "@agents/types";
import { RpcError, type JsonRpcMessage, type JsonRpcParams } from "@jsonrpc";
import type { HostMember } from "@persistence/helpers/durability/types";
import type { JsonRpcHandler, JsonRpcInvocation, WebSocketConnectionContext } from "@websocket/types";
import { initializeParamsSchema } from "@websocket/helpers/ahp/types";
import { HOST_FORWARDED_HEADER, HOST_FORWARDED_MAX_BYTES, HOST_PROOF_HEADER } from "../../constants";
import { bindDigest } from "../admission";
import { deliveryIdentity, openHostLink, routeUnavailable } from "./link";
import { createOrderGate, type OrderGate } from "./order";
import type { ForwardedHandshake, HostLink, HostRouter, HostRouterOptions } from "./types";

const ROOT = "ahp-root://";
const SESSION_SCHEME = "ahp-session:";
const LOCAL = "local";
const ROOT_COUNT_ACTION = "root/activeSessionsChanged";
const HOP_HEADERS = new Set(["host", "connection", "upgrade", "content-length", "transfer-encoding", "keep-alive", "te", "trailer", "proxy-authorization", "proxy-connection"]);
const STICKY_FIELDS = ["callId", "continuationId", "subscriptionId"] as const;
const NEGOTIATION_METHODS: ReadonlySet<string> = new Set(["x-ahp/tools/capabilities", "x-ahp/tools/extensions"]);
const LOCATION_TTL_MS = 2_000;
const LIST_BUDGET = 4_096;

interface ListCursor {
  readonly items: Record<string, unknown>[];
  readonly digests: readonly string[];
  readonly members: string;
  readonly offset: number;
  readonly limit: number;
  readonly expires: number;
}

type Key = { readonly sessionUri: string } | { readonly workId: string } | { readonly hostId: string };
interface Route {
  readonly context: WebSocketConnectionContext;
  readonly send: WebSocketConnectionContext["send"];
  readonly links: Map<string, Promise<HostLink>>;
  readonly open: Map<string, HostLink>;
  readonly sticky: Map<string, HostLink>;
  readonly channels: Map<string, string>;
  readonly counts: Map<string, number>;
  readonly listCursors: Map<string, ListCursor>;
  readonly gate: OrderGate;
  rootOperations: Promise<void>;
  initialize?: { readonly clientId: string; readonly protocolVersions: readonly string[] };
  initializing?: JsonRpcInvocation;
  agentKey?: string;
  /** Connection-scoped negotiation the caller completed here. Each owner must see the same negotiation. */
  readonly negotiated: Map<string, unknown>;
  rootSubscribed: boolean;
  rootGeneration: number;
  rootCatalogueVersion?: string;
  /** Highest native sequence value already sent on this connection. */
  lastSeq: number;
  closed: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === "string" && value.length > 0 ? value : undefined;
const isRouteClosed = (route: Route): boolean => route.closed;

/**
 * Routes each request for a session owned by another host to that owner.
 *
 * The owner authenticates the original caller from the forwarded handshake and
 * evaluates every permission itself. This router forwards frames only: it
 * never forwards a decision, a role, a local proof object or a lease token as
 * authority. A relayed connection is served by the owner's unwrapped method
 * table, so a request is forwarded at most once.
 */
export const createHostRouter = (options: HostRouterOptions & {
  /** Execution epoch of the agent presence bound to a public connection, when one exists. */
  readonly presenceEpoch?: (connectionId: string) => string | undefined;
}): HostRouter => {
  const connect = options.connect ?? openHostLink;
  const handshakes = new Map<string, TrustedHandshakeContext>();
  const routes = new Map<string, Route>();
  const locations = new Map<string, { readonly hostId: string | undefined; readonly at: number }>();
  let members: { readonly rows: readonly HostMember[]; readonly at: number; readonly coordination: NonNullable<ReturnType<HostRouterOptions["coordination"]>> } | undefined;
  let readCoordination: ReturnType<HostRouterOptions["coordination"]>;
  let priming: Promise<void> | undefined;
  let closed = false;
  let pendingDeliveries = 0;
  const isClosed = (): boolean => closed;
  const purgeListCursors = (route: Route, now: number): void => {
    for (const [id, state] of route.listCursors) if (state.expires <= now) route.listCursors.delete(id);
  };

  const activeMembers = async (fresh = false): Promise<readonly HostMember[]> => {
    const coordination = options.coordination();
    if (coordination === undefined) return [];
    const snapshot = fresh || members === undefined || members.coordination !== coordination || performance.now() - members.at > LOCATION_TTL_MS
      ? { rows: await coordination.members(), at: performance.now(), coordination }
      : members;
    members = snapshot;
    if (options.coordination() === coordination && !closed) readCoordination = coordination;
    // Destinations come only from membership that trusted policy also lists, at this policy revision.
    return snapshot.rows.filter((member) => member.hostId !== coordination.hostId && member.role === "active" && member.endpoint !== undefined
      && member.policyRevision === options.admission.policy.revision && options.admission.isMember(member.hostId)
      && options.admission.endpointAllowed(member.hostId, member.endpoint));
  };
  const checkOwners = async (remotes: readonly HostMember[]): Promise<void> => {
    const coordination = options.coordination();
    if (coordination === undefined) return;
    try {
      const owners = await coordination.sessionOwnerHosts();
      const contributors = new Set([coordination.hostId, ...remotes.map((member) => member.hostId)]);
      if (owners.length >= 1_025 || owners.some((hostId) => !contributors.has(hostId))) throw routeUnavailable();
    } catch {
      throw routeUnavailable();
    }
  };
  const catalogueVersion = async (coordination: NonNullable<ReturnType<HostRouterOptions["coordination"]>>): Promise<string> => {
    try {
      return String(await coordination.catalogueVersion());
    } catch {
      throw routeUnavailable();
    }
  };
  const checkIngressCatalogue = async (): Promise<void> => {
    try {
      await options.checkLocalCatalogue();
    } catch {
      throw routeUnavailable();
    }
  };
  const owner = async (key: Key, fresh = false, includeLocal = false): Promise<string | undefined> => {
    if ("hostId" in key) return key.hostId;
    const coordination = options.coordination();
    if (coordination === undefined) return undefined;
    const id = "sessionUri" in key ? `s:${key.sessionUri}` : `w:${key.workId}`;
    const cached = locations.get(id);
    let hostId: string | undefined;
    if (!fresh && cached !== undefined && performance.now() - cached.at <= LOCATION_TTL_MS) hostId = cached.hostId;
    else {
      hostId = (await coordination.locate(key))?.hostId;
      if (locations.size >= 4_096) locations.clear();
      locations.set(id, { hostId, at: performance.now() });
    }
    return !includeLocal && hostId === coordination.hostId ? undefined : hostId;
  };
  const keyOf = (route: Route, params: unknown): Key | undefined => {
    if (!isRecord(params)) return undefined;
    for (const field of STICKY_FIELDS) {
      const link = route.sticky.get(`${field}:${String(params[field])}`);
      if (link !== undefined && route.open.get(link.hostId) === link && link.isOpen()) return { hostId: link.hostId };
    }
    const channel = text(params.channel);
    if (channel?.startsWith(SESSION_SCHEME)) {
      if (options.isLocal(channel)) return undefined;
      const subscribed = route.channels.get(channel);
      return subscribed === undefined ? { sessionUri: channel } : { hostId: subscribed };
    }
    const scope = Array.isArray(params.scope) ? (params.scope as unknown[])[0] : undefined;
    for (const locator of [params.session, params.resource, isRecord(params.route) ? params.route.origin : undefined, isRecord(scope) ? scope.resource : undefined]) {
      if (isRecord(locator) && locator.kind === "session") {
        const sessionUri = text(locator.id);
        if (sessionUri !== undefined) return options.isLocal(sessionUri) ? undefined : { sessionUri };
      }
    }
    for (const holder of [params, params.execution, params.work]) {
      const workId = isRecord(holder) ? text(holder.workId) : undefined;
      if (workId !== undefined) return { workId };
    }
    return undefined;
  };
  /** Preserve the established route while checking every submission scope. */
  const workOwner = async (route: Route, method: string, params: unknown, primary: Key | undefined): Promise<Key | undefined> => {
    if (!isRecord(params)) return primary;
    const coordination = options.coordination();
    const domain = route.context.security?.context.actor.principal.domainId ?? route.context.principal?.domainId;
    if (coordination === undefined || domain === undefined) return primary;
    if (method === "x-ahp/work/submit" && (!Array.isArray(params.scope) || params.scope.length > 128)) return primary;
    if (method !== "x-ahp/work/submit" && primary !== undefined) return primary;
    const locators = method === "x-ahp/work/submit" && Array.isArray(params.scope)
      ? [params.session, ...params.scope.map((entry: unknown) => isRecord(entry) ? entry.resource : undefined)]
      : [method === "x-ahp/work/list" ? params.announceTo : params.resource];
    const owners = new Set<string>();
    const first = primary === undefined ? undefined : await owner(primary, false, true);
    if (first !== undefined) owners.add(first);
    let selected = primary;
    for (const locator of locators) {
      if (!isRecord(locator)) continue;
      const kind = text(locator.kind);
      const id = text(locator.id);
      if (kind === undefined || id === undefined || (locator.instanceId !== undefined && text(locator.instanceId) === undefined)) continue;
      if (kind === "session") {
        const hostId = options.isLocal(id) ? coordination.hostId : await owner({ sessionUri: id }, false, true);
        if (hostId !== undefined) owners.add(hostId);
        if (selected === undefined && hostId !== undefined && hostId !== coordination.hostId) selected = { sessionUri: id };
      } else {
        const instanceId = text(locator.instanceId);
        const location = await coordination.locateResource(domain, { kind, id, ...(instanceId === undefined ? {} : { instanceId }) });
        if (location !== undefined) {
          owners.add(location.hostId);
          if (selected === undefined && location.hostId !== coordination.hostId) selected = { sessionUri: location.session.id };
        }
      }
    }
    if (owners.size > 1) throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Request rejected");
    return selected;
  };
  const remember = (route: Route, link: HostLink, value: unknown): void => {
    if (!isRecord(value) || route.open.get(link.hostId) !== link || !link.isOpen()) return;
    for (const field of STICKY_FIELDS) {
      const id = text(value[field]);
      if (id === undefined) continue;
      if (route.sticky.size >= 1_024) {
        const oldest = route.sticky.keys().next();
        if (!oldest.done) route.sticky.delete(oldest.value);
      }
      route.sticky.set(`${field}:${id}`, link);
    }
  };
  const fail = (route: Route): void => {
    if (route.closed) return;
    route.closed = true;
    routes.delete(route.context.connectionId);
    handshakes.delete(route.context.connectionId);
    route.gate.close();
    for (const link of route.open.values()) link.close();
    route.open.clear();
    route.links.clear();
    route.listCursors.clear();
    if (route.initializing !== undefined) route.initializing.onReplySettled(() => {
      route.context.close();
    });
    else route.context.close();
  };
  /** Every open link can deliver, including one whose first subscription is still being answered. */
  const sources = (route: Route, except: string): string[] => [LOCAL, ...route.open.keys()].filter((source) => source !== except);
  const confirm = (route: Route, source: string): Promise<void> => {
    if (source === LOCAL) return options.settleLocal(route.context.connectionId);
    const link = route.open.get(source);
    return link === undefined ? Promise.resolve() : link.request("x-ahp-host/sync", { version: 1 }, undefined, true).then(() => undefined);
  };
  /** Sends one notification from a source in an order no client can observe as descending. */
  const emit = (route: Route, source: string, message: JsonRpcMessage, admission?: () => boolean,
    settled?: Parameters<WebSocketConnectionContext["send"]>[2]): boolean => {
    const finish = (outcome: "delivered" | "refused" | "discarded"): void => {
      try {
        settled?.(outcome);
      } catch { /* Settlement cannot change routing. */ }
    };
    if (route.closed) {
      finish("discarded");
      return false;
    }
    const params = "method" in message && message.method === "action" && isRecord(message.params) ? message.params : undefined;
    const seq = typeof params?.serverSeq === "number" ? params.serverSeq : undefined;
    const action = params?.action;
    const count = params?.channel === ROOT && isRecord(action) && action.type === ROOT_COUNT_ACTION && typeof action.activeSessions === "number" ? action.activeSessions : undefined;
    const root = params?.channel === ROOT || ("method" in message && typeof message.method === "string" && message.method.startsWith("root/"));
    const rootGeneration = route.rootGeneration;
    const deliver = (guard?: () => boolean): boolean => {
      if (route.closed || (root && (route.rootGeneration !== rootGeneration || (source !== LOCAL && !route.rootSubscribed)))) return false;
      // The final check for every sequenced action, whatever path it took: a value at or below one
      // already sent is never delivered. The connection ends and the caller reconciles from snapshots.
      if (seq !== undefined && seq <= route.lastSeq) {
        fail(route);
        return false;
      }
      let outgoing = message;
      if (count !== undefined && params !== undefined && isRecord(action)) {
        // Each owner reports only the sessions it serves that this caller may see. The total is
        // taken when the action is released, so it reflects the order the caller observes.
        route.counts.set(source, count);
        let total = 0;
        for (const value of route.counts.values()) total += value;
        outgoing = { ...message, params: { ...params, action: { ...action, activeSessions: total } } };
      }
      const sent = guard === undefined ? route.send(outgoing) : route.send(outgoing, guard);
      if (sent && seq !== undefined) route.lastSeq = seq;
      return sent;
    };
    if (count === undefined && (seq === undefined || route.open.size === 0) && route.gate.idle()) {
      let sent = false;
      try {
        sent = deliver(admission);
      } finally {
        finish(sent ? "delivered" : "refused");
      }
      return sent;
    }
    // Check the producer's guard before accepting the item and again at final enqueue. The closure
    // stays local to this route and remains bound to the exact producer and subscription generation.
    if (admission !== undefined) {
      let admitted = false;
      try {
        admitted = admission();
      } catch { /* Treated as a refusal. */ }
      if (!admitted) {
        finish("refused");
        return false;
      }
    }
    const release = (): boolean => route.context.isOpen?.() !== false && route.context.isSecurityCurrent?.() !== false && deliver(admission);
    // A named notification from another owner that waited in the gate needs that owner's decision on it first.
    const identity = source === LOCAL ? undefined : deliveryIdentity(message);
    const releaseRemote = async (beforeRelease?: () => Promise<boolean>): Promise<boolean> => {
      const link = route.open.get(source);
      if (link === undefined || identity === undefined) return false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        // Well inside the gate's own stall deadline, so a silent owner refuses this item instead of ending the connection.
        const timeoutMs = Math.max(1, Math.floor(options.orderTimeoutMs / 2));
        const request = link.request("x-ahp-host/delivery/admit", { version: 1, ...identity }, undefined, false, timeoutMs);
        pendingDeliveries++;
        const finished = (): void => {
          pendingDeliveries--;
        };
        void request.then(finished, finished);
        const reply = await Promise.race([
          request,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
        ]);
        return isRecord(reply) && Object.keys(reply).length === 2 && reply.version === 1 && reply.admitted === true
          && (beforeRelease === undefined || await beforeRelease()) && release();
      } catch { return false; } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    let waited = false;
    const releaseCount = async (): Promise<boolean> => {
      const coordination = options.coordination();
      let acceptedVersion: string | undefined;
      if (coordination !== undefined) {
        try {
          {
            const basis = await catalogueVersion(coordination);
            const eligible = await activeMembers(true);
            const [, , ...pages] = await Promise.all([checkOwners(eligible), options.checkLocalCatalogue(), ...eligible.map(async (member) => {
              const page = await call(route, member.hostId, "listSessions", { channel: ROOT });
              if (!isRecord(page) || !Array.isArray(page.items) || page.nextCursor !== undefined) throw routeUnavailable();
              return page.items.length;
            })]);
            const hosts = new Set(eligible.map((member) => member.hostId));
            const subscribed = [...route.counts.keys()].filter((hostId) => hostId !== LOCAL);
            if (subscribed.length !== hosts.size || subscribed.some((hostId) => !hosts.has(hostId)) || options.coordination() !== coordination) throw routeUnavailable();
            if (basis === await catalogueVersion(coordination)) {
              // A local count event can account for a local catalogue change only when
              // every remote count still matches its fresh authorized page. Otherwise
              // old subscription counts cannot safely be repaired by this event.
              if (route.rootCatalogueVersion !== basis && (source !== LOCAL || route.counts.get(LOCAL) === count
                || eligible.some((member, index) => route.counts.get(member.hostId) !== pages[index]))) throw routeUnavailable();
              acceptedVersion = basis;
            } else throw routeUnavailable();
          }
        } catch {
          fail(route);
          return false;
        }
      }
      const delivered = waited && identity !== undefined
        ? await releaseRemote(async () => {
            if (coordination === undefined) return true;
            try {
              if (options.coordination() === coordination && acceptedVersion === await catalogueVersion(coordination)) return true;
            } catch { /* An unavailable version cannot authorize a count. */ }
            fail(route);
            return false;
          })
        : release();
      if (delivered && coordination !== undefined) route.rootCatalogueVersion = acceptedVersion;
      return delivered;
    };
    const releaseHeld = (): boolean | Promise<boolean> => count === undefined
      ? waited && identity !== undefined ? releaseRemote() : release()
      : releaseCount();
    const bytes = Buffer.byteLength(JSON.stringify(message));
    const releaseBytes = options.retainedCapacity?.reserve(bytes);
    if (options.retainedCapacity !== undefined && releaseBytes === undefined) {
      options.reportCapacity?.({ event: "capacityExceeded", kind: "host", limitBytes: options.retainedCapacity.limitBytes,
        attemptedBytes: options.retainedCapacity.bytes() + bytes });
      fail(route);
      finish("discarded");
      return false;
    }
    const finishHeld: typeof finish = (outcome) => {
      releaseBytes?.();
      finish(outcome);
    };
    if (seq === undefined || route.open.size === 0) route.gate.push(source, undefined, releaseHeld, [], finishHeld, bytes);
    else route.gate.push(source, seq, releaseHeld, sources(route, source).map((other) => confirm(route, other)), finishHeld, bytes);
    waited = true;
    return true;
  };
  const linkFor = (route: Route, hostId: string): Promise<HostLink> => {
    const existing = route.links.get(hostId);
    if (existing !== undefined) return existing;
    if (route.links.size >= options.maxLinksPerConnection) return Promise.reject(routeUnavailable());
    const opening = (async (): Promise<HostLink> => {
      const coordination = options.coordination();
      const handshake = handshakes.get(route.context.connectionId);
      const member = (await activeMembers()).find((row) => row.hostId === hostId);
      const endpoint = member?.endpoint;
      if (coordination === undefined || handshake === undefined || endpoint === undefined || route.initialize === undefined || route.closed || closed) throw routeUnavailable();
      const headers: Record<string, string | string[]> = {};
      for (const [name, value] of Object.entries(handshake.headers)) {
        const lower = name.toLowerCase();
        // The offered subprotocol can carry the caller's credential. Framing headers never do.
        if (value !== undefined && !HOP_HEADERS.has(lower) && !lower.startsWith("x-ahp-host-")
          && (lower === "sec-websocket-protocol" || !lower.startsWith("sec-websocket-"))) headers[lower] = value;
      }
      const forwarded = Buffer.from(JSON.stringify({ v: 1, hop: 1, headers,
        ...(handshake.remoteAddress === undefined ? {} : { remoteAddress: handshake.remoteAddress }) } satisfies ForwardedHandshake)).toString("base64url");
      if (forwarded.length > HOST_FORWARDED_MAX_BYTES) throw routeUnavailable();
      let proof: string;
      try {
        // The proof names this exact destination and binds the forwarded content.
        proof = options.admission.sign({ instanceId: coordination.instanceId, generation: coordination.generation, audience: hostId, purpose: "relay", bind: bindDigest(forwarded) });
      } catch {
        throw routeUnavailable();
      }
      const link = await connect({
        hostId, endpoint, headers: { [HOST_PROOF_HEADER]: proof, [HOST_FORWARDED_HEADER]: forwarded },
        connectTimeoutMs: Math.min(options.requestTimeoutMs, 10_000), requestTimeoutMs: options.requestTimeoutMs, maxPending: options.maxPending,
        ...(options.tls === undefined ? {} : { tls: options.tls }),
        onNotification: (message) => {
          emit(route, hostId, message);
        },
      });
      link.onClose(() => {
        if (route.open.get(hostId) !== link) return;
        // Subscriptions served by that owner are gone. The client reconnects and reconciles from snapshots.
        const subscribed = (route.rootSubscribed && route.counts.has(hostId)) || [...route.channels.values()].includes(hostId);
        route.open.delete(hostId);
        for (const [id, source] of route.sticky) if (source === link) route.sticky.delete(id);
        route.links.delete(hostId);
        route.counts.delete(hostId);
        if (subscribed) fail(route);
      });
      if (isRouteClosed(route) || isClosed()) {
        link.close();
        throw routeUnavailable();
      }
      route.open.set(hostId, link);
      try {
        await link.request("initialize", { channel: ROOT, clientId: route.initialize.clientId, protocolVersions: route.initialize.protocolVersions });
        // The owner negotiates private protocols itself, from the caller's own requests replayed in order.
        for (const [method, params] of route.negotiated) await link.request(method, params);
        const epoch = route.agentKey === undefined ? undefined : options.presenceEpoch?.(route.context.connectionId);
        if (route.agentKey !== undefined && epoch !== undefined) {
          await link.request("x-ahp-host/agents/attach", { version: 1, agentKey: route.agentKey, executionEpoch: epoch });
        }
      } catch (error) {
        link.close();
        throw error instanceof RpcError ? error : routeUnavailable();
      }
      return link;
    })();
    route.links.set(hostId, opening);
    opening.catch(() => {
      if (route.links.get(hostId) === opening) route.links.delete(hostId);
    });
    return opening;
  };
  const call = async (route: Route, hostId: string, method: string, params: unknown, invocation?: JsonRpcInvocation): Promise<unknown> => {
    // Link setup can have an unknown outcome of its own, but the caller's request has not been sent yet.
    const link = await linkFor(route, hostId).catch(() => {
      throw routeUnavailable();
    });
    if (invocation?.kind === "notification") {
      link.notify(method, params);
      return null;
    }
    // Frames that arrive from this owner after its reply wait until the caller's reply has been enqueued.
    const settled = invocation === undefined
      ? undefined
      : new Promise<void>((resolve) => {
          invocation.onReplySettled(() => {
            resolve();
          });
        });
    const result = await link.request(method, params, settled);
    remember(route, link, result);
    return result;
  };
  /**
   * Records a subscription the owner just answered. If the owner's link closed while the answer was
   * on its way, the owner's side of the subscription is gone: answering would leave the caller
   * subscribed to nothing, so the connection ends and the caller reconnects and reconciles.
   */
  const subscribed = (route: Route, hostId: string, channel: string, before: HostLink | undefined): void => {
    const current = route.open.get(hostId);
    if (current === undefined || (before !== undefined && current !== before)) {
      fail(route);
      throw routeUnavailable();
    }
    route.channels.set(channel, hostId);
  };
  const forward = async (route: Route, key: Key, method: string, params: unknown, invocation: JsonRpcInvocation, local: () => unknown): Promise<unknown> => {
    const channel = isRecord(params) ? text(params.channel) : undefined;
    const served = async (hostId: string): Promise<unknown> => {
      const link = route.open.get(hostId);
      const result = await call(route, hostId, method, params, invocation);
      // Recorded before any later frame from that owner is handled.
      if (channel !== undefined && method === "subscribe") subscribed(route, hostId, channel, link);
      if (channel !== undefined && method === "unsubscribe") route.channels.delete(channel);
      return result;
    };
    const first = await owner(key);
    if (first === undefined) return local();
    try {
      return await served(first);
    } catch (error) {
      // A definite refusal may mean the session moved. Ask the store once more and
      // follow at most one change of owner. Transport failures are never retried.
      if (!(error instanceof RpcError) || error.code === JsonRpcErrorCodes.InternalError) throw error;
      // A subscribed channel is pinned to the owner that answered. After a refusal the store decides again.
      const subject: Key | undefined = !("hostId" in key) ? key : channel?.startsWith(SESSION_SCHEME) === true ? { sessionUri: channel } : undefined;
      if (subject === undefined) throw error;
      const next = await owner(subject, true);
      if (channel !== undefined && route.channels.get(channel) === first && next !== first) route.channels.delete(channel);
      if (next === first) throw error;
      if (next === undefined) return local();
      return served(next);
    }
  };
  const unsubscribeOwners = async (route: Route, owners: readonly string[], ordered = true): Promise<void> => {
    await Promise.all(owners.map(async (hostId) => {
      const link = route.open.get(hostId);
      if (link === undefined) throw routeUnavailable();
      const reply = await link.request("x-ahp-host/unsubscribe", { version: 1, channel: ROOT }, undefined, ordered);
      if (!isRecord(reply) || Object.keys(reply).length !== 1 || reply.version !== 1) throw routeUnavailable();
    }));
  };
  const subscribeRoot = async (route: Route, invocation: JsonRpcInvocation, unsubscribeLocal: () => unknown, cleanup = true, markAttempt?: () => void): Promise<number> => {
    let total = 0;
    let attempted: string | undefined;
    const coordination = options.coordination();
    try {
      const eligible = await activeMembers();
      for (const member of eligible) {
        if (route.counts.has(member.hostId)) continue;
        attempted = member.hostId;
        markAttempt?.();
        const reply = await call(route, member.hostId, "subscribe", { channel: ROOT }, invocation);
        const state = isRecord(reply) && isRecord(reply.snapshot) && reply.snapshot.resource === ROOT ? reply.snapshot.state : undefined;
        if (!isRecord(state) || typeof state.activeSessions !== "number" || !Number.isFinite(state.activeSessions) || state.activeSessions < 0) throw routeUnavailable();
        route.counts.set(member.hostId, state.activeSessions);
        total += state.activeSessions;
        attempted = undefined;
      }
      await checkOwners(eligible);
      if (route.closed || closed || options.coordination() !== coordination) throw routeUnavailable();
      return total;
    } catch {
      const owners = [...route.counts.keys()].filter((hostId) => hostId !== LOCAL);
      if (attempted !== undefined && route.open.has(attempted) && !owners.includes(attempted)) owners.push(attempted);
      route.rootSubscribed = false;
      route.rootGeneration++;
      route.counts.clear();
      if (!cleanup) throw routeUnavailable();
      try {
        // The subscribe reply hold cannot settle until rollback returns its error.
        await Promise.all([Promise.resolve().then(unsubscribeLocal), unsubscribeOwners(route, owners, false)]);
      } catch {
        fail(route);
      }
      throw routeUnavailable();
    }
  };
  const rollbackRoot = async (route: Route, unsubscribeLocal: () => unknown): Promise<void> => {
    const owners = [...route.counts.keys()].filter((hostId) => hostId !== LOCAL);
    route.rootSubscribed = false;
    route.rootGeneration++;
    route.counts.clear();
    route.rootCatalogueVersion = undefined;
    try {
      await Promise.all([Promise.resolve().then(unsubscribeLocal), unsubscribeOwners(route, owners, false)]);
    } catch {
      fail(route);
      throw routeUnavailable();
    }
  };
  const withRootCount = (route: Route, snapshot: unknown, remote: number): unknown => {
    if (!isRecord(snapshot) || snapshot.resource !== ROOT || !isRecord(snapshot.state)) return snapshot;
    const own = typeof snapshot.state.activeSessions === "number" ? snapshot.state.activeSessions : 0;
    route.counts.set(LOCAL, own);
    return typeof snapshot.state.activeSessions === "number" || remote > 0 ? { ...snapshot, state: { ...snapshot.state, activeSessions: own + remote } } : snapshot;
  };
  const initialize = async (route: Route, handler: JsonRpcHandler, params: JsonRpcParams, context: WebSocketConnectionContext, invocation: JsonRpcInvocation, unsubscribeLocal: () => unknown, subscribeLocal: () => unknown, markAttempt: () => void): Promise<unknown> => {
    if (!initializeParamsSchema.safeParse(params).success || !isRecord(params) || !Array.isArray(params.initialSubscriptions) || typeof params.clientId !== "string" || !Array.isArray(params.protocolVersions)) {
      const result = await handler(params, context, invocation);
      if (isRecord(params) && typeof params.clientId === "string" && Array.isArray(params.protocolVersions)) {
        route.initialize = { clientId: params.clientId, protocolVersions: params.protocolVersions.filter((entry): entry is string => typeof entry === "string") };
      }
      return result;
    }
    const coordination = options.coordination();
    const hasRoot = params.initialSubscriptions.includes(ROOT);
    const basis = hasRoot && coordination !== undefined ? await catalogueVersion(coordination) : undefined;
    if (hasRoot && coordination !== undefined) await checkIngressCatalogue();
    const remote: { readonly uri: string; readonly hostId: string }[] = [];
    const local: unknown[] = [];
    for (const uri of params.initialSubscriptions as unknown[]) {
      const hostId = typeof uri === "string" && uri.startsWith(SESSION_SCHEME) && !options.isLocal(uri) ? await owner({ sessionUri: uri }) : undefined;
      if (hostId === undefined || typeof uri !== "string") local.push(uri);
      else remote.push({ uri, hostId });
    }
    const result = await handler({ ...params, initialSubscriptions: local }, context, invocation);
    route.initialize = { clientId: params.clientId, protocolVersions: params.protocolVersions.filter((entry): entry is string => typeof entry === "string") };
    if (!isRecord(result) || !Array.isArray(result.snapshots)) return result;
    const snapshots: unknown[] = [...(result.snapshots as unknown[])];
    // The batch stays all-or-nothing: one refused remote subscription fails initialization.
    for (const { uri, hostId } of remote) {
      // What each owner sends after its snapshot waits until this reply has been enqueued.
      const link = route.open.get(hostId);
      markAttempt();
      const reply = await call(route, hostId, "subscribe", { channel: uri }, invocation);
      if (!isRecord(reply) || !isRecord(reply.snapshot)) throw new RpcError(JsonRpcErrorCodes.InvalidRequest, "Protected view unavailable");
      subscribed(route, hostId, uri, link);
      snapshots.push(reply.snapshot);
    }
    if (local.includes(ROOT)) {
      let currentBasis = basis;
      let rootSnapshot = snapshots.find((snapshot) => isRecord(snapshot) && snapshot.resource === ROOT);
      for (let attempt = 0; attempt < 3; attempt++) {
        markAttempt();
        route.rootSubscribed = true;
        const others = await subscribeRoot(route, invocation, unsubscribeLocal, false, markAttempt);
        if (coordination === undefined || (options.coordination() === coordination && currentBasis === await catalogueVersion(coordination))) {
          route.rootCatalogueVersion = currentBasis;
          return { ...result, snapshots: snapshots.map((snapshot) => withRootCount(route, isRecord(snapshot) && snapshot.resource === ROOT ? rootSnapshot : snapshot, others)) };
        }
        await rollbackRoot(route, unsubscribeLocal);
        if (attempt === 2 || options.coordination() !== coordination) throw routeUnavailable();
        currentBasis = await catalogueVersion(coordination);
        await checkIngressCatalogue();
        try {
          const fresh = await subscribeLocal();
          if (!isRecord(fresh) || !isRecord(fresh.snapshot) || fresh.snapshot.resource !== ROOT) throw routeUnavailable();
          rootSnapshot = fresh.snapshot;
        } catch (error) {
          await rollbackRoot(route, unsubscribeLocal);
          throw error;
        }
      }
      throw routeUnavailable();
    }
    return { ...result, snapshots };
  };
  const list = async (route: Route, handler: JsonRpcHandler, params: JsonRpcParams, context: WebSocketConnectionContext, invocation: JsonRpcInvocation, attempt = 0): Promise<unknown> => {
    if (!isRecord(params)) return handler(params, context, invocation);
    purgeListCursors(route, Date.now());
    const id = typeof params.cursor === "string" ? params.cursor : undefined;
    const prior = id === undefined ? undefined : route.listCursors.get(id);
    if (prior !== undefined) route.listCursors.delete(id as string);
    const coordination = options.coordination();
    const basis = coordination === undefined ? undefined : await catalogueVersion(coordination);
    if (coordination !== undefined) await checkIngressCatalogue();
    let remotes: readonly HostMember[];
    try {
      const cached = await activeMembers();
      remotes = [...(cached.length > 0 || prior !== undefined ? await activeMembers(true) : cached)].sort((a, b) => a.hostId.localeCompare(b.hostId));
    } catch (error) {
      if (params.cursor !== undefined) throw new ResourceViewListError("cursor");
      throw error;
    }
    const changed = async (): Promise<boolean> => coordination !== undefined && basis !== await catalogueVersion(coordination);
    const retry = (): Promise<unknown> => {
      if (attempt >= 2) throw routeUnavailable();
      if (id !== undefined && prior !== undefined) route.listCursors.set(id, prior);
      return list(route, handler, params, context, invocation, attempt + 1);
    };
    if (remotes.length === 0 && prior === undefined) {
      const result = await handler(params, context, invocation);
      let ownershipChanged: boolean;
      try {
        await checkOwners(remotes);
        if (route.closed || closed || options.coordination() !== coordination) throw routeUnavailable();
        ownershipChanged = await changed();
      } catch (error) {
        if (isRecord(result) && typeof result.nextCursor === "string") options.discardLocalCursor(context.connectionId, result.nextCursor);
        throw error;
      }
      if (ownershipChanged) {
        if (isRecord(result) && typeof result.nextCursor === "string") options.discardLocalCursor(context.connectionId, result.nextCursor);
        return retry();
      }
      return result;
    }
    const limit = typeof params.limit === "number" && Number.isInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 100) : undefined;
    if (params.cursor !== undefined && (prior === undefined || limit !== prior.limit)) throw new ResourceViewListError("cursor");
    if (params.limit !== undefined && limit === undefined) throw new RpcError(JsonRpcErrorCodes.InvalidParams, "Invalid listSessions limit");
    const members = JSON.stringify([coordination?.hostId, coordination?.instanceId, coordination?.generation,
      ...remotes.map((member) => [member.hostId, member.instanceId, member.generation]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
    if (prior !== undefined && prior.members !== members) throw new ResourceViewListError("cursor");
    const collect = async (fetch: () => unknown): Promise<Record<string, unknown>[]> => {
      const page = await fetch();
      if (!isRecord(page) || !Array.isArray(page.items) || page.items.some((item: unknown) => !isRecord(item)) || page.nextCursor !== undefined) throw routeUnavailable();
      return page.items as Record<string, unknown>[];
    };
    let groups: Record<string, unknown>[][];
    try {
      groups = await Promise.all([
        collect(() => handler({ channel: ROOT }, context, invocation)),
        ...remotes.map((member) => collect(() => call(route, member.hostId, "listSessions", { channel: ROOT })).catch((error: unknown) => {
          if (error instanceof RpcError && error.code === JsonRpcErrorCodes.InvalidParams && error.message === "List budget exceeded; use an explicit limit") throw new ResourceViewListError("budget");
          throw routeUnavailable();
        })),
      ]);
    } catch (error) {
      if (prior !== undefined) throw new ResourceViewListError("cursor");
      throw error;
    }
    await checkOwners(remotes);
    if (isRouteClosed(route) || closed || options.coordination() !== coordination) throw routeUnavailable();
    const digests = groups.map((rows) => bindDigest(JSON.stringify(rows)));
    if (prior !== undefined && (digests.length !== prior.digests.length || digests.some((digest, index) => digest !== prior.digests[index]))) {
      if (await changed()) return retry();
      throw new ResourceViewListError("cursor");
    }
    const owners = [coordination?.hostId, ...remotes.map((member) => member.hostId)];
    const occurrences = new Map<string, Set<number>>();
    for (const [index, rows] of groups.entries()) {
      for (const row of rows) {
        const uri = text(row.resource);
        if (uri === undefined) continue;
        const indices = occurrences.get(uri) ?? new Set<number>();
        indices.add(index);
        occurrences.set(uri, indices);
      }
    }
    const selected = new Map<string, number>();
    try {
      for (const [uri, indices] of occurrences) {
        if (indices.size < 2) continue;
        const hostId = await owner({ sessionUri: uri }, true, true);
        const index = owners.indexOf(hostId);
        if (hostId === undefined || !indices.has(index)) throw routeUnavailable();
        selected.set(uri, index);
      }
    } catch {
      if (prior !== undefined) throw new ResourceViewListError("cursor");
      throw routeUnavailable();
    }
    const merged = groups.flatMap((rows, index) => rows.filter((row) => {
      const uri = text(row.resource);
      const chosen = uri === undefined ? undefined : selected.get(uri);
      return chosen === undefined || chosen === index;
    })).sort((left, right) => {
      const a = String(left.modifiedAt);
      const b = String(right.modifiedAt);
      if (a !== b) return a < b ? 1 : -1;
      return String(left.resource) < String(right.resource) ? -1 : String(left.resource) > String(right.resource) ? 1 : 0;
    });
    if (await changed()) return retry();
    if (prior !== undefined && bindDigest(JSON.stringify(merged)) !== bindDigest(JSON.stringify(prior.items))) throw new ResourceViewListError("cursor");
    if (merged.length > LIST_BUDGET) throw new ResourceViewListError(prior === undefined ? "budget" : "cursor");
    const offset = prior?.offset ?? 0;
    const page = merged.slice(offset, limit === undefined ? undefined : offset + limit);
    const next = offset + page.length;
    if (limit === undefined || next >= merged.length) return { items: page };
    let liveCursors = 0;
    const now = Date.now();
    for (const current of routes.values()) {
      purgeListCursors(current, now);
      liveCursors += current.listCursors.size;
    }
    if (liveCursors >= 1_024) throw new ResourceViewListError(prior === undefined ? "budget" : "cursor");
    if (route.listCursors.size >= 8) {
      const oldest = route.listCursors.keys().next().value;
      if (oldest !== undefined) route.listCursors.delete(oldest);
    }
    if (route.closed) throw new ResourceViewListError("cursor");
    const nextCursor = randomUUID();
    route.listCursors.set(nextCursor, { items: merged, digests, members, offset: next, limit, expires: Date.now() + 30_000 });
    return { items: page, nextCursor };
  };

  const rootOperation = (route: Route, operation: () => Promise<unknown>): Promise<unknown> => {
    const result = route.rootOperations.then(() => {
      if (route.closed) throw routeUnavailable();
      return operation();
    });
    route.rootOperations = result.then(() => undefined, () => undefined);
    return result;
  };

  return {
    wrapSetup: (adapter) => ({
      async prepare(input) {
        const prepared = await adapter.prepare(input);
        if (prepared !== undefined && !input.signal.aborted) {
          handshakes.set(input.fence.connectionId, input.handshake);
          // A setup that never attaches must not retain the caller's credential.
          input.signal.addEventListener("abort", () => {
            if (!routes.has(input.fence.connectionId)) handshakes.delete(input.fence.connectionId);
          }, { once: true });
        }
        return prepared;
      },
    }),
    attach(context) {
      if (closed || !handshakes.has(context.connectionId)) return;
      const route: Route = { context, send: context.send.bind(context), links: new Map(), open: new Map(), sticky: new Map(), channels: new Map(), counts: new Map(), listCursors: new Map(), negotiated: new Map(),
        rootOperations: Promise.resolve(), rootSubscribed: false, rootGeneration: 0, lastSeq: 0, closed: false,
        gate: createOrderGate({ timeoutMs: options.orderTimeoutMs, onExceeded: (limitBytes, attemptedBytes) => {
          options.reportCapacity?.({ event: "capacityExceeded", kind: "connection", limitBytes, attemptedBytes });
        }, onStalled: () => {
          fail(route);
        } }) };
      routes.set(context.connectionId, route);
      // Locally produced notifications join the same ordered stream as relayed ones.
      context.send = (message, admission, settled) => "method" in message && !("id" in message)
        ? emit(route, LOCAL, message, admission, settled)
        : route.send(message, admission, settled);
      context.onClose(() => {
        fail(route);
      });
    },
    wrapHandlers(handlers) {
      const wrapped: Record<string, JsonRpcHandler> = {};
      for (const [method, handler] of Object.entries(handlers)) {
        wrapped[method] = (params, context, invocation) => {
          const route = routes.get(context.connectionId);
          if (route === undefined || route.closed) {
            const root = isRecord(params) && params.channel === ROOT;
            const initialRoot = isRecord(params) && Array.isArray(params.initialSubscriptions) && params.initialSubscriptions.includes(ROOT);
            if (method === "listSessions" || (method === "subscribe" && root) || (method === "initialize" && initialRoot)) throw routeUnavailable();
            return handler(params, context, invocation);
          }
          const unsubscribeLocal = (): unknown => {
            const unsubscribe = handlers.unsubscribe;
            if (unsubscribe === undefined) throw routeUnavailable();
            return unsubscribe({ channel: ROOT }, context, invocation);
          };
          if (method === "initialize") {
            const batch = isRecord(params) && Array.isArray(params.initialSubscriptions) && params.initialSubscriptions.length > 0;
            const hasRoot = isRecord(params) && Array.isArray(params.initialSubscriptions) && params.initialSubscriptions.includes(ROOT);
            const run = (): Promise<unknown> => {
              let attempted = false;
              if (batch) route.initializing = invocation;
              const subscribeLocal = (): unknown => {
                const subscribe = handlers.subscribe;
                if (subscribe === undefined) throw routeUnavailable();
                return subscribe({ channel: ROOT }, context, invocation);
              };
              return initialize(route, handler, params, context, invocation, unsubscribeLocal, subscribeLocal, () => {
                attempted = true;
              }).then((result) => {
                if (route.initializing === invocation) route.initializing = undefined;
                return result;
              }, (error: unknown) => {
                if (route.initializing === invocation) route.initializing = undefined;
                if (batch && (attempted || route.links.size > 0)) {
                  // Keep the original error reply; closing the relays after settlement drops the entire batch.
                  invocation.onReplySettled(() => {
                    fail(route);
                  });
                }
                throw error;
              });
            };
            return hasRoot ? rootOperation(route, run) : run();
          }
          if (method === "listSessions") return list(route, handler, params, context, invocation);
          const channel = isRecord(params) ? params.channel : undefined;
          if (channel === ROOT && method === "subscribe") {
            return rootOperation(route, async () => {
              for (let attempt = 0; attempt < 3; attempt++) {
                const coordination = options.coordination();
                const basis = coordination === undefined ? undefined : await catalogueVersion(coordination);
                if (coordination !== undefined) await checkIngressCatalogue();
                const result = await handler(params, context, invocation);
                route.rootSubscribed = true;
                const others = await subscribeRoot(route, invocation, unsubscribeLocal);
                let stable: boolean;
                try {
                  stable = coordination === undefined || (options.coordination() === coordination && basis === await catalogueVersion(coordination));
                } catch {
                  await rollbackRoot(route, unsubscribeLocal);
                  throw routeUnavailable();
                }
                if (stable) {
                  route.rootCatalogueVersion = basis;
                  return isRecord(result) ? { ...result, snapshot: withRootCount(route, result.snapshot, others) } : result;
                }
                await rollbackRoot(route, unsubscribeLocal);
                if (options.coordination() !== coordination) throw routeUnavailable();
              }
              throw routeUnavailable();
            });
          }
          if (channel === ROOT && method === "unsubscribe") {
            return rootOperation(route, async () => {
              route.rootSubscribed = false;
              route.rootGeneration++;
              route.rootCatalogueVersion = undefined;
              const owners = [...route.counts.keys()].filter((hostId) => hostId !== LOCAL);
              route.counts.clear();
              try {
                const result = await handler(params, context, invocation);
                await unsubscribeOwners(route, owners);
                return result;
              } catch {
                fail(route);
                throw routeUnavailable();
              }
            });
          }
          if (NEGOTIATION_METHODS.has(method)) {
            return Promise.resolve(handler(params, context, invocation)).then(async (result) => {
              // Negotiation has no session. It applies to the connection, so every owner link repeats it.
              route.negotiated.set(method, params);
              await Promise.allSettled([...route.open.values()].map((link) => link.request(method, params)));
              return result;
            });
          }
          if (method === "x-ahp/agents/register" || method === "x-ahp/agents/renew") {
            return Promise.resolve(handler(params, context, invocation)).then(async (result) => {
              if (method === "x-ahp/agents/register" && isRecord(params)) route.agentKey = text(params.agentKey);
              const epoch = route.agentKey === undefined ? undefined : options.presenceEpoch?.(context.connectionId);
              // The owning hosts learn the same presence. A refusal there surfaces on the next routed work request.
              if (route.agentKey !== undefined && epoch !== undefined) {
                await Promise.allSettled([...route.open.values()].map((link) => link.request("x-ahp-host/agents/attach", { version: 1, agentKey: route.agentKey, executionEpoch: epoch })));
              }
              return result;
            });
          }
          if (method === "x-ahp/work/submit"
            || (method === "x-ahp/work/subscribe" && isRecord(params) && isRecord(params.resource) && params.resource.kind !== "session")
            || (method === "x-ahp/work/list" && isRecord(params) && params.announceTo !== undefined)) {
            const primary = keyOf(route, params);
            return workOwner(route, method, params, primary).then((key) => key === undefined
              ? handler(params, context, invocation)
              : forward(route, key, method, params, invocation, () => handler(params, context, invocation)));
          }
          const key = keyOf(route, params);
          if (key === undefined) return handler(params, context, invocation);
          return forward(route, key, method, params, invocation, () => handler(params, context, invocation));
        };
      }
      return wrapped;
    },
    stats() {
      let links = 0;
      let pending = 0;
      let held = 0;
      for (const route of routes.values()) {
        links += route.open.size;
        held += route.gate.size();
        for (const link of route.open.values()) pending += link.pending();
      }
      return { connections: routes.size, links, pending, held };
    },
    pendingDeliveries: () => pendingDeliveries,
    ready() {
      return !closed && readCoordination !== undefined && readCoordination === options.coordination();
    },
    prime() {
      if (priming !== undefined) return priming;
      const coordination = options.coordination();
      if (coordination === undefined) return Promise.reject(routeUnavailable());
      const pending = coordination.members().then(() => {
        if (options.coordination() === coordination && !closed) readCoordination = coordination;
      });
      priming = pending;
      const clear = (): void => {
        if (priming === pending) priming = undefined;
      };
      void pending.then(clear, clear);
      return pending;
    },
    async reconcile() {
      const now = Date.now();
      for (const route of routes.values()) purgeListCursors(route, now);
      await Promise.all([...routes.values()].filter((route) => route.rootSubscribed && !route.closed).map(async (route) => {
        try {
          await rootOperation(route, async () => {
            if (!route.rootSubscribed || options.coordination() === undefined) return;
            const members = await activeMembers(true);
            try {
              await Promise.all([checkOwners(members), options.checkLocalCatalogue(), ...members.map(async (member) => {
                const page = await call(route, member.hostId, "listSessions", { channel: ROOT });
                if (!isRecord(page) || !Array.isArray(page.items) || page.nextCursor !== undefined) throw routeUnavailable();
              })]);
            } catch {
              fail(route);
              return;
            }
            const eligible = new Set(members.map((member) => member.hostId));
            if (route.closed) return;
            const subscribed = [...route.counts.keys()].filter((hostId) => hostId !== LOCAL);
            if (subscribed.length !== eligible.size || subscribed.some((hostId) => !eligible.has(hostId))) fail(route);
          });
        } catch { /* A failed membership read is retried on the next sweep. */ }
      }));
    },
    invalidate() {
      locations.clear();
      members = undefined;
    },
    close() {
      closed = true;
      for (const route of [...routes.values()]) fail(route);
      handshakes.clear();
      locations.clear();
    },
  };
};
