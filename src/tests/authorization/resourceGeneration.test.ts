import { describe, expect, it } from "vitest";

import { createReferenceAuthorizer, type ResourceRef, type ScopedPolicyBinding } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";

const actor = { kind: "user" as const, principal: { domainId: "local", subject: "alice" } };
const caller = { actor, connectionId: "connection", authRevision: "auth" };
const policy = { id: "access", revision: 1 };
const ref = (id: string, kind = "session"): ResourceRef => ({ domainId: "local", kind, id: `${kind}:/${id}`, instanceId: id });
const route = (scope: ResourceRef) => ({ origin: scope, targets: [scope] });
const binding = (id: string, scope: ResourceRef, expiresAt?: string, parent?: string): ScopedPolicyBinding => ({
  id, scope, actor, roles: [], policies: [policy], revision: 1,
  authority: parent === undefined ? { kind: "host-policy", policy } : { kind: "delegation", issuer: actor, parentGrantId: parent },
  ...(expiresAt === undefined ? {} : { expiresAt }),
});
const make = (now = () => 1000) => createReferenceAuthorizer({ now, policies: createPolicyFactory({ policies: [{ ...policy,
  operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
}] }) });
type Registry = ReturnType<typeof make>;
const install = (registry: Registry, scope: ResourceRef, parent?: ResourceRef) => {
  registry.installResource({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none", ...(parent === undefined ? {} : { grantParent: parent }) });
};
const remove = (registry: Registry, id: string, scope: ResourceRef) => registry.removeBinding({ bindingId: id, scope, revision: 1 });
const decision = (registry: Registry, scope: ResourceRef, bindingId: string) => registry.evaluate({
  actor: caller, operation: "invoke", bindingId, policyRef: policy, scope, route: route(scope),
});

describe("resource authorization generation", () => {
  it("isolates new resource installation and a previously denied binding addition and removal", async () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    install(r, b);
    const initialA = r.resourceGeneration(a);
    const initialB = r.resourceGeneration(b);
    install(r, a);
    expect(r.resourceGeneration(a)).not.toBe(initialA);
    expect(r.resourceGeneration(b)).toBe(initialB);
    expect((await decision(r, a, "grant")).decision.effect).toBe("deny");
    const before = r.resourceGeneration(a);
    r.installBinding(binding("grant", a));
    expect(r.resourceGeneration(a)).not.toBe(before);
    expect(r.resourceGeneration(b)).toBe(initialB);
    expect((await decision(r, a, "grant")).decision.effect).toBe("allow");
    const added = r.resourceGeneration(a);
    expect(() => {
      r.installBinding({ ...binding("grant", a), revision: 2 });
    }).toThrow("Conflicting binding replacement.");
    expect(r.resourceGeneration(a)).toBe(added);
    expect(remove(r, "grant", a)).toBe(true);
    expect(r.resourceGeneration(a)).not.toBe(added);
    expect(r.resourceGeneration(b)).toBe(initialB);
    expect((await decision(r, a, "grant")).decision.effect).toBe("deny");
    const removed = r.resourceGeneration(a);
    r.installBinding({ ...binding("grant", a), revision: 2 });
    expect(r.resourceGeneration(a)).not.toBe(removed);
    expect(r.resourceGeneration(b)).toBe(initialB);
    expect((await decision(r, a, "grant")).decision.effect).toBe("allow");
  });

  it("globally invalidates an ungranted descendant on ancestor reparenting", () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    const middle = ref("middle", "document");
    const leaf = ref("leaf", "document");
    const unrelated = ref("unrelated");
    install(r, a);
    install(r, b);
    install(r, middle, a);
    install(r, leaf, middle);
    install(r, unrelated);
    const beforeLeaf = r.resourceGeneration(leaf);
    const beforeOther = r.resourceGeneration(unrelated);
    install(r, middle, b);
    expect(r.resourceGeneration(leaf)).not.toBe(beforeLeaf);
    expect(r.resourceGeneration(unrelated)).not.toBe(beforeOther);
  });

  it("invalidates delegated descendants when the parent is removed", () => {
    const r = make();
    const root = ref("root");
    const leaf = ref("leaf", "document");
    install(r, root);
    install(r, leaf, root);
    r.installBinding(binding("parent", root));
    r.installBinding(binding("child", leaf, undefined, "parent"));
    const beforeRoot = r.resourceGeneration(root);
    const beforeLeaf = r.resourceGeneration(leaf);
    expect(remove(r, "parent", root)).toBe(true);
    expect(r.resourceGeneration(root)).not.toBe(beforeRoot);
    expect(r.resourceGeneration(leaf)).not.toBe(beforeLeaf);
  });

  it("globally invalidates on delegated binding installation", () => {
    const r = make();
    const root = ref("root");
    const leaf = ref("leaf", "document");
    const unrelated = ref("unrelated");
    install(r, root);
    install(r, leaf, root);
    install(r, unrelated);
    r.installBinding(binding("parent", root));
    const beforeLeaf = r.resourceGeneration(leaf);
    const beforeOther = r.resourceGeneration(unrelated);
    r.installBinding(binding("child", leaf, undefined, "parent"));
    expect(r.resourceGeneration(leaf)).not.toBe(beforeLeaf);
    expect(r.resourceGeneration(unrelated)).not.toBe(beforeOther);
  });

  it("globally invalidates delegated descendants when their parent expires", () => {
    let time = 1000;
    const r = make(() => time);
    const root = ref("root");
    const leaf = ref("leaf", "document");
    const unrelated = ref("unrelated");
    install(r, root);
    install(r, leaf, root);
    install(r, unrelated);
    r.installBinding(binding("parent", root, new Date(2000).toISOString()));
    r.installBinding(binding("child", leaf, undefined, "parent"));
    const beforeLeaf = r.resourceGeneration(leaf);
    const beforeOther = r.resourceGeneration(unrelated);
    time = 2000;
    expect(r.matchesAll([], caller)).toBe(true);
    expect(r.resourceGeneration(leaf)).not.toBe(beforeLeaf);
    expect(r.resourceGeneration(unrelated)).not.toBe(beforeOther);
  });

  it("invalidates expired isolated bindings when pruning, but not unrelated resources", () => {
    let time = 1000;
    const r = make(() => time);
    const a = ref("a");
    const b = ref("b");
    install(r, a);
    install(r, b);
    r.installBinding(binding("grant", a, new Date(2000).toISOString()));
    const beforeA = r.resourceGeneration(a);
    const beforeB = r.resourceGeneration(b);
    time = 2000;
    expect(r.matchesAll([], caller)).toBe(true);
    expect(r.resourceGeneration(a)).not.toBe(beforeA);
    expect(r.resourceGeneration(b)).toBe(beforeB);
  });

  it("globally invalidates when a binding is usable as a mandatory route contribution", () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    const unrelated = ref("unrelated");
    install(r, a);
    r.installResource({ resource: b, owner: actor.principal, route: { origin: b, targets: [a] }, externalAuthority: "none" });
    install(r, unrelated);
    const beforeB = r.resourceGeneration(b);
    const beforeOther = r.resourceGeneration(unrelated);
    r.installBinding(binding("grant", a));
    expect(r.resourceGeneration(b)).not.toBe(beforeB);
    expect(r.resourceGeneration(unrelated)).not.toBe(beforeOther);
  });

  it("globally invalidates replacement and teardown of resources", () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    install(r, a);
    install(r, b);
    const before = r.resourceGeneration(b);
    r.installResource({ resource: a, owner: actor.principal, route: route(a), externalAuthority: "required" });
    expect(r.resourceGeneration(b)).not.toBe(before);
    const replacement = r.resourceGeneration(b);
    r.teardown(a);
    expect(r.resourceGeneration(b)).not.toBe(replacement);
  });

  it("globally invalidates admission and policy evaluator installation", () => {
    const policies = createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
    }], bindings: [{ sessionType: { key: "chat", version: 1 }, providerId: "host", admitted: { policies: [policy], namespaces: [] }, mandatory: [] }] });
    const r = createReferenceAuthorizer({ policies, now: () => 1000 });
    const a = ref("a");
    const b = ref("b");
    install(r, a);
    install(r, b);
    const beforeA = r.resourceGeneration(a);
    const beforeB = r.resourceGeneration(b);
    r.installAdmission({ sessionType: { key: "chat", version: 1 }, providerId: "host" });
    expect(r.resourceGeneration(a)).not.toBe(beforeA);
    expect(r.resourceGeneration(b)).not.toBe(beforeB);
    const admittedA = r.resourceGeneration(a);
    const admittedB = r.resourceGeneration(b);
    r.installPolicyExtensionEvaluator(policy, () => "allow");
    expect(r.resourceGeneration(a)).not.toBe(admittedA);
    expect(r.resourceGeneration(b)).not.toBe(admittedB);
  });

  it("falls back globally when resource generation history reaches its bound", () => {
    const r = createReferenceAuthorizer({ now: () => 1000, policies: createPolicyFactory({ policies: [] }), caps: { maxResources: 1, maxBindings: 1 } });
    const a = ref("a");
    const b = ref("b");
    const c = ref("c");
    const unrelated = ref("unrelated");
    r.installBinding(binding("grant-a", a));
    expect(remove(r, "grant-a", a)).toBe(true);
    r.installBinding(binding("grant-b", b));
    expect(remove(r, "grant-b", b)).toBe(true);
    const before = r.resourceGeneration(unrelated);
    r.installBinding(binding("grant-c", c));
    expect(r.resourceGeneration(unrelated)).not.toBe(before);
  });

  it("preserves generations on identical installs and failed removal", () => {
    const r = make();
    const a = ref("a");
    install(r, a);
    r.installBinding(binding("grant", a));
    const before = r.resourceGeneration(a);
    install(r, a);
    r.installBinding(binding("grant", a));
    expect(remove(r, "missing", a)).toBe(false);
    expect(r.resourceGeneration(a)).toBe(before);
  });

  it("globally invalidates on an unattributed external authority change", () => {
    const r = make();
    const a = ref("a");
    const b = ref("b");
    install(r, a);
    install(r, b);
    const beforeA = r.resourceGeneration(a);
    const beforeB = r.resourceGeneration(b);
    r.invalidateExternal("external-revision");
    expect(r.resourceGeneration(a)).not.toBe(beforeA);
    expect(r.resourceGeneration(b)).not.toBe(beforeB);
  });
});
