import type { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  status: vi.fn(), start: vi.fn(), drain: vi.fn(), onHostEvent: vi.fn(),
}));
vi.mock("../../../examples/host/support", () => ({
  createExampleNode: () => ({ host: fixture }),
  exampleRoutingConnect: () => undefined,
}));

describe("example process shutdown", () => {
  const originalExitCode = process.exitCode;
  const events: EventEmitter = process;
  const initialListeners = new Map(["SIGTERM", "SIGINT", "message"].map((name) => [name, events.listeners(name)]));
  afterEach(() => {
    for (const [name, initial] of initialListeners) {
      for (const listener of events.listeners(name)) if (!initial.includes(listener)) events.removeListener(name, listener as (...args: unknown[]) => void);
    }
    process.exitCode = originalExitCode;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.channel?.ref();
    vi.useRealTimers();
  });
  it.each(["clean", "failure"] as const)("reports %s drain without exiting while it is pending", async (outcome) => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.stubEnv("AHP_HOST_ID", "example");
    vi.stubEnv("AHP_NAMESPACE_ID", "ahp-namespace:example/test");
    vi.stubEnv("AHP_HOST_MODE", "single");
    vi.stubEnv("AHP_DATABASE_URL", "");
    vi.stubEnv("AHP_MEMBERSHIP_DIR", "");
    vi.stubEnv("AHP_CONTROL_PORT", "");
    vi.stubEnv("AHP_ROUTING_PORT", "");
    vi.stubEnv("AHP_ROUTING_TLS_CERT", "");
    vi.stubEnv("AHP_ROUTING_TLS_KEY", "");
    vi.stubEnv("AHP_ROUTING_TLS_CA", "");
    const pending = Promise.withResolvers<undefined>();
    fixture.start.mockResolvedValue({ port: 1234 });
    fixture.drain.mockReturnValue(pending.promise);
    fixture.status.mockReturnValue({ phase: "stopped", ready: false });
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as typeof process.exit);
    const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    if (process.channel) vi.spyOn(process.channel, "unref").mockImplementation(() => undefined);
    const before = events.listeners("message");
    await import("../../../examples/host/node");
    const added = events.listeners("message").filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);
    added[0]?.("drain");
    await vi.advanceTimersByTimeAsync(200);
    expect(exit).not.toHaveBeenCalled();
    if (outcome === "failure") pending.reject(new Error("shutdown failure"));
    else pending.resolve(undefined);
    await vi.advanceTimersByTimeAsync(200);
    expect(process.exitCode).toBe(outcome === "failure" ? 1 : 0);
    const messages = output.mock.calls.map(([value]) => String(value)).join("");
    expect(messages.includes("shutdown-failed")).toBe(outcome === "failure");
  });
});
