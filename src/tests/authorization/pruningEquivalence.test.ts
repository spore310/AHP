import { describe, expect, it } from "vitest";

import { createReferenceAuthorizer, type LocalDecisionStamp, type ResourceRef, type ScopedPolicyBinding } from "@authorization";
import { createPolicyFactory } from "@authorization/policies";

const policy = { id: "access", revision: 1 };
const actor = { kind: "user" as const, principal: { domainId: "local", subject: "alice" } };
const caller = { actor, connectionId: "connection", authRevision: "auth" };
const resource = (id: string): ResourceRef => ({ domainId: "local", kind: "session", id: `ahp-session:/${id}`, instanceId: id });
const route = (scope: ResourceRef) => ({ origin: scope, targets: [scope] });
const binding = (id: string, scope: ResourceRef, expiresAt?: string): ScopedPolicyBinding => ({
  id, actor, scope, roles: [], policies: [policy], revision: 1, authority: { kind: "host-policy", policy },
  ...(expiresAt === undefined ? {} : { expiresAt }),
});

describe("pruning equivalence", () => {
  it("records public decisions and freshness through registry mutations", async () => {
    let now = 1000;
    const registry = createReferenceAuthorizer({ now: () => now, policies: createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
    }] }) });
    const a = resource("a");
    const b = resource("b");
    const register = (scope: ResourceRef) => {
      registry.installResource({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none" });
    };
    const probes = [{ id: "a-root", scope: a }, { id: "a-child", scope: a }, { id: "b-root", scope: b }];
    const stamps: LocalDecisionStamp[] = [];
    const fences: (() => boolean)[] = [];
    const observations: unknown[] = [];
    const record = async (step: string) => {
      const previousFences = fences.map((fence) => fence());
      const previousStamps = stamps.map((stamp) => registry.matchesAll([stamp], caller));
      const decisions = await Promise.all(probes.map(({ id, scope }) => registry.evaluate({ actor: caller, operation: "invoke", bindingId: id,
        policyRef: policy, scope, route: route(scope) })));
      observations.push({ step, previousStamps, previousFences, effects: decisions.map(({ decision }) => decision.effect),
        revisions: decisions.map(({ stamp }) => [stamp.epoch, stamp.grantRevision]) });
      const first = decisions[0];
      if (first === undefined) throw new Error("Missing first probe");
      stamps.push(first.stamp);
      fences.push(registry.captureFence());
    };
    register(a);
    register(b);
    registry.installBinding(binding("a-root", a, new Date(2000).toISOString()));
    registry.installBinding(binding("b-root", b));
    await record("installed");
    registry.installBinding({ ...binding("a-child", a), authority: { kind: "delegation", issuer: actor, parentGrantId: "a-root" } });
    await record("delegated");
    registry.removeBinding({ bindingId: "b-root", scope: b, revision: 1 });
    await record("removed");
    now = 2000;
    await record("expired");
    registry.teardown(a);
    await record("teardown");
    expect(observations).toMatchInlineSnapshot(`
      [
        {
          "effects": [
            "allow",
            "deny",
            "allow",
          ],
          "previousFences": [],
          "previousStamps": [],
          "revisions": [
            [
              4,
              4,
            ],
            [
              4,
              4,
            ],
            [
              4,
              4,
            ],
          ],
          "step": "installed",
        },
        {
          "effects": [
            "allow",
            "allow",
            "allow",
          ],
          "previousFences": [
            false,
          ],
          "previousStamps": [
            false,
          ],
          "revisions": [
            [
              5,
              5,
            ],
            [
              5,
              5,
            ],
            [
              5,
              5,
            ],
          ],
          "step": "delegated",
        },
        {
          "effects": [
            "allow",
            "allow",
            "deny",
          ],
          "previousFences": [
            false,
            false,
          ],
          "previousStamps": [
            false,
            false,
          ],
          "revisions": [
            [
              6,
              6,
            ],
            [
              6,
              6,
            ],
            [
              6,
              6,
            ],
          ],
          "step": "removed",
        },
        {
          "effects": [
            "deny",
            "deny",
            "deny",
          ],
          "previousFences": [
            false,
            false,
            true,
          ],
          "previousStamps": [
            false,
            false,
            false,
          ],
          "revisions": [
            [
              7,
              7,
            ],
            [
              7,
              7,
            ],
            [
              7,
              7,
            ],
          ],
          "step": "expired",
        },
        {
          "effects": [
            "deny",
            "deny",
            "deny",
          ],
          "previousFences": [
            false,
            false,
            false,
            false,
          ],
          "previousStamps": [
            false,
            false,
            false,
            false,
          ],
          "revisions": [
            [
              8,
              8,
            ],
            [
              8,
              8,
            ],
            [
              8,
              8,
            ],
          ],
          "step": "teardown",
        },
      ]
    `);
  });

  it("records replacement before and after pruning with independent actors and resources", async () => {
    const registry = createReferenceAuthorizer({ now: () => 1000, policies: createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
    }] }) });
    const a = resource("replacement-a");
    const b = resource("replacement-b");
    const bob = { ...actor, principal: { ...actor.principal, subject: "bob" } };
    const bobCaller = { ...caller, actor: bob };
    const registration = (scope: ResourceRef) => ({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none" as const });
    registry.installResource(registration(a));
    registry.installResource(registration(b));
    registry.installBinding(binding("replacement-root", a));
    registry.installBinding({ ...binding("replacement-child", a), actor: bob,
      authority: { kind: "delegation", issuer: actor, parentGrantId: "replacement-root" } });
    registry.installBinding({ ...binding("independent", b), actor: bob });
    const probes = [
      { id: "replacement-root", scope: a, context: caller },
      { id: "replacement-child", scope: a, context: bobCaller },
      { id: "independent", scope: b, context: bobCaller },
    ];
    const evaluate = async () => Promise.all(probes.map(({ id, scope, context }) => registry.evaluate({ actor: context, operation: "invoke",
      bindingId: id, policyRef: policy, scope, route: route(scope) })));
    const before = await evaluate();
    const preFence = registry.captureFence();
    const notices: { epoch: number; grantRevision: number }[] = [];
    registry.drainInvalidations();
    registry.onInvalidate(({ epoch, grantRevision }) => {
      notices.push({ epoch, grantRevision });
    });
    registry.installResource({ ...registration(a), allowedRoutes: [route(a)] });
    registry.drainInvalidations();
    const replacementFence = registry.captureFence();
    const replacement = { preFence: preFence(), replacementFence: replacementFence(), notice: notices.at(-1) };
    const after = await evaluate();
    registry.drainInvalidations();
    const afterPruning = { preFence: preFence(), replacementFence: replacementFence(), notice: notices.at(-1),
      previousStamps: before.map(({ stamp }, index) => registry.matchesAll([stamp], probes[index]?.context ?? caller)),
      effects: after.map(({ decision }) => decision.effect), revisions: after.map(({ stamp }) => [stamp.epoch, stamp.grantRevision]) };
    expect({ before: before.map(({ decision, stamp }) => ({ effect: decision.effect, revision: [stamp.epoch, stamp.grantRevision] })),
      replacement, afterPruning }).toMatchInlineSnapshot(`
        {
          "afterPruning": {
            "effects": [
              "allow",
              "deny",
              "allow",
            ],
            "notice": {
              "epoch": 7,
              "grantRevision": 7,
            },
            "preFence": false,
            "previousStamps": [
              false,
              false,
              false,
            ],
            "replacementFence": false,
            "revisions": [
              [
                7,
                7,
              ],
              [
                7,
                7,
              ],
              [
                7,
                7,
              ],
            ],
          },
          "before": [
            {
              "effect": "allow",
              "revision": [
                5,
                5,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                5,
                5,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                5,
                5,
              ],
            },
          ],
          "replacement": {
            "notice": {
              "epoch": 6,
              "grantRevision": 6,
            },
            "preFence": false,
            "replacementFence": true,
          },
        }
      `);
  });

  it("records grant-service revocation and bounded sweep without affecting another resource", async () => {
    let now = 1000;
    const registry = createReferenceAuthorizer({ now: () => now, policies: createPolicyFactory({ policies: [{ ...policy,
      operations: { invoke: { actor: { mode: "direct-grant", actors: ["user"] } } }, challenge: { required: false },
    }] }) });
    const a = resource("service-a");
    const b = resource("service-b");
    const bob = { ...actor, principal: { ...actor.principal, subject: "bob" } };
    const bobCaller = { ...caller, actor: bob };
    for (const scope of [a, b]) registry.installResource({ resource: scope, owner: actor.principal, route: route(scope), externalAuthority: "none" });
    registry.installBinding(binding("service-root", a));
    registry.installBinding({ ...binding("service-independent", b), actor: bob });
    const rule = { id: "delegation", revision: 1 };
    const service = registry.createGrantService({ sessions: { usesRegistry: (candidate) => candidate === registry, isReady: () => true },
      rules: [{ ref: rule, issuerKinds: ["user"], root: { mode: "direct", authorityPolicy: policy, requiredPolicies: [policy] },
        delegated: true, assign: { actorKinds: ["user"], roles: [], policies: [policy], scope: "same", maxLifetimeMs: 30000,
          maxDepth: 4, childRules: [rule] }, revoke: { relation: "descendants", scope: "same" },
        prepare: ({ request }) => Promise.resolve({ effect: "allow", request, validUntil: 31000, isCurrent: () => true, release: () => undefined }),
      }], resolveTarget: (target) => Promise.resolve({ actor: target, validUntil: 31000, isCurrent: () => true, release: () => undefined }),
      limits: { maxCleanupRoots: 1 },
    });
    const basis = registry.readBindings({ actor, scope: a }).tokens[0];
    if (basis === undefined) throw new Error("Missing root token");
    const bound = { context: caller, connectionId: caller.connectionId, connectionGeneration: 1, validUntil: 31000,
      signal: new AbortController().signal, isCurrent: () => true, rule, basis, scope: a };
    const issuer = service.issuer(bound);
    const child = issuer.commit(await issuer.prepare({ operation: "assign", issuer: actor, actor: bob, scope: a, roles: [], policies: [policy],
      authority: { kind: "delegation", issuer: actor, parentGrantId: basis.bindingId }, delegationDepth: 1 }));
    const target = registry.readBindings({ actor: bob, scope: a }).tokens[0];
    if (target === undefined) throw new Error("Missing delegated token");
    const probes = [{ id: "service-root", scope: a, context: caller }, { id: child.id, scope: a, context: bobCaller },
      { id: "service-independent", scope: b, context: bobCaller }, { id: "sweep-root", scope: a, context: bobCaller }];
    const evaluate = async () => Promise.all(probes.map(({ id, scope, context }) => registry.evaluate({ actor: context, operation: "invoke",
      bindingId: id, policyRef: policy, scope, route: route(scope) })));
    const before = await evaluate();
    const beforeRevoke = registry.captureFence();
    await service.issuer({ ...bound, revokeTarget: target }).revoke({ operation: "revoke", issuer: actor, grantId: child.id, instanceId: a.instanceId });
    const revokedFence = beforeRevoke();
    const revokedStamps = before.map(({ stamp }, index) => registry.matchesAll([stamp], probes[index]?.context ?? caller));
    const afterRevoke = await evaluate();
    registry.installBinding({ ...binding("sweep-root", a, new Date(2000).toISOString()), actor: bob });
    const beforeSweep = await evaluate();
    const sweepFence = registry.captureFence();
    now = 2000;
    const atBoundary = sweepFence();
    service.sweep();
    const sweptFence = sweepFence();
    const sweptStamps = beforeSweep.map(({ stamp }, index) => registry.matchesAll([stamp], probes[index]?.context ?? caller));
    const afterSweep = await evaluate();
    const summarize = (items: typeof before) => items.map(({ decision, stamp }) => ({ effect: decision.effect, revision: [stamp.epoch, stamp.grantRevision] }));
    expect({ before: summarize(before), revokedFence, afterRevoke: summarize(afterRevoke), revokedStamps,
      beforeSweep: summarize(beforeSweep), atBoundary, sweptFence, afterSweep: summarize(afterSweep), sweptStamps }).toMatchInlineSnapshot(`
        {
          "afterRevoke": [
            {
              "effect": "allow",
              "revision": [
                7,
                7,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                7,
                7,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                7,
                7,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                7,
                7,
              ],
            },
          ],
          "afterSweep": [
            {
              "effect": "allow",
              "revision": [
                9,
                9,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                9,
                9,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                9,
                9,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                9,
                9,
              ],
            },
          ],
          "atBoundary": true,
          "before": [
            {
              "effect": "allow",
              "revision": [
                6,
                6,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                6,
                6,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                6,
                6,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                6,
                6,
              ],
            },
          ],
          "beforeSweep": [
            {
              "effect": "allow",
              "revision": [
                8,
                8,
              ],
            },
            {
              "effect": "deny",
              "revision": [
                8,
                8,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                8,
                8,
              ],
            },
            {
              "effect": "allow",
              "revision": [
                8,
                8,
              ],
            },
          ],
          "revokedFence": false,
          "revokedStamps": [
            false,
            false,
            false,
            false,
          ],
          "sweptFence": false,
          "sweptStamps": [
            false,
            false,
            false,
            false,
          ],
        }
      `);
    service.dispose();
  });
});
