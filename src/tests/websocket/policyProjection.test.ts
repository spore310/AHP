import { ACTION_TYPE_SESSION_READY, ACTION_TYPE_SESSION_META_CHANGED, ACTION_TYPE_SESSION_SERVER_TOOLS_CHANGED, ACTION_TYPE_SESSION_ACTIVE_CLIENT_SET, ACTION_TYPE_SESSION_ACTIVE_CLIENT_REMOVED, ACTION_TYPE_SESSION_TITLE_CHANGED, ACTION_TYPE_SESSION_IS_READ_CHANGED, ACTION_TYPE_SESSION_IS_ARCHIVED_CHANGED, ACTION_TYPE_SESSION_CREATION_FAILED } from "@sessions/constants";
import { describe, expect, it, vi } from "vitest";
import { sessionReducer, rootReducer, type SessionAction, type SessionState } from "@microsoft/agent-host-protocol";
import { ACTION_TYPE_ROOT_ACTIVE_SESSIONS_CHANGED, SESSION_LIFECYCLE_CREATING, SESSION_STATUS_IDLE, idleSessionStatus } from "@sessions/constants";
import { createReferenceAuthorizer, type ResourceRef } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";
import { createResourceViews, projectSessionView, projectSessionViewAction, type ResourceViewRecipient, type ResourceViewOptions } from "@sessions/views";

const fixture = (options: { reveal?: boolean; challenge?: boolean; admitted?: boolean; mandatory?: boolean; measure?: boolean; permission?: () => Promise<"allow" | "deny">; resolve?: ResourceViewOptions["resolve"] } = {}) => {
  const policy = { id: "resource-read", revision: 1 };
  const mandatory = { id: "mandatory-read", revision: 1 };
  const sessionType = { key: "view-session", version: 1 };
  const actor = { kind: "user" as const, principal: { domainId: "local", subject: "reader" } };
  const context = { actor, connectionId: "reader", authRevision: "one" };
  const policies = createPolicyFactory({ policies: [{ ...policy, operations: {
    discover: { actor: { mode: "direct-grant", actors: ["user"] }, reveal: options.reveal ?? true,
      ...(options.permission === undefined ? {} : { requiredPermissions: ["view"] }) },
  }, challenge: { required: options.challenge ?? false } }, { ...mandatory, operations: { discover: { actor: { mode: "direct-grant", actors: ["user"] }, reveal: true } }, challenge: { required: false } }],
  bindings: [{ sessionType, providerId: "provider-canary", admitted: { policies: [policy], namespaces: [] }, mandatory: options.mandatory === true ? [mandatory] : [] }] });
  const registry = createReferenceAuthorizer({ policies, now: Date.now, caps: { maxResources: 1024, maxBindings: 1024 }, ...(options.permission === undefined ? {} : { permissionEvaluators: { view: options.permission } }) });
  registry.installAdmission({ sessionType, providerId: "provider-canary" });
  const records = new Map<string, { resource: ResourceRef; sessionType: typeof sessionType; providerId: string; state: SessionState }>();
  let revision = 0;
  const add = (id: string, granted: boolean, kind = "session") => {
    const resource = { domainId: "local", kind, id: "ahp-session:/" + id, instanceId: String(++revision) };
    const route = { origin: resource, targets: [resource] };
    registry.installResource({ resource, route, owner: actor.principal, externalAuthority: "none", admission: { sessionType, providerId: "provider-canary" } });
    if (granted) registry.installBinding({ id, actor, scope: resource, policies: [policy], roles: [], revision: 1, authority: { kind: "host-policy", policy } });
    const record = { resource, sessionType, providerId: "provider-canary", state: { lifecycle: SESSION_LIFECYCLE_CREATING, status: SESSION_STATUS_IDLE, title: id, provider: "provider-canary", activeClients: [], chats: [],
      _meta: { "x-ahp-application": { toolContracts: [{ name: "SECRET-SCHEMA-CANARY" }] } } } as SessionState };
    records.set(resource.id, record);
    return record;
  };
  const source = {
    record: (uri: string) => records.get(uri),
    captureResourceFence: (resource: ResourceRef) => () => records.get(resource.id)?.resource === resource,
    snapshot: (uri: string) => {
      const record = records.get(uri);
      return record === undefined ? undefined : { resource: uri, fromSeq: revision, state: structuredClone(record.state) };
    },
    catalogue: () => {
      const captured = revision;
      return { fromSeq: captured, current: () => captured === revision, rows: [...records.values()].map((record) => ({ ...record,
        summary: { resource: record.resource.id, provider: record.providerId, title: record.state.title, status: record.state.status, createdAt: "2026-01-01T00:00:00Z", modifiedAt: "2026-01-01T00:00:00Z" } })) };
    },
  };
  const recipient: ResourceViewRecipient = { actor: context, signal: new AbortController().signal, current: () => true, fence: () => true };
  const evaluate = options.measure === true ? vi.spyOn(registry, "evaluate") : undefined;
  const views = createResourceViews({ registry, policies, admitted: [options.admitted === false ? { id: "other", revision: 1 } : policy],
    resolve: options.resolve ?? (({ resource }) => ({ route: { origin: resource, targets: [resource] } })) }, source);
  const remove = (id: string): void => {
    const record = records.get(id);
    if (record === undefined) throw new Error("Missing fixture record");
    registry.teardown(record.resource);
    records.delete(id);
    revision++;
  };
  return { registry, views, recipient, source, records, add, remove, evaluate, actor, policy, policies, sessionType };
};

describe("P10 recipient view projections", () => {
  it("equally refuses expiry pruning in cached and fresh catalogues", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cached = fixture();
    const fresh = fixture();
    try {
      for (const f of [cached, fresh]) {
        f.add("visible", true);
        const expiring = f.add("expiring", false);
        f.registry.installBinding({ id: "expiring", actor: f.actor, scope: expiring.resource, policies: [f.policy], roles: [], revision: 1,
          authority: { kind: "host-policy", policy: f.policy }, expiresAt: new Date(Date.now() + 1000).toISOString() });
      }
      await cached.views.snapshot(cached.recipient, "ahp-root://");
      await vi.advanceTimersByTimeAsync(1000);
      await expect(cached.views.catalogue(cached.recipient)).rejects.toThrow("Protected view unavailable");
      await expect(fresh.views.catalogue(fresh.recipient)).rejects.toThrow("Protected view unavailable");
      const cachedSnapshot = await cached.views.snapshot(cached.recipient, "ahp-root://");
      const freshSnapshot = await fresh.views.snapshot(fresh.recipient, "ahp-root://");
      expect(cachedSnapshot.value.state).toEqual({ agents: [], activeSessions: 1 });
      expect(cachedSnapshot.stamps.map((stamp) => stamp.authority.route.origin.id)).toEqual(["ahp-session:/visible"]);
      expect(freshSnapshot.value.state).toEqual(cachedSnapshot.value.state);
      expect(freshSnapshot.stamps.map((stamp) => stamp.authority.route.origin.id)).toEqual(["ahp-session:/visible"]);
    } finally {
      cached.views.forget(cached.recipient);
      fresh.views.forget(fresh.recipient);
      cached.views.dispose();
      fresh.views.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it.each([0x5eed1234, 0x12345678, 0xc0ffee])("differentially checks randomized cached root rows (seed %i)", async (initialSeed) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const f = fixture({ measure: true });
    const oracle = createResourceViews({ registry: f.registry, policies: f.policies, admitted: [f.policy],
      resolve: ({ resource }) => ({ route: { origin: resource, targets: [resource] } }) }, f.source);
    const recipients = ["reader", "reader-two", "reader-three"].map((subject) => ({ ...f.recipient,
      actor: { ...f.recipient.actor, connectionId: subject, actor: { ...f.actor, principal: { ...f.actor.principal, subject } } } }));
    let seed = initialSeed;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const choose = <T>(values: readonly T[]): T => {
      const value = values[(next() >>> 8) % values.length];
      if (value === undefined) throw new Error("Empty random choice");
      return value;
    };
    let cachedCalls = 0;
    let oracleCalls = 0;
    let refreshes = 0;
    let refusals = 0;
    let directRemovals = 0;
    let parentRemovals = 0;
    let expiries = 0;
    let parentIndex = 0;
    let serial = 0;
    const parentActor = { kind: "user" as const, principal: { domainId: "local", subject: "delegator" } };
    const parents = ["parent-a", "parent-b"].map((id) => {
      const resource = { domainId: "local", kind: "session", id: `ahp-session:/${id}`, instanceId: id };
      f.registry.installResource({ resource, route: { origin: resource, targets: [resource] }, owner: f.actor.principal, externalAuthority: "none" });
      return resource;
    });
    try {
      for (let i = 0; i < 39; i++) f.add(`random-${String(i)}`, i % 2 === 0);
      const moving = f.add("moving", true, "document");
      if (f.evaluate === undefined) throw new Error("Missing authorization spy");
      for (let step = 0; step < 320; step++) {
        const record = choose([...f.records.values()].filter((entry) => entry !== moving));
        const recipient = choose(recipients);
        switch (step % 10) {
          case 0: {
            const id = `direct-${String(serial++)}`;
            f.registry.installBinding({ id, actor: recipient.actor.actor, scope: record.resource, policies: [f.policy], roles: [], revision: 1,
              authority: { kind: "host-policy", policy: f.policy }, expiresAt: new Date(Date.now() + 2000).toISOString() });
            break;
          }
          case 1: {
            const existing = [...f.records.values()].filter((entry) => entry !== moving)
              .flatMap((entry) => recipients.flatMap((target) => f.registry.readBindings({ actor: target.actor.actor, scope: entry.resource }).bindings))
              .filter((binding) => binding.authority.kind === "host-policy");
            if (existing.length > 0) {
              const binding = choose(existing);
              expect(f.registry.removeBinding({ bindingId: binding.id, scope: binding.scope, revision: binding.revision })).toBe(true);
              directRemovals++;
            }
            break;
          }
          case 2: {
            const id = `delegated-${String(serial++)}`;
            f.registry.installBinding({ id, actor: parentActor, scope: record.resource, policies: [f.policy], roles: [], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
            f.registry.installBinding({ id: `${id}-child`, actor: recipient.actor.actor, scope: record.resource, policies: [f.policy], roles: [], revision: 1,
              authority: { kind: "delegation", issuer: parentActor, parentGrantId: id } });
            break;
          }
          case 3: {
            const existing = [...f.records.values()].flatMap((entry) => f.registry.readBindings({ actor: parentActor, scope: entry.resource }).bindings);
            if (existing.length > 0) {
              const parent = choose(existing);
              expect(f.registry.removeBinding({ bindingId: parent.id, scope: parent.scope, revision: parent.revision })).toBe(true);
              parentRemovals++;
            }
            break;
          }
          case 4:
            if (step === 304) f.registry.installPolicyExtensionEvaluator(f.policy, () => "allow");
            else f.registry.installAdmission({ sessionType: f.sessionType, providerId: "provider-canary" });
            break;
          case 5:
            record.state.title = `updated-${String(serial++)}`;
            record.state.status = idleSessionStatus(((next() >>> 8) & 1) === 0, false);
            break;
          case 6:
            f.remove(record.resource.id);
            f.add(`created-${String(serial++)}`, false);
            break;
          case 7:
            parentIndex = 1 - parentIndex;
            f.registry.installResource({ resource: moving.resource, route: { origin: moving.resource, targets: [moving.resource] }, owner: f.actor.principal,
              externalAuthority: "none", admission: { sessionType: f.sessionType, providerId: "provider-canary" }, grantParent: parents[parentIndex] });
            break;
          case 8:
            expiries += [...f.records.values()].flatMap((entry) => recipients.flatMap((target) => f.registry.readBindings({ actor: target.actor.actor, scope: entry.resource }).bindings))
              .filter((binding) => binding.expiresAt !== undefined && Date.parse(binding.expiresAt) <= Date.now() + 1000).length;
            await vi.advanceTimersByTimeAsync(1000);
            // Expiry pruning mutates the registry on its first read. Settle it once
            // before comparing both views against the same authority state.
            f.registry.readBindings({ actor: recipient.actor.actor, scope: record.resource });
            break;
          case 9:
            break;
        }
        const first = next() % recipients.length;
        for (const target of [...recipients.slice(first), ...recipients.slice(0, first)]) {
          const context = `seed=${String(initialSeed)} step=${String(step)} operation=${String(step % 10)} recipient=${target.actor.connectionId}`;
          oracle.clearRows(target);
          const stable = f.registry.captureFence();
          const run = async (view: typeof f.views) => {
            f.evaluate?.mockClear();
            const outcome = await view.snapshot(target, "ahp-root://").then((proof) => ({ proof }), (error: unknown) => ({ error }));
            return { outcome, calls: f.evaluate?.mock.calls.length ?? 0 };
          };
          const firstRun = await run(step % 2 === 0 ? f.views : oracle);
          const secondRun = await run(step % 2 === 0 ? oracle : f.views);
          const { outcome: cached, calls: cachedCount } = step % 2 === 0 ? firstRun : secondRun;
          const { outcome: fresh, calls: freshCount } = step % 2 === 0 ? secondRun : firstRun;
          expect(stable(), context).toBe(true);
          if ("error" in fresh || "error" in cached) {
            expect(cached, context).toHaveProperty("error");
            expect(fresh, context).toHaveProperty("error");
            if (!("error" in cached) || !("error" in fresh)) throw new Error(context);
            expect(String(cached.error), context).toBe(String(fresh.error));
            refusals++;
          } else {
            expect(cached.proof.value.state, context).toEqual(fresh.proof.value.state);
            const cachedRows = cached.proof.stamps.map((stamp) => stamp.authority.route.origin.id).sort();
            expect(cachedRows, context).toEqual(fresh.proof.stamps.map((stamp) => stamp.authority.route.origin.id).sort());
            if (target.actor.connectionId === "reader") expect(cachedRows, context).toContain(moving.resource.id);
          }
          expect(cachedCount, context).toBeLessThanOrEqual(freshCount);
          cachedCalls += cachedCount;
          oracleCalls += freshCount;
          refreshes++;
        }
      }
      expect(directRemovals).toBeGreaterThan(0);
      expect(parentRemovals).toBeGreaterThan(0);
      expect(expiries).toBeGreaterThan(0);
      expect(cachedCalls).toBeLessThan(oracleCalls);
      console.log(`root cache differential seed=${String(initialSeed)} steps=320 mismatches=0 refusals=${String(refusals)} refreshes=${String(refreshes)} avg cached=${(cachedCalls / refreshes).toFixed(2)} uncached=${(oracleCalls / refreshes).toFixed(2)}`);
    } finally {
      for (const recipient of recipients) {
        f.views.forget(recipient);
        oracle.forget(recipient);
      }
      f.views.dispose();
      oracle.dispose();
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  }, 180_000);
  it.each([300, 1000])("F18 measures root refresh for %i visible sessions", async (count) => {
    const f = fixture({ measure: true });
    for (let i = 0; i < count; i++) f.add(`measure-${String(i)}`, true);
    if (f.evaluate === undefined) throw new Error("Missing authorization spy");
    const times: number[] = [];
    const calls: number[] = [];
    for (let sample = 0; sample < 5; sample++) {
      f.evaluate.mockClear();
      const start = performance.now();
      const snapshot = await f.views.snapshot(f.recipient, "ahp-root://");
      times.push(performance.now() - start);
      calls.push(f.evaluate.mock.calls.length);
      expect(snapshot.value.state).toEqual({ agents: [], activeSessions: count });
    }
    console.log(`F18 root refresh N=${String(count)}: first=${(times[0] ?? 0).toFixed(2)}ms unchanged=${(times[1] ?? 0).toFixed(2)}ms calls=${calls.join(",")}`);
    expect(calls).toEqual([count, 0, 0, 0, 0]);
    expect(Math.max(...times)).toBeLessThan(30_000);
  }, 180_000);

  it("rechecks visible revocation and does not cache hidden denials", async () => {
    const resolve = vi.fn(({ resource }: Parameters<ResourceViewOptions["resolve"]>[0]) => ({ route: { origin: resource, targets: [resource] } }));
    const f = fixture({ resolve, measure: true });
    const visible = f.add("visible", true);
    const hidden = f.add("hidden", false);
    const initial = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(initial.value.state).toEqual({ agents: [], activeSessions: 1 });
    resolve.mockClear();
    await f.views.snapshot(f.recipient, "ahp-root://");
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(f.registry.removeBinding({ bindingId: "visible", scope: visible.resource, revision: 1 })).toBe(true);
    expect(initial.current()).toBe(false);
    const revoked = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(revoked.value.state).toEqual({ agents: [], activeSessions: 0 });
    expect(revoked.stamps).toHaveLength(0);
    f.registry.installBinding({ id: "hidden", actor: f.actor, scope: hidden.resource, policies: [f.policy], roles: [], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
    const gained = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(gained.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(gained.stamps.map((stamp) => stamp.authority.route.origin.id)).toEqual([hidden.resource.id]);
  });

  it("re-evaluates just a changed visible row and reauthorizes the hidden row", async () => {
    const resolve = vi.fn(({ resource }: Parameters<ResourceViewOptions["resolve"]>[0]) => ({ route: { origin: resource, targets: [resource] } }));
    const f = fixture({ resolve, measure: true });
    const changed = f.add("changed", true);
    f.add("unchanged", true);
    f.add("hidden", false);
    await f.views.snapshot(f.recipient, "ahp-root://");
    resolve.mockClear();
    f.evaluate?.mockClear();
    changed.state.title = "new title";
    const result = await f.views.list(f.recipient, { channel: "ahp-root://" });
    expect(result.value.items.map((row) => row.title)).toEqual(["new title", "unchanged"]);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(f.evaluate).toHaveBeenCalledTimes(1);
  });

  it("re-evaluates one isolated binding change and every row after a global policy change", async () => {
    const f = fixture({ measure: true });
    const changed = f.add("changed-binding", true);
    f.add("untouched-binding", true);
    await f.views.snapshot(f.recipient, "ahp-root://");
    f.registry.installBinding({ id: "additional", actor: f.actor, scope: changed.resource, policies: [f.policy], roles: [], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
    f.evaluate?.mockClear();
    const scoped = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(scoped.value.state).toEqual({ agents: [], activeSessions: 2 });
    expect(f.evaluate).toHaveBeenCalledTimes(1);
    f.registry.installPolicyExtensionEvaluator(f.policy, () => Promise.resolve("allow"));
    f.evaluate?.mockClear();
    const global = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(global.value.state).toEqual({ agents: [], activeSessions: 2 });
    expect(f.evaluate).toHaveBeenCalledTimes(2);
  });

  it("drops a cached delegated grant after its parent is revoked", async () => {
    const f = fixture({ measure: true });
    const record = f.add("delegated", false);
    const parent = { kind: "user" as const, principal: { domainId: "local", subject: "parent" } };
    f.registry.installBinding({ id: "parent", actor: parent, scope: record.resource, policies: [f.policy], roles: [], revision: 1, authority: { kind: "host-policy", policy: f.policy } });
    f.registry.installBinding({ id: "child", actor: f.actor, scope: record.resource, policies: [f.policy], roles: [], revision: 1, authority: { kind: "delegation", issuer: parent, parentGrantId: "parent" } });
    const first = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(first.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(f.registry.removeBinding({ bindingId: "parent", scope: record.resource, revision: 1 })).toBe(true);
    expect(first.current()).toBe(false);
    const revoked = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(revoked.value.state).toEqual({ agents: [], activeSessions: 0 });
    expect(revoked.stamps).toHaveLength(0);
  });

  it("bounds cached rows for a 1,025-row basis and forget clears them", async () => {
    const resolve = vi.fn(({ resource }: Parameters<ResourceViewOptions["resolve"]>[0]) => ({ route: { origin: resource, targets: [resource] } }));
    const f = fixture({ resolve, measure: true });
    for (let index = 0; index < 1023; index++) f.add(`bounded-${String(index)}`, true);
    const hidden = f.add("bounded-hidden", false);
    const original = f.source.catalogue.bind(f.source);
    vi.spyOn(f.source, "catalogue").mockImplementation(() => {
      const basis = original();
      const row = basis.rows.find((item) => item.resource.id === hidden.resource.id);
      if (row === undefined) throw new Error("Missing hidden row");
      return { ...basis, rows: [...basis.rows, row] };
    });
    const first = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(first.basis).toHaveLength(1025);
    expect(first.value.state).toEqual({ agents: [], activeSessions: 1023 });
    expect(f.views.rowCacheSize(f.recipient)).toBe(1023);
    resolve.mockClear();
    f.evaluate?.mockClear();
    await f.views.snapshot(f.recipient, "ahp-root://");
    expect(f.views.rowCacheSize(f.recipient)).toBeLessThanOrEqual(1024);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(f.evaluate).not.toHaveBeenCalled();
    f.views.forget(f.recipient);
    resolve.mockClear();
    await f.views.snapshot(f.recipient, "ahp-root://");
    expect(resolve).toHaveBeenCalledTimes(1025);
    expect(f.evaluate).toHaveBeenCalledTimes(1023);
  }, 180_000);

  it("does not reuse an expired allow", async () => {
    vi.useFakeTimers();
    try {
      const f = fixture({ measure: true });
      f.add("visible", true);
      const first = await f.views.snapshot(f.recipient, "ahp-root://");
      const stamp = first.stamps[0];
      if (stamp === undefined) throw new Error("Missing stamp");
      f.evaluate?.mockClear();
      await vi.advanceTimersByTimeAsync(stamp.validUntil - Date.now());
      expect(first.current()).toBe(false);
      const refreshed = await f.views.snapshot(f.recipient, "ahp-root://");
      expect(refreshed.value.state).toEqual({ agents: [], activeSessions: 1 });
      expect(f.evaluate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a root row whose resource fence changes during authorization", async () => {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let hold = true;
    const f = fixture({ resolve: async ({ resource }) => {
      if (hold) {
        hold = false;
        entered.resolve(undefined);
        await resume.promise;
      }
      return { route: { origin: resource, targets: [resource] } };
    } });
    f.add("one", true);
    let generation = 0;
    vi.spyOn(f.source, "captureResourceFence").mockImplementation(() => {
      const captured = generation;
      return () => captured === generation;
    });
    const catalogue = vi.spyOn(f.source, "catalogue");
    const pending = f.views.snapshot(f.recipient, "ahp-root://");
    await entered.promise;
    generation++;
    resume.resolve(undefined);
    const proof = await pending;
    expect(proof.current()).toBe(true);
    expect(proof.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(catalogue).toHaveBeenCalledTimes(2);
  });

  it("F15 retries a root snapshot when a captured row is removed before its check", async () => {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let hold = true;
    const f = fixture({ resolve: async ({ resource }) => {
      if (hold) {
        hold = false;
        entered.resolve(undefined);
        await resume.promise;
      }
      return { route: { origin: resource, targets: [resource] } };
    } });
    f.add("keep", true);
    const removed = f.add("removed", true);
    const catalogue = vi.spyOn(f.source, "catalogue");
    const pending = f.views.snapshot(f.recipient, "ahp-root://");
    await entered.promise;
    f.remove(removed.resource.id);
    resume.resolve(undefined);
    const proof = await pending;
    expect(proof.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(proof.basis.map((row) => row.id)).toEqual(["ahp-session:/keep"]);
    expect(proof.current()).toBe(true);
    expect(catalogue).toHaveBeenCalledTimes(2);
  });

  it("F15 retries a changed registry fence against the same catalogue", async () => {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let hold = true;
    const f = fixture({ resolve: async ({ resource }) => {
      if (hold) {
        hold = false;
        entered.resolve(undefined);
        await resume.promise;
      }
      return { route: { origin: resource, targets: [resource] } };
    } });
    f.add("keep", true);
    const other = f.add("other", true);
    const catalogue = vi.spyOn(f.source, "catalogue");
    const pending = f.views.snapshot(f.recipient, "ahp-root://");
    await entered.promise;
    expect(f.registry.removeBinding({ bindingId: "other", scope: other.resource, revision: 1 })).toBe(true);
    resume.resolve(undefined);
    const proof = await pending;
    expect(proof.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(proof.current()).toBe(true);
    expect(catalogue).toHaveBeenCalledTimes(2);
  });

  it("F15 excludes a disconnected recipient without failing another snapshot", async () => {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let hold = true;
    const f = fixture({ resolve: async ({ resource }) => {
      if (hold) {
        hold = false;
        entered.resolve(undefined);
        await resume.promise;
      }
      return { route: { origin: resource, targets: [resource] } };
    } });
    f.add("keep", true);
    const controller = new AbortController();
    const disconnected = { ...f.recipient, signal: controller.signal };
    const pending = f.views.snapshot(disconnected, "ahp-root://");
    const rejected = expect(pending).rejects.toThrow("Protected view unavailable");
    await entered.promise;
    controller.abort();
    const live = await f.views.snapshot(f.recipient, "ahp-root://");
    resume.resolve(undefined);
    await rejected;
    expect(live.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(live.current()).toBe(true);
  });

  it("F15 retries with reduced access after a grant changes mid-refresh", async () => {
    const entered = Promise.withResolvers<undefined>();
    const resume = Promise.withResolvers<undefined>();
    let hold = true;
    const f = fixture({ resolve: async ({ resource }) => {
      if (hold) {
        hold = false;
        entered.resolve(undefined);
        await resume.promise;
      }
      return { route: { origin: resource, targets: [resource] } };
    } });
    const lost = f.add("lost", true);
    f.add("keep", true);
    const catalogue = vi.spyOn(f.source, "catalogue");
    const pending = f.views.snapshot(f.recipient, "ahp-root://");
    await entered.promise;
    expect(f.registry.removeBinding({ bindingId: "lost", scope: lost.resource, revision: 1 })).toBe(true);
    resume.resolve(undefined);
    const proof = await pending;
    expect(proof.value.state).toEqual({ agents: [], activeSessions: 1 });
    expect(proof.stamps.map((stamp) => stamp.authority.route.origin.id)).toEqual(["ahp-session:/keep"]);
    expect(proof.current()).toBe(true);
    expect(catalogue).toHaveBeenCalledTimes(2);
  });
  it.each([129, 300])("DH04-01 traverses %i authorized rows without hidden rows", async (count) => {
    const f = fixture();
    const expected: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `row-${String(i).padStart(3, "0")}`;
      f.add(id, true);
      expected.push(`ahp-session:/${id}`);
      if (i % 20 === 0) f.add(`hidden-${String(i)}`, false);
    }
    const actual: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await f.views.list(f.recipient, { channel: "ahp-root://", limit: 37, ...(cursor === undefined ? {} : { cursor }) });
      expect(Object.keys(page.value).sort()).toEqual(page.value.nextCursor === undefined ? ["items"] : ["items", "nextCursor"]);
      actual.push(...page.value.items.map((item) => item.resource));
      cursor = page.value.nextCursor;
    } while (cursor !== undefined);
    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(count);
  });
  it("DH04-01 omitted limit returns the complete authorized catalogue and explicit limits cap at 100", async () => {
    const f = fixture();
    for (let i = 0; i < 129; i++) f.add(`row-${String(i).padStart(3, "0")}`, true);
    const complete = await f.views.list(f.recipient, { channel: "ahp-root://" });
    expect(complete.value.items).toHaveLength(129);
    expect(complete.value.nextCursor).toBeUndefined();
    const limited = await f.views.list(f.recipient, { channel: "ahp-root://", limit: 200 });
    expect(limited.value.items).toHaveLength(100);
    expect(limited.value.nextCursor).toBeDefined();
  });
  it("discards only the named recipient's cursor", async () => {
    const f = fixture();
    f.add("one", true);
    f.add("two", true);
    const params = { channel: "ahp-root://", limit: 1 };
    const page = await f.views.list(f.recipient, params);
    const cursor = page.value.nextCursor;
    expect(cursor).toBeDefined();
    if (cursor === undefined) throw new Error("missing cursor");
    f.views.discardCursor({ ...f.recipient }, cursor);
    expect(f.views.stats().cursors).toBe(1);
    f.views.discardCursor(f.recipient, cursor);
    expect(f.views.stats().cursors).toBe(0);
    await expect(f.views.list(f.recipient, { ...params, cursor })).rejects.toMatchObject({ code: -32602, message: "Cursor expired" });
  });

  it("DH04-04 refuses unknown, foreign, replayed, stale and expired cursors identically", async () => {
    const f = fixture();
    f.add("one", true);
    f.add("two", true);
    const params = { channel: "ahp-root://", limit: 1 };
    const reset = { code: -32602, message: "Cursor expired" };
    const first = await f.views.list(f.recipient, params);
    await expect(f.views.list({ ...f.recipient }, { ...params, cursor: first.value.nextCursor })).rejects.toMatchObject(reset);
    await expect(f.views.list(f.recipient, { ...params, cursor: "unknown" })).rejects.toMatchObject(reset);
    await f.views.list(f.recipient, { ...params, cursor: first.value.nextCursor });
    await expect(f.views.list(f.recipient, { ...params, cursor: first.value.nextCursor })).rejects.toMatchObject(reset);
    const stale = await f.views.list(f.recipient, params);
    f.add("three", true);
    await expect(f.views.list(f.recipient, { ...params, cursor: stale.value.nextCursor })).rejects.toMatchObject(reset);
    const expiring = await f.views.list(f.recipient, params);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 30001);
    try {
      await expect(f.views.list(f.recipient, { ...params, cursor: expiring.value.nextCursor })).rejects.toMatchObject(reset);
    } finally {
      clock.mockRestore();
    }
  });
  it("DH04-04 resets after a grant is removed and refuses an evicted cursor", async () => {
    const f = fixture();
    const one = f.add("one", true);
    f.add("two", true);
    const params = { channel: "ahp-root://", limit: 1 };
    const stale = await f.views.list(f.recipient, params);
    f.registry.removeBinding({ bindingId: "one", scope: one.resource, revision: 1 });
    await expect(f.views.list(f.recipient, { ...params, cursor: stale.value.nextCursor })).rejects.toMatchObject({ code: -32602, message: "Cursor expired" });
    f.add("three", true);
    const first = await f.views.list(f.recipient, params);
    for (let i = 0; i < 128; i++) await f.views.list(f.recipient, params);
    await expect(f.views.list(f.recipient, { ...params, cursor: first.value.nextCursor })).rejects.toMatchObject({ code: -32602, message: "Cursor expired" });
  });
  it("DH04-03 ignores hidden catalogue rows when enforcing the visible-row budget", async () => {
    const f = fixture();
    f.add("visible", true);
    f.add("hidden", false);
    const basis = f.source.catalogue();
    const visible = basis.rows[0];
    const hidden = basis.rows[1];
    if (visible === undefined || hidden === undefined) throw new Error("Missing fixture rows");
    vi.spyOn(f.source, "catalogue").mockReturnValue({ ...basis, rows: [visible, ...Array.from({ length: 1024 }, () => hidden)] });
    const page = await f.views.list(f.recipient, { channel: "ahp-root://" });
    expect(page.value.items.map((item) => item.resource)).toEqual([visible.resource.id]);
    expect(page.value.nextCursor).toBeUndefined();
  });
  it("DH04-08 explicitly refuses a scan beyond its budget", async () => {
    const f = fixture();
    f.add("one", true);
    const basis = f.source.catalogue();
    const row = basis.rows[0];
    if (row === undefined) throw new Error("Missing fixture row");
    vi.spyOn(f.source, "catalogue").mockReturnValue({ ...basis, rows: Array.from({ length: 1025 }, () => row) });
    await expect(f.views.list(f.recipient, { channel: "ahp-root://" })).rejects.toMatchObject({ code: -32602, message: "List budget exceeded; use an explicit limit" });
    await expect(f.views.list(f.recipient, { channel: "ahp-root://", limit: 10 })).rejects.toMatchObject({ code: -32602, message: "List budget exceeded; use an explicit limit" });
  });
  it("V04 a timed-out list cannot publish a cursor when its resolver eventually settles", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<undefined>();
      const resolve = vi.fn(async ({ resource }: Parameters<ResourceViewOptions["resolve"]>[0]) => {
        await gate.promise;
        return { route: { origin: resource, targets: [resource] } };
      });
      const f = fixture({ resolve });
      f.add("one", true);
      f.add("two", true);
      const pending = f.views.list(f.recipient, { channel: "ahp-root://", limit: 1 }).catch(() => undefined);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await pending).toBeUndefined();
      expect(f.views.stats().active).toBe(1);
      gate.resolve(undefined);
      await vi.waitFor(() => {
        expect(f.views.stats().active).toBe(0);
      });
      expect(f.views.stats().cursors).toBe(0);
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("V04 disposal between catalogue authorization and list publication cannot recreate cursors", async () => {
    const f = fixture();
    f.add("one", true);
    f.add("two", true);
    const recipient = { ...f.recipient, current: () => {
      queueMicrotask(() => {
        f.views.dispose();
      });
      return true;
    } };
    await expect(f.views.list(recipient, { channel: "ahp-root://", limit: 1 })).rejects.toThrow();
    expect(f.views.stats().cursors).toBe(0);
  });
  it("V04 timed-out view resolution retains its bounded admission slot until actual settlement", async () => {
    vi.useFakeTimers();
    try {
      const gate = Promise.withResolvers<undefined>();
      const f = fixture({ resolve: async ({ resource }) => {
        await gate.promise;
        return { route: { origin: resource, targets: [resource] } };
      } });
      const record = f.add("one", true);
      const pending = Array.from({ length: 64 }, () => f.views.snapshot(f.recipient, record.resource.id).catch(() => undefined));
      expect(f.views.stats().active).toBe(64);
      await expect(f.views.snapshot(f.recipient, record.resource.id)).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(5001);
      await Promise.all(pending);
      expect(f.views.stats().active).toBe(64);
      gate.resolve(undefined);
      await vi.waitFor(() => {
        expect(f.views.stats().active).toBe(0);
      });
      f.views.dispose();
      await expect(f.views.snapshot(f.recipient, record.resource.id)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("V04 ordinary source callbacks never run after aggregate freshness", async () => {
    const f = fixture();
    const record = f.add("one", true);
    const proof = await f.views.snapshot(f.recipient, record.resource.id);
    const read = vi.spyOn(f.source, "record").mockImplementation(() => {
      f.registry.teardown(record.resource);
      return record;
    });
    expect(f.views.current(f.recipient, [proof])).toBe(true);
    expect(read).not.toHaveBeenCalled();
    f.records.delete(record.resource.id);
    expect(f.views.current(f.recipient, [proof])).toBe(false);
  });
  it("V02/V05 projects every supported metadata transition with the actual SDK reducer", () => {
    let canonical: SessionState = { lifecycle: SESSION_LIFECYCLE_CREATING, provider: "mock", title: "title", status: SESSION_STATUS_IDLE, activeClients: [], chats: [] };
    let projected = projectSessionView(canonical);
    const tool = { name: "SCHEMA-CANARY", inputSchema: { type: "object", description: "SCHEMA-CANARY" } };
    const actions = [
      { type: ACTION_TYPE_SESSION_READY },
      { type: ACTION_TYPE_SESSION_META_CHANGED, _meta: { "x-ahp-application": { toolContracts: [tool] } } },
      { type: ACTION_TYPE_SESSION_SERVER_TOOLS_CHANGED, tools: [tool] },
      { type: ACTION_TYPE_SESSION_ACTIVE_CLIENT_SET, activeClient: { clientId: "one", tools: [tool] } },
      { type: ACTION_TYPE_SESSION_ACTIVE_CLIENT_SET, activeClient: { clientId: "one", displayName: "One", tools: [tool] } },
      { type: ACTION_TYPE_SESSION_TITLE_CHANGED, title: "authored SCHEMA-CANARY remains text" },
      { type: ACTION_TYPE_SESSION_IS_READ_CHANGED, isRead: true }, { type: ACTION_TYPE_SESSION_IS_ARCHIVED_CHANGED, isArchived: true },
      { type: ACTION_TYPE_SESSION_ACTIVE_CLIENT_REMOVED, clientId: "one" },
      { type: ACTION_TYPE_SESSION_CREATION_FAILED, error: { errorType: "SCHEMA-CANARY", message: "SCHEMA-CANARY" } },
    ] as SessionAction[];
    for (const action of actions) {
      canonical = sessionReducer(canonical, action);
      projected = sessionReducer(projected, projectSessionViewAction(action));
      expect(projected).toEqual(projectSessionView(canonical));
      expect(JSON.stringify({ ...projected, title: "" })).not.toContain("SCHEMA-CANARY");
    }
    expect(projected.title).toBe("authored SCHEMA-CANARY remains text");
    expect(canonical.serverTools).toEqual([tool]);
  });

  it("V01/V02/V06 requires actual grants and projects copies without canonical mutation", async () => {
    const f = fixture();
    const allowed = f.add("allowed", true);
    const hidden = f.add("hidden", false);
    await expect(f.views.snapshot(f.recipient, hidden.resource.id)).rejects.toThrow("Protected view unavailable");
    const proof = await f.views.snapshot(f.recipient, allowed.resource.id);
    expect(proof.current()).toBe(true);
    expect(f.views.current(f.recipient, [proof])).toBe(true);
    expect(f.views.current({ ...f.recipient }, [proof])).toBe(false);
    expect(f.views.current(f.recipient, [{ ...proof }])).toBe(false);
    expect(Object.isFrozen(proof)).toBe(true);
    expect(Object.isFrozen(proof.stamps)).toBe(true);
    expect(JSON.stringify(proof.value)).not.toContain("SECRET-SCHEMA-CANARY");
    expect(JSON.stringify(f.source.snapshot(allowed.resource.id))).toContain("SECRET-SCHEMA-CANARY");
    const other = { ...f.recipient, actor: { ...f.recipient.actor, actor: { ...f.recipient.actor.actor, principal: { domainId: "local", subject: "other" } } } };
    await expect(f.views.snapshot(other, allowed.resource.id)).rejects.toThrow();
  });

  for (const denied of [{ reveal: false }, { admitted: false }, { mandatory: true }, { permission: () => Promise.resolve("deny" as const) }]) {
    it("V01 denies absent resource disclosure consent or permission denial " + JSON.stringify(denied), async () => {
      const f = fixture(denied);
      const record = f.add("one", true);
      await expect(f.views.snapshot(f.recipient, record.resource.id)).rejects.toThrow();
    });
  }
  it("V01 discovery preserves explicit reveal consent without running invocation challenges", async () => {
    const f = fixture({ challenge: true });
    const record = f.add("one", true);
    const proof = await f.views.snapshot(f.recipient, record.resource.id);
    expect(proof.current()).toBe(true);
    expect(JSON.stringify(proof.value)).not.toContain("SECRET-SCHEMA-CANARY");
  });
  it("V01 denies provider substitution and a resolver that changes the canonical origin", async () => {
    const f = fixture();
    const record = f.add("one", true);
    record.providerId = "not-admitted";
    await expect(f.views.snapshot(f.recipient, record.resource.id)).rejects.toThrow();
    const substituted = fixture({ resolve: ({ resource }) => ({ route: { origin: { ...resource, instanceId: "substituted" }, targets: [resource] } }) });
    const other = substituted.add("two", true);
    await expect(substituted.views.snapshot(substituted.recipient, other.resource.id)).rejects.toThrow();
  });

  it("V03 filters before counts and opaque pagination; actor and stale catalogue cursors deny", async () => {
    const f = fixture();
    f.add("one", true);
    f.add("HIDDEN-ROW-CANARY", false);
    f.add("two", true);
    const root = await f.views.snapshot(f.recipient, "ahp-root://");
    expect(root.value.state).toEqual({ agents: [], activeSessions: 2 });
    expect(rootReducer({ agents: [], activeSessions: 0 }, { type: ACTION_TYPE_ROOT_ACTIVE_SESSIONS_CHANGED, activeSessions: 2 })).toEqual(root.value.state);
    const page = await f.views.list(f.recipient, { channel: "ahp-root://", limit: 1 });
    expect(page.value.items.map((row) => row.title)).toEqual(["one"]);
    expect(JSON.stringify(page.value)).not.toContain("HIDDEN");
    expect(page.value.nextCursor).toMatch(/^[a-f0-9-]{36}$/);
    await expect(f.views.list({ ...f.recipient }, { channel: "ahp-root://", cursor: page.value.nextCursor })).rejects.toThrow();
    const next = await f.views.list(f.recipient, { channel: "ahp-root://", limit: 1, cursor: page.value.nextCursor });
    expect(next.value.items.map((row) => row.title)).toEqual(["two"]);
    const stale = await f.views.list(f.recipient, { channel: "ahp-root://", limit: 1 });
    f.add("three", true);
    expect(stale.current()).toBe(false);
    await expect(f.views.list(f.recipient, { channel: "ahp-root://", cursor: stale.value.nextCursor })).rejects.toThrow();
  });

  it("V04 denies a stale resource incarnation and revocation during asynchronous permission", async () => {
    const waiting: { value?: Promise<"allow"> } = {};
    const f = fixture({ permission: () => waiting.value ?? Promise.resolve("allow") });
    const record = f.add("one", true);
    const proof = await f.views.snapshot(f.recipient, record.resource.id);
    const gate = Promise.withResolvers<"allow">();
    waiting.value = gate.promise;
    const pending = f.views.snapshot(f.recipient, record.resource.id);
    await Promise.resolve();
    await Promise.resolve();
    f.registry.teardown(record.resource);
    gate.resolve("allow");
    await expect(pending).rejects.toThrow();
    expect(proof.current()).toBe(false);
    f.records.delete(record.resource.id);
    f.add("one", true);
    expect(proof.current()).toBe(false);
  });

  it("V04 a final recipient callback revocation cannot pass an already prepared proof", async () => {
    const f = fixture();
    const record = f.add("one", true);
    let revoke = false;
    const recipient = { ...f.recipient, current: () => {
      if (revoke) f.registry.teardown(record.resource);
      return true;
    } };
    const proof = await f.views.snapshot(recipient, record.resource.id);
    revoke = true;
    expect(proof.current()).toBe(false);
  });
});
