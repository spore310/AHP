import { ACTION_TYPE_SESSION_READY, ACTION_TYPE_SESSION_META_CHANGED, ACTION_TYPE_SESSION_SERVER_TOOLS_CHANGED, ACTION_TYPE_SESSION_ACTIVE_CLIENT_SET, ACTION_TYPE_SESSION_ACTIVE_CLIENT_REMOVED, ACTION_TYPE_SESSION_TITLE_CHANGED, ACTION_TYPE_SESSION_IS_READ_CHANGED, ACTION_TYPE_SESSION_IS_ARCHIVED_CHANGED, ACTION_TYPE_SESSION_CREATION_FAILED } from "@sessions/constants";
import { randomUUID } from "node:crypto";
import type { SessionAction, SessionActiveClient, SessionState, SessionSummary, Snapshot } from "@microsoft/agent-host-protocol";
import { z } from "zod";
import { policyRefSchema } from "@authorization";
import type { LocalDecisionStamp, ResourceRef } from "@authorization";
import { sameResource } from "@authorization/helpers/context";
import { captureValue } from "@jsonrpc/value";
import { RpcError } from "@jsonrpc";
import { JsonRpcErrorCodes } from "@microsoft/agent-host-protocol";
import type { ResourceAuthorizationRoute } from "@authorization";
import type { ResourceViewCatalogue, ResourceViewOptions, ResourceViewProof, ResourceViewRecipient, ResourceViewRecord, ResourceViewSource } from "./types";
import type { SessionRecord } from "@sessions/types";
import { buildSessionSummary } from "@sessions/helpers/summary/helpers";

/** Exact canonical inputs to root-row projection and authorization selection, not an authorization proof. */
export function rowFingerprint(record: ResourceViewRecord, session: SessionRecord): string {
  return fingerprintSummary(record, buildSessionSummary(session));
}

function fingerprintSummary(record: ResourceViewRecord, summary: SessionSummary): string {
  const identity = ({ domainId, kind, id, instanceId }: ResourceRef) => ({ domainId, kind, id, instanceId });
  const { key, version } = record.sessionType;
  return JSON.stringify({ resource: identity(record.resource), session: identity(record.session ?? record.resource), sessionType: { key, version },
    providerId: record.providerId, summary }, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
  });
}

const exact = (value: unknown): boolean => {
  if (value !== true) void Promise.resolve(value).catch(() => undefined);
  return value === true;
};
const deny = (): never => {
  throw new Error("Protected view unavailable");
};
export class ResourceViewDenied extends Error {}
export class ResourceViewListError extends RpcError {
  constructor(reason: "cursor" | "budget") {
    super(JsonRpcErrorCodes.InvalidParams, reason === "cursor" ? "Cursor expired" : "List budget exceeded; use an explicit limit");
  }
}
export class SupersededCatalogue extends Error {
  constructor() { super("Protected view unavailable"); }
}
const limits = { maxBytes: 2 * 1024 * 1024, maxDepth: 64, maxKeys: 131072 };
const capture = <T>(value: T): T => captureValue(value, limits).value as T;
const clientView = (client: SessionActiveClient): SessionActiveClient => ({ clientId: client.clientId,
  ...(client.displayName === undefined ? {} : { displayName: client.displayName }), tools: [] });

/** Structured metadata projection only. Authored text is covered by resource read permission. */
export function projectSessionView(state: SessionState): SessionState {
  const projected = structuredClone(state);
  projected.activeClients = projected.activeClients.map(clientView);
  if (projected.serverTools !== undefined) projected.serverTools = [];
  if (projected._meta !== undefined) projected._meta = {};
  if (projected.customizations !== undefined) projected.customizations = [];
  if (projected.creationError !== undefined) projected.creationError = { errorType: "creationFailed", message: "Session creation failed" };
  return projected;
}

/** Whitelist native transitions whose projected reducer semantics have been established. */
export function projectSessionViewAction(action: SessionAction): SessionAction {
  switch (action.type) {
    case ACTION_TYPE_SESSION_ACTIVE_CLIENT_SET: return { type: action.type, activeClient: clientView(action.activeClient) };
    case ACTION_TYPE_SESSION_ACTIVE_CLIENT_REMOVED: return { type: action.type, clientId: action.clientId };
    case ACTION_TYPE_SESSION_SERVER_TOOLS_CHANGED: return { type: action.type, tools: [] };
    case ACTION_TYPE_SESSION_META_CHANGED: return { type: action.type, _meta: {} };
    case ACTION_TYPE_SESSION_READY: return { type: action.type };
    case ACTION_TYPE_SESSION_CREATION_FAILED: return { type: action.type, error: { errorType: "creationFailed", message: "Session creation failed" } };
    case ACTION_TYPE_SESSION_TITLE_CHANGED: return { type: action.type, title: action.title };
    case ACTION_TYPE_SESSION_IS_READ_CHANGED: return { type: action.type, isRead: action.isRead };
    case ACTION_TYPE_SESSION_IS_ARCHIVED_CHANGED: return { type: action.type, isArchived: action.isArchived };
    default: return deny();
  }
}

/** One canonical policy path for native resource reads and embedding projections. */
export function createResourceViews(options: ResourceViewOptions, source: ResourceViewSource) {
  const registry = options.registry;
  const policies = options.policies;
  if (!exact(registry.usesPolicyFactory(policies)) || options.admitted.length < 1 || options.admitted.length > 128) throw new TypeError("Invalid resource view authority");
  const admitted = options.admitted.map((ref) => policyRefSchema.parse(ref));
  const resolve = options.resolve.bind(options);
  const select = policies.select.bind(policies);
  const read = registry.readBindings.bind(registry);
  const evaluate = registry.evaluate.bind(registry);
  const matches = registry.matchesAll.bind(registry);
  const captureFence = registry.captureFence.bind(registry);
  let disposed = false;
  let active = 0;
  const issued = new WeakMap<object, ResourceViewRecipient>();
  const cursors = new Map<string, { recipient: ResourceViewRecipient; proof: ResourceViewProof<readonly SessionSummary[]>; offset: number; limit: number; expires: number }>();
  const rowCaches = new Map<ResourceViewRecipient, Map<string, { fingerprint: string; proof: ResourceViewProof<null> }>>();
  const cacheVersions = new WeakMap<ResourceViewRecipient, object>();
  const clearRows = (recipient: ResourceViewRecipient): void => {
    rowCaches.delete(recipient);
    cacheVersions.set(recipient, {});
  };
  const live = (recipient: ResourceViewRecipient): boolean => !disposed && !recipient.signal.aborted;
  const makeProof = <T>(recipient: ResourceViewRecipient, value: T, stamps: readonly LocalDecisionStamp[], authorityFence: () => boolean, owned: () => boolean, basis: readonly ResourceRef[]): ResourceViewProof<T> => {
    const capturedStamps = Object.freeze([...stamps]);
    const proof = Object.freeze({
      value: capture(value), stamps: capturedStamps, basis: capture(basis),
      fence: () => exact(authorityFence()) && exact(owned()) && live(recipient),
      current: () => {
        try {
          return live(recipient) && exact(recipient.current()) && exact(owned())
            && matches(capturedStamps, recipient.actor) && exact(authorityFence()) && exact(owned()) && live(recipient) && exact(recipient.fence());
        } catch {
          return false;
        }
      },
    });
    issued.set(proof, recipient);
    return proof;
  };
  const mapProof = <T, U>(recipient: ResourceViewRecipient, proof: ResourceViewProof<T>, value: U): ResourceViewProof<U> => {
    const mapped = Object.freeze({ ...proof, value: capture(value) });
    issued.set(mapped, recipient);
    return mapped;
  };
  const authorize = async (recipient: ResourceViewRecipient, record: ResourceViewRecord): Promise<LocalDecisionStamp | undefined> => {
    if (!live(recipient) || record.resource.domainId !== recipient.actor.actor.principal.domainId) return undefined;
    const binding = read({ actor: recipient.actor.actor, scope: record.resource });
    if (binding.bindings.length > 128) return deny();
    const resolution = capture<ResourceAuthorizationRoute>(await resolve({ actor: recipient.actor, resource: record.resource, signal: recipient.signal }));
    if (!sameResource(resolution.route.origin, record.resource)) return deny();
    const selected = await select({ sessionType: record.sessionType, providerId: record.providerId,
      context: { actor: recipient.actor, resource: record.resource, session: record.session ?? record.resource, input: null } });
    if (selected.effect !== "selected") return undefined;
    const alternatives = selected.alternatives.filter((ref) => admitted.some((allowed) => allowed.id === ref.id && allowed.revision === ref.revision));
    let attempts = 0;
    for (const entry of binding.bindings) for (const ref of alternatives) {
      if (!entry.policies.some((candidate) => candidate.id === ref.id && candidate.revision === ref.revision)) continue;
      attempts += 1;
      if (attempts > 128) return deny();
      const proof = await evaluate({ actor: recipient.actor, operation: "discover", bindingId: entry.id, policyRef: ref,
        scope: record.resource, route: resolution.route,
        ...(resolution.externalProofs === undefined ? {} : { externalProofs: resolution.externalProofs }),
        ...(resolution.mandatoryBindings === undefined ? {} : { mandatoryBindings: resolution.mandatoryBindings }) });
      if (!live(recipient)) return deny();
      if (proof.decision.effect === "allow" && proof.decision.reveal) return proof.stamp;
    }
    return undefined;
  };
  const run = async <T>(recipient: ResourceViewRecipient, work: (pending: () => boolean) => Promise<T>, deadline = performance.now() + 5000): Promise<T> => {
    const remaining = Math.min(5000, deadline - performance.now());
    if (!live(recipient) || active >= 64 || remaining <= 0) return deny();
    active += 1;
    let waiting = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expires = performance.now() + remaining;
    const pending = Promise.resolve().then(() => work(() => waiting && live(recipient) && performance.now() < expires)).finally(() => {
      active -= 1;
    });
    try {
      return await Promise.race([pending, new Promise<never>((_yes, no) => {
        timer = setTimeout(() => {
          no(new Error("Protected view unavailable"));
        }, remaining);
      })]);
    } finally {
      waiting = false;
      clearTimeout(timer);
    }
  };
  const catalogue = async (recipient: ResourceViewRecipient, basis: ResourceViewCatalogue, pending: () => boolean): Promise<ResourceViewProof<readonly SessionSummary[]>> => {
    const fence = captureFence();
    const superseded = (): boolean => (!basis.current() || !fence()) && live(recipient) && exact(recipient.current()) && exact(recipient.fence());
    const stamps: LocalDecisionStamp[] = [];
    const rows: SessionSummary[] = [];
    const previous = rowCaches.get(recipient);
    const version = cacheVersions.get(recipient) ?? {};
    cacheVersions.set(recipient, version);
    const next = new Map<string, { fingerprint: string; proof: ResourceViewProof<null> }>();
    for (let start = 0; start < basis.rows.length; start += 128) {
      for (const row of basis.rows.slice(start, start + 128)) {
        if (!pending()) return deny();
        const current = source.record(row.summary.resource);
        if (current === undefined || !sameResource(current.resource, row.resource)) {
          if (superseded()) throw new SupersededCatalogue();
          return deny();
        }
        const key = JSON.stringify([row.resource.domainId, row.resource.kind, row.resource.id, row.resource.instanceId]);
        const fingerprint = fingerprintSummary(row, row.summary);
        const cached = previous?.get(key);
        let rowProof = cached?.fingerprint === fingerprint && cached.proof.current() ? cached.proof : undefined;
        if (rowProof === undefined) {
          const owned = source.captureResourceFence(row.resource);
          const stamp = await authorize(recipient, row);
          if (!pending()) return deny();
          if (!owned()) throw new SupersededCatalogue();
          if (stamp !== undefined) rowProof = makeProof(recipient, null, [stamp], () => true, owned, [row.resource]);
        }
        if (rowProof !== undefined) {
          if (rows.length >= 1024) throw new ResourceViewListError("budget");
          const stamp = rowProof.stamps[0];
          if (stamp === undefined) return deny();
          if (stamp.cacheable && next.size < 1024) next.set(key, { fingerprint, proof: rowProof });
          stamps.push(stamp);
          rows.push(row.summary);
        }
      }
    }
    rows.sort((a, b) => a.modifiedAt === b.modifiedAt ? (a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0) : (a.modifiedAt > b.modifiedAt ? -1 : 1));
    const proof = makeProof(recipient, rows, stamps, fence, basis.current.bind(basis), basis.rows.map((row) => row.resource));
    if (!proof.current()) {
      if (superseded()) throw new SupersededCatalogue();
      return deny();
    }
    if (cacheVersions.get(recipient) === version) rowCaches.set(recipient, next);
    return proof;
  };
  const snapshot = (recipient: ResourceViewRecipient, uri: string): Promise<ResourceViewProof<Snapshot>> => run(recipient, async (pending) => {
    if (uri === "ahp-root://") {
      for (let attempt = 0; attempt < 3 && pending(); attempt++) {
        const basis = source.catalogue();
        try {
          const proof = await catalogue(recipient, basis, pending);
          return mapProof(recipient, proof, { resource: uri, state: { agents: [], activeSessions: proof.value.length }, fromSeq: basis.fromSeq });
        } catch (error) {
          if (!(error instanceof SupersededCatalogue)) throw error;
        }
      }
      if (pending()) throw new SupersededCatalogue();
      return deny();
    }
    const record = source.record(uri);
    if (record === undefined) return deny();
    const owned = source.captureResourceFence(record.resource);
    const fence = captureFence();
    const stamp = await authorize(recipient, record);
    if (stamp === undefined) return deny();
    const state = source.snapshot(uri);
    if (state === undefined) return deny();
    const proof = makeProof(recipient, { ...state, state: projectSessionView(state.state) }, [stamp], fence, owned, [record.resource]);
    if (!proof.current()) return deny();
    return proof;
  });
  return Object.freeze({
    snapshot,
    current: (recipient: ResourceViewRecipient, proofs: readonly ResourceViewProof<unknown>[]): boolean => {
      try {
        return proofs.every((proof) => issued.get(proof) === recipient && proof.current()) && matches(proofs.flatMap((proof) => [...proof.stamps]), recipient.actor)
          && proofs.every((proof) => proof.fence()) && live(recipient) && exact(recipient.fence());
      } catch {
        return false;
      }
    },
    authorize: (recipient: ResourceViewRecipient, record: ResourceViewRecord, exactResource?: () => boolean, deadline?: number) => run(recipient, async (pending) => {
      const owned = exactResource ?? source.captureResourceFence(record.resource);
      const fence = captureFence();
      const stamp = await authorize(recipient, record);
      if (!pending() || !live(recipient) || !owned() || !fence()) return deny();
      if (stamp === undefined) throw new ResourceViewDenied("Resource view denied");
      const proof = makeProof(recipient, null, [stamp], fence, owned, [record.resource]);
      if (!proof.current()) return deny();
      return proof;
    }, deadline),
    catalogue: (recipient: ResourceViewRecipient, basis = source.catalogue()) => run(recipient, (pending) => catalogue(recipient, basis, pending)),
    list: (recipient: ResourceViewRecipient, params: unknown) => run(recipient, async (pending) => {
      const parsed = z.object({ channel: z.literal("ahp-root://"), limit: z.number().int().min(1).optional(), cursor: z.unknown().optional() }).parse(params);
      const invalidCursor = (): never => {
        throw new ResourceViewListError("cursor");
      };
      const now = Date.now();
      for (const [id, cursor] of cursors) if (cursor.expires <= now) cursors.delete(id);
      const id = parsed.cursor === undefined ? undefined : z.uuid().safeParse(parsed.cursor);
      if (id !== undefined && !id.success) return invalidCursor();
      const prior = id?.success === true ? cursors.get(id.data) : undefined;
      const limit = parsed.limit === undefined ? undefined : Math.min(parsed.limit, 100);
      if (id?.success === true) {
        if (prior === undefined || prior.recipient !== recipient || prior.limit !== limit || !prior.proof.current()) return invalidCursor();
        cursors.delete(id.data);
      }
      const proof = prior?.proof ?? await catalogue(recipient, source.catalogue(), pending);
      if (!pending() || !proof.current()) return id === undefined ? deny() : invalidCursor();
      const offset = prior?.offset ?? 0;
      const end = Math.min(proof.value.length, offset + (limit ?? proof.value.length));
      let nextCursor: string | undefined;
      if (end < proof.value.length && limit !== undefined) {
        const owned = [...cursors].filter(([, cursor]) => cursor.recipient === recipient);
        const oldest = owned[0];
        if (owned.length >= 128 && oldest !== undefined) cursors.delete(oldest[0]);
        nextCursor = randomUUID();
      }
      const reply = mapProof(recipient, proof, { items: proof.value.slice(offset, end), ...(nextCursor === undefined ? {} : { nextCursor }) });
      if (nextCursor !== undefined && limit !== undefined) cursors.set(nextCursor, { recipient, proof, offset: end, limit, expires: Date.now() + 30000 });
      return reply;
    }),
    clearRows,
    rowExpiry: (recipient: ResourceViewRecipient): number | undefined => {
      const deadlines = [...(rowCaches.get(recipient)?.values() ?? [])].flatMap(({ proof }) => proof.stamps.map((stamp) => stamp.validUntil));
      return deadlines.length === 0 ? undefined : Math.min(...deadlines);
    },
    discardCursor: (recipient: ResourceViewRecipient, id: string): void => {
      if (cursors.get(id)?.recipient === recipient) cursors.delete(id);
    },
    forget: (recipient: ResourceViewRecipient): void => {
      for (const [id, cursor] of cursors) if (cursor.recipient === recipient) cursors.delete(id);
      clearRows(recipient);
    },
    dispose: (): void => {
      disposed = true;
      cursors.clear();
      rowCaches.clear();
    },
    stats: () => ({ active, cursors: cursors.size }),
    rowCacheSize: (recipient: ResourceViewRecipient): number => rowCaches.get(recipient)?.size ?? 0,
  });
}
