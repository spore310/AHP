import { describe, expect, it, vi } from "vitest";
import { createOrderGate } from "@host";

const deferred = (): { promise: Promise<void>; resolve(): void; reject(): void } => {
  const { promise, resolve, reject } = Promise.withResolvers<undefined>();
  return { promise, resolve: () => {
    resolve(undefined);
  }, reject: () => {
    reject(new Error("unconfirmed"));
  } };
};
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
};

describe("order gate", () => {
  it.each(["deliver", "refuse", "timeout", "close", "overflow"] as const)("DH06-05/06 releases held bytes on %s once", async (path) => {
    const unhandled: unknown[] = [];
    const collect = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", collect);
    vi.useFakeTimers();
    try {
      const pending = deferred();
      const stalled = vi.fn();
      const settled = vi.fn();
      const rejected = vi.fn();
      const gate = createOrderGate({ timeoutMs: 200, maxHeldBytes: 10, onStalled: stalled });
      gate.push("a", 1, () => path !== "refuse", [pending.promise], settled, 6);
      expect(gate.bytes()).toBe(6);
      if (path === "overflow") gate.push("a", 2, () => true, [], rejected, 5);
      else if (path === "close") gate.close();
      else if (path === "timeout") await vi.advanceTimersByTimeAsync(201);
      else {
        pending.resolve();
        await settle();
      }
      expect(gate.bytes()).toBe(0);
      expect(gate.size()).toBe(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith(path === "deliver" ? "delivered" : path === "refuse" ? "refused" : "discarded");
      expect(stalled).toHaveBeenCalledTimes(path === "overflow" || path === "timeout" ? 1 : 0);
      if (path === "overflow") expect(rejected).toHaveBeenCalledExactlyOnceWith("discarded");
      expect(vi.getTimerCount()).toBe(0);
      pending.resolve();
      gate.close();
      await settle();
      expect(settled).toHaveBeenCalledOnce();
      expect(gate.bytes()).toBe(0);
      vi.useRealTimers();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      vi.useRealTimers();
      process.removeListener("unhandledRejection", collect);
    }
  });
  it("H6-05 releases actions from several owners in ascending order and never ahead of an unconfirmed lower value", async () => {
    const sent: (number | string)[] = [];
    const stalled = vi.fn();
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: stalled });
    const push = (source: string, seq: number, confirmations: Promise<void>[]): void => {
      gate.push(source, seq, () => sent.push(seq), confirmations);
    };
    // Owner B's 11 arrives first and is confirmed, but owner A still holds 10: a stalled commit on A.
    const aConfirmsFor11 = deferred();
    push("b", 11, [aConfirmsFor11.promise]);
    await settle();
    expect(sent).toEqual([]);
    // A's 10 arrives. Its own confirmation from B is still outstanding.
    const bConfirmsFor10 = deferred();
    push("a", 10, [bConfirmsFor10.promise]);
    aConfirmsFor11.resolve();
    await settle();
    // 11 is confirmed, yet 10 is lower and not released: nothing may pass it.
    expect(sent).toEqual([]);
    bConfirmsFor10.resolve();
    await settle();
    expect(sent).toEqual([10, 11]);
    expect(gate.idle()).toBe(true);
    // An unsequenced notification keeps its place inside its own owner's stream.
    const later = deferred();
    push("a", 12, [later.promise]);
    gate.push("a", undefined, () => sent.push("a-plain"), []);
    gate.push("b", undefined, () => sent.push("b-plain"), []);
    await settle();
    expect(sent).toEqual([10, 11, "b-plain"]);
    later.resolve();
    await settle();
    expect(sent).toEqual([10, 11, "b-plain", 12, "a-plain"]);
    expect(stalled).not.toHaveBeenCalled();
  });

  it("DH06-08 preserves native sequence values across interleaved owners under delayed confirmation", async () => {
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: () => {
      throw new Error("unexpected stall");
    } });
    const confirmation = deferred();
    const delivered: number[] = [];
    gate.push("owner-a", 101, () => delivered.push(101), [confirmation.promise], undefined, 10);
    gate.push("owner-b", 102, () => delivered.push(102), [], undefined, 20);
    gate.push("owner-a", 103, () => delivered.push(103), [], undefined, 30);
    gate.push("owner-b", 104, () => delivered.push(104), [], undefined, 40);
    expect(delivered).toEqual([]);
    expect(gate.bytes()).toBe(100);
    confirmation.resolve();
    await settle();
    expect(delivered).toEqual([101, 102, 103, 104]);
    expect(gate.size()).toBe(0);
    expect(gate.bytes()).toBe(0);
  });

  it("keeps other sources behind a sequenced item that waits behind an unsequenced async release", async () => {
    const decision = Promise.withResolvers<boolean>();
    const sent: (number | string)[] = [];
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: vi.fn() });
    gate.push("a", undefined, () => decision.promise.then((admitted) => {
      sent.push("row");
      return admitted;
    }), []);
    gate.push("a", 11, () => {
      sent.push(11);
    }, []);
    gate.push("b", 12, () => {
      sent.push(12);
    }, []);
    await settle();
    // Source a still holds 11 behind its pending row, so 12 from source b may not go first.
    expect(sent).toEqual([]);
    decision.resolve(true);
    await settle();
    expect(sent).toEqual(["row", 11, 12]);
    expect(gate.size()).toBe(0);
  });

  it("holds an async release at its source head until delivery completes", async () => {
    const decision = Promise.withResolvers<boolean>();
    const sent: number[] = [];
    const first = vi.fn(() => decision.promise);
    const second = vi.fn(() => {
      sent.push(11);
    });
    const settlement = vi.fn();
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: vi.fn() });
    gate.push("a", 10, first, [], settlement);
    gate.push("a", 11, second, []);
    gate.push("b", undefined, () => {
      sent.push(20);
    }, []);
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(sent).toEqual([20]);
    expect(gate.size()).toBe(2);
    expect(settlement).not.toHaveBeenCalled();
    decision.resolve(true);
    await settle();
    expect(settlement).toHaveBeenCalledOnce();
    expect(settlement).toHaveBeenCalledWith("delivered");
    expect(second).toHaveBeenCalledOnce();
    expect(sent).toEqual([20, 11]);
    expect(gate.idle()).toBe(true);
  });

  it.each(["false", "reject"] as const)("advances without renumbering after async %s", async (result) => {
    const decision = Promise.withResolvers<boolean>();
    const sent: number[] = [];
    const settlement = vi.fn();
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: vi.fn() });
    gate.push("a", 10, () => decision.promise, [], settlement);
    gate.push("a", 12, () => {
      sent.push(12);
    }, []);
    expect(sent).toEqual([]);
    if (result === "false") decision.resolve(false);
    else decision.reject(new Error("refused"));
    await settle();
    expect(settlement).toHaveBeenCalledOnce();
    expect(settlement).toHaveBeenCalledWith("refused");
    expect(sent).toEqual([12]);
    expect(gate.idle()).toBe(true);
  });

  it.each(["close", "timeout"] as const)("discards a pending async release on %s and ignores its late result", async (reason) => {
    vi.useFakeTimers();
    try {
      const decision = Promise.withResolvers<boolean>();
      const settlement = vi.fn();
      const later = vi.fn();
      const stalled = vi.fn();
      const gate = createOrderGate({ timeoutMs: 200, onStalled: stalled });
      gate.push("a", 10, () => decision.promise, [], settlement);
      gate.push("a", 11, later, []);
      if (reason === "close") gate.close();
      else await vi.advanceTimersByTimeAsync(201);
      expect(settlement).toHaveBeenCalledOnce();
      expect(settlement).toHaveBeenCalledWith("discarded");
      expect(later).not.toHaveBeenCalled();
      expect(gate.size()).toBe(0);
      decision.resolve(true);
      await settle();
      expect(settlement).toHaveBeenCalledOnce();
      expect(later).not.toHaveBeenCalled();
      expect(stalled).toHaveBeenCalledTimes(reason === "timeout" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("DH02-09 advances past a refused held event without renumbering a later event", async () => {
    const sent: number[] = [];
    const gate = createOrderGate({ timeoutMs: 1_000, onStalled: () => {
      throw new Error("unexpected stall");
    } });
    const pending = deferred();
    let allowed = true;
    gate.push("local", 10, () => {
      if (allowed) sent.push(10);
      return allowed;
    }, [pending.promise]);
    gate.push("other", 12, () => sent.push(12), []);
    allowed = false;
    pending.resolve();
    await settle();
    expect(sent).toEqual([12]);
    expect(gate.idle()).toBe(true);
  });

  it.each(["delivered", "refused", "timeout", "close", "overflow"] as const)("DH02-08 settles %s exactly once", async (scenario) => {
    vi.useFakeTimers();
    try {
      const pending = deferred();
      const settlement = vi.fn();
      const overflow = vi.fn();
      const gate = createOrderGate({ timeoutMs: 200, maxHeld: 1, onStalled: () => {} });
      gate.push("a", 5, () => scenario !== "refused", [pending.promise], settlement);
      if (scenario === "timeout") await vi.advanceTimersByTimeAsync(201);
      else if (scenario === "close") gate.close();
      else if (scenario === "overflow") gate.push("a", 6, () => true, [], overflow);
      else {
        pending.resolve();
        await settle();
      }
      gate.close();
      pending.resolve();
      await vi.advanceTimersByTimeAsync(201);
      expect(settlement).toHaveBeenCalledTimes(1);
      expect(settlement).toHaveBeenCalledWith(scenario === "timeout" || scenario === "close" || scenario === "overflow" ? "discarded" : scenario);
      if (scenario === "overflow") {
        expect(overflow).toHaveBeenCalledOnce();
        expect(overflow).toHaveBeenCalledWith("discarded");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("DH02-08 clears a pending confirmation timer when the gate closes", async () => {
    vi.useFakeTimers();
    try {
      const stalled = vi.fn();
      const deliver = vi.fn();
      const gate = createOrderGate({ timeoutMs: 200, onStalled: stalled });
      const pending = deferred();
      gate.push("a", 5, deliver, [pending.promise]);
      expect(vi.getTimerCount()).toBe(1);
      gate.close();
      expect(gate.size()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      pending.resolve();
      await vi.advanceTimersByTimeAsync(250);
      expect(deliver).not.toHaveBeenCalled();
      expect(stalled).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("H6-10 ends the connection instead of guessing when an owner cannot confirm, times out or the hold limit is reached", async () => {
    vi.useFakeTimers();
    try {
      for (const scenario of ["rejected", "timeout", "limit"] as const) {
        const sent: number[] = [];
        const stalled = vi.fn();
        const gate = createOrderGate({ timeoutMs: 200, maxHeld: 3, onStalled: stalled });
        const pending = deferred();
        gate.push("a", 5, () => sent.push(5), [pending.promise]);
        if (scenario === "rejected") pending.reject();
        if (scenario === "timeout") await vi.advanceTimersByTimeAsync(250);
        if (scenario === "limit") for (const seq of [6, 7, 8]) gate.push("a", seq, () => sent.push(seq), [new Promise<void>(() => undefined)]);
        await vi.advanceTimersByTimeAsync(0);
        expect(stalled, scenario).toHaveBeenCalledTimes(1);
        // Nothing held is delivered after the stall, and nothing more is accepted.
        gate.push("a", 9, () => sent.push(9), []);
        // A confirmation that fails after the stall is absorbed, not left as an unhandled rejection.
        gate.push("b", 10, () => sent.push(10), [Promise.reject(new Error("link closed"))]);
        pending.resolve();
        await vi.advanceTimersByTimeAsync(300);
        expect(sent, scenario).toEqual([]);
        expect(gate.size(), scenario).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
