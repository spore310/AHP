import assert from "node:assert/strict";
import { z } from "zod";
import { createLegacyConnectionIdentityAdapter, type ConnectionAuthenticator } from "@agents";
import { createExamplePolicyAdmission, createInMemoryEchoRegistration } from "@application";
import { createReferenceAuthorizer, createResourceOperations, type ExecutorRevision, type PolicyActorRef,
  type ResourceRef, type SecurityComposition, type TrustedRequestContext } from "@authorization";
import { createPersistence, type ReplaceData } from "@persistence";
import { createSessionConfig, createSessionTypeCatalogue, defineApplicationSession, ToolAccessLevel, type ProviderSessionInput, type SessionBackend, type SessionResourceLifecycle } from "@sessions";
import { mockProvider } from "@sessions/mock";
import { createApprovedArtifactSource, createToolResultProjection, type ChallengeAdapter } from "@tool/execution";
import { createToolAdmission } from "@tool/policy";
import { createPolicyFactory, type PolicyDefinitionBase, type PolicyOperation } from "@authorization/policies";
import { type ToolExecutionBinding } from "@tool/policy/binding";
import { createToolCatalogue, defineToolContract, type ToolContractDefinition } from "@tool";
import { createAHPServer, type AHPServerHandle, type HostTopologyOptions } from "@host";
import type { ConnectionFence } from "@websocket";
import { replacementSchema } from "@work/helpers/protocol/schemas";
import type { WorkExecutionRef } from "@work";
import { createExamplePersistence } from "./persistence";

export const channel = "ahp-session:/review";
export const reviewWorkerKey = "review-worker-v1";
export const backupWorker = { domainId: "demo", subject: "backup", actorAgentId: "backup-agent", agentKey: "backup-worker-v1" } as const;
const reviewActorId = "review-agent";
const domainId = "demo";
const sessionType = { key: "example.review", version: 1 };
const policy = { id: "example.review-access", revision: 1 };
const providerPolicy = { id: "example.review-provider", revision: 1 };
const challengePolicy = { id: "example.review-challenge", revision: 1 };
const activationPolicy = { id: "example.review-activation", revision: 1 };
const projectionPolicy = { id: "example.review-projection", revision: 1 };
const workPolicy = { id: "example.review-work", revision: 1 };
const submitPolicy = { id: "example.review-submit", revision: 1 };
const operations = ["discover", "invoke", "advertise", "execute", "propose", "approve", "publish"] as const;
const roles = {
  "senior": ["discover", "invoke", "advertise", "execute", "propose", "publish", "activate", "project", "work-read", "work-manage"],
  "junior": ["discover", "invoke", "advertise", "execute"],
  "backup": ["work-execute"],
  "pm": ["discover", "approve"],
  "observer": ["discover"],
  "host-action": ["execute"],
};
export type Subject = Exclude<keyof typeof roles, "host-action">;

export function actorFor(subject: keyof typeof roles): PolicyActorRef {
  const principal = { domainId, subject };
  if (subject === "backup") return { kind: "agent", principal, agentId: backupWorker.actorAgentId };
  return subject === "junior" ? { kind: "agent", principal, agentId: reviewActorId } : { kind: "user", principal };
}

function rule(role: string, reveal = false) {
  return { actor: { mode: "roles" as const, actors: { user: { anyOf: [role] }, agent: { anyOf: [role] } } }, ...(reveal ? { reveal } : {}) };
}

const definitions = [
  { ...submitPolicy, challenge: { required: false }, operations: { invoke: rule("submit-review") } },
  { ...workPolicy, challenge: { required: false }, operations: { discover: rule("work-read", true),
    execute: rule("work-execute"), invoke: rule("work-manage"), publish: rule("work-manage") } },
  { ...policy, challenge: { required: false }, operations: Object.fromEntries(operations.map((name) => [name, rule(name, name === "discover")])) },
  { ...challengePolicy, challenge: { required: true }, operations: { invoke: rule("invoke") } },
  { ...activationPolicy, challenge: { required: false }, operations: { publish: rule("activate") } },
  { ...projectionPolicy, challenge: { required: false }, operations: { invoke: rule("project") } },
] satisfies readonly PolicyDefinitionBase[];

const provider = { ...providerPolicy, challenge: { required: false }, operations: Object.fromEntries(operations.map((name) => [name,
  { actor: { mode: "direct-grant", actors: ["user", "agent"] },
    ...(name === "discover" ? { reveal: true } : {}), ...(name === "invoke" ? { requiredPermissions: ["review-provider-consent"] } : {}) }])),
} satisfies PolicyDefinitionBase;

export const clientTool = defineToolContract({ id: "10000000-0000-4000-8000-000000000001", key: "review.inspect", version: 1,
  name: "inspect", schemaDialect: "draft-07", inputSchema: { type: "object", properties: {}, additionalProperties: false },
  outputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } });
const clientImplementation = { location: "client", suppliedBy: "client", implementation: "client-owned", implementationId: "review.inspect.local" } as const;

export function selector(definition: ToolContractDefinition) {
  const { id, key, version } = definition;
  return { id, key, version };
}

const proof = "demo-approval";
const challenge: ChallengeAdapter = {
  begin: ({ callId }) => ({ continuationId: callId, expiresAt: new Date(Date.now() + 30_000).toISOString(), presentation: { kind: "wait" } }),
  verify: ({ continuationId, proofRef }) => proofRef === proof
    ? { status: "verified", continuationId }
    : { status: "denied", code: "demo-approval-required" },
};
export const demoProof = proof;

/** Compose one real public host. All credentials, data, and adapters here are local examples. */
export function createReviewHost(mode: "direct" | "namespace", lifecycle?: {
  readonly durability: NonNullable<import("@sessions").SessionsFactoryOptions["durability"]>;
  readonly provider: import("@sessions").SessionProvider;
  readonly restoration?: import("@sessions").SessionTypePolicyRegistration["restoration"];
  readonly persistence?: import("@persistence").PersistenceProvider;
  readonly nativeWrites?: import("@websocket").NativeSessionWrites;
  readonly initialAuthority?: import("@websocket/helpers/security").InitialAuthoritySource;
  readonly reviewSubjects?: (sourceRevision: string) => Promise<readonly string[] | undefined>;
  readonly onDiagnostic?: (event: string) => void;
  /** Optional test capacity for the example reference authorizer. */
  readonly authzCaps?: number;
  readonly chatProjection?: import("@work").WorkChatProjectionOptions;
  readonly capacityDemo?: { readonly leaseMs: number; readonly configuration: import("@agents").AgentWorkConfig };
  /** Logical host identity, application namespace and multi-host mode. */
  readonly topology?: HostTopologyOptions;
  readonly listen?: { readonly host: string; readonly port: number };
  /** Application policy for multi-host runs: every review session grants the demo roles wherever it is created or restored. */
  readonly autoGrant?: boolean;
}) {
  const { admitted, namespaces } = createExamplePolicyAdmission(mode, definitions);
  const rules = { admitted, mandatory: [providerPolicy] };
  const policies = createPolicyFactory({ policies: [...definitions, provider], namespaces,
    bindings: [{ sessionType, providerId: mockProvider.providerId, ...rules }] });
  let providerAllowsInvoke = true;
  const registry = createReferenceAuthorizer({ policies, now: Date.now,
    ...(lifecycle?.authzCaps === undefined ? {} : { caps: { maxResources: lifecycle.authzCaps, maxBindings: lifecycle.authzCaps } }),
    permissionEvaluators: { "review-provider-consent": () => providerAllowsInvoke ? "allow" : "deny" } });
  const admission = createToolAdmission({ registry, policies, activationPolicies: [activationPolicy] });
  const persistence = createPersistence(lifecycle?.persistence ?? createExamplePersistence().provider);
  const bytes = new TextEncoder().encode("example review artifact");
  const artifacts = createApprovedArtifactSource({ approve: ({ descriptor }) => descriptor.publisherId === "demo-publisher", read: () => bytes });
  const serverTool = createInMemoryEchoRegistration();
  const allTools = [clientTool, serverTool.definition];
  for (const tool of allTools) registry.installTool(tool);
  const schema = { type: "object", properties: {} } as const;
  let reviewSubjects: ReadonlySet<string> | undefined = lifecycle?.reviewSubjects ? new Set() : undefined;
  const reviewEnabled = (subject: string): boolean => subject === "host-action" || !reviewSubjects || reviewSubjects.has(subject);
  const type = defineApplicationSession({ ...sessionType, id: "20000000-0000-4000-8000-000000000001", providerId: mockProvider.providerId,
    work: [{ kind: "code.review", maxAttempts: 3 }],
    configSchema: schema, config: createSessionConfig({ schema, parser: z.object({}).strict() }),
    tools: allTools.map((ref) => ({ ref, access: ToolAccessLevel.Standard })), policy: { rules,
      work: { operations: {
        submit: { purpose: "invoke", policies: [workPolicy, submitPolicy] }, read: { purpose: "discover", policies: [workPolicy] },
        cancel: { purpose: "invoke", policies: [workPolicy] }, updateData: { purpose: "invoke", policies: [workPolicy] },
        claim: { purpose: "execute", policies: [workPolicy] }, renew: { purpose: "execute", policies: [workPolicy] },
        complete: { purpose: "execute", policies: [workPolicy] }, fail: { purpose: "execute", policies: [workPolicy] },
        announce: { purpose: "publish", policies: [workPolicy] },
      } },
      ...(lifecycle?.restoration
        ? { restoration: lifecycle.restoration }
        : lifecycle?.autoGrant
          ? { restoration: { prepare: ({ session }) => {
              // A restoring host derives fresh grants from current application policy. Nothing is copied from the previous owner.
              const basis = reviewSubjects;
              granted.set(session.ref.instanceId, session.ref);
              return Promise.resolve({ bindings: grantsFor(session.ref), isCurrent: () => basis === reviewSubjects });
            } } }
          : {}),
      creation: { capability: { key: "example.create-review", revision: 1 }, prepare: ({ request }) => Promise.resolve(
        request.caller.actor.principal.subject === "senior" && reviewEnabled("senior")
          ? { effect: "allow", request, bootstrap: { kind: "none" }, validUntil: Date.now() + 30_000, isCurrent: () => true, release: () => undefined }
          : { effect: "deny", release: () => undefined },
      ) } } });

  const granted = new Map<string, ResourceRef<"session">>();
  const grantId = (resource: ResourceRef<"session">, label: string) => resource.id === channel ? label : label + "-" + resource.instanceId;
  const grantTemplates = (resource: ResourceRef<"session">) => {
    const id = (label: string) => grantId(resource, label);
    return [
      ...(Object.entries(roles) as [keyof typeof roles, string[]][]).map(([subject, scopedRoles]) => ({
        id: id("demo-" + subject), actor: actorFor(subject), scope: resource, roles: scopedRoles,
        policies: [policy, providerPolicy, challengePolicy, projectionPolicy, activationPolicy, workPolicy], revision: 1,
        authority: subject === "junior"
          ? { kind: "delegation" as const, issuer: actorFor("senior"), parentGrantId: id("demo-senior") }
          : { kind: "host-policy" as const, policy },
      })),
      { id: id("demo-junior-work"), scope: resource, actor: actorFor("junior"), roles: ["work-execute"],
        policies: [workPolicy], revision: 1, authority: { kind: "host-policy" as const, policy: workPolicy } },
      { id: id("demo-pm-submit"), scope: resource, actor: actorFor("pm"), roles: ["submit-review"],
        policies: [submitPolicy], revision: 1, authority: { kind: "host-policy" as const, policy: submitPolicy } },
    ];
  };
  const availableGrant = (grant: ReturnType<typeof grantTemplates>[number]) => reviewEnabled(grant.actor.principal.subject)
    && (grant.authority.kind !== "delegation" || reviewEnabled(grant.authority.issuer.principal.subject));
  const grantsFor = (resource: ResourceRef<"session">) => grantTemplates(resource).filter(availableGrant);
  const authenticator: ConnectionAuthenticator = { authenticate: ({ headers }) => {
    const token = headers["sec-websocket-protocol"];
    const subject = typeof token === "string" && token.startsWith("demo-") ? token.slice(5) : "";
    return Promise.resolve(subject !== "host-action" && (subject !== "backup" || lifecycle?.capacityDemo) && Object.hasOwn(roles, subject) ? { subject } : undefined);
  } };
  const composition: SecurityComposition = {
    identity: createLegacyConnectionIdentityAdapter({ authenticator, domainId }),
    actors: { resolve: ({ principal, connectionId, authRevision }) => Promise.resolve({ actor: actorFor(principal.subject as Subject),
      connectionId, authRevision, ...(["junior", "backup"].includes(principal.subject) ? { agentGeneration: 1, delegationRef: "demo-" + principal.subject + "-delegation" } : {}) }) },
    bindings: { read: () => Promise.resolve([]) },
    resources: { resolve: () => Promise.reject(new Error("No initial scope needed.")) },
    freshness: { current: () => Promise.resolve({ domainId, revision: 1, invalidated: false }), invalidate: () => Promise.resolve() },
    policies: { evaluate: () => Promise.resolve({ effect: "deny", code: "use-canonical-registry" }) },
    grants: { prepare: () => Promise.reject(new Error("Use example host grants.")), commit: () => {
      throw new Error("Use example host grants.");
    }, rollback: () => undefined, revoke: () => Promise.resolve() },
  };

  const executorContext: TrustedRequestContext = { actor: actorFor("host-action"), connectionId: "example-local-executor", authRevision: "demo" };
  const connections = new Map<string, { readonly context: TrustedRequestContext; readonly fence: ConnectionFence }>();
  let origin: ResourceRef<"session">;
  const routeFor = (resource: ResourceRef) => ({ route: { origin: resource, targets: [resource] } });
  const liveResource = (ref: ResourceRef): boolean => host.sessions.authorization?.getResource(ref.id)?.instanceId === ref.instanceId;
  const ports = new Map<string, SessionResourceLifecycle>();
  const rememberPort = (start: (input: ProviderSessionInput) => Promise<SessionBackend>) => async (input: ProviderSessionInput): Promise<SessionBackend> => {
    const backend = await start(input);
    const { session, resources: port } = input;
    if (!session || !port) return backend;
    ports.set(session.instanceId, port);
    return { ...backend, async dispose() {
      if (ports.get(session.instanceId) === port) ports.delete(session.instanceId);
      await backend.dispose();
    } };
  };
  const configured = lifecycle?.provider ?? mockProvider;
  const reviewProvider = { ...configured, startSession: rememberPort(configured.startSession.bind(configured)),
    ...(configured.restoreSession && { restoreSession: rememberPort(configured.restoreSession.bind(configured)) }) };
  let projectionSeq = 0;
  const resources = createResourceOperations({ registry, policies,
    prepareWork: (...args) => {
      if (!host.prepareResourceWork) return Promise.reject(new Error("Work-scoped resources unavailable."));
      return host.prepareResourceWork(...args);
    },
    kinds: [{ kind: "session", resolve: ({ id }) => host.sessions.authorization?.getResource(id), current: liveResource, fence: liveResource }],
    types: [{ kind: "session", type: sessionType, providerId: mockProvider.providerId, operations: [
      { name: "replace-review-data", purpose: "invoke", policies: [policy],
        validate: (payload) => replacementSchema.safeParse(payload).success,
        async commitDurable(payload, request, admit) {
          const port = ports.get(request.target.instanceId);
          if (!port) return false;
          const result = await port.replaceData(request.target, replacementSchema.parse(payload), admit);
          return result.status === "updated";
        } },
      { name: "title", purpose: "invoke", policies: [projectionPolicy],
        validate: (payload) => typeof payload === "object" && payload !== null && "value" in payload && typeof payload.value === "string",
        async commitDurable(payload, request, admissionCheck) {
          if (typeof payload !== "object" || payload === null || !("value" in payload) || typeof payload.value !== "string") return false;
          projectionSeq += 1;
          const envelope = await host.sessions.dispatchAction({ channel: request.target.id, clientId: "demo-projector", clientSeq: projectionSeq,
            action: { type: "session/titleChanged", title: payload.value }, admission: admissionCheck });
          return envelope.rejectionReason === undefined;
        } }] }],
  });
  const projection = createToolResultProjection({ resources, project: (output, context) => context.contract.id === serverTool.definition.id
    ? { target: context.resources.origin, operation: "title", payload: output }
    : undefined });
  const dispatcher = { challenge: { adapter: challenge }, projection };

  const catalogue = createSessionTypeCatalogue({ tools: createToolCatalogue({ definitions: allTools }), types: [type.registration] });
  const nativeWrites = lifecycle?.nativeWrites;
  const host: AHPServerHandle = createAHPServer({ host: lifecycle?.listen?.host ?? "127.0.0.1", port: lifecycle?.listen?.port ?? 0,
    ...(lifecycle?.onDiagnostic && { onDiagnostic: ({ event }) => lifecycle.onDiagnostic?.(event) }),
    ...(lifecycle?.topology ? { topology: lifecycle.topology } : {}),
    ...(nativeWrites
      ? { nativeWrites: { ...nativeWrites,
          admit: (input) => reviewEnabled(input.context.actor.principal.subject) && nativeWrites.admit(input) } }
      : {}),
    sessions: { ...(lifecycle ? { durability: lifecycle.durability } : {}), providers: [reviewProvider], creationSecurity: { registry, policies }, toolAdmission: admission,
      application: { catalogue, defaultType: sessionType } },
    protectedViews: { registry, policies, admitted: [policy], resolve: ({ resource }) => routeFor(resource) },
    toolExecution: { registry, policies, dispatcher, artifacts, resolve: ({ origin: resource }) => routeFor(resource),
      registrations: [{ definition: clientTool, source: { id: "demo-client", revision: 1 }, revision: 1, implementation: clientImplementation }] },
    serverToolExecution: { registry, policies, dispatcher, resolve: ({ origin: resource }) => routeFor(resource), registrations: [serverTool],
      executor: { context: executorContext, generation: 1, current: () => true, fence: () => true } },
    agentWork: { registrations: persistence.registrations, work: persistence.work, allowedKinds: new Set(["code.review"]),
      ...(lifecycle?.chatProjection && { chatProjection: lifecycle.chatProjection }),
      ...lifecycle?.capacityDemo,
      agentMappings: [{ domainId, subject: "junior", actorAgentId: reviewActorId, agentKey: reviewWorkerKey }, ...(lifecycle?.capacityDemo ? [backupWorker] : [])],
      ceiling: { admitted: { policies: [workPolicy, submitPolicy], namespaces: [] }, mandatory: [providerPolicy] }, dispose: () => persistence.dispose() },
    security: { composition, workDomainId: domainId, initialAuthority: {
      // The in-memory demo has a fixed service admission policy. Session permissions still use the registry.
      async prepareNamespace(activation, signal) {
        const source = lifecycle?.initialAuthority;
        if (!source?.prepareNamespace) return { activation, sourceRevision: "demo-service-1", immutableSource: true, install: () => true,
          confirm: (context) => Promise.resolve(context.actor.principal.domainId === domainId && Object.hasOwn(roles, context.actor.principal.subject)) };
        const prepared = await source.prepareNamespace(activation, signal);
        if (!prepared || !lifecycle?.reviewSubjects) return prepared;
        const subjects = await lifecycle.reviewSubjects(prepared.sourceRevision);
        if (!subjects || signal.aborted) return undefined;
        const next = new Set(subjects);
        return { ...prepared, install() {
          if (!prepared.install()) return false;
          reviewSubjects = next;
          for (const [id, resource] of granted) {
            if (!registry.owner(resource)) {
              granted.delete(id);
              continue;
            }
            for (const grant of grantTemplates(resource)) {
              if (!availableGrant(grant)) registry.removeBinding({ bindingId: grant.id, scope: resource, revision: grant.revision });
            }
          }
          return true;
        } };
      },
      async prepare(input) {
        const { context, fence } = input;
        const seed = await lifecycle?.initialAuthority?.prepare(input) ?? { scopes: [], allowGlobalSequence: true, validUntil: Date.now() + 60_000,
          signal: input.signal, isCurrent: () => true, release() {} };
        connections.set(context.connectionId, { context, fence });
        return { ...seed, isCurrent: () => connections.has(context.connectionId) && seed.isCurrent(), release() {
          connections.delete(context.connectionId);
          seed.release();
        } };
      } } },
  });

  const assignment = (subject: keyof typeof roles, definition: ToolContractDefinition) => ({ resource: origin, route: routeFor(origin).route,
    recipient: actorFor(subject), contract: selector(definition), bindingId: "demo-" + subject });
  const allowTool = (subject: keyof typeof roles, definition: ToolContractDefinition, purposes: readonly PolicyOperation[], needsChallenge = false): void => {
    for (const purpose of purposes) registry.installToolAssignment({ ...assignment(subject, definition), operation: purpose,
      policyRef: purpose === "invoke" && needsChallenge ? challengePolicy : policy });
  };
  const allowExecutor = (subject: keyof typeof roles, definition: ToolContractDefinition, executor: ExecutorRevision, implementation: ToolExecutionBinding): void => {
    registry.installExecutorAssignment({ ...assignment(subject, definition), operation: "execute", policyRef: policy, executor, implementation });
  };
  const connection = (subject: Subject) => {
    const found = [...connections.values()].find(({ context }) => context.actor.principal.subject === subject);
    assert.ok(found, "Expected a live example connection");
    return found;
  };
  const allowClientExecutor = (subject: Subject, definition: ToolContractDefinition, implementation: ToolExecutionBinding = clientImplementation, registrationRevision = 1): void => {
    const { context, fence } = connection(subject);
    allowExecutor(subject, definition, { actor: context.actor, connectionId: fence.connectionId, generation: fence.connectionGeneration, registrationRevision }, implementation);
  };
  const provision = async (workingDirectories?: readonly string[], sessionId = channel): Promise<void> => {
    const authorization = host.sessions.authorization;
    assert.ok(authorization);
    const context: TrustedRequestContext = { actor: actorFor("senior"), connectionId: "demo-session-setup", authRevision: "demo" };
    await authorization.createSession({ channel: sessionId, ...(workingDirectories ? { workingDirectories } : {}) }, { context, connectionId: context.connectionId, connectionGeneration: 1,
      validUntil: Date.now() + 30_000, signal: new AbortController().signal, isCurrent: () => true });
    const resource = authorization.getResource(sessionId);
    assert.ok(resource);
    if (sessionId === channel) origin = resource;
    if (!granted.has(resource.instanceId)) {
      granted.set(resource.instanceId, resource);
      for (const grant of grantsFor(resource)) registry.installBinding(grant);
    }
    if (sessionId !== channel) return;
    allowTool("senior", clientTool, ["discover", "invoke"], true);
    allowTool("junior", clientTool, ["discover", "invoke", "advertise"], true);
    allowTool("pm", clientTool, ["discover"]);
    allowTool("senior", serverTool.definition, ["discover", "invoke"]);
    allowExecutor("host-action", serverTool.definition, { actor: executorContext.actor, connectionId: executorContext.connectionId, generation: 1,
      registrationRevision: serverTool.revision }, serverTool.implementation);
  };

  if (lifecycle?.autoGrant) host.sessions.onCatalogueNotification((notification) => {
    if (notification.method !== "root/sessionAdded") return;
    const resource = host.sessions.authorization?.getResource(notification.params.summary.resource);
    if (!resource || granted.has(resource.instanceId)) return;
    granted.set(resource.instanceId, resource);
    for (const grant of grantsFor(resource)) registry.installBinding(grant);
  });

  return { host, catalogue, artifacts, bytes, serverTool, connection, provision, registry, allowTool, allowClientExecutor,
    removeReviewBinding(resource: ResourceRef<"session">, subject: "pm" | "observer") {
      return registry.removeBinding({ bindingId: grantId(resource, `demo-${subject}`), scope: resource, revision: 1 });
    },
    async createReviewChat(id: string, driver: { key: string; version: number }) {
      const port = ports.get(origin.instanceId);
      assert.ok(port);
      const chat = await port.create({ kind: "chat", id, driver, parent: origin, grantParent: origin });
      for (const subject of ["senior", "observer"] as const) registry.installBinding({
        id: "chat-" + chat.instanceId + "-" + subject, actor: actorFor(subject), scope: chat, roles: roles[subject],
        policies: [policy, providerPolicy, workPolicy], revision: 1, authority: { kind: "host-policy", policy },
      });
      return chat;
    },
    async replaceReviewData(actor: TrustedRequestContext, work: WorkExecutionRef, change: ReplaceData) {
      const { ticket } = resources.authorize({ actor, target: origin, route: routeFor(origin).route, operation: "replace-review-data",
        payload: change, signal: new AbortController().signal, work });
      const approved = await ticket;
      return approved !== undefined && resources.commitDurable(approved, ({ decisions }) => registry.validateAuthorityCohort([], decisions));
    },
    async juniorHasWorkGrant() {
      const { context } = connection("junior");
      const proof = await registry.evaluate({ actor: context, operation: "execute", bindingId: "demo-junior-work",
        policyRef: workPolicy, scope: origin, route: routeFor(origin).route });
      return proof.decision.effect === "allow" && !proof.decision.challengeRequired && registry.matches(proof.stamp, context);
    },
    revokeJuniorWork: () => registry.removeBinding({ bindingId: "demo-junior-work", scope: origin, revision: 1 }),
    origin: () => origin, consent: (allow: boolean): void => { providerAllowsInvoke = allow; },
    stop: async (): Promise<void> => {
      resources.dispose();
      await host.stop();
    },
  };
}
