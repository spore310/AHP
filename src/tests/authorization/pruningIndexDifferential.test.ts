import { describe, expect, it } from "vitest";

import { createReferenceAuthorizer, type ResourceRef, type ScopedPolicyBinding } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";
import { POLICY_LIMIT_ABSOLUTE } from "@authorization/constants";

const actor = { kind: "user" as const, principal: { domainId: "local", subject: "alice" } };
const caller = { actor, connectionId: "connection", authRevision: "auth" };
const policy = { id: "access", revision: 1 };
const resource = (id: string, kind = "document"): ResourceRef => ({ domainId: "local", kind, id: `${kind}:/${id}`, instanceId: id });
const root = resource("root", "session");
const other = resource("other", "session");
const middle = resource("middle");
const leaf = resource("leaf");
const route = (scope: ResourceRef) => ({ origin: scope, targets: [scope] });
const grant = (id: string, scope: ResourceRef, parent?: string): ScopedPolicyBinding => ({
  id, scope, actor, roles: [], policies: [policy], revision: 1,
  authority: parent === undefined ? { kind: "host-policy", policy } : { kind: "delegation", issuer: actor, parentGrantId: parent },
});
type Registry = ReturnType<typeof createReferenceAuthorizer>;
type Step = { name: string; run: (registry: Registry) => void };
type Scenario = { name: string; setup: (registry: Registry) => void; steps: Step[]; probes: { id: string; scope: ResourceRef }[] };
const install = (registry: Registry, scope: ResourceRef, parent?: ResourceRef) => {
  registry.installResource({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none", ...(parent === undefined ? {} : { grantParent: parent }) });
};
const add = (registry: Registry, id: string, scope: ResourceRef, parent?: string) => {
  registry.installBinding(grant(id, scope, parent));
};
const remove = (registry: Registry, id: string, scope: ResourceRef) => registry.removeBinding({ bindingId: id, scope, revision: 1 });
const tree = (registry: Registry) => {
  install(registry, root);
  install(registry, other);
  install(registry, middle, root);
  install(registry, leaf, middle);
};
const probes = [{ id: "root-grant", scope: root }, { id: "child", scope: leaf }, { id: "host", scope: leaf }, { id: "independent", scope: other }];
const chain = (registry: Registry) => {
  tree(registry);
  add(registry, "root-grant", root);
  add(registry, "child", leaf, "root-grant");
  add(registry, "independent", other);
};
// These expectations were verified equal in a one-off differential: pre-index 925e415 versus 9c94e4b.
const scenarios: Scenario[] = [
  { name: "1 ancestor relationship change under host binding", probes, setup: (r) => {
    tree(r);
    add(r, "host", leaf);
    add(r, "independent", other);
  }, steps: [
    { name: "change ancestor relationship", run: (r) => { install(r, middle, other); } },
    { name: "tear down new ancestor", run: (r) => { r.teardown(other); } },
  ] },
  { name: "2 delegated child grandparent changes", probes, setup: chain, steps: [
    { name: "change grandparent relationship", run: (r) => { install(r, middle, other); } },
  ] },
  { name: "3 teardown and reinstall mid-chain", probes, setup: chain, steps: [
    { name: "teardown middle", run: (r) => { r.teardown(middle); } },
    { name: "reinstall middle", run: (r) => { install(r, middle, root); } },
  ] },
  { name: "4 install binding with missing scope then install scope", probes, setup: (r) => {
    install(r, root);
    install(r, other);
    add(r, "independent", other);
  }, steps: [
    { name: "install missing-scope binding", run: (r) => { add(r, "host", leaf); } },
    { name: "install scope", run: (r) => { install(r, leaf, root); } },
  ] },
  { name: "5 reparent before old ancestor teardown", probes, setup: (r) => {
    tree(r);
    add(r, "host", leaf);
    add(r, "independent", other);
  }, steps: [
    { name: "reparent leaf", run: (r) => { install(r, leaf, other); } },
    { name: "teardown old ancestor", run: (r) => { r.teardown(middle); } },
  ] },
  { name: "6 reuse binding id and remove chain", probes, setup: chain, steps: [
    { name: "remove root chain", run: (r) => { remove(r, "root-grant", root); } },
    { name: "reinstall root id", run: (r) => { add(r, "root-grant", root); } },
    { name: "reinstall child id", run: (r) => { add(r, "child", leaf, "root-grant"); } },
    { name: "remove reinstalled chain", run: (r) => { remove(r, "root-grant", root); } },
    { name: "reinstall independent id", run: (r) => {
      remove(r, "independent", other);
      add(r, "independent", other);
    } },
  ] },
  { name: "7 maximum-depth chain root removal", probes: [
    { id: "root-grant", scope: root }, ...Array.from({ length: POLICY_LIMIT_ABSOLUTE.delegationDepth }, (_, i) => ({ id: `depth-${String(i + 1)}`, scope: root })),
    { id: "independent", scope: other },
  ], setup: (r) => {
    install(r, root);
    install(r, other);
    add(r, "root-grant", root);
    add(r, "independent", other);
    for (let i = 1; i <= POLICY_LIMIT_ABSOLUTE.delegationDepth; i += 1) add(r, `depth-${String(i)}`, root, i === 1 ? "root-grant" : `depth-${String(i - 1)}`);
  }, steps: [{ name: "remove maximum-depth root", run: (r) => { remove(r, "root-grant", root); } }] },
];

const make = (): Registry => createReferenceAuthorizer({ now: () => 1000, policies: createPolicyFactory({ policies: [{ ...policy,
  operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
}] }) });
const evaluate = (registry: Registry, scenario: Scenario) => Promise.all(scenario.probes.map(({ id, scope }) => registry.evaluate({
  actor: caller, operation: "invoke", bindingId: id, policyRef: policy, scope, route: route(scope),
})));

async function observe(scenario: Scenario, count: number, ordering: "uninterrupted" | "prune" | "evaluate") {
  const registry = make();
  scenario.setup(registry);
  const initial = await evaluate(registry, scenario);
  const fence = registry.captureFence();
  for (let index = 0; index < count; index += 1) {
    const step = scenario.steps[index];
    if (step === undefined) throw new Error("Missing step");
    step.run(registry);
    if (index + 1 < count && ordering === "prune") registry.matchesAll([], caller);
    if (index + 1 < count && ordering === "evaluate") await evaluate(registry, scenario);
  }
  const fenceBeforePrune = fence();
  const currentStamps = initial.map(({ stamp }) => registry.matchesAll([stamp], caller));
  const fenceAfterPrune = fence();
  const decisions = await evaluate(registry, scenario);
  return { fenceBeforePrune, currentStamps, fenceAfterPrune, decisions: decisions.map(({ decision, stamp }) => ({ decision, epoch: stamp.epoch, grantRevision: stamp.grantRevision })) };
}

// Each row is [step, epoch, grant revision, decisions], with A=allow and D=missing-authority.
// Both fences were false in every observation. The unrelated independent stamp
// remains current in scenario 4 after the isolated missing-scope binding change.
const expected: Record<string, readonly (readonly [string, number, number, string])[]> = {
  "1 ancestor relationship change under host binding": [
    ["change ancestor relationship", 7, 7, "DDAA"], ["tear down new ancestor", 9, 9, "DDDD"],
  ],
  "2 delegated child grandparent changes": [["change grandparent relationship", 9, 9, "ADDA"]],
  "3 teardown and reinstall mid-chain": [["teardown middle", 8, 8, "ADDA"], ["reinstall middle", 9, 9, "ADDA"]],
  "4 install binding with missing scope then install scope": [
    ["install missing-scope binding", 4, 4, "DDDA"], ["install scope", 5, 5, "DDAA"],
  ],
  "5 reparent before old ancestor teardown": [["reparent leaf", 7, 7, "DDAA"], ["teardown old ancestor", 8, 8, "DDAA"]],
  "6 reuse binding id and remove chain": [
    ["remove root chain", 8, 8, "DDDA"], ["reinstall root id", 9, 9, "ADDA"], ["reinstall child id", 10, 10, "AADA"],
    ["remove reinstalled chain", 11, 11, "DDDA"], ["reinstall independent id", 13, 13, "DDDA"],
  ],
  "7 maximum-depth chain root removal": [["remove maximum-depth root", 37, 37, "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDA"]],
};

describe("indexed pruning observations", () => {
  it.each(scenarios)("$name", async (scenario) => {
    const observations: unknown[] = [];
    const orderings = ["uninterrupted", "prune", "evaluate"] as const;
    for (const ordering of orderings) {
      for (let count = 1; count <= scenario.steps.length; count += 1) {
        observations.push({ ordering, step: scenario.steps[count - 1]?.name, result: await observe(scenario, count, ordering) });
      }
    }
    const rows = expected[scenario.name];
    if (rows === undefined) throw new Error("Missing expected observations");
    const recorded = orderings.flatMap((ordering) => rows.map(([step, epoch, grantRevision, effects]) => ({
      ordering, step, result: {
        fenceBeforePrune: false,
        currentStamps: Array.from(effects, (_, index) => scenario.name === "4 install binding with missing scope then install scope" && index === 3),
        fenceAfterPrune: false,
        decisions: Array.from(effects, (effect) => ({
          decision: effect === "A" ? { effect: "allow", reveal: false, challengeRequired: false } : { effect: "deny", code: "missing-authority" },
          epoch, grantRevision,
        })),
      },
    })));
    expect(observations).toEqual(recorded);
  });
});
