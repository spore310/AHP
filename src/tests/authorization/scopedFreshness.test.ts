import { describe, expect, it } from "vitest";
import { createReferenceAuthorizer, type ResourceRef, type ScopedPolicyBinding } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";
import { scopedFresh } from "@authorization/helpers/evaluate/helpers";

const actor = { kind: "user" as const, principal: { domainId: "local", subject: "alice" } };
const caller = { actor, connectionId: "connection", authRevision: "auth" };
const policy = { id: "access", revision: 1 };
const ref = (id: string, kind = "session"): ResourceRef => ({ domainId: "local", kind, id: `${kind}:/${id}`, instanceId: id });
const key = (r: ResourceRef) => `${r.domainId}\u0000${r.kind}\u0000${r.id}\u0000${r.instanceId}`;
const route = (scope: ResourceRef) => ({ origin: scope, targets: [scope] });
const binding = (id: string, scope: ResourceRef, parent?: string): ScopedPolicyBinding => ({
  id, scope, actor, roles: [], policies: [policy], revision: 1,
  authority: parent === undefined ? { kind: "host-policy", policy } : { kind: "delegation", issuer: actor, parentGrantId: parent },
});
const make = () => createReferenceAuthorizer({ now: () => 1000, policies: createPolicyFactory({ policies: [{ ...policy,
  operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
}] }) });
type Registry = ReturnType<typeof make>;
const install = (r: Registry, scope: ResourceRef, parent?: ResourceRef) => {
  r.installResource({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none", ...(parent === undefined ? {} : { grantParent: parent }) });
};
const decide = (r: Registry, scope: ResourceRef, id: string) => r.evaluate({ actor: caller, operation: "invoke", bindingId: id, policyRef: policy, scope, route: route(scope) });

describe("scoped decision freshness", () => {
  it("records an absent binding and invalidates when one is added", async () => {
    const r = make();
    const a = ref("a");
    install(r, a);
    const denied = await decide(r, a, "grant");
    expect(denied.decision.effect).toBe("deny");
    expect(denied.stamp.dependencies).toEqual([{ resource: key(a), generation: r.resourceGeneration(a) }]);
    expect(scopedFresh(r, denied.stamp)).toBe(true);
    r.installBinding(binding("grant", a));
    expect(scopedFresh(r, denied.stamp)).toBe(false);
  });
  it("isolates local unrelated mutations while retaining matches' global gate", async () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    install(r, a);
    r.installBinding(binding("grant", a));
    const allowed = await decide(r, a, "grant");
    expect(allowed.decision.effect).toBe("allow");
    expect(r.matches(allowed.stamp, caller)).toBe(true);
    install(r, b);
    r.installBinding(binding("other", b));
    expect(scopedFresh(r, allowed.stamp)).toBe(true);
    expect(r.matches(allowed.stamp, caller)).toBe(false);
    expect(r.removeBinding({ bindingId: "grant", scope: a, revision: 1 })).toBe(true);
    expect(scopedFresh(r, allowed.stamp)).toBe(false);
  });
  it("records route registrations and a missing mandatory binding", async () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    const fullRoute = { origin: a, targets: [b] };
    r.installResource({ resource: a, owner: actor.principal, route: fullRoute, externalAuthority: "none" });
    r.installResource({ resource: b, owner: actor.principal, route: fullRoute, mandatory: [{ ref: policy, applicable: true }], externalAuthority: "none" });
    r.installBinding(binding("grant", a));
    const denied = await r.evaluate({ actor: caller, operation: "invoke", bindingId: "grant", policyRef: policy, scope: a, route: fullRoute });
    expect(denied.decision.effect).toBe("deny");
    expect(denied.stamp.dependencies.map((d) => d.resource)).toEqual([key(a), key(b)].sort());
    expect(scopedFresh(r, denied.stamp)).toBe(true);
    r.installBinding(binding("mandatory", b));
    expect(scopedFresh(r, denied.stamp)).toBe(false);
  });
  it("invalidates when another route resource registration changes", async () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    const fullRoute = { origin: a, targets: [b] };
    r.installResource({ resource: a, owner: actor.principal, route: fullRoute, externalAuthority: "none" });
    r.installResource({ resource: b, owner: actor.principal, route: fullRoute, externalAuthority: "none" });
    r.installBinding(binding("grant", a));
    const allowed = await r.evaluate({ actor: caller, operation: "invoke", bindingId: "grant", policyRef: policy, scope: a, route: fullRoute });
    expect(allowed.decision.effect).toBe("allow");
    expect(allowed.stamp.dependencies.map((item) => item.resource)).toContain(key(b));
    expect(scopedFresh(r, allowed.stamp)).toBe(true);
    r.installResource({ resource: b, owner: actor.principal, route: fullRoute, externalAuthority: "required" });
    expect(scopedFresh(r, allowed.stamp)).toBe(false);
  });
  it("invalidates when an admission is installed", async () => {
    const policies = createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
    }], bindings: [{ sessionType: { key: "chat", version: 1 }, providerId: "host", admitted: { policies: [policy], namespaces: [] }, mandatory: [] }] });
    const r = createReferenceAuthorizer({ policies, now: () => 1000 });
    const a = ref("a");
    install(r, a);
    r.installBinding(binding("grant", a));
    const allowed = await decide(r, a, "grant");
    expect(allowed.decision.effect).toBe("allow");
    expect(scopedFresh(r, allowed.stamp)).toBe(true);
    r.installAdmission({ sessionType: { key: "chat", version: 1 }, providerId: "host" });
    expect(scopedFresh(r, allowed.stamp)).toBe(false);
  });
  it("invalidates on relationship and global evaluator changes", async () => {
    const r = make();
    const root = ref("root");
    const other = ref("other");
    const leaf = ref("leaf", "document");
    install(r, root);
    install(r, other);
    install(r, leaf, root);
    r.installBinding(binding("grant", leaf));
    const before = await decide(r, leaf, "grant");
    expect(before.stamp.dependencies.map((d) => d.resource)).toContain(key(root));
    install(r, leaf, other);
    expect(scopedFresh(r, before.stamp)).toBe(false);
    const after = await decide(r, leaf, "grant");
    expect(scopedFresh(r, after.stamp)).toBe(true);
    r.installPolicyExtensionEvaluator(policy, () => "allow");
    expect(scopedFresh(r, after.stamp)).toBe(false);
  });
  it("does not cache decisions involving external authority", async () => {
    const r = make();
    const a = ref("a");
    r.installResource({ resource: a, owner: actor.principal, route: route(a), externalAuthority: "required" });
    const denied = await decide(r, a, "missing");
    expect(denied.decision.effect).toBe("deny");
    expect(denied.stamp.cacheable).toBe(false);
    expect(scopedFresh(r, denied.stamp)).toBe(false);
  });
  it("marks callback decisions and raced denials non-cacheable", async () => {
    let resume: ((value: "allow") => void) | undefined;
    let started: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const result = new Promise<"allow">((resolve) => {
      resume = resolve;
    });
    const policies = createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] }, requiredPermissions: ["check"] } },
      challenge: { required: false },
    }] });
    const r = createReferenceAuthorizer({ now: () => 1000, policies, permissionEvaluators: { check: () => {
      started?.();
      return result;
    } } });
    const a = ref("a");
    install(r, a);
    r.installBinding(binding("grant", a));
    const pending = decide(r, a, "grant");
    await entered;
    install(r, ref("other"));
    resume?.("allow");
    const raced = await pending;
    expect(raced.decision).toEqual({ effect: "deny", code: "stale" });
    expect(raced.stamp.cacheable).toBe(false);
    expect(scopedFresh(r, raced.stamp)).toBe(false);
    const allowed = await decide(r, a, "grant");
    expect(allowed.decision.effect).toBe("allow");
    expect(allowed.stamp.cacheable).toBe(false);
    expect(scopedFresh(r, allowed.stamp)).toBe(false);
    expect(r.matches(allowed.stamp, caller)).toBe(true);
  });
  it("records delegated and resource ancestors", async () => {
    const r = make();
    const root = ref("root");
    const leaf = ref("leaf", "document");
    install(r, root);
    install(r, leaf, root);
    r.installBinding(binding("parent", root));
    r.installBinding(binding("child", leaf, "parent"));
    const allowed = await decide(r, leaf, "child");
    expect(allowed.decision.effect).toBe("allow");
    expect(allowed.stamp.dependencies.map((d) => d.resource)).toContain(key(root));
    expect(scopedFresh(r, allowed.stamp)).toBe(true);
    expect(r.removeBinding({ bindingId: "parent", scope: root, revision: 1 })).toBe(true);
    expect(scopedFresh(r, allowed.stamp)).toBe(false);
  });
});
