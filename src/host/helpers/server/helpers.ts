import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { resourceRefSchema, type ReferenceAuthorizer, type ResourceRef } from "@authorization";
import { sameResource } from "@authorization/helpers/context";
import type { SessionCreationContext, SessionFactoryAuthorization } from "@sessions/helpers/creation/types";

import { createAgentDirectory } from "@agents";
import { legacyIdentitySource } from "@agents/helpers/policyIdentity/helpers";
import { createActionSequence, createSessionsFactory } from "@sessions";
import { createReservedActionSequence } from "@sessions/helpers/sequence/helpers";
import type { SessionsFactory } from "@sessions/types";
import type { DurableHost, HostEventDelivery } from "@persistence";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { WebSocketConnectionContext, WebSocketDispatchContext } from "@websocket/types";
import type { PreparedNamespaceAuthority } from "@websocket/helpers/security/types";
import { HOST_HEALTH_LIVE_PATH, HOST_HEALTH_READY_PATH, HOST_HEALTH_STARTUP_PATH } from "../../constants";
import { createHostRouter, createRelayListener } from "../routing";
import { routeUnavailable } from "../routing/link";
import { captureHostTopology } from "../topology";
import { createHostedWork } from "../work";
import { createSessionOwnerRegistry, createWorkReadPort } from "@work";

import { createAHPBinding } from "@websocket/helpers/ahp";
import { isSettlingSession } from "@websocket/helpers/settling";
import { createWebSocketServer } from "@websocket/helpers/server";
import { captureTransportLimits, createRetainedCapacity } from "@websocket/helpers/capacity";
import { createConnectionSetupAdapter, setupCount, setupDeadline } from "@websocket/helpers/security";
import type { AHPServerHandle, AHPServerOptions, HostPhase } from "../../types";

const HOST_STOPPED = "AHP host cannot be started after shutdown has begun.";
const HOST_SESSIONS_STOPPED = "AHP host sessions cannot be used after shutdown has begun.";
const HOST_SESSIONS_SETTLING = "A session disposal is still settling; create the session once it completes.";

/**
 * Compose one sequence allocator, session factory, AHP binding, and transport.
 *
 * Callers do not register methods or fan-out listeners. `stop()` is terminal
 * and attempts every cleanup even when one fails.
 */
export const createAHPServer = (options: AHPServerOptions): AHPServerHandle => {
  const diagnostic = (event: Exclude<Parameters<NonNullable<AHPServerOptions["onDiagnostic"]>>[0]["event"], "capacityExceeded">, correlationId?: string) => {
    try {
      void Promise.resolve(options.onDiagnostic?.({ event, correlationId: correlationId ?? randomUUID() })).catch(() => undefined);
    } catch { /* Sink failure is isolated. */ }
  };
  const security = options.security;
  const creationConfig = options.sessions.creationSecurity;
  const coherent: unknown = creationConfig?.registry.usesPolicyFactory(creationConfig.policies);
  if (creationConfig !== undefined && (security === undefined || coherent !== true)) {
    throw new Error("Protected host creation requires security and coherent compiler identity.");
  }
  if (options.toolExecution !== undefined && (creationConfig === undefined || security === undefined
    || options.toolExecution.registry !== creationConfig.registry || options.toolExecution.policies !== creationConfig.policies)) {
    throw new Error("Tool execution requires coherent protected host authority.");
  }
  if (options.serverToolExecution !== undefined && (creationConfig === undefined || security === undefined
    || options.serverToolExecution.registry !== creationConfig.registry || options.serverToolExecution.policies !== creationConfig.policies)) {
    throw new Error("Server tool execution requires coherent protected host authority.");
  }
  if (options.protectedViews !== undefined && (creationConfig === undefined || security === undefined
    || options.protectedViews.registry !== creationConfig.registry || options.protectedViews.policies !== creationConfig.policies)) {
    throw new Error("Resource views require coherent protected host authority.");
  }
  const canonicalOwner = creationConfig?.registry.owner.bind(creationConfig.registry);
  const workDomain = security?.workDomainId;
  if (security !== undefined && options.agentWork?.authenticator !== undefined) {
    const source = legacyIdentitySource(security.composition.identity);
    if (source === undefined || source.authenticator !== options.agentWork.authenticator
      || source.domainId !== security.workDomainId) {
      throw new Error("Conflicting security and work identity sources.");
    }
  }
  if (options.agentWork && !security && !options.agentWork.authenticator) throw new TypeError("A work identity source is required.");
  // Validate/capture before creating sessions, listeners, directory or work services.
  const topology = captureHostTopology(options);
  const admission = topology?.admission;
  const source = security?.initialAuthority;
  const prepareNamespace = topology?.shared ? source?.prepareNamespace?.bind(source) : undefined;
  if (topology?.shared && !prepareNamespace) throw new Error("Distributed hosts require an application namespace authority source.");
  let installed: PreparedNamespaceAuthority | undefined;
  let preparing: AbortController | undefined;
  const userSetup = security === undefined ? undefined : createConnectionSetupAdapter(security);
  const transportLimits = captureTransportLimits(options.transportLimits);
  const retainedCapacity = createRetainedCapacity(transportLimits.maxRetainedBytes);
  const reportCapacity = (event: Extract<import("@websocket/helpers/ahp/types").AHPDiagnostic, { event: "capacityExceeded" }>): void => {
    try {
      void Promise.resolve(options.onDiagnostic?.({ ...event, correlationId: randomUUID() })).catch(() => undefined);
    } catch { /* Sink failure is isolated. */ }
  };
  const deadlineMs = setupDeadline(security?.setupDeadlineMs);
  const maxInitialSubscriptions = setupCount(security?.maxInitialSubscriptions);
  let durability = options.sessions.durability;
  let currentLease: DurableHost | undefined;
  let lateReleaseFailure: unknown;
  const hostCurrent = (): boolean => admission === undefined || (admission.isCurrent()
    && (currentLease?.isOpen() ?? topology?.mode === "single") && (!prepareNamespace || (installed !== undefined
      && installed.activation.namespaceRevision === currentLease?.coordination?.authorityRevision())));
  const hostSetup: typeof userSetup = userSetup === undefined || admission === undefined
    ? userSetup
    : {
        async prepare(input) {
          const lease = currentLease;
          const basis = installed;
          if (!hostCurrent()) return undefined;
          const prepared = await userSetup.prepare(input);
          if (prepared === undefined) return undefined;
          const sameHost = () => lease === currentLease && basis === installed && !input.signal.aborted && hostCurrent();
          let allowed = false;
          try {
            const decision: unknown = basis ? await basis.confirm(prepared.snapshot.context, "connect", undefined) : true;
            allowed = decision === true && sameHost();
          } finally {
            if (!allowed) prepared.release();
          }
          if (!allowed) {
            return undefined;
          }
          const register = basis?.registerReply?.bind(basis);
          return { snapshot: prepared.snapshot, release: prepared.release.bind(prepared),
            ...(register && { registerReply: (method: string, params: unknown, encoded: string) =>
              sameHost() ? register(prepared.snapshot.context, method, params, encoded) : Promise.resolve(undefined) }),
            isCurrent: () => prepared.isCurrent() && sameHost() };
        },
      };
  // In a shared namespace the store allocates every native sequence value.
  const sequence = options.sessions.sequence ?? (topology?.shared === true
    ? createReservedActionSequence((count) => {
        const coordination = currentLease?.coordination;
        return coordination === undefined ? Promise.reject(new Error("Server sequence unavailable.")) : coordination.allocateServerSeq(count);
      })
    : createActionSequence());
  let phase: HostPhase = "idle";
  let drainStarted = false;
  const activation = new AbortController();
  const connections = new Set<WebSocketConnectionContext>();
  const refresh = async (lease: DurableHost, revision: number): Promise<boolean> => {
    const member = lease.coordination;
    if (!prepareNamespace || !member) return false;
    preparing?.abort();
    const attempt = new AbortController();
    preparing = attempt;
    const signal = AbortSignal.any([activation.signal, attempt.signal, AbortSignal.timeout(deadlineMs)]);
    const basis = Object.freeze({ hostId: member.hostId, instanceId: member.instanceId, generation: member.generation,
      namespaceId: member.namespaceId, namespaceRevision: revision });
    const live = () => !signal.aborted && currentLease === lease && lease.isOpen() && admission?.isCurrent() === true
      && member.authorityRevision() === revision;
    const cancelled = Promise.withResolvers<undefined>();
    const cancel = () => {
      cancelled.resolve(undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (!live()) return false;
      const ready = await Promise.race([prepareNamespace(basis, signal), cancelled.promise]);
      if (!ready || !live() || ready.activation.namespaceId !== basis.namespaceId || ready.activation.namespaceRevision !== revision
        || ready.activation.hostId !== basis.hostId || ready.activation.instanceId !== basis.instanceId || ready.activation.generation !== basis.generation
        || typeof ready.sourceRevision !== "string" || !ready.sourceRevision.length || ready.sourceRevision.length > 256
        || (typeof ready.registerReply !== "function" && ready.immutableSource !== true)) return false;
      const current = await Promise.race([member.isCurrentMember(basis.hostId, basis.instanceId, basis.generation, revision), cancelled.promise]);
      if (!current || !live()) return false;
      const authority = Object.freeze({ activation: basis, sourceRevision: ready.sourceRevision, install: ready.install.bind(ready),
        confirm: ready.confirm.bind(ready), ...(ready.registerReply && { registerReply: ready.registerReply.bind(ready) }) });
      const installedResult: unknown = authority.install();
      if (installedResult !== true) {
        void Promise.resolve(installedResult).catch(() => undefined);
        return false;
      }
      if (!live()) return false;
      member.acknowledgeAuthority(revision);
      if (!live()) return false;
      installed = authority;
      return true;
    } finally {
      signal.removeEventListener("abort", cancel);
      if (preparing === attempt) preparing = undefined;
    }
  };
  const authorityRevoked = (lease: DurableHost, revision: number): void => {
    if (lease !== currentLease) return;
    installed = undefined;
    diagnostic("hostAuthorityRevoked");
    for (const context of [...connections]) context.close();
    if (prepareNamespace) void refresh(lease, revision).catch(() => {
      diagnostic("hostRecoveryFailed");
    });
    else queueMicrotask(() => {
      if (lease === currentLease && lease.isOpen()) lease.coordination?.acknowledgeAuthority(revision);
    });
  };
  if (durability && (options.agentWork || topology)) {
    const acquire = durability.storage.acquire.bind(durability.storage);
    durability = { ...durability, storage: { async acquire(id, onLost) {
      const owner: { lease?: DurableHost } = {};
      const claim = topology?.claim({ signal: activation.signal, onAuthorityRevoked: (revision) => {
        if (owner.lease) authorityRevoked(owner.lease, revision);
      }, onStandby: () => {
        if (isStopped() || drainStarted) return;
        phase = "standby";
        diagnostic("hostStandby");
      } });
      const lease = await acquire(id, onLost, claim && { ...claim, requireAuthorityRefresh: !!prepareNamespace });
      if (isStopped()) {
        try {
          await lease.release();
        } catch (error) {
          lateReleaseFailure = error;
          throw error;
        }
        throw new Error(HOST_STOPPED);
      }
      owner.lease = lease;
      currentLease = lease;
      try {
        if (prepareNamespace && (!lease.coordination || !await refresh(lease, lease.coordination.authorityRevision()))) {
          throw new Error("Application namespace authority unavailable.");
        }
      } catch (error) {
        currentLease = undefined;
        await lease.release();
        throw error;
      }
      if (!isStopped() && !drainStarted) phase = "recovering";
      return lease;
    } } };
  }
  const sessions: SessionsFactory = createSessionsFactory({
    ...options.sessions,
    onDiagnostic(event) {
      diagnostic(event.event);
      if (options.sessions.onDiagnostic !== (options.onDiagnostic as unknown)) {
        try {
          void Promise.resolve(options.sessions.onDiagnostic?.(event)).catch(() => undefined);
        } catch { /* Optional module sink. */ }
      }
    },
    durability,
    sequence,
  });
  let stopped = false;
  const isStopped = (): boolean => stopped;
  const actualAuthorization = sessions.authorization;
  const capturedGetResource = actualAuthorization?.getResource.bind(actualAuthorization);
  const capturedIsReady = actualAuthorization?.isReady.bind(actualAuthorization);
  const capturedUsesRegistry = actualAuthorization?.usesRegistry.bind(actualAuthorization);
  const sessionOwners = actualAuthorization === undefined ? createSessionOwnerRegistry() : undefined;
  const ownerLookup = { owner: (uri: string): string | undefined => {
    if (stopped) return undefined;
    if (sessionOwners !== undefined) return sessionOwners.owner(uri);
    const ref = capturedGetResource?.(uri);
    const owner = ref === undefined ? undefined : canonicalOwner?.(ref);
    if (ref === undefined || capturedGetResource?.(uri) !== ref || isStopped()) return undefined;
    return owner?.domainId === workDomain ? owner?.subject : undefined;
  } };
  const agents = options.agentWork === undefined
    ? undefined
    : createAgentDirectory({
        registrations: options.agentWork.registrations,
        changed: () => { hostedWork?.binding.changed(); },
        domainId: workDomain,
        registrationLimits: options.agentWork.registrationLimits,
        ...(options.agentWork.presenceTtlMs !== undefined
          ? { presenceTtlMs: options.agentWork.presenceTtlMs }
          : {}),
        ...(options.agentWork.now !== undefined ? { now: options.agentWork.now } : {}),
      });
  const hostedWork = agents && createHostedWork(options, sessions, agents, () => currentLease, () => isStopped() || !hostCurrent(), diagnostic);
  const work = options.agentWork === undefined || agents === undefined
    ? undefined
    : createWorkReadPort({
        repository: options.agentWork.work,
        sessions: ownerLookup,
        legacyReadCurrent: () => !stopped && !security,
      });
  const binding = createAHPBinding(
    sessions,
    (event) => {
      if (event.event === "capacityExceeded") reportCapacity(event);
      else diagnostic(event.event);
    },
    options.agentWork === undefined || agents === undefined || work === undefined
      ? { maxInitialSubscriptions, retainedCapacity, nativeWrites: options.nativeWrites, ...(options.toolExecution === undefined ? {} : { toolExecution: options.toolExecution }),
          ...(options.serverToolExecution === undefined ? {} : { serverToolExecution: options.serverToolExecution }),
          ...(options.protectedViews === undefined ? {} : { protectedViews: options.protectedViews }) }
      : {
          maxInitialSubscriptions, retainedCapacity, nativeWrites: options.nativeWrites,
          ...(options.protectedViews === undefined ? {} : { protectedViews: options.protectedViews }),
          ...(options.toolExecution === undefined ? {} : { toolExecution: options.toolExecution }),
          ...(options.serverToolExecution === undefined ? {} : { serverToolExecution: options.serverToolExecution }),
          agents,
          work,
          protectedWork: hostedWork?.binding,
          prepareToolWork: hostedWork?.prepareToolWork,
          ...(sessionOwners === undefined ? {} : { sessionOwners }),
        },
  );
  const settle = async (connectionId: string): Promise<void> => {
    await sessions.durability?.flush();
    await binding.settle(connectionId);
  };
  const accept = (context: WebSocketConnectionContext): void => {
    connections.add(context);
    context.onClose(() => {
      connections.delete(context);
    });
    hostedWork?.connected(context);
    binding.onConnection(context);
  };
  const routing = topology?.routing;
  const router = routing === undefined || admission === undefined
    ? undefined
    : createHostRouter({
        admission, coordination: () => currentLease?.isOpen() === true && !stopped ? currentLease.coordination : undefined,
        checkLocalCatalogue: () => checkOwnedCatalogue(),
        discardLocalCursor: (connectionId, cursor) => {
          binding.discardListCursor(connectionId, cursor);
        },
        isLocal: (uri) => capturedGetResource?.(uri) !== undefined || sessions.getSessionSnapshot(uri) !== undefined,
        retainedCapacity, reportCapacity, settleLocal: settle, requestTimeoutMs: routing.requestTimeoutMs, maxPending: routing.maxPending,
        maxLinksPerConnection: routing.maxLinksPerConnection, orderTimeoutMs: routing.orderTimeoutMs,
        ...(routing.connect === undefined ? {} : { connect: routing.connect }), ...(routing.clientTls === undefined ? {} : { tls: routing.clientTls }),
        presenceEpoch: (connectionId) => agents?.getByConnection(connectionId)?.executionEpoch,
      });
  const connectionSetup = hostSetup === undefined || router === undefined ? hostSetup : router.wrapSetup(hostSetup);
  const isReady = (): boolean => phase === "active" && !stopped && (currentLease === undefined || currentLease.isOpen()) && hostCurrent()
    && (topology?.shared !== true || router?.ready() === true);
  const checkOwnedCatalogue = async (): Promise<void> => {
    const lease = currentLease;
    const coordination = lease?.coordination;
    if (coordination === undefined) throw routeUnavailable();
    try {
      let after: string | undefined;
      let owned = 0;
      for (;;) {
        const page = await coordination.listOwned(after);
        if (lease !== currentLease || !lease?.isOpen()) throw routeUnavailable();
        if (page.length === 0) return;
        for (const session of page) {
          if (owned >= 4_096 || (after !== undefined && session.ref.instanceId <= after)) throw routeUnavailable();
          const local = capturedGetResource?.(session.ref.id);
          if (local === undefined || !sameResource(local, session.ref)) throw routeUnavailable();
          owned++;
          after = session.ref.instanceId;
        }
      }
    } catch {
      throw routeUnavailable();
    }
  };
  const beforeDispatch = (dispatch: WebSocketDispatchContext): void | Promise<void> => {
    if (phase === "draining" && !dispatch.method.startsWith("x-ahp-host/")) throw routeUnavailable();
    const next = (): void | Promise<void> => {
      const check = () => {
        if (!hostCurrent() || (prepareNamespace && dispatch.context.isSecurityCurrent?.() !== true)) {
          dispatch.context.close();
          throw new Error("Host admission unavailable.");
        }
      };
      check();
      const basis = installed;
      const actor = dispatch.context.security?.context;
      if (basis && actor) {
        return basis.confirm(actor, dispatch.method, dispatch.params).then((permitted: unknown) => {
          if (permitted !== true || basis !== installed) throw new Error("Application authority unavailable.");
          check();
          if (!dispatch.method.startsWith("x-ahp-host/")) binding.beforeDispatch(dispatch);
        });
      }
      if (prepareNamespace) throw new Error("Application authority unavailable.");
      binding.beforeDispatch(dispatch);
    };
    const params = dispatch.params;
    const root = params !== undefined && "channel" in params && params.channel === "ahp-root://";
    const initialRoot = params !== undefined && "initialSubscriptions" in params
      && Array.isArray(params.initialSubscriptions) && params.initialSubscriptions.includes("ahp-root://");
    if (topology?.shared && (dispatch.method === "listSessions" || (dispatch.method === "subscribe" && root)
      || (dispatch.method === "initialize" && initialRoot))) return Promise.resolve(next()).then(async () => { await checkOwnedCatalogue(); });
    return next();
  };
  // Standby, recovery and a dependency outage are alive and unready. Only a stopped host is not alive.
  const health = (request: IncomingMessage, response: ServerResponse): boolean => {
    if (request.method !== "GET" && request.method !== "HEAD") return false;
    let path: string;
    try {
      path = new URL(request.url ?? "/", "http://localhost").pathname;
    } catch {
      return false;
    }
    const ok = path === HOST_HEALTH_LIVE_PATH
      ? phase !== "stopped"
      : path === HOST_HEALTH_STARTUP_PATH
        ? phase !== "idle" && phase !== "starting" && phase !== "stopped"
        : path === HOST_HEALTH_READY_PATH ? isReady() : undefined;
    if (ok === undefined) return false;
    response.writeHead(ok ? 200 : 503, { "Content-Type": "application/json", "Cache-Control": "no-store", "Connection": "close" });
    response.end(request.method === "HEAD" ? undefined : JSON.stringify({ status: ok ? "ok" : "unavailable", phase }));
    return true;
  };
  const transport = createWebSocketServer({
    host: options.host,
    port: options.port,
    path: options.path,
    handlers: router === undefined ? binding.handlers : router.wrapHandlers(binding.handlers),
    transportLimits,
    authentication: security !== undefined || options.agentWork !== undefined ? "required" : "optional",
    setupDeadlineMs: deadlineMs,
    ...(connectionSetup !== undefined
      ? { connectionSetup }
      : options.agentWork !== undefined
        ? { authenticator: options.agentWork.authenticator }
        : {}),
    ...(topology === undefined ? {} : { httpHandler: health, admission: isReady }),
    onConnection: (context) => {
      // The router takes over outbound ordering before any module can send on this connection.
      router?.attach(context);
      accept(context);
    },
    beforeDispatch,
  });
  const relay = routing === undefined || admission === undefined || hostSetup === undefined
    ? undefined
    : createRelayListener({
        host: routing.host, port: routing.port, path: routing.path, ...(routing.tls === undefined ? {} : { tls: routing.tls }),
        admission, coordination: () => currentLease?.isOpen() === true ? currentLease.coordination : undefined,
        setup: hostSetup, handlers: binding.handlers, transportLimits, setupDeadlineMs: deadlineMs,
        admitting: () => (phase === "active" || phase === "draining") && !stopped && hostCurrent(),
        settle, orderTimeoutMs: routing.orderTimeoutMs, onConnection: accept,
        beforeDispatch,
        async attachAgent(context, agentKey, executionEpoch) {
          const actor = context.security?.context.actor;
          const attach = agents?.attachPresence?.bind(agents);
          // The owner derives the agent from the caller it authenticated itself, never from the relaying host.
          if (attach === undefined || hostedWork === undefined || actor?.kind !== "agent" || context.isSecurityCurrent?.() !== true
            || hostedWork.binding.agentKey(context) !== agentKey) throw new Error("Agent presence unavailable.");
          await attach(actor.principal, agentKey, context.connectionId, executionEpoch);
          hostedWork.binding.changed();
        },
      });
  const hostEventListeners = new Set<(delivery: HostEventDelivery) => void>();
  let stopEvents: (() => void) | undefined;
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let credentialTimer: ReturnType<typeof setTimeout> | undefined;
  const watchCredential = (): void => {
    if (!admission || stopped) return;
    try {
      if (!admission.isCurrent()) throw new Error("Host credential unavailable.");
      const remaining = admission.credentialLifetimeMs?.();
      credentialTimer = setTimeout(watchCredential, Math.max(1, Math.min(1_000, remaining ?? 1_000)));
      credentialTimer.unref();
    } catch {
      diagnostic("hostCredentialExpired");
      void stop().catch(() => undefined);
    }
  };
  let recoveryPending = false;
  /** Restores sessions this host owns that are not live. The session factory serializes concurrent calls. */
  const recoverOwned = async (): Promise<readonly string[]> => {
    const durable = sessions.durability;
    if (durable === undefined || stopped) return [];
    try {
      const restored = await durable.recoverOwned();
      recoveryPending = false;
      return restored;
    } catch (error) {
      // Owned sessions may not be live yet. The periodic reconciliation below tries again.
      recoveryPending = !isStopped();
      if (!isStopped()) diagnostic("hostRecoveryFailed");
      throw error;
    }
  };
  /** Adoption is bounded per transaction, so a large owner is taken over in several steps. */
  const adoptAll = async (coordination: NonNullable<DurableHost["coordination"]>, fromHostId: string): Promise<string[]> => {
    const adopted: string[] = [];
    for (let round = 0; round < 64; round += 1) {
      const moved = await coordination.adopt(fromHostId);
      adopted.push(...moved.map((location) => location.session.id));
      if (moved.length < 64) break;
    }
    return adopted;
  };
  const sweep = async (): Promise<void> => {
    const coordination = currentLease?.coordination;
    if (coordination === undefined || topology === undefined || stopped || phase !== "active" || admission?.allows(topology.hostId, "adopt") === false) return;
    try {
      let adopted = 0;
      for (const orphan of await coordination.orphanedOwners()) {
        // Refused while the previous owner's lease or membership is still live.
        adopted += (await adoptAll(coordination, orphan).catch(() => [])).length;
      }
      if (adopted > 0 || recoveryPending) await recoverOwned();
    } catch {
      diagnostic("hostAdoptionFailed");
    }
  };
  const watchCoordination = (): void => {
    const coordination = currentLease?.coordination;
    if (coordination === undefined || topology === undefined) return;
    stopEvents = coordination.subscribeEvents((delivery) => {
      router?.invalidate();
      if (delivery.type === "reset") {
        // Retained events were skipped: reconcile from current state instead of trusting the stream.
        void recoverOwned().catch(() => undefined);
        hostedWork?.binding.changed();
      } else {
        const event = delivery.event;
        if (event.topic === "ownership" && event.entityId === topology.hostId) void recoverOwned().catch(() => undefined);
        if (event.topic === "work" && event.originHostId !== topology.hostId) hostedWork?.binding.changed();
        if (event.topic === "membership" && topology.adoption === "automatic") void sweep();
      }
      for (const listener of [...hostEventListeners]) {
        try {
          listener(delivery);
        } catch { /* One observer cannot block another. */ }
      }
    });
    if (topology.shared) {
      // Reconciles what this host owns with what it serves, and takes over orphaned owners when configured.
      sweepTimer = setInterval(() => {
        if (router?.ready() === false) void router.prime().catch(() => undefined);
        void router?.reconcile().catch(() => undefined);
        if (installed && currentLease && installed.activation.namespaceRevision !== coordination.authorityRevision()) {
          authorityRevoked(currentLease, coordination.authorityRevision());
        }
        if (prepareNamespace && !installed && !preparing && currentLease?.isOpen() && !stopped) {
          void refresh(currentLease, coordination.authorityRevision()).catch(() => {
            diagnostic("hostRecoveryFailed");
          });
        }
        if (topology.adoption === "automatic") void sweep();
        else if (recoveryPending) void recoverOwned().catch(() => undefined);
      }, 2_000);
      sweepTimer.unref();
    }
  };
  const requireCoordination = () => {
    const coordination = hostCurrent() && currentLease?.isOpen() === true && !stopped ? currentLease.coordination : undefined;
    if (coordination === undefined) throw new Error("Host coordination is unavailable.");
    return coordination;
  };
  const assertSessionsOpen = (): void => {
    if (stopped) {
      throw new Error(HOST_SESSIONS_STOPPED);
    }
    if (admission && !admission.isCurrent()) throw new Error("Host credential unavailable.");
    if (currentLease && !hostCurrent()) throw new Error("Host authority unavailable.");
  };

  const channelFromParams = (params: unknown): string | undefined => {
    if (typeof params !== "object" || params === null || !("channel" in params)) {
      return undefined;
    }
    const { channel } = params;
    return typeof channel === "string" ? channel : undefined;
  };

  const hostedAuthorization: SessionFactoryAuthorization | undefined = actualAuthorization === undefined
    ? undefined
    : Object.freeze({
        resolveWorkType: actualAuthorization.resolveWorkType.bind(actualAuthorization),
        usesRegistry: (registry: ReferenceAuthorizer) => capturedUsesRegistry?.(registry) === true,
        isReady: (expected: ResourceRef<"session">) => !isStopped() && capturedIsReady?.(expected) === true && !isStopped() && hostCurrent(),
        createSession: (params: unknown, caller: SessionCreationContext) => {
          assertSessionsOpen();
          return actualAuthorization.createSession(params, admission ? { ...caller, isCurrent: () => caller.isCurrent() && hostCurrent() } : caller);
        },
        getResource: (uri: string) => {
          assertSessionsOpen();
          return capturedGetResource?.(uri);
        },
        isSettling: (uri: string) => {
          assertSessionsOpen();
          return actualAuthorization.isSettling(uri);
        },
        disposeSession: async (expected: ResourceRef<"session">, admission?: () => boolean) => {
          assertSessionsOpen();
          const parsed = resourceRefSchema.parse(expected);
          if (parsed.kind !== "session") throw new Error("Invalid session resource.");
          const captured = Object.freeze({ ...parsed, kind: "session" as const });
          const current = actualAuthorization.getResource(captured.id);
          const currentAdmission = () => {
            const decision: unknown = admission?.() ?? (admission === undefined);
            if (decision !== true) {
              void Promise.resolve(decision).catch(() => undefined);
              return false;
            }
            return hostCurrent();
          };
          if (current === undefined) return actualAuthorization.disposeSession(captured, currentAdmission);
          if (!sameResource(current, captured)) return false;
          if (!sessions.durability) await work?.assertSessionDisposable(captured.id);
          return actualAuthorization.disposeSession(captured, currentAdmission);
        },
      });

  const hostedSessions: SessionsFactory = {
    ...(sessions.durability ? { durability: sessions.durability } : {}),
    ...(hostedAuthorization === undefined ? {} : { authorization: hostedAuthorization }),
    ...(sessions.managedTools === undefined ? {} : { managedTools: sessions.managedTools }),
    createSession: async (params: unknown): Promise<void> => {
      assertSessionsOpen();
      const channel = channelFromParams(params);
      // Mirror the AHP handler: an owner binding without a live record marks a
      // disposal still settling, and a create landing in the window would leave
      // an ownerless record behind once the settlement releases the binding.
      if (channel !== undefined && (actualAuthorization?.isSettling(channel) ?? (sessionOwners !== undefined && isSettlingSession(sessionOwners, sessions, channel)))) {
        return Promise.reject(new Error(HOST_SESSIONS_SETTLING));
      }
      return sessions.createSession(params);
    },
    getSessionSnapshot: (sessionUri: string) => sessions.getSessionSnapshot(sessionUri),
    getSessionToolManifest: (sessionUri: string) => sessions.getSessionToolManifest(sessionUri),
    listSessionSnapshots: () => sessions.listSessionSnapshots(),
    listSessions: (params) => {
      assertSessionsOpen();
      return sessions.listSessions(params);
    },
    disposeSession: async (params) => {
      assertSessionsOpen();
      const channel = channelFromParams(params);
      if (hostedAuthorization !== undefined && channel !== undefined) {
        const expected = actualAuthorization?.getResource(channel);
        if (expected === undefined) return sessions.disposeSession(params);
        await hostedAuthorization.disposeSession(expected);
        return;
      }
      if (work !== undefined && channel !== undefined) {
        await work.assertSessionDisposable(channel);
      }
      try {
        await sessions.disposeSession(params);
      } finally {
        // Mirror the AHP handler: the owner binding is released when the
        // record is removed, even when backend disposal fails.
        if (channel !== undefined) {
          sessionOwners?.unbind(channel);
        }
      }
    },
    getCurrentServerSeq: () => sessions.getCurrentServerSeq(),
    listAgents: () => sessions.listAgents(),
    dispatchAction: async (params) => {
      assertSessionsOpen();
      return sessions.dispatchAction(params);
    },
    onCatalogueNotification: (listener) => sessions.onCatalogueNotification(listener),
    onSessionEnvelope: (listener) => sessions.onSessionEnvelope(listener),
    dispose: () => sessions.dispose(),
  };

  const disposeAgentWork = async (): Promise<void> => {
    if (options.agentWork?.dispose === undefined) {
      return;
    }
    await options.agentWork.dispose();
  };

  let startup: Promise<AddressInfo> | undefined;
  let activating: Promise<void> | undefined;
  const performStop = async (): Promise<void> => {
    const failures: unknown[] = [];
    const attempt = async (cleanup: () => unknown): Promise<void> => {
      try {
        await cleanup();
      } catch (error) {
        failures.push(error);
      }
    };
    const retireAdmissions = attempt(() => sessions.managedTools?.admission.dispose());
    const retireOwners = attempt(() => sessionOwners?.clear());
    // Protected in-process callers must be cancelled synchronously too, before socket shutdown awaits.
    const earlyDisposal = actualAuthorization === undefined ? undefined : attempt(() => sessions.dispose());
    await attempt(() => relay?.stop());
    await attempt(() => transport.stop());
    await attempt(() => {
      binding.dispose();
    });
    await attempt(async () => {
      const { draining } = await binding.drainTools();
      if (draining > 0) throw new Error(`${String(draining)} unresolved provider or remote tool execution(s).`);
    });
    await (earlyDisposal ?? attempt(() => sessions.dispose()));
    // A late acquisition still releases itself, even if shutdown has already timed out.
    if (activating) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          failures.push(new Error("Host activation cleanup timed out after 5000 ms."));
          resolve();
        }, 5_000);
      });
      await Promise.race([activating.catch(() => undefined), timeout]);
      clearTimeout(timer);
    }
    if (lateReleaseFailure !== undefined) failures.push(lateReleaseFailure);
    await attempt(disposeAgentWork);
    await Promise.all([retireAdmissions, retireOwners]);
    const pendingDeliveries = router?.pendingDeliveries() ?? 0;
    if (pendingDeliveries > 0) failures.push(new Error(`${String(pendingDeliveries)} unresolved remote delivery settlement(s).`));
    if (failures.length > 0) {
      throw new AggregateError(failures, "AHP host shutdown failed");
    }
  };
  let shutdown: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (shutdown !== undefined) return shutdown;
    const completion = Promise.withResolvers<undefined>();
    shutdown = completion.promise;
    stopped = true;
    phase = "stopped";
    activation.abort();
    clearInterval(sweepTimer);
    clearTimeout(credentialTimer);
    stopEvents?.();
    hostEventListeners.clear();
    router?.close();
    hostedWork?.close();
    void performStop().then(() => {
      completion.resolve(undefined);
    }, completion.reject);
    return shutdown;
  };

  return {
    work: hostedWork?.service,
    get workMethods() {
      return Object.freeze(Object.keys(binding.handlers).filter((method) => method.startsWith("x-ahp/work/")
        && (currentLease?.workEvents || (method !== "x-ahp/work/subscribe" && method !== "x-ahp/work/unsubscribe"))));
    },
    prepareResourceWork: hostedWork?.prepareResourceWork,
    workConfiguration: hostedWork?.configuration,
    setAgentEnabled: hostedWork && (async (agentId, enabled) => {
      assertSessionsOpen();
      return agents.setEnabled(agentId, enabled);
    }),
    toolExecutionStats: binding.toolStats.bind(binding),
    sessions: hostedSessions,
    start: (): Promise<AddressInfo> => {
      if (stopped) return Promise.reject(new Error(HOST_STOPPED));
      if (startup) return startup;
      startup = Promise.resolve().then(async () => {
        if (isStopped()) throw new Error(HOST_STOPPED);
        // Ownership, recovery and work services complete before this instance reports ready.
        const activate = async (): Promise<void> => {
          if (sessions.durability) await sessions.durability.start(() => {
            if (admission && !admission.isCurrent()) diagnostic("hostCredentialExpired");
            void stop().catch(() => undefined);
          });
          if (isStopped()) throw new Error(HOST_STOPPED);
          await hostedWork?.start();
          if (isStopped()) throw new Error(HOST_STOPPED);
          await relay?.start();
          if (isStopped()) throw new Error(HOST_STOPPED);
          watchCoordination();
          clearTimeout(credentialTimer);
          watchCredential();
          if (isStopped()) throw new Error(HOST_STOPPED);
          if (!drainStarted) phase = "active";
          void router?.prime().catch(() => undefined);
          if (topology !== undefined && phase === "active") diagnostic("hostActive");
          if (topology?.adoption === "automatic") void sweep();
        };
        try {
          if (!drainStarted) phase = "starting";
          if (topology?.standby === true) {
            // A replica is observable before it owns anything: the listener answers
            // probes and refuses protocol traffic until activation finishes.
            const address = await transport.start();
            if (isStopped()) throw new Error(HOST_STOPPED);
            activating = activate();
            void activating.catch(() => {
              if (isStopped()) return;
              diagnostic("lifecycleFailed");
              void stop().catch(() => undefined);
            });
            return address;
          }
          activating = activate();
          await activating;
          return await transport.start();
        } catch (error) {
          diagnostic("lifecycleFailed");
          try {
            await stop();
          } catch (cleanupError) {
            if (error instanceof Error && error.cause === undefined) {
              try {
                Object.defineProperty(error, "cause", { value: cleanupError, configurable: true });
              } catch { /* The original failure may be immutable. */ }
            }
          }
          throw error;
        }
      });
      return startup;
    },
    stop,
    status: () => Object.freeze({
      mode: topology?.mode ?? "single", phase, ready: isReady(), retainedBytes: retainedCapacity.bytes(),
      ...(topology === undefined ? {} : { hostId: topology.hostId, namespaceId: topology.namespaceId, instanceId: topology.instanceId }),
      ...(currentLease?.coordination === undefined ? {} : { generation: currentLease.coordination.generation, authorityRevision: currentLease.coordination.authorityRevision() }),
      ...(currentLease === undefined ? {} : { epoch: currentLease.epoch }),
    }),
    drain(input) {
      if (draining !== undefined) return draining;
      if (stopped) return stop();
      const deadlineMs = input?.handOverDeadlineMs ?? 20_000;
      if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 300_000) return Promise.reject(new TypeError("Invalid hand-over deadline."));
      drainStarted = true;
      draining = (async () => {
        const deadline = performance.now() + deadlineMs;
        // Unready first: new connections are refused while admitted work settles.
        phase = "draining";
        const coordination = currentLease?.coordination;
        await coordination?.setRole("draining").catch(() => undefined);
        const durable = sessions.durability;
        if (durable !== undefined && topology?.shared === true && coordination && (input?.transferTo !== undefined || input?.handOver !== false)) {
          const current = () => !stopped && hostCurrent() && currentLease?.isOpen() === true && currentLease.coordination === coordination;
          try {
            if (input?.transferTo !== undefined) {
              for (const snapshot of sessions.listSessionSnapshots()) {
                if (!current()) break;
                await durable.transfer(snapshot.resource, input.transferTo).catch(() => {
                  diagnostic("hostRecoveryFailed");
                });
              }
            } else if (current()) {
              const members = (await coordination.members()).filter((member) => member.hostId !== topology.hostId
                && member.role === "active" && admission?.allows(member.hostId, "serve") !== false);
              let after: string | undefined;
              let nextTarget = 0;
              while (current() && performance.now() < deadline) {
                const page = await coordination.listOwned(after);
                if (page.length === 0) break;
                for (const session of page) {
                  if (!current() || performance.now() >= deadline) break;
                  after = session.ref.instanceId;
                  const eligible = members.filter((member) => Array.isArray(member.capabilities.providers) && member.capabilities.providers.includes(session.providerId));
                  const target = eligible.length ? eligible[nextTarget++ % eligible.length]?.hostId : undefined;
                  if (target === undefined) continue;
                  await durable.transfer(session.ref.id, target).catch(() => {
                    diagnostic("hostRecoveryFailed");
                  });
                }
                if (page.length < 64) break;
              }
            }
          } catch {
            diagnostic("hostRecoveryFailed");
          }
        }
        return stop();
      })();
      return draining;
    },
    members: async () => requireCoordination().members(),
    async transferSession(sessionUri, toHostId) {
      const durable = sessions.durability;
      if (durable === undefined || topology?.shared !== true) throw new Error("Session transfer requires a distributed host.");
      requireCoordination();
      // Trusted policy decides who may own sessions. The store decides whether that member is fit right now.
      if (admission?.allows(toHostId, "serve") === false) throw new Error("That host is not permitted to serve sessions.");
      try {
        await durable.transfer(sessionUri, toHostId);
      } catch (error) {
        // After a refusal that withdrew nothing there is nothing to restore. Otherwise the session may be
        // owned here and served nowhere: a restoration that fails now is retried by the reconciliation timer.
        if (sessions.getSessionSnapshot(sessionUri) === undefined) await recoverOwned().catch(() => undefined);
        throw error;
      }
    },
    async adoptSessions(fromHostId) {
      if (topology?.shared !== true || admission?.allows(topology.hostId, "adopt") === false) throw new Error("Session adoption is not permitted for this host.");
      const adopted = await adoptAll(requireCoordination(), fromHostId);
      await recoverOwned();
      return adopted;
    },
    revokeNamespaceAuthority: async () => requireCoordination().revokeAuthority(),
    onHostEvent(listener) {
      hostEventListeners.add(listener);
      return () => {
        hostEventListeners.delete(listener);
      };
    },
    routingStats: () => router?.stats() ?? { connections: 0, links: 0, pending: 0, held: 0 },
  };
};
