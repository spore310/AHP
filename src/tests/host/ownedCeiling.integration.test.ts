import { describe, expect, it, vi } from "vitest";
import type { ResourceRef } from "@authorization";
import type { DurableStorage, StoredSession } from "@persistence";
import { createCluster } from "./cluster";

const fake = vi.hoisted(() => ({ refs: new Map<string, import("@authorization").ResourceRef<"session">>() }));
vi.mock("@sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sessions")>();
  return { ...actual, createSessionsFactory: (...args: Parameters<typeof actual.createSessionsFactory>) => {
    const sessions = actual.createSessionsFactory(...args);
    const authorization = sessions.authorization;
    if (authorization === undefined) return sessions;
    const getResource = authorization.getResource.bind(authorization);
    return { ...sessions, authorization: { ...authorization, getResource: (id: string) => fake.refs.get(id) ?? getResource(id) } };
  } };
});

describe("distributed owned-session scan", () => {
  it("accepts 4096 owned rows and refuses 4097", async () => {
    const cluster = await createCluster(["review-a", "review-b"], {}, false);
    let count = 0;
    const storage: DurableStorage = { ...cluster.storage, async acquire(...args) {
      const lease = await cluster.storage.acquire(...args);
      const coordination = lease.coordination;
      if (coordination === undefined) throw new Error("missing coordination");
      return { ...lease, coordination: { ...coordination, listOwned: (after) => {
        const start = after === undefined ? 0 : Number(after) + 1;
        const rows = Array.from({ length: Math.min(64, Math.max(0, count - start)) }, (_, offset) => {
          const n = start + offset;
          const ref: ResourceRef<"session"> = { kind: "session", domainId: "ceiling", id: `ahp-session:/ceiling-${String(n)}`, instanceId: String(n).padStart(8, "0") };
          fake.refs.set(ref.id, ref);
          return { ref } as StoredSession;
        });
        return Promise.resolve(rows);
      } } };
    } };
    try {
      await cluster.start("review-a", { storage });
      await cluster.start("review-b");
      const peer = await cluster.peer("review-a", "senior");
      count = 4096;
      const allowed = await peer.request("listSessions", { channel: "ahp-root://" });
      expect(allowed.error).toBeUndefined();
      expect(allowed.result).toBeDefined();
      count = 4097;
      const refused = await peer.request("listSessions", { channel: "ahp-root://" });
      expect(refused.error).toEqual({ code: -32603, message: "Routed request unavailable" });
      expect(refused.result).toBeUndefined();
    } finally {
      fake.refs.clear();
    }
  });
});
