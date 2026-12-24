import { describe, expect, it } from "vitest";
import { createReferenceAuthorizer, type LocalDecisionStamp, type ResourceRef, type ScopedPolicyBinding } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";
import { scopedFresh } from "@authorization/helpers/evaluate/helpers";

const actor = { kind: "user" as const, principal: { domainId: "local", subject: "alice" } };
const caller = { actor, connectionId: "conn", authRevision: "one" };
const policy = { id: "access", revision: 1 };
const ref = (id: string, kind = "session"): ResourceRef => ({ domainId: "local", kind, id: `${kind}:/${id}`, instanceId: id });
const route = (resource: ResourceRef) => ({ origin: resource, targets: [resource] });
const binding = (id: string, scope: ResourceRef, parent?: string): ScopedPolicyBinding => ({
  id, scope, actor, roles: [], policies: [policy], revision: 1,
  authority: parent === undefined ? { kind: "host-policy", policy } : { kind: "delegation", issuer: actor, parentGrantId: parent },
});

describe("scoped matches differential", () => {
  it("relaxes only the global revision gate for unchanged scoped dependencies", async () => {
    const policies = createPolicyFactory({ policies: [{ ...policy, operations: {
      invoke: { actor: { mode: "direct-grant", actors: ["user"] } },
    }, challenge: { required: false } }], bindings: [{ sessionType: { key: "chat", version: 1 }, providerId: "host", admitted: { policies: [policy], namespaces: [] }, mandatory: [] }] });
    let now = 1000;
    const r = createReferenceAuthorizer({ policies, now: () => now });
    const root = ref("root");
    const leaf = ref("leaf", "document");
    const other = ref("other");
    const install = (resource: ResourceRef, parent?: ResourceRef) => {
      r.installResource({ resource, owner: actor.principal, route: route(resource), externalAuthority: "none", ...(parent === undefined ? {} : { grantParent: parent }) });
    };
    install(root);
    install(leaf, root);
    install(other);
    let parentPresent = false;
    let childPresent = false;
    let otherPresent = false;
    let admitted = false;
    let seed = 0x5eed1234;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const prior: { stamp: LocalDecisionStamp; fence: () => boolean; issued: boolean; scope: ResourceRef; id: string }[] = [];
    // These fixtures use no external proofs or expiries. This is the old predicate's
    // revision, actor, route-registration and deadline logic for that bounded case.
    const otherChecks = ({ stamp, issued }: (typeof prior)[number]): boolean => issued && now < stamp.validUntil
      && JSON.stringify(stamp.authority.actor) === JSON.stringify(caller.actor)
      && stamp.authority.connectionId === caller.connectionId
      && stamp.authority.authRevision === caller.authRevision
      && stamp.relationshipRevisions.every(({ resource, revision }) => r.readResource(resource)?.relationshipRevision === revision);
    const oldMatches = (sample: (typeof prior)[number]): boolean => sample.fence() && otherChecks(sample);
    let relaxed = 0;
    for (let step = 0; step < 100; step += 1) {
      const operation = next() % 8;
      if (operation === 0 && !parentPresent) {
        r.installBinding(binding("parent", root));
        parentPresent = true;
      } else if (operation === 1 && parentPresent) {
        expect(r.removeBinding({ bindingId: "parent", scope: root, revision: 1 })).toBe(true);
        parentPresent = false;
        childPresent = false;
      } else if (operation === 2 && parentPresent && !childPresent) {
        r.installBinding(binding("child", leaf, "parent"));
        childPresent = true;
      } else if (operation === 3 && !otherPresent) {
        r.installBinding(binding("other", other));
        otherPresent = true;
      } else if (operation === 4 && otherPresent) {
        expect(r.removeBinding({ bindingId: "other", scope: other, revision: 1 })).toBe(true);
        otherPresent = false;
      } else if (operation === 5 && !admitted) {
        r.installAdmission({ sessionType: { key: "chat", version: 1 }, providerId: "host" });
        admitted = true;
      } else if (operation === 6) {
        now += 10000;
      } else if (operation === 7) {
        install(ref(`new-${String(step)}`));
      }
      for (const [scope, id] of [[root, "parent"], [leaf, "child"], [other, "other"]] as const) {
        const decision = await r.evaluate({ actor: caller, operation: "invoke", bindingId: id, policyRef: policy, scope, route: route(scope) });
        prior.push({ stamp: decision.stamp, fence: r.captureFence(), issued: decision.decision.effect === "allow", scope, id });
      }
      for (const sample of prior) {
        const actual = r.matches(sample.stamp, caller);
        const fresh = scopedFresh(r, sample.stamp);
        if (actual) {
          const reevaluated = await r.evaluate({ actor: caller, operation: "invoke", bindingId: sample.id, policyRef: policy,
            scope: sample.scope, route: route(sample.scope) });
          expect(reevaluated.decision.effect).toBe("allow");
        }
        expect(actual).toBe(otherChecks(sample) && (sample.stamp.cacheable ? fresh : sample.fence()));
        if (actual && !oldMatches(sample)) {
          expect(fresh).toBe(true);
          relaxed += 1;
        }
        if (!fresh && sample.stamp.cacheable) expect(actual).toBe(false);
      }
      expect(r.matchesAll(prior.map((sample) => sample.stamp), caller)).toBe(prior.every((sample) => r.matches(sample.stamp, caller)));
    }
    expect(relaxed).toBeGreaterThan(0);
  });
});
