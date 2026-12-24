import { describe, expect, it } from "vitest";
import { rowFingerprint, type ResourceViewRecord } from "@sessions/views";
import type { SessionRecord } from "@sessions/types";
import { SESSION_LIFECYCLE_CREATING, SESSION_STATUS_IDLE, idleSessionStatus } from "@sessions/constants";

const fixture = () => {
  const view: ResourceViewRecord = { resource: { domainId: "domain", kind: "session", id: "ahp-session:/one", instanceId: "instance-1" },
    sessionType: { key: "type", version: 1 }, providerId: "provider" };
  const session = { sessionUri: "ahp-session:/one", createdAt: "created", modifiedAt: "modified",
    state: { provider: "provider", title: "title", status: SESSION_STATUS_IDLE, lifecycle: SESSION_LIFECYCLE_CREATING,
      activeClients: [], chats: [], activity: "activity", workingDirectories: ["one", "two"] } } as unknown as SessionRecord;
  return { view, session };
};

describe("root row fingerprint", () => {
  it("changes for every projected summary or authorization input", () => {
    const { view, session } = fixture();
    const original = rowFingerprint(view, session);
    const state = session.state;
    const variants: Array<[ResourceViewRecord, SessionRecord]> = [
      [view, { ...session, sessionUri: "ahp-session:/other" }],
      [view, { ...session, createdAt: "different" }],
      [view, { ...session, modifiedAt: "different" }],
      [view, { ...session, state: { ...state, provider: "other" } }],
      [view, { ...session, state: { ...state, title: "other" } }],
      [view, { ...session, state: { ...state, status: idleSessionStatus(true, false) } }],
      [view, { ...session, state: { ...state, activity: "other" } }],
      [view, { ...session, state: { ...state, workingDirectories: ["two", "one"] } }],
      [{ ...view, providerId: "other" }, session],
      [{ ...view, sessionType: { ...view.sessionType, key: "other" } }, session],
      [{ ...view, sessionType: { ...view.sessionType, version: 2 } }, session],
      [{ ...view, resource: { ...view.resource, instanceId: "instance-2" } }, session],
      [{ ...view, resource: { ...view.resource, domainId: "other" } }, session],
      [{ ...view, resource: { ...view.resource, kind: "other" } }, session],
      [{ ...view, resource: { ...view.resource, id: "other" } }, session],
      [{ ...view, session: { ...view.resource, kind: "session", instanceId: "other" } }, session],
    ];
    for (const [candidate, inputs] of variants) expect(rowFingerprint(candidate, inputs)).not.toBe(original);
  });

  it("is canonical, preserves array order and ignores other sessions", () => {
    const { view, session } = fixture();
    const reordered = { providerId: view.providerId, sessionType: { version: 1, key: "type" }, resource: {
      instanceId: "instance-1", id: "ahp-session:/one", kind: "session", domainId: "domain" } };
    const original = rowFingerprint(view, session);
    expect(rowFingerprint(reordered, session)).toBe(original);
    expect(rowFingerprint({ ...view, session: { ...view.resource, kind: "session" } }, session)).toBe(original);
    const unrelated = fixture();
    unrelated.session.state.title = "changed";
    expect(rowFingerprint(view, session)).toBe(original);
    expect(rowFingerprint(view, { ...session, state: { ...session.state, workingDirectories: ["two", "one"] } })).not.toBe(original);
  });
});
